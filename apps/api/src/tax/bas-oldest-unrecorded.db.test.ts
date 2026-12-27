/**
 * SS-PLAT-550 (API part) — the oldest BAS period not recorded as lodged in LedgerForce, over HTTP
 * (T-0503, DL-1767), against a real PostgreSQL as lf_app.
 *
 * `GET /tax/bas/oldest-unrecorded-period?company_id` (tax.read, the preparation's permission)
 * returns `{period: {from, to, frequency, bas_period, recorded_in_period, part_of_period,
 * settings_change_on, settings_start_on, recorded_before} | null, today, time_zone}`: the oldest
 * days no recorded lodgement covers (DL-1826, accounting review 1 M1). No settings: period null.
 * Bad company id 400, without permission 403, another tenant's company 404.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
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

const get = (companyId: string, who = 'accountant') =>
  fetch(`${api.url}/tax/bas/oldest-unrecorded-period?company_id=${companyId}`, {
    headers: { 'sec-fetch-site': 'same-origin', cookie: `lf_session=${cookies.get(who) ?? ''}` },
  });
const sydneyToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date());

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000050311');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000050312', { tdb: f.tdb });
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@bas-oldest.test`, who],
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

describe('SS-PLAT-550 GET /tax/bas/oldest-unrecorded-period [T-0503]', () => {
  it('SS-PLAT-550 no settings: no period', async () => {
    const r = await get(f.companyId);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      period: null,
      today: sydneyToday(),
      time_zone: 'Australia/Sydney',
    });
  });

  it('SS-PLAT-550 the first period not recorded, after the recorded ones', async () => {
    await f.inTenant(async (trx) => {
      await setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom: '2025-07-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
      });
      await recordBasLodgement(trx, {
        companyId: f.companyId,
        from: '2025-07-01',
        to: '2025-09-30',
        lodgedOn: '2025-10-28',
      });
    });
    const r = await get(f.companyId);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      period: {
        from: '2025-10-01',
        to: '2025-12-31',
        frequency: 'quarterly',
        bas_period: { from: '2025-10-01', to: '2025-12-31' },
        recorded_in_period: [],
        part_of_period: false,
        settings_change_on: null,
        settings_start_on: null,
        recorded_before: true,
      },
      today: sydneyToday(),
      time_zone: 'Australia/Sydney',
    });
  });

  it('SS-PLAT-550 review M1: a partly recorded quarter names its uncovered days and the part recorded', async () => {
    await f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: f.companyId,
        from: '2025-10-01',
        to: '2025-11-30',
        lodgedOn: '2025-12-20',
      }),
    );
    const r = await get(f.companyId);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { period: unknown }).period).toEqual({
      from: '2025-12-01',
      to: '2025-12-31',
      frequency: 'quarterly',
      bas_period: { from: '2025-10-01', to: '2025-12-31' },
      recorded_in_period: [{ from: '2025-10-01', to: '2025-11-30' }],
      part_of_period: false,
      settings_change_on: null,
      settings_start_on: null,
      recorded_before: true,
    });
  });

  it('SS-PLAT-550 refusals: bad company id 400, no tax.read 403, another tenant 404', async () => {
    expect((await get('not-a-uuid')).status).toBe(400);
    expect((await get(f.companyId, 'clerk')).status).toBe(403);
    expect((await get(other.companyId)).status).toBe(404);
  });
});
