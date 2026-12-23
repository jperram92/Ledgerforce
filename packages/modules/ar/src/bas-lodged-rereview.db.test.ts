/**
 * SS-PLAT-476..478 — the T-0457 accounting re-review fixes (R1, R2, r1–r4). ADR-0140 amendment
 * A6, DL-1672, DL-1673. Against a real PostgreSQL as lf_app. The day-coverage rule itself is also
 * property-tested against a day-by-day oracle in bas-coverage.test.ts.
 *
 * - SS-PLAT-476 (R1): a decrease carried into a BAS past days no recorded lodgement covers warns
 *   whatever the BAS frequency setting (F3, F5, F6, F7 of the re-review); an earlier decrease with
 *   no lodgement record is named by its uncovered days, never by days of this BAS.
 * - SS-PLAT-477 (R2): after a real double claim recorded in the wrong order, no page says
 *   "Nothing to correct" or that the earlier BAS did not claim it: it asks the preparer to check
 *   the BAS as lodged.
 * - SS-PLAT-478 (r1–r4): a confirmed BAS that left out a decrease whose note was held is not said
 *   to have lacked the note and is flagged as a credit error; a confirmed BAS that claimed a
 *   decrease before its note was held is reported; a legacy lodgement assumed to have claimed its
 *   own decrease warns on the next BAS; several decreases read in the plural.
 *
 * - SS-PLAT-479 (security re-review 2, L-A): a replayed recording or confirmation, which writes
 *   nothing, does not take the exclusive fence, so it finishes while a posting holds the fence.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { holdBasRecordingFence } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote } from './adjustment-notes.ts';
import { confirmLodgedBasDecreases, recordLodgedBas } from './bas-lodged-snapshot.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas, type LodgedBasWarning } from './single-supply-bas.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

interface Ctx {
  f: LedgerFixture;
  acme: string;
  owner: string;
  seq: number;
}

type Frequency = 'monthly' | 'quarterly' | 'annual';
type Period = [string, string];
const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const Q3: Period = ['2026-07-01', '2026-09-30'];
const Q1: Period = ['2027-01-01', '2027-03-31'];
const p = ([from, to]: Period) => ({ from, to });

let base: LedgerFixture['tdb'] | undefined;
const all: Ctx[] = [];
let today = '';

async function setup(n: number, freqs: [string, Frequency][] = [['2026-07-01', 'monthly']]) {
  const f = await createLedgerFixture(
    `01900000-0000-7000-8000-0000000457${String(n)}`,
    base ? { tdb: base } : {},
  );
  base ??= f.tdb;
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const owner = await f.addUser('owner');
  await f.inTenant(async (trx) => {
    for (const [effectiveFrom, basFrequency] of freqs) {
      await setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom,
        gstBasis: 'accrual',
        basFrequency,
      });
    }
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  const x: Ctx = { f, acme, owner, seq: 0 };
  all.push(x);
  return x;
}

/** A GP-057b decrease: GST on 9,249.90 is 924.99, so the change is GST −75.01 (net −750.10). */
async function decrease(x: Ctx, variationDate: string): Promise<string> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `RR-${String(n)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `rr-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `rr-${String(n)}-r`,
    }),
  );
  const v = await x.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      variationDate,
      variedNet: '9249.90',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `rr-vary-${String(n)}`,
      createdBy: x.owner,
    }),
  );
  return v.variationId;
}

const issue = (x: Ctx, sourceId: string, issueDate: string) =>
  x.f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: x.f.companyId,
      sourceType: 'single_supply_variation',
      sourceId,
      issueDate,
      issuedBy: x.owner,
    }),
  );

const prepare = (x: Ctx, [from, to]: Period) =>
  x.f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: x.f.companyId, from, to }));

const lodge = (x: Ctx, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordLodgedBas(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

const lodgeWithoutSnapshot = (x: Ctx, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordBasLodgement(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

const confirm = (x: Ctx, lodgementId: string, claimed: string[]) =>
  x.f.inTenant((trx) =>
    confirmLodgedBasDecreases(trx, {
      companyId: x.f.companyId,
      lodgementId,
      claimed: claimed.map((sourceId) => ({ sourceType: 'single_supply_variation', sourceId })),
      confirmedBy: x.owner,
    }),
  );

const find = (ws: readonly LodgedBasWarning[], code: string) => ws.filter((w) => w.code === code);
const ids = (w: LodgedBasWarning | undefined) => (w?.decreases ?? []).map((m) => m.sourceId);

beforeAll(async () => {
  const x = await setup(30, [['2026-07-01', 'quarterly']]);
  today =
    (await x.f.inTenant(
      async (trx) =>
        (
          await sql<{ d: string }>`
            SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS d`.execute(
            trx,
          )
        ).rows[0]?.d,
    )) ?? '';
}, 300_000);

afterAll(async () => {
  for (const x of all.reverse()) await x.f.close();
});

describe('SS-PLAT-476: carried past uncovered days warns whatever the frequency setting (R1) [T-0457]', () => {
  it('F5: quarterly setting, July recorded, August not: September warns naming August; two decreases read "they" (r4)', async () => {
    const x = all[0] as Ctx;
    const d1 = await decrease(x, '2026-07-20');
    const d2 = await decrease(x, '2026-07-22');
    await lodge(x, JUL, '2026-08-21');
    await issue(x, d1, '2026-08-25');
    await issue(x, d2, '2026-08-25');

    const sep = await prepare(x, SEP);
    expect(sep.reportedRaw['1A']).toBe('-150.0200');
    expect(sep.carriedIn.map((m) => m.sourceId).sort()).toEqual([d1, d2].sort());
    const [w, ...more] = find(sep.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD');
    expect(more).toEqual([]);
    expect(ids(w).sort()).toEqual([d1, d2].sort());
    expect(w?.periods).toEqual([p(AUG)]);
    expect(w?.message).toMatch(/they may already have been claimed/);
    expect(w?.message).not.toMatch(/them may/);
  }, 300_000);

  it('F7: a quarter with only October recorded: the January–March BAS names November to December', async () => {
    const x = await setup(31, [['2026-07-01', 'quarterly']]);
    const d = await decrease(x, '2026-08-20');
    await lodge(x, Q3, '2026-10-21');
    await issue(x, d, today);
    await lodge(x, OCT, '2026-11-21');

    const q1 = await prepare(x, Q1);
    expect(q1.carriedIn.map((m) => m.sourceId)).toEqual([d]);
    const [w] = find(q1.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD');
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([{ from: '2026-11-01', to: '2026-12-31' }]);
  }, 300_000);

  it('F3: quarterly then monthly from 1 November: November names October, never itself', async () => {
    const x = await setup(32, [
      ['2026-07-01', 'quarterly'],
      ['2026-11-01', 'monthly'],
    ]);
    const d = await decrease(x, '2026-08-20');
    await lodge(x, Q3, '2026-10-21');
    await issue(x, d, '2026-10-25');

    const nov = await prepare(x, NOV);
    const [w] = find(nov.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD');
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([p(OCT)]);

    const late = await decrease(x, '2026-10-10');
    const again = await prepare(x, NOV);
    const [e] = find(again.lodgedBasWarnings, 'EARLIER_PERIOD_NOT_LODGED');
    expect(ids(e)).toEqual([late]);
    expect(e?.periods).toEqual([p(OCT)]);
    expect(e?.message).not.toContain('2026-12-31');
  }, 300_000);

  it('F6: monthly, annual from 1 August, monthly from 1 October: October names August to September', async () => {
    const x = await setup(33, [
      ['2026-07-01', 'monthly'],
      ['2026-08-01', 'annual'],
      ['2026-10-01', 'monthly'],
    ]);
    const d = await decrease(x, '2026-07-20');
    await lodge(x, JUL, '2026-08-21');
    await issue(x, d, '2026-08-25');

    const oct = await prepare(x, OCT);
    const [w] = find(oct.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD');
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([{ from: '2026-08-01', to: '2026-09-30' }]);
  }, 300_000);
});

describe('SS-PLAT-477: a double claim recorded in the wrong order is never called corrected (R2) [T-0457]', () => {
  it('September recorded before August: both pages ask the preparer to check August as lodged', async () => {
    const x = await setup(34);
    const d = await decrease(x, '2026-07-20');
    await lodge(x, JUL, '2026-08-21');
    await issue(x, d, '2026-08-25');
    // August claimed it and was lodged, but is not recorded yet: September warns, and is recorded.
    const sepPrep = await prepare(x, SEP);
    expect(find(sepPrep.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD')).toHaveLength(1);
    const sep = await lodge(x, SEP, today);
    expect(sep.snapshot?.decreases.map((m) => m.treatment)).toEqual(['carried_in']);
    await lodge(x, AUG, today);

    for (const page of [await prepare(x, SEP), await prepare(x, AUG)]) {
      const [w] = find(page.lodgedBasWarnings, 'LODGED_ATTRIBUTION_DIFFERS');
      expect(ids(w)).toEqual([d]);
      expect(w?.message).not.toMatch(/Nothing to correct/);
      expect(w?.message).not.toMatch(/did not claim/);
      expect(w?.message).not.toMatch(/corrects/);
      expect(w?.message).toMatch(/no record of a claim/);
      expect(w?.message).toMatch(/as lodged/);
      expect(w?.message).toMatch(/debit error/);
    }
  }, 300_000);
});

describe('SS-PLAT-478: confirmed and legacy lodgements say only what the records support (r1–r3) [T-0457]', () => {
  it('r1: a confirmed BAS that left out a decrease whose note was held is a credit error, not a missing note', async () => {
    const x = await setup(35);
    const d = await decrease(x, '2026-08-20');
    await issue(x, d, '2026-08-25');
    const aug = await lodgeWithoutSnapshot(x, AUG, today);
    await confirm(x, aug.lodgementId, []);

    const page = await prepare(x, AUG);
    expect(page.reportedRaw['1A']).toBe('0.0000');
    expect(page.missingAdjustmentNotes).toEqual([]);
    expect(page.lodgementWarnings).toEqual([]);
    const [w] = find(page.lodgedBasWarnings, 'LODGED_ATTRIBUTION_DIFFERS');
    expect(ids(w)).toEqual([d]);
    expect(w?.message).toMatch(/attributable to this BAS/);
    expect(w?.message).toMatch(/credit error/);
    expect((await prepare(x, SEP)).carriedIn.map((m) => m.sourceId)).toEqual([d]);
  }, 300_000);

  it('r2: a confirmed BAS that claimed a decrease before its note was held reports it', async () => {
    const x = await setup(36);
    const d = await decrease(x, '2026-08-20');
    const aug = await lodgeWithoutSnapshot(x, AUG, '2026-09-21');
    await issue(x, d, '2026-09-25');
    await confirm(x, aug.lodgementId, [d]);

    const page = await prepare(x, AUG);
    expect(page.missingAdjustmentNotes).toEqual([]);
    expect(page.claimedBeforeNoteHeld.map((m) => m.sourceId)).toEqual([d]);
  }, 300_000);

  it('r3: a legacy BAS assumed to have claimed its own decrease warns on the next BAS until confirmed', async () => {
    const x = await setup(37);
    const d = await decrease(x, '2026-07-20');
    await issue(x, d, '2026-07-25');
    const jul = await lodgeWithoutSnapshot(x, JUL, today);

    const aug = await prepare(x, AUG);
    expect(aug.carriedIn).toEqual([]);
    const [w] = find(aug.lodgedBasWarnings, 'CARRY_ASSUMED_BY_UNCONFIRMED');
    expect(ids(w)).toEqual([d]);
    expect({ from: w?.from, to: w?.to }).toEqual(p(JUL));
    expect(w?.message).not.toMatch(/left out of an earlier BAS/);
    expect(w?.message).toMatch(/[Cc]onfirm/);

    await confirm(x, jul.lodgementId, [d]);
    expect(find((await prepare(x, AUG)).lodgedBasWarnings, 'CARRY_ASSUMED_BY_UNCONFIRMED')).toEqual(
      [],
    );
  }, 300_000);
});

describe('SS-PLAT-479: a replay does not wait for the BAS recording fence (security re-review L-A) [T-0457]', () => {
  /** Run `act` while another transaction holds the fence in SHARE mode (a posting in flight). */
  async function whileFenceHeld<T>(x: Ctx, act: () => Promise<T>): Promise<T | string> {
    let release = () => {};
    let held = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const ready = new Promise<void>((r) => (held = r));
    const holder = x.f.inTenant(async (trx) => {
      await holdBasRecordingFence(trx, x.f.companyId);
      held();
      await gate;
    });
    await ready;
    try {
      return await act().catch((e: unknown) => (e as Error).message);
    } finally {
      release();
      await holder;
    }
  }

  it('recording the same lodgement again, and confirming the same list again, finish at once', async () => {
    const x = await setup(38);
    const d = await decrease(x, '2026-08-20');
    const first = await lodge(x, AUG, '2026-09-21');
    const legacy = await lodgeWithoutSnapshot(x, JUL, '2026-08-21');
    await confirm(x, legacy.lodgementId, []);

    const replay = await whileFenceHeld(x, () =>
      x.f.inTenant(async (trx) => {
        await sql`SET LOCAL lock_timeout = '2s'`.execute(trx);
        return recordLodgedBas(trx, {
          companyId: x.f.companyId,
          from: AUG[0],
          to: AUG[1],
          lodgedOn: '2026-09-21',
          recordedBy: x.owner,
        });
      }),
    );
    expect(typeof replay).not.toBe('string');
    if (typeof replay === 'string') return;
    expect(replay.lodgement.replayed).toBe(true);
    expect(replay.lodgement.lodgementId).toBe(first.lodgement.lodgementId);
    expect(replay.snapshot?.decreases.map((m) => m.sourceId)).toEqual([d]);

    const again = await whileFenceHeld(x, () =>
      x.f.inTenant(async (trx) => {
        await sql`SET LOCAL lock_timeout = '2s'`.execute(trx);
        return confirmLodgedBasDecreases(trx, {
          companyId: x.f.companyId,
          lodgementId: legacy.lodgementId,
          claimed: [],
          confirmedBy: x.owner,
        });
      }),
    );
    expect(typeof again).not.toBe('string');
    if (typeof again !== 'string') expect(again.replayed).toBe(true);
  }, 300_000);
});
