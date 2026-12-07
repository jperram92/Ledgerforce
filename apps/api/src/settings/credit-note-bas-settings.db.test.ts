/**
 * SS-PLAT-303 and SS-PLAT-304 (API): the `credit_note_bas` tax setting over `GET/PUT /setup/tax`
 * (T-0298, ADR-0131 amending ADR-0081, ADR-0124, RQ-0223, DL-1226) against a real PostgreSQL as
 * lf_app.
 * - GET shows the value in force; PUT accepts `net` | `ato_adjustment`, keeps the value in force
 *   when omitted, refuses any other value 400 INVALID_TAX_SETTINGS, audits before/after and
 *   answers `changed:false` for the same values again (named or omitted).
 * - 422 CREDIT_NOTE_BAS_NEEDS_ACCRUALS for ato_adjustment (named or carried) on cash, 422
 *   CREDIT_NOTE_BAS_NOT_PERIOD_START for a change inside a BAS period; nothing written.
 * - settings.tax.manage to write, settings.read to read, Idempotency-Key, another tenant 404.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let api: Api;
let c = '';
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
  clerk: { id: randomUUID(), roles: ['ar_clerk'] },
};

function call(
  method: string,
  path: string,
  who: string,
  init: { key?: string | null; body?: unknown } = {},
) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const cookie = cookies.get(who);
  if (cookie) h.cookie = `lf_session=${cookie}`;
  if (init.body !== undefined) h['content-type'] = 'application/json';
  const key = init.key === undefined ? `k-${randomUUID()}` : init.key;
  if (key !== null && method !== 'GET') h['idempotency-key'] = key;
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const audits = async () =>
  (
    await f.admin.query<{ entity_id: string; before: unknown; after: unknown }>(
      `SELECT entity_id, before, after FROM audit.audit_log
        WHERE entity_type = 'tax_settings' AND tenant_id = $1 ORDER BY id`,
      [f.tenantId],
    )
  ).rows;
const rows = async () =>
  (
    await f.admin.query<{ effective_from: string; bas_frequency: string; credit_note_bas: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, bas_frequency, credit_note_bas
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [c],
    )
  ).rows;
const put = (body: Record<string, unknown>, who = 'fa', key?: string | null) =>
  call('PUT', '/setup/tax', who, {
    body: { company_id: c, ...body },
    ...(key === undefined ? {} : { key }),
  });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000029803');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000029804', { tdb: f.tdb });
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@cnbas.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  c = await f.inTenant(async (trx) => {
    const row = await trx
      .insertInto('app.company')
      .values({ name: 'Credit Note Co', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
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
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-303: credit_note_bas over GET/PUT /setup/tax', () => {
  it('SS-PLAT-303 a save without credit_note_bas is net; GET shows it [T-0298]', async () => {
    const r = await put({
      effective_from: '2026-07-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
    });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      settings: {
        effective_from: '2026-07-01',
        gst_basis: 'accrual',
        bas_frequency: 'quarterly',
        credit_note_bas: 'net',
      },
      changed: true,
    });
    const view = await json(await call('GET', `/setup/tax?company_id=${c}`, 'accountant'));
    expect(view['settings']).toEqual({
      effective_from: '2026-07-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      credit_note_bas: 'net',
    });
  });

  it('SS-PLAT-303 ato_adjustment from a quarter start is saved and audited; the same values again, named or omitted, change nothing [T-0298]', async () => {
    const before = (await audits()).length;
    const body = {
      effective_from: '2026-10-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      credit_note_bas: 'ato_adjustment',
    };
    const r = await put(body);
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ settings: body, changed: true });
    const a = await audits();
    expect(a).toHaveLength(before + 1);
    expect(a.at(-1)).toEqual({ entity_id: `${c}:2026-10-01`, before: null, after: body });
    const { credit_note_bas: _named, ...omitted } = body;
    for (const again of [body, omitted]) {
      const r2 = await put(again);
      expect(r2.status).toBe(200);
      expect(await json(r2)).toEqual({ settings: body, changed: false });
    }
    expect(await audits()).toHaveLength(before + 1);
  });

  it('SS-PLAT-303 omitted keeps the value in force; a correction audits before and after [T-0298]', async () => {
    const r = await put({
      effective_from: '2027-01-01',
      gst_basis: 'accrual',
      bas_frequency: 'monthly',
    });
    expect(r.status).toBe(200);
    expect((await json(r))['settings']).toMatchObject({ credit_note_bas: 'ato_adjustment' });
    // Correct 2026-10-01 back to net: the 2027-01-01 row (ato, monthly) becomes a change on a
    // month start, which is allowed.
    const fix = await put({
      effective_from: '2026-10-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      credit_note_bas: 'net',
    });
    expect(fix.status).toBe(200);
    expect(await json(fix)).toMatchObject({ changed: true, settings: { credit_note_bas: 'net' } });
    expect((await audits()).at(-1)).toEqual({
      entity_id: `${c}:2026-10-01`,
      before: {
        effective_from: '2026-10-01',
        gst_basis: 'accrual',
        bas_frequency: 'quarterly',
        credit_note_bas: 'ato_adjustment',
      },
      after: {
        effective_from: '2026-10-01',
        gst_basis: 'accrual',
        bas_frequency: 'quarterly',
        credit_note_bas: 'net',
      },
    });
    expect(await rows()).toEqual([
      { effective_from: '2026-07-01', bas_frequency: 'quarterly', credit_note_bas: 'net' },
      { effective_from: '2026-10-01', bas_frequency: 'quarterly', credit_note_bas: 'net' },
      { effective_from: '2027-01-01', bas_frequency: 'monthly', credit_note_bas: 'ato_adjustment' },
    ]);
  });

  it('SS-PLAT-303 any other value is 400 INVALID_TAX_SETTINGS and nothing is written [T-0298]', async () => {
    const stored = await rows();
    const n = (await audits()).length;
    for (const v of ['strict', 'NET', 1, null]) {
      const r = await put({
        effective_from: '2027-04-01',
        gst_basis: 'accrual',
        bas_frequency: 'monthly',
        credit_note_bas: v,
      });
      expect(r.status).toBe(400);
      expect((await json(r))['error']).toBe('INVALID_TAX_SETTINGS');
    }
    expect(await rows()).toEqual(stored);
    expect(await audits()).toHaveLength(n);
  });

  it('SS-PLAT-303 permissions, key and tenant: Accountant 403, AR Clerk cannot read, no key 400, another tenant 404 [T-0298]', async () => {
    const body = {
      effective_from: '2027-04-01',
      gst_basis: 'accrual',
      bas_frequency: 'monthly',
      credit_note_bas: 'net',
    };
    expect((await put(body, 'accountant')).status).toBe(403);
    expect((await call('GET', `/setup/tax?company_id=${c}`, 'clerk')).status).toBe(403);
    const noKey = await put(body, 'fa', null);
    expect(noKey.status).toBe(400);
    expect((await json(noKey))['error']).toBe('idempotency_key_required');
    expect(
      (
        await call('PUT', '/setup/tax', 'fa', {
          body: { ...body, company_id: other.companyId },
        })
      ).status,
    ).toBe(404);
    expect((await rows()).map((r) => r.effective_from)).not.toContain('2027-04-01');
  });
});

describe('SS-PLAT-304: the API refuses ato_adjustment on cash and changes inside a BAS period', () => {
  it('SS-PLAT-304 ato_adjustment on cash, named or carried, is 422 CREDIT_NOTE_BAS_NEEDS_ACCRUALS [T-0298]', async () => {
    const stored = await rows();
    const n = (await audits()).length;
    for (const extra of [{ credit_note_bas: 'ato_adjustment' }, {}]) {
      const r = await put({
        effective_from: '2027-02-01',
        gst_basis: 'cash',
        bas_frequency: 'monthly',
        ...extra,
      });
      expect(r.status).toBe(422);
      const b = await json(r);
      expect(b['error']).toBe('CREDIT_NOTE_BAS_NEEDS_ACCRUALS');
      expect(b['message']).toMatch(/accruals basis/);
    }
    expect(await rows()).toEqual(stored);
    expect(await audits()).toHaveLength(n);
  });

  it('SS-PLAT-304 a change inside a quarter is 422 CREDIT_NOTE_BAS_NOT_PERIOD_START naming the next start; at the quarter start it is saved [T-0298]', async () => {
    const n = (await audits()).length;
    const r = await put({
      effective_from: '2027-05-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      credit_note_bas: 'net',
    });
    expect(r.status).toBe(422);
    const b = await json(r);
    expect(b['error']).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(b['message']).toMatch(/2027-07-01/);
    expect(await audits()).toHaveLength(n);
    const ok = await put({
      effective_from: '2027-07-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      credit_note_bas: 'net',
    });
    expect(ok.status).toBe(200);
    expect(await audits()).toHaveLength(n + 1);
  });
});
