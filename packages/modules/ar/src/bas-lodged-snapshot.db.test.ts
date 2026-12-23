/**
 * SS-PLAT-444..446 — what a lodged BAS reported is stored when its lodgement is recorded, and the
 * carry-forward of ADJUSTMENT_NOTES_NOT_HELD decreases (ADR-0140 R10) is decided from those
 * snapshots (T-0457, RQ-0254, ADR-0140 amendment A4, DL-1633..DL-1636; T-0427 accounting review M1).
 * Against a real PostgreSQL as lf_app.
 *
 * - SS-PLAT-444: `recordLodgedBas` stores an immutable snapshot (labels as reported, decreases
 *   claimed, left out and carried in). A decrease is carried only while no snapshot claims it, and
 *   the database refuses a second claim. A snapshotted lodged BAS keeps its carried decreases.
 * - SS-PLAT-445: a late, backdated lodgement record is accepted with warnings. When it changes the
 *   BAS the law attributes a decrease to, both periods warn (ATO correcting-GST-errors route) and
 *   the decrease is not lost: no snapshot claimed it, so the next BAS carries it.
 * - SS-PLAT-446: an earlier period with decreases but no lodgement record warns; a lodgement
 *   recorded without a snapshot asks the preparer to confirm its decreases, and the confirmation
 *   decides the carry (a decrease claimed in its own BAS is never carried again).
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { BAS_LABELS, recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote } from './adjustment-notes.ts';
import {
  confirmLodgedBasDecreases,
  LodgedBasError,
  lodgedBasSnapshot,
  recordLodgedBas,
} from './bas-lodged-snapshot.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

interface Ctx {
  f: LedgerFixture;
  acme: string;
  owner: string;
  seq: number;
}

const JUL: [string, string] = ['2026-07-01', '2026-07-31'];
const AUG: [string, string] = ['2026-08-01', '2026-08-31'];
const SEP: [string, string] = ['2026-09-01', '2026-09-30'];
const OCT: [string, string] = ['2026-10-01', '2026-10-31'];
const NOV: [string, string] = ['2026-11-01', '2026-11-30'];

let a: Ctx; // SS-PLAT-444
let b: Ctx; // SS-PLAT-445
let c: Ctx; // SS-PLAT-446
let today = '';

async function setup(tenantId: string, tdb?: LedgerFixture['tdb']): Promise<Ctx> {
  const f = await createLedgerFixture(tenantId, tdb ? { tdb } : {});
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
  return { f, acme, owner, seq: 0 };
}

/** A GP-057b decrease: GST on 9,249.90 is 924.99, so the change is GST −75.01 (net −750.10). */
async function decrease(x: Ctx, variationDate: string): Promise<string> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `SNAP-${String(n)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `snap-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `snap-${String(n)}-r`,
    }),
  );
  const v = await x.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      variationDate,
      variedNet: '9249.90',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `snap-vary-${String(n)}`,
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

const prepare = (x: Ctx, [from, to]: [string, string]) =>
  x.f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: x.f.companyId, from, to }));

const lodge = (x: Ctx, [from, to]: [string, string], lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordLodgedBas(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

/** A lodgement recorded through the tax module alone: no snapshot (as before T-0457). */
const lodgeWithoutSnapshot = (x: Ctx, [from, to]: [string, string], lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordBasLodgement(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

const codes = (ws: readonly { code: string }[]) => ws.map((w) => w.code).sort();

beforeAll(async () => {
  a = await setup('01900000-0000-7000-8000-000000045701');
  b = await setup('01900000-0000-7000-8000-000000045702', a.f.tdb);
  c = await setup('01900000-0000-7000-8000-000000045703', a.f.tdb);
  today =
    (await a.f.inTenant(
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
  for (const x of [c, b, a] as (Ctx | undefined)[]) await x?.f.close();
});

describe('SS-PLAT-444: a lodged BAS stores what it reported; a decrease is carried only while no snapshot claims it [T-0457]', () => {
  let dA = '';

  it('AC-3 recording August stores the reported labels and the decrease it left out', async () => {
    dA = await decrease(a, '2026-08-20');
    const r = await lodge(a, AUG, '2026-09-21');
    expect(r.lodgement).toMatchObject({ from: AUG[0], to: AUG[1], lodgedOn: '2026-09-21' });
    expect(r.snapshot).toMatchObject({
      lodgementId: r.lodgement.lodgementId,
      origin: 'at_lodgement',
      labels: Object.fromEntries(BAS_LABELS.map((l) => [l, '0.0000'])),
      recordedBy: a.owner,
    });
    expect(r.snapshot?.decreases).toEqual([
      expect.objectContaining({
        sourceType: 'single_supply_variation',
        sourceId: dA,
        treatment: 'excluded',
        decreaseNet: '750.1000',
        decreaseTax: '75.0100',
      }),
    ]);
    expect(r.warnings).toEqual([]);
    const again = await lodge(a, AUG, '2026-09-21');
    expect(again.lodgement.replayed).toBe(true);
    expect(again.snapshot?.snapshotId).toBe(r.snapshot?.snapshotId);
  });

  it('AC-3 once the note is held, September carries it and its snapshot claims it; October does not carry it again', async () => {
    await issue(a, dA, '2026-09-25');
    expect((await prepare(a, SEP)).carriedIn.map((m) => m.sourceId)).toEqual([dA]);
    const sep = await lodge(a, SEP, today);
    expect(sep.snapshot?.labels).toMatchObject({ G1: '-825.1100', '1A': '-75.0100' });
    expect(sep.snapshot?.decreases).toEqual([
      expect.objectContaining({ sourceId: dA, treatment: 'carried_in' }),
    ]);
    expect((await prepare(a, OCT)).carriedIn).toEqual([]);
    const again = await prepare(a, SEP);
    expect(again.carriedIn.map((m) => m.sourceId)).toEqual([dA]);
    expect(again.snapshot?.snapshotId).toBe(sep.snapshot?.snapshotId);
  });

  it('AC-3 the database refuses a second claim of a decrease and any change to a snapshot', async () => {
    const snap = await a.f.inTenant(async (trx) => {
      const sep = await prepare(a, SEP);
      return lodgedBasSnapshot(trx, {
        companyId: a.f.companyId,
        lodgementId: sep.lodgement?.lodgementId ?? '',
      });
    });
    const claim = snap?.decreases[0];
    expect(claim?.treatment).toBe('carried_in');
    // A second claim in another lodgement's snapshot (migration 0117: a stored snapshot takes no
    // further rows, so the claim goes into a new one, declared with one decrease).
    const second = await refusal(
      a.f.inTenant(async (trx) => {
        const nov = await recordBasLodgement(trx, {
          companyId: a.f.companyId,
          from: '2026-11-01',
          to: '2026-11-30',
          lodgedOn: '2026-12-01',
        });
        await sql`
          WITH s AS (
            INSERT INTO app.bas_lodgement_snapshot (company_id, lodgement_id, origin, decrease_count)
            VALUES (${a.f.companyId}::uuid, ${nov.lodgementId}::uuid, 'preparer_confirmed', 1)
            RETURNING id)
          INSERT INTO app.bas_lodgement_snapshot_decrease
            (company_id, snapshot_id, treatment, source_type, source_id, entry_id, decrease_net, decrease_tax)
          SELECT x.company_id, s.id, 'claimed_in_period', x.source_type, x.source_id, x.entry_id,
                 x.decrease_net, x.decrease_tax
            FROM app.bas_lodgement_snapshot_decrease x, s WHERE x.source_id = ${dA}::uuid`.execute(
          trx,
        );
      }),
    );
    expect(second.message).toMatch(/duplicate key|unique/i);
    for (const stmt of [
      sql`UPDATE app.bas_lodgement_snapshot SET origin = 'preparer_confirmed'`,
      sql`DELETE FROM app.bas_lodgement_snapshot_label`,
      sql`UPDATE app.bas_lodgement_snapshot_decrease SET treatment = 'excluded'`,
      sql`DELETE FROM app.bas_lodgement_snapshot_decrease`,
    ]) {
      const r = await refusal(a.f.inTenant((trx) => stmt.execute(trx)));
      expect(r.code).not.toBe('accepted');
    }
  });
});

describe('SS-PLAT-445: a late, backdated lodgement record warns and never loses a decrease [T-0457]', () => {
  let dB = '';

  it('AC-1 October is lodged first; August has a decrease and no lodgement record', async () => {
    dB = await decrease(b, '2026-08-20');
    await issue(b, dB, '2026-09-25');
    const oct = await lodge(b, OCT, today);
    expect(oct.snapshot?.decreases).toEqual([]);
    expect(codes(oct.warnings)).toEqual(['EARLIER_PERIOD_NOT_LODGED']);
    expect(oct.warnings[0]?.decreases.map((m) => m.sourceId)).toEqual([dB]);
    expect(oct.warnings[0]?.message).toContain('2026-08-20');
  });

  it('AC-1 recording August late and backdated is accepted with warnings naming October', async () => {
    const aug = await lodge(b, AUG, '2026-09-21');
    expect(aug.lodgement.replayed).toBe(false);
    expect(aug.snapshot?.decreases).toEqual([
      expect.objectContaining({ sourceId: dB, treatment: 'excluded' }),
    ]);
    expect(codes(aug.warnings)).toEqual(['LODGED_ATTRIBUTION_DIFFERS', 'LODGEMENT_RECORDED_LATE']);
    const late = aug.warnings.find((w) => w.code === 'LODGEMENT_RECORDED_LATE');
    expect(late).toMatchObject({ from: OCT[0], to: OCT[1] });
    const differs = aug.warnings.find((w) => w.code === 'LODGED_ATTRIBUTION_DIFFERS');
    expect(differs).toMatchObject({ from: OCT[0], to: OCT[1], decreaseTax: '75.0100' });
    expect(differs?.decreases.map((m) => m.sourceId)).toEqual([dB]);
    expect(differs?.message).toContain('correcting GST errors');
  });

  it('AC-1/AC-2 October keeps what it lodged and warns; the decrease is not lost: November carries it', async () => {
    const oct = await prepare(b, OCT);
    expect(oct.carriedIn).toEqual([]);
    expect(oct.labels).toMatchObject({ G18: '0.0000', '1B': '0.0000' });
    const w = oct.lodgedBasWarnings.find((x) => x.code === 'LODGED_ATTRIBUTION_DIFFERS');
    expect(w).toMatchObject({ from: AUG[0], to: AUG[1], decreaseTax: '75.0100' });
    expect(w?.message).toContain('was not claimed');
    // Recomputed from lodgement days, October "took" it and nothing would claim it (GST overpaid).
    const nov = await prepare(b, NOV);
    expect(nov.carriedIn.map((m) => [m.sourceId, m.sourceFrom])).toEqual([[dB, AUG[0]]]);
    expect(nov.labels).toMatchObject({ G18: '825.1100', '1B': '75.0100' });
    // August's own preparation names October too.
    const aug = await prepare(b, AUG);
    expect(codes(aug.lodgedBasWarnings)).toEqual([
      'LODGED_ATTRIBUTION_DIFFERS',
      'LODGEMENT_RECORDED_LATE',
    ]);
  });
});

describe('SS-PLAT-446: missing lodgement records warn; lodgements without a snapshot are confirmed by the preparer [T-0457]', () => {
  let claimed = '';
  let leftOut = '';
  let lodgementId = '';

  it('AC-5 July was lodged before snapshots: its preparation asks to confirm both decreases', async () => {
    claimed = await decrease(c, '2026-07-20');
    leftOut = await decrease(c, '2026-07-22');
    const l = await lodgeWithoutSnapshot(c, JUL, '2026-08-21');
    lodgementId = l.lodgementId;
    const jul = await prepare(c, JUL);
    expect(jul.snapshot).toBeNull();
    expect(jul.confirmationCandidates.map((m) => m.sourceId).sort()).toEqual(
      [claimed, leftOut].sort(),
    );
    const w = jul.lodgedBasWarnings.find((x) => x.code === 'LODGEMENT_NEEDS_CONFIRMATION');
    expect(w?.decreases.map((m) => m.sourceId).sort()).toEqual([claimed, leftOut].sort());
  });

  it('AC-5 the preparer confirms one was claimed in July; the other is carried once its note is held', async () => {
    const unknown = await refusal(
      c.f.inTenant((trx) =>
        confirmLodgedBasDecreases(trx, {
          companyId: c.f.companyId,
          lodgementId,
          claimed: [{ sourceType: 'single_supply_variation', sourceId: lodgementId }],
          confirmedBy: c.owner,
        }),
      ),
    );
    expect(unknown.code).toBe('NOT_A_CANDIDATE');
    const snap = await c.f.inTenant((trx) =>
      confirmLodgedBasDecreases(trx, {
        companyId: c.f.companyId,
        lodgementId,
        claimed: [{ sourceType: 'single_supply_variation', sourceId: claimed }],
        confirmedBy: c.owner,
      }),
    );
    expect(snap.origin).toBe('preparer_confirmed');
    expect(snap.labels).toBeNull();
    expect(snap.decreases.map((m) => [m.sourceId, m.treatment]).sort()).toEqual(
      [
        [claimed, 'claimed_in_period'],
        [leftOut, 'excluded'],
      ].sort(),
    );
    const again = await refusal(
      c.f.inTenant((trx) =>
        confirmLodgedBasDecreases(trx, {
          companyId: c.f.companyId,
          lodgementId,
          claimed: [],
          confirmedBy: c.owner,
        }),
      ),
    );
    expect(again.code).toBe('ALREADY_CONFIRMED');
    expect(again).toBeInstanceOf(LodgedBasError);

    await issue(c, claimed, '2026-08-25');
    await issue(c, leftOut, '2026-08-25');
    const aug = await prepare(c, AUG);
    // Recomputed from lodgement days, both would be carried: `claimed` twice (GST underpaid).
    expect(aug.carriedIn.map((m) => m.sourceId)).toEqual([leftOut]);
    const jul = await prepare(c, JUL);
    expect(codes(jul.lodgedBasWarnings)).toEqual(['LODGED_ATTRIBUTION_DIFFERS']);
    expect(jul.lodgedBasWarnings[0]?.decreases.map((m) => m.sourceId)).toEqual([claimed]);
    expect(jul.lodgedBasWarnings[0]?.message).toContain('before the adjustment note was held');
  });

  it('AC-4 a later preparation warns about an earlier period with a decrease and no lodgement record', async () => {
    const dS = await decrease(c, '2026-09-20');
    await lodge(c, OCT, today);
    const nov = await prepare(c, NOV);
    const w = nov.lodgedBasWarnings.find((x) => x.code === 'EARLIER_PERIOD_NOT_LODGED');
    expect(w?.decreases.map((m) => m.sourceId)).toEqual([dS]);
    expect(w?.message).toContain('record the lodgement');
  });
});
