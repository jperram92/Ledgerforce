/**
 * SS-PLAT-468..473 — the T-0457 review fixes (accounting review 1: C1, C2, M5, M6, M7; security
 * review 1: M1, L1, L3). ADR-0140 amendment A5, DL-1663..DL-1668, migration 0117. Against a real
 * PostgreSQL as lf_app.
 *
 * - SS-PLAT-468 (C1): a decrease carried into a BAS past a period with no lodgement record warns
 *   on that BAS before it is lodged, naming the periods where it may already have been claimed.
 * - SS-PLAT-469 (C2): a decrease in an earlier period with no lodgement record warns on the BAS
 *   being prepared, with no later lodgement needed; a company that starts mid-year gets one
 *   warning naming only the periods that have such a decrease.
 * - SS-PLAT-470 (M6): a decrease withheld only because a lodgement recorded without a snapshot is
 *   assumed to have claimed it warns on the BAS being prepared.
 * - SS-PLAT-471 (M5, M7): a later BAS that corrects a missed claim is described as correcting a
 *   credit error, not as a possible debit error; a note recorded after a lodgement record (even
 *   on the lodgement day) does not put the decrease back into that lodged BAS.
 * - SS-PLAT-472 (security M1, L3): a decrease committed on another connection while a lodgement
 *   is being recorded cannot make the stored snapshot inconsistent; the preparation runs once.
 * - SS-PLAT-473 (security L1): the database ties a snapshot and its rows to the company of the
 *   lodgement and the decrease, and refuses rows added to a snapshot once it is stored.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
import { sql, type KyselyPlugin, type QueryId } from 'kysely';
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

type Period = [string, string];
const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const DEC: Period = ['2026-12-01', '2026-12-31'];
const p = ([from, to]: Period) => ({ from, to });

let base: LedgerFixture['tdb'] | undefined;
const all: Ctx[] = [];
let today = '';

async function setup(n: number): Promise<Ctx> {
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
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  const x = { f, acme, owner, seq: 0 };
  all.push(x);
  return x;
}

/** A GP-057b decrease: GST on 9,249.90 is 924.99, so the change is GST −75.01 (net −750.10). */
async function decrease(x: Ctx, variationDate: string, variedNet = '9249.90'): Promise<string> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `REV-${String(n)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `rev-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `rev-${String(n)}-r`,
    }),
  );
  const v = await x.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      variationDate,
      variedNet,
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `rev-vary-${String(n)}`,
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

/** A lodgement recorded through the tax module alone: no snapshot (as before T-0457). */
const lodgeWithoutSnapshot = (x: Ctx, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordBasLodgement(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

const refusal = (q: Promise<unknown>) =>
  q.then(
    () => 'accepted',
    (e: unknown) => (e as Error).message,
  );

const find = (ws: readonly LodgedBasWarning[], code: string) => ws.filter((w) => w.code === code);
const ids = (w: LodgedBasWarning | undefined) => (w?.decreases ?? []).map((m) => m.sourceId);

beforeAll(async () => {
  const x = await setup(11);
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

describe('SS-PLAT-468: a decrease carried past a period with no lodgement record warns before the BAS is lodged (C1) [T-0457]', () => {
  it('September carries a July decrease while August is unrecorded: the warning names August', async () => {
    const x = all[0] as Ctx;
    const d = await decrease(x, '2026-07-20');
    await lodge(x, JUL, '2026-08-21');
    await issue(x, d, '2026-08-25');

    const sep = await prepare(x, SEP);
    expect(sep.carriedIn.map((m) => m.sourceId)).toEqual([d]);
    const [w, ...more] = find(sep.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD');
    expect(more).toEqual([]);
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([p(AUG)]);
    expect(w?.message).toContain('2026-08-01..2026-08-31');
    expect(w?.message).toMatch(/may already have been claimed/);

    const nov = await prepare(x, NOV);
    const [wn] = find(nov.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD');
    expect(wn?.periods).toEqual([p(AUG), p(SEP), p(OCT)]);
    expect(ids(wn)).toEqual([d]);
  });

  it('recording September returns the warning; once August is recorded it is gone', async () => {
    const x = all[0] as Ctx;
    const preview = await prepare(x, SEP);
    expect(find(preview.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD')).toHaveLength(1);
    await lodge(x, AUG, '2026-09-21');
    const sep = await prepare(x, SEP);
    expect(sep.carriedIn).toHaveLength(1);
    expect(find(sep.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD')).toEqual([]);
  });
});

describe('SS-PLAT-469: an earlier period with no lodgement record warns on the BAS being prepared (C2) [T-0457]', () => {
  let x: Ctx;
  let d = '';
  beforeAll(async () => {
    x = await setup(12);
  }, 300_000);

  it('September warns for an August decrease while nothing is recorded', async () => {
    d = await decrease(x, '2026-08-20');
    await issue(x, d, '2026-09-25');
    const sep = await prepare(x, SEP);
    expect(sep.carriedIn).toEqual([]);
    const [w, ...more] = find(sep.lodgedBasWarnings, 'EARLIER_PERIOD_NOT_LODGED');
    expect(more).toEqual([]);
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([p(AUG)]);
    expect(w?.message).toContain('2026-08-01..2026-08-31');
    expect(w?.message).toMatch(/record the lodgement/);
  });

  it('it still warns when July is recorded and August is not', async () => {
    await lodge(x, JUL, '2026-08-21');
    const sep = await prepare(x, SEP);
    const [w] = find(sep.lodgedBasWarnings, 'EARLIER_PERIOD_NOT_LODGED');
    expect(ids(w)).toEqual([d]);
    expect(w?.periods).toEqual([p(AUG)]);
  });

  it('a company that starts mid-year: one warning naming only the periods with a decrease over $75', async () => {
    const y = await setup(13);
    const d1 = await decrease(y, '2026-10-05');
    const d2 = await decrease(y, '2026-10-20');
    await decrease(y, '2026-09-10', '9250.00'); // GST exactly $75.00: no note needed
    const dec = await prepare(y, DEC);
    const ws = find(dec.lodgedBasWarnings, 'EARLIER_PERIOD_NOT_LODGED');
    expect(ws).toHaveLength(1);
    expect(ws[0]?.periods).toEqual([p(OCT)]);
    expect(ids(ws[0]).sort()).toEqual([d1, d2].sort());
    for (const other of ['2026-07-01', '2026-08-01', '2026-09-01', '2026-11-01']) {
      expect(ws[0]?.message).not.toContain(other);
    }
    expect(find(dec.lodgedBasWarnings, 'CARRIED_PAST_UNRECORDED_PERIOD')).toEqual([]);
  }, 300_000);
});

describe('SS-PLAT-470: a decrease withheld because an unconfirmed lodgement is assumed to have claimed it warns (M6) [T-0457]', () => {
  it('July and August recorded without snapshots: September names August; confirming August carries it', async () => {
    const x = await setup(14);
    const d = await decrease(x, '2026-07-20');
    await lodgeWithoutSnapshot(x, JUL, '2026-08-21');
    await issue(x, d, '2026-08-25');
    const aug = await lodgeWithoutSnapshot(x, AUG, today);

    const sep = await prepare(x, SEP);
    expect(sep.carriedIn).toEqual([]);
    const [w, ...more] = find(sep.lodgedBasWarnings, 'CARRY_ASSUMED_BY_UNCONFIRMED');
    expect(more).toEqual([]);
    expect(ids(w)).toEqual([d]);
    expect({ from: w?.from, to: w?.to }).toEqual(p(AUG));
    expect(w?.message).toMatch(/[Cc]onfirm/);

    await x.f.inTenant((trx) =>
      confirmLodgedBasDecreases(trx, {
        companyId: x.f.companyId,
        lodgementId: aug.lodgementId,
        claimed: [],
        confirmedBy: x.owner,
      }),
    );
    const after = await prepare(x, SEP);
    expect(after.carriedIn.map((m) => m.sourceId)).toEqual([d]);
    expect(find(after.lodgedBasWarnings, 'CARRY_ASSUMED_BY_UNCONFIRMED')).toEqual([]);
  }, 300_000);
});

describe('SS-PLAT-471: corrections and same-day notes (M5, M7) [T-0457]', () => {
  it('M7: a note recorded after August was recorded as lodged today leaves August as lodged; September carries it', async () => {
    const x = await setup(15);
    const d = await decrease(x, '2026-08-20');
    const r = await lodge(x, AUG, today);
    expect(r.snapshot?.decreases.map((m) => m.treatment)).toEqual(['excluded']);
    await issue(x, d, today);

    const aug = await prepare(x, AUG);
    expect(aug.reportedRaw['1A']).toBe('0.0000');
    expect(aug.reportedRaw['G1']).toBe('0.0000');
    expect(aug.missingAdjustmentNotes.map((m) => m.sourceId)).toEqual([d]);
    expect(find(aug.lodgedBasWarnings, 'LODGED_ATTRIBUTION_DIFFERS')).toEqual([]);
    expect((await prepare(x, SEP)).carriedIn.map((m) => m.sourceId)).toEqual([d]);
  }, 300_000);

  it('M5: November corrects October’s missed claim and says so, without calling it a debit error', async () => {
    const x = await setup(16);
    const d = await decrease(x, '2026-08-20');
    await issue(x, d, '2026-09-25');
    await lodge(x, SEP, '2026-10-21');
    await lodge(x, OCT, today);
    await lodge(x, AUG, '2026-09-21');
    expect((await prepare(x, NOV)).carriedIn.map((m) => m.sourceId)).toEqual([d]);
    const nov = await lodge(x, NOV, today);
    const [w] = find(nov.warnings, 'LODGED_ATTRIBUTION_DIFFERS');
    expect(ids(w)).toEqual([d]);
    expect(w?.message).toMatch(/corrects a credit error of the BAS for 2026-10-01\.\.2026-10-31/);
    expect(w?.message).toMatch(/no further action except records/i);
    expect(w?.message).not.toMatch(/debit error/);

    const oct = await prepare(x, OCT);
    const [wo] = find(oct.lodgedBasWarnings, 'LODGED_ATTRIBUTION_DIFFERS');
    expect(ids(wo)).toEqual([d]);
    expect(wo?.message).toMatch(/credit error/);
    expect(wo?.message).toContain('2026-11-01..2026-11-30');
    expect(wo?.message).not.toMatch(/debit error/);
  }, 300_000);
});

/** Pause after the first query whose text matches; run `act` then, without waiting for it. */
function raceAfter(match: (s: string) => boolean, act: () => Promise<unknown>) {
  const marked = new WeakSet<QueryId>();
  let fired: Promise<unknown> | null = null;
  let count = 0;
  let unbilled = 0;
  const plugin: KyselyPlugin = {
    transformQuery: (args) => {
      count++;
      const s = JSON.stringify(args.node);
      if (s.includes('GST_ATTRIBUTED_UNBILLED')) unbilled++;
      if (fired === null && match(s)) marked.add(args.queryId);
      return args.node;
    },
    transformResult: async (args) => {
      if (fired === null && marked.has(args.queryId)) {
        fired = act().catch((e: unknown) => e);
        // Long enough for the other connection to commit when nothing holds it back.
        await new Promise((r) => setTimeout(r, 1500));
      }
      return args.result;
    },
  };
  return {
    plugin,
    get fired() {
      return fired;
    },
    get queries() {
      return count;
    },
    get preparations() {
      return unbilled;
    },
  };
}

describe('SS-PLAT-472: a decrease committed while a lodgement is recorded cannot make its snapshot inconsistent (security M1, L3) [T-0457]', () => {
  const cases: [string, (s: string) => boolean][] = [
    [
      'between the missing-note query and the next one',
      (s) =>
        s.includes('app.adjustment_note') &&
        s.includes('entry_date BETWEEN') &&
        !s.includes('lodged AS'),
    ],
    [
      'after the snapshot is read, before the labels',
      (s) =>
        // T-0464: the record is read from app.bas_lodgement_record (snapshot and statements).
        s.includes('app.bas_lodgement_record') &&
        s.includes('recorded_by') &&
        !s.includes('INSERT'),
    ],
  ];
  let n = 17;
  for (const [name, match] of cases) {
    it(`two connections: ${name}`, async () => {
      const x = await setup(n++);
      const race = raceAfter(match, () => decrease(x, '2026-08-20'));
      const r = await x.f.inTenant((trx) =>
        recordLodgedBas(trx.withPlugin(race.plugin), {
          companyId: x.f.companyId,
          from: AUG[0],
          to: AUG[1],
          lodgedOn: '2026-09-21',
          recordedBy: x.owner,
        }),
      );
      expect(race.fired).not.toBeNull();
      const raced = await race.fired;
      expect(typeof raced).toBe('string');
      // One consistent state: the decrease is either absent or left out, and never in the labels.
      expect(r.snapshot?.labels?.['1A']).toBe('0.0000');
      expect(r.snapshot?.labels?.['G1']).toBe('0.0000');
      expect(r.snapshot?.decreases.filter((m) => m.treatment !== 'excluded')).toEqual([]);
      // L3: the preparation runs once while recording.
      expect(race.preparations).toBe(1);
    }, 300_000);
  }
});

describe('SS-PLAT-473: the database ties snapshots to the company and refuses rows added later (security L1) [T-0457]', () => {
  let x: Ctx;
  let snap: { id: string; source_id: string; entry_id: string };
  let legacy = '';
  beforeAll(async () => {
    x = await setup(19);
    await decrease(x, '2026-08-20');
    await lodge(x, AUG, '2026-09-21');
    legacy = (await lodgeWithoutSnapshot(x, NOV, '2026-12-01')).lodgementId;
    snap = (
      await x.f.inTenant((trx) =>
        sql<{ id: string; source_id: string; entry_id: string }>`
          SELECT s.id::text, d.source_id::text, d.entry_id::text
            FROM app.bas_lodgement_snapshot s
            JOIN app.bas_lodgement_snapshot_decrease d ON d.snapshot_id = s.id`.execute(trx),
      )
    ).rows[0] ?? { id: '', source_id: '', entry_id: '' };
  }, 300_000);
  const run = (q: ReturnType<typeof sql>) => refusal(x.f.inTenant((trx) => q.execute(trx)));

  it("another company's snapshot of this company's lodgement is refused", async () => {
    expect(
      await run(sql`
        INSERT INTO app.bas_lodgement_snapshot (company_id, lodgement_id, origin)
        VALUES (${x.f.otherCompanyId}::uuid, ${legacy}::uuid, 'preparer_confirmed')`),
    ).toMatch(/foreign key/i);
  });

  it('a decrease claimed under another company is refused', async () => {
    expect(
      await run(sql`
        WITH s AS (
          INSERT INTO app.bas_lodgement_snapshot (company_id, lodgement_id, origin, decrease_count)
          SELECT ${x.f.otherCompanyId}::uuid, id, 'preparer_confirmed', 1
            FROM app.bas_lodgement WHERE id = ${legacy}::uuid
          RETURNING id)
        INSERT INTO app.bas_lodgement_snapshot_decrease
          (company_id, snapshot_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
        SELECT ${x.f.otherCompanyId}::uuid, s.id, 'carried_in', 'single_supply_variation',
               ${snap.source_id}::uuid, ${snap.entry_id}::uuid, 750.10, 75.01 FROM s`),
    ).not.toBe('accepted');
    expect(
      await run(sql`
        INSERT INTO app.bas_lodgement_snapshot_decrease
          (company_id, snapshot_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
        VALUES (${x.f.otherCompanyId}::uuid, ${snap.id}::uuid, 'carried_in', 'single_supply_variation',
                ${snap.source_id}::uuid, ${snap.entry_id}::uuid, 750.10, 75.01)`),
    ).not.toBe('accepted');
  });

  it('a label or a decrease added to a stored snapshot is refused', async () => {
    expect(
      await run(sql`
        INSERT INTO app.bas_lodgement_snapshot_label (snapshot_id, label, amount)
        VALUES (${snap.id}::uuid, 'ZZ', 999)`),
    ).toMatch(/already stored|complete/i);
    expect(
      await run(sql`
        INSERT INTO app.bas_lodgement_snapshot_decrease
          (company_id, snapshot_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
        VALUES (${x.f.companyId}::uuid, ${snap.id}::uuid, 'claimed_in_period', 'single_supply_variation',
                gen_random_uuid(), ${snap.entry_id}::uuid, 1, 1)`),
    ).not.toBe('accepted');
  });

  it('a decrease naming a source or an entry that is not that decrease is refused', async () => {
    const insert = (sourceId: string, entryId: string) =>
      run(sql`
        WITH s AS (
          INSERT INTO app.bas_lodgement_snapshot (company_id, lodgement_id, origin, decrease_count)
          VALUES (${x.f.companyId}::uuid, ${legacy}::uuid, 'preparer_confirmed', 1)
          RETURNING id)
        INSERT INTO app.bas_lodgement_snapshot_decrease
          (company_id, snapshot_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
        SELECT ${x.f.companyId}::uuid, s.id, 'excluded', 'single_supply_variation',
               ${sourceId}::uuid, ${entryId}::uuid, 750.10, 75.01 FROM s`);
    expect(await insert('0190a000-0000-7000-8000-000000000001', snap.entry_id)).toMatch(
      /not a decrease/i,
    );
    expect(await insert(snap.source_id, '0190a000-0000-7000-8000-000000000002')).not.toBe(
      'accepted',
    );
  });

  it('a snapshot stored with fewer rows than it declares is refused at commit', async () => {
    expect(
      await run(sql`
        INSERT INTO app.bas_lodgement_snapshot (company_id, lodgement_id, origin, decrease_count)
        VALUES (${x.f.companyId}::uuid, ${legacy}::uuid, 'preparer_confirmed', 1)`),
    ).toMatch(/declares/i);
    const ok = await x.f.inTenant((trx) =>
      confirmLodgedBasDecreases(trx, {
        companyId: x.f.companyId,
        lodgementId: legacy,
        claimed: [],
        confirmedBy: x.owner,
      }),
    );
    expect(ok.origin).toBe('preparer_confirmed');
  });
});
