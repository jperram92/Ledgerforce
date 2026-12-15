/**
 * SS-PLAT-403 — adjustment notes held as at lodgement (T-0419, RQ-0247, DL-1561, ADR-0140
 * amendment A2; review finding m7 of T-0293). Against a real PostgreSQL as lf_app.
 *
 * Once a BAS period's lodgement is recorded, `prepareSingleSupplyBas` counts a note as held for that
 * period only when the note was recorded (its `created_at`, as a day in the company's report time
 * zone) on or before the lodgement day. A note recorded after the lodgement and dated back (its
 * printed issue date before the lodgement) does not clear the lodged period, whatever the as-at
 * date. The preparation returns the lodgement and the day held is tested on; the warning names the
 * lodgement. A period without a lodgement keeps T-0414's as-at test.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b).
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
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
let october = ''; // GP-057b dated 2026-10-20, GST −100
let november = ''; // GP-057b dated 2026-11-20, GST −100

async function decrease(contractDate: string, variationDate: string): Promise<string> {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `LODGE-${String(n)}`,
      contractDate,
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: `lodge-contract-${String(n)}`,
    }),
  );
  await f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: contractDate,
      gross: '3300.00',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: `lodge-${String(n)}-r`,
    }),
  );
  const v = await f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      variationDate,
      variedNet: '9000.00',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `lodge-vary-${String(n)}`,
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

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000041903');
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
  // GP-057b: 10,000 → 9,000 is a decrease of net 1,000 / GST 100 (over $75).
  october = await decrease('2026-10-01', '2026-10-20');
  november = await decrease('2026-11-01', '2026-11-20');
}, 300_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-403: a note is held for a lodged BAS only if recorded by the lodgement day [T-0419]', () => {
  it('before any lodgement, the T-0414 as-at test applies and nothing is lodged', async () => {
    const oct = await prepare('2026-10-01', '2026-10-31');
    expect(oct.lodgement).toBeNull();
    expect(oct.heldOn).toBe(oct.asAt);
    expect(oct.missingAdjustmentNotes.map((m) => m.sourceId)).toEqual([october]);
  });

  it('a note recorded after the October lodgement and dated back does not clear October', async () => {
    // October's BAS was lodged on 21 November without a note.
    await lodge('2026-10-01', '2026-10-31', '2026-11-21');
    // The note is made today but dated 25 October, before the lodgement.
    const note = await issue(october, '2026-10-25');
    expect(note.issueDate).toBe('2026-10-25');

    for (const asAt of [undefined, '2026-11-21', today]) {
      const oct = await prepare('2026-10-01', '2026-10-31', asAt);
      expect(oct.lodgement).toMatchObject({ lodgedOn: '2026-11-21', from: '2026-10-01' });
      expect(oct.heldOn).toBe('2026-11-21');
      expect(oct.missingAdjustmentNotes.map((m) => [m.sourceId, m.decreaseTax])).toEqual([
        [october, '100.0000'],
      ]);
      expect(oct.missingAdjustmentNotesTotal).toEqual({
        decreaseNet: '1000.0000',
        decreaseTax: '100.0000',
        decreaseGross: '1100.0000',
      });
      const w = oct.lodgementWarnings[0];
      expect(w).toMatchObject({
        code: 'ADJUSTMENT_NOTES_NOT_HELD',
        count: 1,
        asAt: '2026-11-21',
        lodgedOn: '2026-11-21',
      });
      expect(w?.message).toContain('when this BAS was lodged on 2026-11-21');
    }
  });

  it('a note recorded on or before the lodgement day is held for that BAS', async () => {
    // November: the note is recorded today and the BAS is lodged today.
    await issue(november, '2026-11-25');
    const before = await prepare('2026-11-01', '2026-11-30');
    expect(before.missingAdjustmentNotes).toEqual([]);
    await lodge('2026-11-01', '2026-11-30', today);
    const nov = await prepare('2026-11-01', '2026-11-30', '2026-11-26');
    expect(nov.lodgement).toMatchObject({ lodgedOn: today });
    expect(nov.heldOn).toBe(today);
    expect(nov.missingAdjustmentNotes).toEqual([]);
    expect(nov.lodgementWarnings).toEqual([]);
  });

  it('the lodged period answers the same however often it is prepared again', async () => {
    const a = await prepare('2026-10-01', '2026-10-31');
    const b = await prepare('2026-10-01', '2026-10-31', '2026-12-31');
    expect(b.missingAdjustmentNotes).toEqual(a.missingAdjustmentNotes);
    expect(b.lodgementWarnings.map((w) => w.message)).toEqual(
      a.lodgementWarnings.map((w) => w.message),
    );
  });
});
