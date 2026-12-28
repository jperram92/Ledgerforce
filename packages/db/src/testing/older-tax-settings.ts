/**
 * Tax settings as written before one GST basis per company (T-0499, DL-1809): a company whose
 * settings change basis. The product and the database refuse such a save now (migration
 * tax_basis_change_guard); tests that need older data, or that exercise both bases in one company
 * as earlier versions allowed, seed the rows here as superuser with
 * `session_replication_role = replica` (a test harness step only; lf_app cannot do this), in one
 * transaction. Each row is inserted or, on the same date, replaced; an omitted credit-note setting
 * keeps the one in force on that date, as setTaxSettings does.
 */
import type pg from 'pg';

export type OlderTaxSettingsRow = readonly [
  effectiveFrom: string,
  gstBasis: 'cash' | 'accrual',
  basFrequency: 'monthly' | 'quarterly' | 'annual',
  creditNoteBas?: 'net' | 'ato_adjustment',
];

export async function seedOlderTaxSettings(
  admin: pg.Pool,
  companyId: string,
  rows: readonly OlderTaxSettingsRow[],
): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    for (const [from, basis, frequency, creditNoteBas] of rows) {
      await c.query(
        `INSERT INTO app.tax_settings
           (tenant_id, company_id, effective_from, gst_basis, bas_frequency, credit_note_bas)
         SELECT tenant_id, id, $2::date, $3, $4,
                coalesce($5, (SELECT s.credit_note_bas FROM app.tax_settings s
                               WHERE s.company_id = $1 AND s.effective_from <= $2::date
                               ORDER BY s.effective_from DESC LIMIT 1), 'net')
           FROM app.company WHERE id = $1
         ON CONFLICT (tenant_id, company_id, effective_from) DO UPDATE
           SET gst_basis = excluded.gst_basis, bas_frequency = excluded.bas_frequency,
               credit_note_bas = excluded.credit_note_bas`,
        [companyId, from, basis, frequency, creditNoteBas ?? null],
      );
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
