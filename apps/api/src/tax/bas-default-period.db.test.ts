/**
 * SS-PLAT-535 (API part) — the BAS screen's default period over HTTP (T-0481, release condition;
 * DL-1744, DL-1745), against a real PostgreSQL as lf_app.
 *
 * `GET /tax/bas/default-period?company_id` (tax.read, the preparation's permission) returns
 * `{from, to, frequency, ended, part_of_period, settings_change_on, settings_start_on, today,
 * time_zone}`: the last full BAS period of the frequency in force (or the period in progress when
 * none has ended, `ended: false`; accounting review 1, DL-1759), with "today" taken in the
 * tenant's report time zone (default Australia/Sydney). With no setting in force today it returns
 * the last calendar month and frequency null. Bad company id 400, without
 * permission 403, another tenant's company 404.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { defaultBasPeriod, setTaxSettings } from '@ledgerforce/tax';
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
  fetch(`${api.url}/tax/bas/default-period?company_id=${companyId}`, {
    headers: { 'sec-fetch-site': 'same-origin', cookie: `lf_session=${cookies.get(who) ?? ''}` },
  });
/** Today in Sydney, as the API should take it (never the test machine's or UTC date). */
const sydneyToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date());

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000048111');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000048112', { tdb: f.tdb });
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@bas-default.test`, who],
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

describe('SS-PLAT-535 GET /tax/bas/default-period [T-0481]', () => {
  it('SS-PLAT-535 no setting in force: the last calendar month, frequency null', async () => {
    const r = await get(f.companyId);
    expect(r.status).toBe(200);
    const today = sydneyToday();
    const lastMonthEnd = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(await r.json()).toEqual({
      from: `${lastMonthEnd.slice(0, 7)}-01`,
      to: lastMonthEnd,
      frequency: null,
      ended: true,
      part_of_period: false,
      settings_change_on: null,
      settings_start_on: null,
      settings_first_from: null,
      today,
      time_zone: 'Australia/Sydney',
    });
  });

  it('SS-PLAT-535 quarterly: the last full quarter before today in Sydney', async () => {
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom: '2024-07-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
      }),
    );
    const r = await get(f.companyId);
    expect(r.status).toBe(200);
    const today = sydneyToday();
    const e = defaultBasPeriod(today, [
      { effectiveFrom: '2024-07-01', basFrequency: 'quarterly', gstBasis: 'accrual' },
    ]);
    expect(e?.ended).toBe(true);
    expect(await r.json()).toEqual({
      from: e?.from,
      to: e?.to,
      frequency: 'quarterly',
      ended: true,
      part_of_period: false,
      settings_change_on: null,
      settings_start_on: null,
      settings_first_from: null,
      today,
      time_zone: 'Australia/Sydney',
    });
  });

  it('SS-PLAT-535 bad company id 400, without tax.read 403, another tenant’s company 404', async () => {
    expect((await get('not-a-uuid')).status).toBe(400);
    expect((await get(f.companyId, 'clerk')).status).toBe(403);
    expect((await get(other.companyId)).status).toBe(404);
  });
});
