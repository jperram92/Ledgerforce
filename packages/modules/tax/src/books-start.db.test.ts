/**
 * SS-PLAT-584 (T-0528, from T-0516 accounting review 1 M1; rule of re-review 2 n2, DL-1849): the
 * BAS says which days of its period are not in LedgerForce.
 * - With a live opening balance: every period that starts on or before the opening balance date
 *   (its last day and periods wholly before it included, the worst case). Missing: from the
 *   period's first day to the balance date or the period's last day, whichever is earlier.
 * - Only without one: every period that starts before the first posted entry (opening-balance
 *   entries and their reversals left out). A company with no entry says nothing.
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
  return id;
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000052801');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000052802', { tdb: f.tdb });
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const NOV = { from: '2026-11-01', to: '2026-11-30' };
const JUL = { from: '2026-07-01', to: '2026-09-30' };

describe('SS-PLAT-584 the BAS says when its period starts on or before the books start [T-0528]', () => {
  it('opening balances from 1 December: October to December is missing 1 October to 30 November; January is whole; another tenant sees none', async () => {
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
    expect(await warning(other, co, OCT)).toBeNull();
  });

  it("the worst case: opening balance on the period's last day, or after it: the whole period is missing", async () => {
    const co = await f.addCompany('Year End Start Pty Ltd');
    await quarterly(f, co);
    await opening(f, co, '2027-01-01'); // balance date 31 December
    expect(await warning(f, co, OCT)).toEqual({
      kind: 'opening_balance',
      startsOn: '2027-01-01',
      missingFrom: '2026-10-01',
      missingTo: '2026-12-31',
    });
    // A monthly BAS wholly before the balance date: the whole month.
    expect(await warning(f, co, NOV)).toEqual({
      kind: 'opening_balance',
      startsOn: '2027-01-01',
      missingFrom: '2026-11-01',
      missingTo: '2026-11-30',
    });
    expect(await warning(f, co, JAN)).toBeNull();
  });

  it('opening balance at 30 September: October to December is whole; with an opening balance the first entry does not count (31 December and 5 January: nothing missing)', async () => {
    const first = await f.addCompany('October Start Pty Ltd');
    await quarterly(f, first);
    await opening(f, first, '2026-10-01');
    await entry(f, first, '2026-11-20');
    expect(await warning(f, first, OCT)).toBeNull();
    const jan = await f.addCompany('January Books Pty Ltd');
    await quarterly(f, jan);
    await opening(f, jan, '2027-01-01');
    await entry(f, jan, '2027-01-05');
    expect(await warning(f, jan, JAN)).toBeNull();
  });

  it('no opening balance: every period that starts before the first posted entry; a period from its first day or later is whole; no entry, nothing said', async () => {
    const co = await f.addCompany('Late Entry Pty Ltd');
    await quarterly(f, co);
    await entry(f, co, '2026-10-20');
    expect(await warning(f, co, OCT)).toEqual({
      kind: 'first_entry',
      startsOn: '2026-10-20',
      missingFrom: '2026-10-01',
      missingTo: '2026-10-19',
    });
    expect(await warning(f, co, JUL)).toEqual({
      kind: 'first_entry',
      startsOn: '2026-10-20',
      missingFrom: '2026-07-01',
      missingTo: '2026-09-30',
    });
    expect(await warning(f, co, JAN)).toBeNull();
    const whole = await f.addCompany('First Day Pty Ltd');
    await quarterly(f, whole);
    await entry(f, whole, '2026-10-01');
    expect(await warning(f, whole, OCT)).toBeNull();
    const none = await f.addCompany('Nothing Yet Pty Ltd');
    await quarterly(f, none);
    expect(await warning(f, none, OCT)).toBeNull();
  });

  it('a reversed opening balance is not live: the first entry counts, leaving out the opening-balance entry and its reversal', async () => {
    const co = await f.addCompany('Reversed Opening Pty Ltd');
    await quarterly(f, co);
    // An opening balance at 30 November, reversed: it would otherwise warn for 1 October to
    // 30 November.
    const ob = await opening(f, co, '2026-12-01');
    await f.inTenant((trx) =>
      f.insertEntry(
        trx,
        [
          { code: '3000', debit: '100.0000' },
          { code: '1010', credit: '100.0000' },
        ],
        { company: co, entryDate: '2026-12-02', sourceType: 'ledger_reversal', reversalOf: ob },
      ),
    );
    await entry(f, co, '2026-11-03');
    expect(await warning(f, co, OCT)).toEqual({
      kind: 'first_entry',
      startsOn: '2026-11-03',
      missingFrom: '2026-10-01',
      missingTo: '2026-11-02',
    });
  });

  it('accounting review 1 m1: a mistake reversed, and its reversal, do not set the first entry', async () => {
    const co = await f.addCompany('Reversed Mistake Pty Ltd');
    await quarterly(f, co);
    await entry(f, co, '2026-11-20');
    // A mistaken entry dated 5 October, reversed on 5 October.
    const mistake = await entry(f, co, '2026-10-05');
    await f.inTenant((trx) =>
      f.insertEntry(
        trx,
        [
          { code: '3000', debit: '100.0000' },
          { code: '1010', credit: '100.0000' },
        ],
        {
          company: co,
          entryDate: '2026-10-05',
          sourceType: 'ledger_reversal',
          reversalOf: mistake,
        },
      ),
    );
    expect(await warning(f, co, OCT)).toEqual({
      kind: 'first_entry',
      startsOn: '2026-11-20',
      missingFrom: '2026-10-01',
      missingTo: '2026-11-19',
    });
  });
});
