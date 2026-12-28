/**
 * SS-PLAT-584 (T-0528, from T-0516 accounting review 1 M1, DL-1844): the BAS says when the books
 * start inside its period, because the sales and purchases before that day are not in its figures.
 * - With a live opening balance: its conversion date (the first day entered in LedgerForce) after
 *   the period's first day and on or before its last day.
 * - Without one: in the company's first BAS period (its first tax-settings row), the first posted
 *   entry dated after the period's first day.
 * Otherwise nothing; another tenant's company reads as none.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { booksStartWarning } from './books-start.ts';
import { setTaxSettings } from './tax-settings.ts';

let f: LedgerFixture;
let other: LedgerFixture;
const OCT = { from: '2026-10-01', to: '2026-12-31' };
const JAN = { from: '2027-01-01', to: '2027-03-31' };

const quarterly = (fx: LedgerFixture, companyId: string, effectiveFrom = '2026-10-01') =>
  fx.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId,
      effectiveFrom,
      gstBasis: 'accrual',
      basFrequency: 'quarterly',
    }),
  );
const warning = (fx: LedgerFixture, companyId: string, p: { from: string; to: string }) =>
  fx.inTenant((trx) => booksStartWarning(trx, { companyId, ...p }));
const entry = (
  fx: LedgerFixture,
  company: string,
  entryDate: string,
  sourceType = 'manual_journal',
) =>
  fx.inTenant((trx) =>
    fx.insertEntry(
      trx,
      [
        { code: '1010', debit: '100.0000' },
        { code: '3000', credit: '100.0000' },
      ],
      { company, entryDate, sourceType },
    ),
  );
const opening = async (fx: LedgerFixture, company: string, conversionDate: string) => {
  const balance = new Date(Date.parse(`${conversionDate}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  const id = await entry(fx, company, balance, 'ledger_opening_balance');
  await fx.admin.query(
    `INSERT INTO app.opening_balance (tenant_id, company_id, conversion_date, balance_date, entry_id, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [fx.tenantId, company, conversionDate, balance, id, `ob-${id}`],
  );
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000052801');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000052802', { tdb: f.tdb });
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-584 the BAS says when the books start inside its period [T-0528]', () => {
  it('opening balances from 1 December: October to December is missing 1 October to 30 November; January is whole', async () => {
    const co = await f.addCompany('December Start Pty Ltd');
    await quarterly(f, co);
    await opening(f, co, '2026-12-01');
    await entry(f, co, '2026-12-05');
    expect(await warning(f, co, OCT)).toEqual({
      kind: 'opening_balance',
      startsOn: '2026-12-01',
      missingFrom: '2026-10-01',
      missingTo: '2026-11-30',
    });
    expect(await warning(f, co, JAN)).toBeNull();
    // Another tenant cannot see it: none.
    expect(await warning(other, co, OCT)).toBeNull();
  });

  it('opening balances on the first day of the period, or on its last day plus one: none', async () => {
    const first = await f.addCompany('October Start Pty Ltd');
    await quarterly(f, first);
    await opening(f, first, '2026-10-01');
    expect(await warning(f, first, OCT)).toBeNull();
    const next = await f.addCompany('January Start Pty Ltd');
    await quarterly(f, next);
    await opening(f, next, '2027-01-01');
    expect(await warning(f, next, OCT)).toBeNull();
  });

  it('no opening balance: the first entry after the first day of the first BAS period; not in a later period', async () => {
    const co = await f.addCompany('Late Entry Pty Ltd');
    await quarterly(f, co);
    await entry(f, co, '2026-10-20');
    expect(await warning(f, co, OCT)).toEqual({
      kind: 'first_entry',
      startsOn: '2026-10-20',
      missingFrom: '2026-10-01',
      missingTo: '2026-10-19',
    });
    expect(await warning(f, co, JAN)).toBeNull();
    // An entry on the first day: whole.
    const whole = await f.addCompany('First Day Pty Ltd');
    await quarterly(f, whole);
    await entry(f, whole, '2026-10-01');
    expect(await warning(f, whole, OCT)).toBeNull();
    // A first entry in a later period than the first BAS period: that later BAS is not the first,
    // so nothing is said there (the first BAS was nil).
    const quiet = await f.addCompany('Quiet Quarter Pty Ltd');
    await quarterly(f, quiet);
    await entry(f, quiet, '2027-02-10');
    expect(await warning(f, quiet, JAN)).toBeNull();
    // No entry at all (a nil BAS): nothing to say.
    const none = await f.addCompany('Nothing Yet Pty Ltd');
    await quarterly(f, none);
    expect(await warning(f, none, OCT)).toBeNull();
  });
});
