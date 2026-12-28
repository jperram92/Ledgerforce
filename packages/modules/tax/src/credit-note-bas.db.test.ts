/**
 * SS-PLAT-251: the `credit_note_bas` company setting (T-0283, ADR-0124, RQ-0212, DL-1200…DL-1204,
 * golden GP-058), against a real PostgreSQL as lf_app.
 *
 * - The column on app.tax_settings: default `net`, CHECK, effective-dated, kept when a later save
 *   does not name it, invisible to another tenant.
 * - adjustmentCoding: GST-ADJ only under `ato_adjustment`, on the accruals basis, when the adjusted
 *   GST was attributed before the BAS period of the event (monthly, quarterly, annual periods);
 *   otherwise null (Approved taxable coding); GST-ADJ missing → ADJUSTMENT_CODE_NOT_IN_FORCE.
 *
 * Company settings: accrual monthly net from 2026-07-01; accrual monthly ato_adjustment from
 * 2026-12-01; accrual quarterly (kept ato_adjustment) from 2027-04-01; accrual annual from
 * 2027-07-01; cash monthly from 2028-07-01.
 */
import { seedOlderTaxSettings } from '@ledgerforce/db/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adjustmentCoding, basPeriodOf } from './credit-note-bas.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings, taxSettingsOf } from './tax-settings.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let adj = '';

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

const coding = (eventDate: string, attributedOn: string, fx: LedgerFixture = f) =>
  fx.inTenant((trx) => adjustmentCoding(trx, { companyId: fx.companyId, eventDate, attributedOn }));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000028301');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000028302', { tdb: f.tdb });
  await f.inTenant(async (trx) => {
    await seedTaxCodes(trx, f.companyId);
    adj = (await taxCodeIdOn(trx, f.companyId, 'GST-ADJ', '2027-01-01')) ?? '';
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-12-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      creditNoteBas: 'ato_adjustment',
    });
    // Not named: keeps ato_adjustment in force.
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2027-04-01',
      gstBasis: 'accrual',
      basFrequency: 'quarterly',
    });
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2027-07-01',
      gstBasis: 'accrual',
      basFrequency: 'annual',
    });
  });
  // Both bases in one company: older data since T-0499 (DL-1809), seeded past the guard.
  await seedOlderTaxSettings(f.admin, f.companyId, [['2028-07-01', 'cash', 'monthly']]);
  // The other tenant: ato_adjustment but no GST-ADJ code seeded.
  await other.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: other.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      creditNoteBas: 'ato_adjustment',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-251: credit_note_bas is an effective-dated company tax setting that codes later-period adjustments GST-ADJ', () => {
  it('SS-PLAT-251 defaults to net, is effective-dated and is kept when a later save does not name it [T-0283]', async () => {
    const at = (d: string) => f.inTenant((trx) => taxSettingsOf(trx, f.companyId, d));
    expect((await at('2026-11-30'))?.creditNoteBas).toBe('net');
    expect((await at('2026-12-01'))?.creditNoteBas).toBe('ato_adjustment');
    expect(await at('2027-04-15')).toMatchObject({
      basFrequency: 'quarterly',
      creditNoteBas: 'ato_adjustment',
    });
    const stored = await f.inTenant(
      async (trx) =>
        (
          await sql<{ effective_from: string; credit_note_bas: string }>`
            SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, credit_note_bas
              FROM app.tax_settings ORDER BY effective_from`.execute(trx)
        ).rows,
    );
    expect(stored).toEqual([
      { effective_from: '2026-07-01', credit_note_bas: 'net' },
      { effective_from: '2026-12-01', credit_note_bas: 'ato_adjustment' },
      { effective_from: '2027-04-01', credit_note_bas: 'ato_adjustment' },
      { effective_from: '2027-07-01', credit_note_bas: 'ato_adjustment' },
      { effective_from: '2028-07-01', credit_note_bas: 'ato_adjustment' },
    ]);
  });

  it('SS-PLAT-251 the database refuses an unknown value and a row without one is net [T-0283]', async () => {
    const bad = await refusal(
      f.inTenant((trx) =>
        sql`INSERT INTO app.tax_settings (company_id, effective_from, gst_basis, bas_frequency, credit_note_bas)
            VALUES (${f.companyId}::uuid, '2030-01-01', 'accrual', 'monthly', 'netted')`.execute(
          trx,
        ),
      ),
    );
    expect(bad).toMatchObject({ code: '23514' });
    // In the other tenant's company (one basis): this company's settings hold two bases (older
    // data), so any new row is refused there since T-0499 (DL-1809).
    const row = await other.inTenant(
      async (trx) =>
        (
          await sql<{ credit_note_bas: string }>`
            INSERT INTO app.tax_settings (company_id, effective_from, gst_basis, bas_frequency)
            VALUES (${other.companyId}::uuid, '2031-01-01', 'accrual', 'monthly')
            RETURNING credit_note_bas`.execute(trx)
        ).rows[0],
    );
    expect(row?.credit_note_bas).toBe('net');
    await expect(
      f.inTenant((trx) =>
        setTaxSettings(trx, {
          companyId: f.companyId,
          effectiveFrom: '2032-01-01',
          gstBasis: 'accrual',
          basFrequency: 'monthly',
          creditNoteBas: 'strict' as 'net',
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TAX_SETTINGS' });
  });

  it('SS-PLAT-251 another tenant sees none of the rows [T-0283]', async () => {
    const seen = await other.inTenant(
      async (trx) =>
        (
          await sql<{ n: number }>`SELECT count(*)::int AS n FROM app.tax_settings
             WHERE company_id = ${f.companyId}::uuid`.execute(trx)
        ).rows[0]?.n,
    );
    expect(seen).toBe(0);
  });

  it('SS-PLAT-251 BAS periods: calendar month, ATO quarters, 1 July financial year [T-0283]', () => {
    expect(basPeriodOf('2027-01-20', 'monthly')).toEqual({ from: '2027-01-01', to: '2027-01-31' });
    expect(basPeriodOf('2024-02-10', 'monthly')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(basPeriodOf('2026-12-05', 'quarterly')).toEqual({
      from: '2026-10-01',
      to: '2026-12-31',
    });
    expect(basPeriodOf('2027-05-31', 'quarterly')).toEqual({
      from: '2027-04-01',
      to: '2027-06-30',
    });
    expect(basPeriodOf('2027-06-30', 'annual')).toEqual({ from: '2026-07-01', to: '2027-06-30' });
    expect(basPeriodOf('2027-07-01', 'annual')).toEqual({ from: '2027-07-01', to: '2028-06-30' });
    expect(() => basPeriodOf('2027-02-30', 'monthly')).toThrow(/date/);
  });

  it('SS-PLAT-251 GST-ADJ only under ato_adjustment on accruals for GST attributed in an earlier BAS period [T-0283]', async () => {
    // net in force (November 2026): never.
    expect(await coding('2026-11-20', '2026-10-05')).toBeNull();
    // ato_adjustment monthly: earlier month → GST-ADJ; same month → null.
    expect(await coding('2027-01-20', '2026-11-05')).toBe(adj);
    expect(await coding('2026-12-05', '2026-11-10')).toBe(adj);
    expect(await coding('2027-01-20', '2027-01-02')).toBeNull();
    // Quarterly from April 2027: same quarter → null; previous quarter → GST-ADJ.
    expect(await coding('2027-05-20', '2027-04-02')).toBeNull();
    expect(await coding('2027-05-20', '2027-03-31')).toBe(adj);
    // Annual from July 2027: same financial year → null; earlier year → GST-ADJ.
    expect(await coding('2028-06-30', '2027-07-01')).toBeNull();
    expect(await coding('2028-06-30', '2027-06-30')).toBe(adj);
    // Cash basis from July 2028: never.
    expect(await coding('2028-08-20', '2027-01-05')).toBeNull();
  });

  it('SS-PLAT-251 refuses when GST-ADJ is needed but not in force, and bad input [T-0283]', async () => {
    expect(await refusal(coding('2027-01-20', '2026-11-05', other))).toMatchObject({
      code: 'ADJUSTMENT_CODE_NOT_IN_FORCE',
    });
    expect(await coding('2027-01-20', '2027-01-05', other)).toBeNull();
    expect(await refusal(coding('2027-01-20', '2027-01-21'))).toMatchObject({
      code: 'INVALID_TAX_SETTINGS',
    });
    expect(await refusal(coding('2027-13-01', '2027-01-01'))).toMatchObject({
      code: 'INVALID_TAX_SETTINGS',
    });
    // No settings in force at all (before July 2026): the default, net.
    expect(await coding('2026-06-20', '2026-01-05')).toBeNull();
  });
});
