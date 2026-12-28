/**
 * SS-PLAT-437..439 — single-supply BAS preparation applies ADR-0140 R6 to the labels (T-0427,
 * RQ-0253, DL-1616, DL-1617). Against a real PostgreSQL as lf_app.
 *
 * A decrease with GST over $75 whose adjustment note is not held for a period (R8: recorded by the
 * lodgement day for a lodged period, issued by the as-at date otherwise) is excluded from that
 * period's labels and carried into the first BAS lodged while the note is held (a BAS not yet
 * lodged previews it while no lodged BAS has taken it). A note issued after the period end but
 * before its lodgement keeps the decrease in its own period. $75.00 is never moved. A lodged
 * period answers the same when prepared again. The GST control account is reconciled to 1A with
 * the moved decreases listed.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  BAS_LABELS,
  PRESENTED_BAS_LABELS,
  recordBasLodgement,
  setTaxSettings,
} from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote } from './adjustment-notes.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let acme = '';
let owner = '';
let seq = 0;
let today = '';
let a7501 = ''; // GP-057b 2026-10-20, GST −75.01 (net −750.10), no note at October's lodgement
let c7500 = ''; // GP-057b 2026-10-20, GST −75.00 (net −750.00): within s 29-80, never moved
let b7501 = ''; // GP-057b 2026-09-20, GST −75.01: note issued after 30 Sep, before Sep's lodgement

const full = <L extends string>(labels: readonly L[], want: Partial<Record<L, string>>) =>
  Object.fromEntries(labels.map((l) => [l, want[l] ?? '0.0000']));

async function decrease(variationDate: string, variedNet: string): Promise<string> {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `R6-${String(n)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: `r6-contract-${String(n)}`,
    }),
  );
  await f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: `r6-${String(n)}-r`,
    }),
  );
  const v = await f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      variationDate,
      variedNet,
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `r6-vary-${String(n)}`,
      createdBy: owner,
    }),
  );
  return v.variationId;
}

const issue = (sourceId: string, issueDate: string) =>
  f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: f.companyId,
      sourceType: 'single_supply_variation',
      sourceId,
      issueDate,
      issuedBy: owner,
    }),
  );

const prepare = (from: string, to: string, asAt?: string) =>
  f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, { companyId: f.companyId, from, to, ...(asAt ? { asAt } : {}) }),
  );

const lodge = (from: string, to: string, lodgedOn: string) =>
  f.inTenant((trx) =>
    recordBasLodgement(trx, { companyId: f.companyId, from, to, lodgedOn, recordedBy: owner }),
  );

const OCT: [string, string] = ['2026-10-01', '2026-10-31'];
const NOV: [string, string] = ['2026-11-01', '2026-11-30'];
const DEC: [string, string] = ['2026-12-01', '2026-12-31'];
const SEP: [string, string] = ['2026-09-01', '2026-09-30'];

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000042701');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  owner = await f.addUser('owner');
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
    today =
      (
        await sql<{ d: string }>`
          SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS d`.execute(
          trx,
        )
      ).rows[0]?.d ?? '';
  });
  // GP-060 measure: GST on 9,249.90 is 924.99, so the change is −75.01; on 9,250.00 it is −75.00.
  a7501 = await decrease('2026-10-20', '9249.90');
  c7500 = await decrease('2026-10-20', '9250.00');
  b7501 = await decrease('2026-09-20', '9249.90');
}, 300_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-437: an unheld decrease over $75 leaves its BAS and goes to the first BAS lodged while the note is held [T-0427]', () => {
  it('AC-1/AC-3 October before lodgement: $75.01 without a note is excluded, $75.00 stays', async () => {
    const oct = await prepare(...OCT);
    // The ledger is unchanged: both decreases are in the code-driven query.
    expect(oct.raw).toEqual(full(BAS_LABELS, { G1: '-1650.1100', '1A': '-150.0100' }));
    // R6: only the $75.00 decrease is reported.
    expect(oct.reportedRaw).toEqual(full(BAS_LABELS, { G1: '-825.0000', '1A': '-75.0000' }));
    expect(oct.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '825.0000', '1B': '75.0000' }));
    expect(oct.missingAdjustmentNotes.map((m) => [m.sourceId, m.decreaseTax])).toEqual([
      [a7501, '75.0100'],
    ]);
    expect(oct.excludedLabels).toEqual(full(BAS_LABELS, { G1: '-825.1100', '1A': '-75.0100' }));
    expect(oct.carriedIn).toEqual([]);
    expect(oct.missingAdjustmentNotes.map((m) => m.sourceId)).not.toContain(c7500);
    expect(oct.lodgementWarnings[0]?.message).toContain('the prepared figures leave it out');
    // November cannot take it yet: October's BAS is not lodged.
    expect((await prepare(...NOV)).carriedIn).toEqual([]);
  });

  it('AC-1 October lodged without the note; a note recorded later (dated back) carries it to November', async () => {
    await lodge(...OCT, '2026-11-21');
    await issue(a7501, '2026-10-25');

    const nov = await prepare(...NOV);
    expect(nov.lodgement).toBeNull();
    expect(nov.raw).toEqual(full(BAS_LABELS, {}));
    expect(nov.carriedIn).toEqual([
      expect.objectContaining({
        sourceType: 'single_supply_variation',
        sourceId: a7501,
        entryDate: '2026-10-20',
        decreaseNet: '750.1000',
        decreaseTax: '75.0100',
        sourceFrom: '2026-10-01',
        sourceTo: '2026-10-31',
        sourceLodgedOn: '2026-11-21',
      }),
    ]);
    expect(nov.carriedInTotal).toEqual({
      decreaseNet: '750.1000',
      decreaseTax: '75.0100',
      decreaseGross: '825.1100',
    });
    expect(nov.reportedRaw).toEqual(full(BAS_LABELS, { G1: '-825.1100', '1A': '-75.0100' }));
    expect(nov.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '825.1100', '1B': '75.0100' }));
  });

  it('AC-1 once November is lodged with the note held, it keeps the decrease and December does not', async () => {
    // A December preview before November is lodged also shows it: the first BAS lodged keeps it.
    expect((await prepare(...DEC)).carriedIn.map((m) => m.sourceId)).toEqual([a7501]);
    await lodge(...NOV, today);
    const nov = await prepare(...NOV);
    expect(nov.lodgement).toMatchObject({ lodgedOn: today });
    expect(nov.carriedIn.map((m) => m.sourceId)).toEqual([a7501]);
    expect(nov.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '825.1100', '1B': '75.0100' }));
    const dec = await prepare(...DEC);
    expect(dec.carriedIn).toEqual([]);
    expect(dec.labels).toEqual(full(PRESENTED_BAS_LABELS, {}));
  });

  it('AC-3 the lodged October answers the same however often it is prepared again', async () => {
    for (const asAt of [undefined, '2026-11-21', today, '2027-01-31']) {
      const oct = await prepare(...OCT, asAt);
      expect(oct.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '825.0000', '1B': '75.0000' }));
      expect(oct.missingAdjustmentNotes.map((m) => m.sourceId)).toEqual([a7501]);
      expect(oct.carriedIn).toEqual([]);
    }
  });
});

describe('SS-PLAT-438: a note issued after the period end but before its lodgement keeps the decrease in its own period [T-0427]', () => {
  it('AC-2 September keeps its $75.01 decrease; no later BAS takes it', async () => {
    const before = await prepare(...SEP, '2026-09-30');
    expect(before.missingAdjustmentNotes.map((m) => m.sourceId)).toEqual([b7501]);
    expect(before.labels).toEqual(full(PRESENTED_BAS_LABELS, {}));

    await issue(b7501, '2026-10-05');
    await lodge(...SEP, today);
    const sep = await prepare(...SEP);
    expect(sep.missingAdjustmentNotes).toEqual([]);
    expect(sep.lodgementWarnings).toEqual([]);
    expect(sep.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '825.1100', '1B': '75.0100' }));
    for (const p of [OCT, NOV, DEC]) {
      expect((await prepare(...p)).carriedIn.map((m) => m.sourceId)).not.toContain(b7501);
    }
  });
});

describe('SS-PLAT-439: the GST control account is reconciled to 1A with the moved decreases listed [T-0427]', () => {
  it('AC-4 October: control −150.01 + excluded 75.01 = reported 1A −75.00', async () => {
    const oct = await prepare(...OCT);
    expect(oct.gstReconciliation).toEqual({
      gstControl: '-150.0100',
      excludedTax: '75.0100',
      carriedInTax: '0.0000',
      controlAfterMoves: '-75.0000',
      reported1A: '-75.0000',
      adjustment1B: '0.0000',
      // T-0465 (ADR-0140 A12): no changes of lodged periods are included or listed here.
      includedChangesTax: '0.0000',
      changesSinceLodgement: '0.0000',
      unexplained: '0.0000',
      moved: [
        expect.objectContaining({
          direction: 'excluded',
          sourceId: a7501,
          entryDate: '2026-10-20',
          decreaseTax: '75.0100',
        }),
      ],
    });
  });

  it('AC-4 November: control 0.00 − carried 75.01 = reported 1A −75.01', async () => {
    const nov = await prepare(...NOV);
    expect(nov.gstReconciliation).toMatchObject({
      gstControl: '0.0000',
      excludedTax: '0.0000',
      carriedInTax: '75.0100',
      controlAfterMoves: '-75.0100',
      reported1A: '-75.0100',
      unexplained: '0.0000',
    });
    expect(nov.gstReconciliation.moved).toEqual([
      expect.objectContaining({
        direction: 'carried_in',
        sourceId: a7501,
        sourceFrom: '2026-10-01',
        sourceTo: '2026-10-31',
      }),
    ]);
  });
});
