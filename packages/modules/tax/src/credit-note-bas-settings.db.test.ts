/**
 * SS-PLAT-304: the interface rules of the `credit_note_bas` setting (T-0298, DL-1226, RQ-0223,
 * ADR-0131), against a real PostgreSQL as lf_app.
 *
 * `creditNoteBasRefusal` checks a tax-settings request before the settings API saves it:
 * - `ato_adjustment` is accruals-only: an explicit or carried-forward `ato_adjustment` on a cash
 *   row is refused (CREDIT_NOTE_BAS_NEEDS_ACCRUALS);
 * - a change of the value (against the value in force the day before; `net` before any row) must
 *   start a BAS period under the row's frequency (monthly any 1st; quarterly 1 Jan/Apr/Jul/Oct;
 *   annual 1 July), and a save may not turn the next later row into a mid-period change
 *   (CREDIT_NOTE_BAS_NOT_PERIOD_START, naming the period start to use).
 * It reads only; `setTaxSettings` keeps accepting what the Approved-golden tests store directly.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creditNoteBasRefusal } from './credit-note-bas.ts';
import { setTaxSettings, type SetTaxSettings } from './tax-settings.ts';

let f: LedgerFixture;
let other: LedgerFixture;

type Req = Omit<SetTaxSettings, 'companyId'>;
const check = (r: Req, fx: LedgerFixture = f) =>
  fx.inTenant((trx) => creditNoteBasRefusal(trx, { companyId: fx.companyId, ...r }));
const save = (r: Req, fx: LedgerFixture = f) =>
  fx.inTenant((trx) => setTaxSettings(trx, { companyId: fx.companyId, ...r }));
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000029801');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000029802', { tdb: f.tdb });
  // Accrual quarterly net from 2026-07-01; ato_adjustment from 2027-01-01 (a quarter start).
  await save({ effectiveFrom: '2026-07-01', gstBasis: 'accrual', basFrequency: 'quarterly' });
  await save({
    effectiveFrom: '2027-01-01',
    gstBasis: 'accrual',
    basFrequency: 'quarterly',
    creditNoteBas: 'ato_adjustment',
  });
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-304: credit_note_bas changes are accruals-only and start a BAS period', () => {
  it('SS-PLAT-304 ato_adjustment on the cash basis is refused, named or carried forward; net on cash is fine [T-0298]', async () => {
    const named = await codeOf(
      check({
        effectiveFrom: '2027-04-01',
        gstBasis: 'cash',
        basFrequency: 'quarterly',
        creditNoteBas: 'ato_adjustment',
      }),
    );
    expect(named.code).toBe('CREDIT_NOTE_BAS_NEEDS_ACCRUALS');
    expect(named.message).toMatch(/accruals basis/);
    // Omitted: ato_adjustment in force on 2027-04-01 would be carried into a cash row.
    const carried = await codeOf(
      check({ effectiveFrom: '2027-04-01', gstBasis: 'cash', basFrequency: 'quarterly' }),
    );
    expect(carried.code).toBe('CREDIT_NOTE_BAS_NEEDS_ACCRUALS');
    expect(
      await codeOf(
        check({
          effectiveFrom: '2027-04-01',
          gstBasis: 'cash',
          basFrequency: 'quarterly',
          creditNoteBas: 'net',
        }),
      ),
    ).toEqual({ code: 'accepted', message: '' });
  });

  it('SS-PLAT-304 a change must start a BAS period of the row frequency; keeping the value never needs to [T-0298]', async () => {
    // Quarterly: 1 Feb is inside Jan–Mar.
    const midQuarter = await codeOf(
      check({
        effectiveFrom: '2027-02-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
        creditNoteBas: 'net',
      }),
    );
    expect(midQuarter.code).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(midQuarter.message).toMatch(/2027-04-01/);
    // Quarter start: accepted.
    expect(
      (
        await codeOf(
          check({
            effectiveFrom: '2027-04-01',
            gstBasis: 'accrual',
            basFrequency: 'quarterly',
            creditNoteBas: 'net',
          }),
        )
      ).code,
    ).toBe('accepted');
    // Monthly: any 1st starts a period.
    expect(
      (
        await codeOf(
          check({
            effectiveFrom: '2027-02-01',
            gstBasis: 'accrual',
            basFrequency: 'monthly',
            creditNoteBas: 'net',
          }),
        )
      ).code,
    ).toBe('accepted');
    // Annual: only 1 July.
    const annual = await codeOf(
      check({
        effectiveFrom: '2027-04-01',
        gstBasis: 'accrual',
        basFrequency: 'annual',
        creditNoteBas: 'net',
      }),
    );
    expect(annual.code).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(annual.message).toMatch(/2027-07-01/);
    // Same value (named or omitted) mid-quarter: not a change.
    for (const creditNoteBas of ['ato_adjustment', undefined] as const)
      expect(
        (
          await codeOf(
            check({
              effectiveFrom: '2027-02-01',
              gstBasis: 'accrual',
              basFrequency: 'quarterly',
              ...(creditNoteBas ? { creditNoteBas } : {}),
            }),
          )
        ).code,
      ).toBe('accepted');
  });

  it('SS-PLAT-304 the value before the first row is net, and correcting a month compares with the month before it [T-0298]', async () => {
    // Before 2026-07-01 nothing is set: ato_adjustment from 1 Aug 2026 quarterly is a change mid-quarter.
    const fresh = await codeOf(
      check(
        {
          effectiveFrom: '2026-08-01',
          gstBasis: 'accrual',
          basFrequency: 'quarterly',
          creditNoteBas: 'ato_adjustment',
        },
        other,
      ),
    );
    expect(fresh.code).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(fresh.message).toMatch(/2026-10-01/);
    // Correcting the 2027-01-01 row to monthly keeps a change at a period start: accepted.
    expect(
      (
        await codeOf(
          check({
            effectiveFrom: '2027-01-01',
            gstBasis: 'accrual',
            basFrequency: 'monthly',
            creditNoteBas: 'ato_adjustment',
          }),
        )
      ).code,
    ).toBe('accepted');
  });

  it('SS-PLAT-304 a save may not make the next later row a mid-period change [T-0298]', async () => {
    // f: ato_adjustment from 2026-10-01 (a quarter start); the next row, 2027-01-01, keeps
    // ato_adjustment, so it is no longer a change at all: accepted.
    expect(
      (
        await codeOf(
          check({
            effectiveFrom: '2026-10-01',
            gstBasis: 'accrual',
            basFrequency: 'quarterly',
            creditNoteBas: 'ato_adjustment',
          }),
        )
      ).code,
    ).toBe('accepted');
    // other: net quarterly from 2026-07-01, then a net row on 2026-11-01 (mid-quarter, not a change).
    await save(
      { effectiveFrom: '2026-07-01', gstBasis: 'accrual', basFrequency: 'quarterly' },
      other,
    );
    await save(
      {
        effectiveFrom: '2026-11-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
        creditNoteBas: 'net',
      },
      other,
    );
    // ato_adjustment from 2026-10-01 (a quarter start) would make 2026-11-01 a change back to
    // net in the middle of Oct–Dec.
    const later = await codeOf(
      check(
        {
          effectiveFrom: '2026-10-01',
          gstBasis: 'accrual',
          basFrequency: 'quarterly',
          creditNoteBas: 'ato_adjustment',
        },
        other,
      ),
    );
    expect(later.code).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(later.message).toMatch(/2026-11-01/);
  });

  it('SS-PLAT-304 malformed requests are INVALID_TAX_SETTINGS and the check writes nothing [T-0298]', async () => {
    expect(
      (
        await codeOf(
          check({
            effectiveFrom: '2027-02-15',
            gstBasis: 'accrual',
            basFrequency: 'quarterly',
          }),
        )
      ).code,
    ).toBe('INVALID_TAX_SETTINGS');
    expect(
      (
        await codeOf(
          check({
            effectiveFrom: '2027-02-01',
            gstBasis: 'accrual',
            basFrequency: 'quarterly',
            creditNoteBas: 'strict' as 'net',
          }),
        )
      ).code,
    ).toBe('INVALID_TAX_SETTINGS');
    const n = await f.inTenant(
      async (trx) =>
        (await trx.selectFrom('app.tax_settings').select('effective_from').execute()).length,
    );
    expect(n).toBe(2);
  });
});
