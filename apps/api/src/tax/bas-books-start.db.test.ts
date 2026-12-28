/**
 * SS-PLAT-584 (API part, T-0528): `GET /tax/bas/single-supply` answers `books_start` when the
 * books start inside the period (the live opening balance's conversion date after its first day),
 * else null. The figures are unchanged: a warning, not a refusal; the period can still be recorded.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let api: Api;
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  accountant: { id: randomUUID(), roles: ['accountant'] },
  clerk: { id: randomUUID(), roles: ['ap_clerk'] },
};

const get = (companyId: string, from: string, to: string, who = 'accountant') =>
  fetch(`${api.url}/tax/bas/single-supply?company_id=${companyId}&from=${from}&to=${to}`, {
    headers: { 'sec-fetch-site': 'same-origin', cookie: `lf_session=${cookies.get(who) ?? ''}` },
  });
beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000052811');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000052812', { tdb: f.tdb });
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@bas-books-start.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  for (const [who, p] of Object.entries(people)) {
    cookies.set(
      who,
      await api.sessions.create(f.tenantId, {
        userId: p.id,
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(Date.now() - 30 * 60 * 1000),
      }),
    );
  }
}, 300_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-584 GET /tax/bas/single-supply says when the books start inside the period [T-0528]', () => {
  it('opening balances from 1 December: October to December carries books_start; January to March null', async () => {
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom: '2026-10-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
      }),
    );
    const id = await f.inTenant((trx) =>
      f.insertEntry(
        trx,
        [
          { code: '1010', debit: '100.0000' },
          { code: '3000', credit: '100.0000' },
        ],
        { entryDate: '2026-11-30', sourceType: 'ledger_opening_balance' },
      ),
    );
    await f.admin.query(
      `INSERT INTO app.opening_balance (tenant_id, company_id, conversion_date, balance_date, entry_id, idempotency_key)
       VALUES ($1, $2, '2026-12-01', '2026-11-30', $3, 'ob-api')`,
      [f.tenantId, f.companyId, id],
    );
    const oct = await get(f.companyId, '2026-10-01', '2026-12-31');
    expect(oct.status).toBe(200);
    expect(((await oct.json()) as Record<string, unknown>)['books_start']).toEqual({
      kind: 'opening_balance',
      starts_on: '2026-12-01',
      missing_from: '2026-10-01',
      missing_to: '2026-11-30',
    });
    const jan = await get(f.companyId, '2027-01-01', '2027-03-31');
    expect(jan.status).toBe(200);
    expect(((await jan.json()) as Record<string, unknown>)['books_start']).toBeNull();
  });
});
