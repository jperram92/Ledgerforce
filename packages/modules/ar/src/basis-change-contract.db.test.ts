/**
 * SS-PLAT-563 (T-0499, DL-1786, DL-1809): a single-supply contract stores the GST basis in force on
 * its contract date (ADR-0089 R8), so once a company has one, a change of GST basis is refused (a
 * second basis always is, DL-1809), the set-up correction included, even before anything is posted
 * on it. Real PostgreSQL as lf_app.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSingleSupplyContract } from './single-supply.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049912');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-563 a contract makes a change of GST basis refused [T-0499]', () => {
  it('a contract and nothing posted: a later change and the set-up correction are both refused', async () => {
    const profiles = await seedBillingCompany(f);
    const [party = ''] = await seedBillableCustomers(f, profiles, {
      count: 1,
      prefix: 'Basis',
      billDate: '2026-07-01',
    });
    const user = await f.addUser('owner');
    const save = (effectiveFrom: string, gstBasis: 'cash' | 'accrual') =>
      f.inTenant((trx) =>
        setTaxSettings(trx, {
          companyId: f.companyId,
          effectiveFrom,
          gstBasis,
          basFrequency: 'monthly',
        }),
      );
    await save('2026-07-01', 'accrual');
    await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: party,
        reference: 'BC-1',
        contractDate: '2026-08-01',
        knownNet: '10000.00',
        confirmedBy: user,
        idempotencyKey: 'basis-contract-1',
      }),
    );
    const codeOf = (p: Promise<unknown>) =>
      p.then(
        () => 'resolved',
        (e: unknown) => (e as { code?: string }).code ?? String(e),
      );
    expect(await codeOf(save('2026-10-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
    expect(await codeOf(save('2026-07-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
  });
});
