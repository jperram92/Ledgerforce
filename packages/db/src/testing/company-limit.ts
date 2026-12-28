/**
 * Test support (T-0516, ADR-0150 decision 5): a tenant may hold one active company unless an
 * operator raises its limit. Tests that need several companies in one tenant raise it here, as the
 * admin role (lf_app cannot). The tenant row must already be committed.
 */
import type pg from 'pg';

export async function allowCompanies(
  admin: Pick<pg.Pool, 'query'>,
  tenantId: string,
  maxCompanies = 50,
): Promise<void> {
  await admin.query(
    `INSERT INTO app.tenant_company_limit (tenant_id, max_companies) VALUES ($1, $2)
     ON CONFLICT (tenant_id) DO UPDATE SET max_companies = EXCLUDED.max_companies`,
    [tenantId, maxCompanies],
  );
}
