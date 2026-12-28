/**
 * SS-PLAT-558 / SS-PLAT-559 over HTTP (T-0500, ADR-0148, DL-1781, DL-1782), against a real
 * PostgreSQL as lf_app with real sessions:
 * - an account added without a zone carries the suggestion for its BSB, not confirmed (Perth for
 *   Bankwest); added with `statement_timezone`, it is confirmed by the person adding it;
 * - `GET …/:id/statement-timezone/preview` (settings.read) answers before saving;
 * - `PUT …/:id/statement-timezone` needs settings.setup.manage, a step-up within 300 s and an
 *   Idempotency-Key and the zone the person's preview was made from (`previewed_statement_timezone`):
 *   a different one is 409 ZONE_CHANGED (a late replay of an old request, security review I3),
 *   none is 400; an unlisted zone is 400; another company's or tenant's account 404; without the
 *   document outbox it is 503 and nothing changes; an archived account's zone can be corrected
 *   (bank review F4, DL-1805);
 * - the database writes who confirmed it and one audit row per change; the same zone again is
 *   200 `changed:false` with no new audit row.
 * What a change raises (the counts, the events, the late-match handler) is tested against the
 * module in packages/modules/bank/src/statement-timezone.db.test.ts.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

let f: LedgerFixture;
let other: LedgerFixture;
let api: Api;
let noOutbox: Api;
let c = '';
let bankwest = '';
let sydney = '';
const gl: Record<string, string> = {};
const cookies = new Map<string, string>();
const published: { topic: string; aggregateId: string }[] = [];
const people: Record<string, { id: string; roles: string[]; tenant: 'f' | 'other' }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'], tenant: 'f' },
  accountant: { id: randomUUID(), roles: ['accountant'], tenant: 'f' },
  stale: { id: randomUUID(), roles: ['finance_admin'], tenant: 'f' },
  stranger: { id: randomUUID(), roles: ['finance_admin'], tenant: 'other' },
};

function call(
  method: string,
  path: string,
  who: string,
  init: { key?: string | null; body?: unknown; via?: Api } = {},
) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const cookie = cookies.get(who);
  if (cookie) h.cookie = `lf_session=${cookie}`;
  if (init.body !== undefined) h['content-type'] = 'application/json';
  const key = init.key === undefined ? `k-${randomUUID()}` : init.key;
  if (key !== null && method !== 'GET') h['idempotency-key'] = key;
  return fetch(`${(init.via ?? api).url}${path}`, {
    method,
    headers: h,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

const fixtureOf = (who: string) => (people[who]?.tenant === 'other' ? other : f);

async function stepUp(who: string, via: Api = api) {
  const sessionId = cookies.get(who)?.split('.')[1] ?? '';
  await fixtureOf(who).inTenant(
    (trx) =>
      via.sessions?.reauthenticateInTx(trx, sessionId, {
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(),
      }) ?? Promise.resolve(),
  );
}

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
/** The PUT as the screen sends it: the zone the person's preview was made from is the stored one. */
const put = async (
  id: string,
  zone: unknown,
  who = 'fa',
  init: { key?: string | null; via?: Api; previewed?: unknown } = {},
) =>
  call('PUT', `/setup/bank-accounts/${id}/statement-timezone`, who, {
    ...init,
    body: {
      company_id: c,
      statement_timezone: zone,
      previewed_statement_timezone:
        'previewed' in init ? init.previewed : ((await row(id))?.zone ?? 'Australia/Sydney'),
    },
  });
const row = async (id: string) =>
  (
    await f.admin.query<{ zone: string; set_by: string | null; confirmed: boolean }>(
      `SELECT statement_timezone AS zone, statement_timezone_set_by::text AS set_by,
              statement_timezone_confirmed_at IS NOT NULL AS confirmed
         FROM app.bank_account WHERE id = $1`,
      [id],
    )
  ).rows[0];
const zoneAudits = async (id: string) =>
  (
    await f.admin.query<{ actor: string; before: unknown; after: unknown }>(
      `SELECT actor_user_id::text AS actor, before, after FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'bank_account.statement_timezone_set' AND entity_id = $2
        ORDER BY id`,
      [f.tenantId, id],
    )
  ).rows;

const account = (
  glCode: string,
  name: string,
  bsb: string,
  extra: Record<string, unknown> = {},
) => ({
  company_id: c,
  gl_account_id: gl[glCode],
  name,
  bsb,
  account_number: '12345678',
  account_name: 'Bay Street Studio Pty Ltd',
  currency: 'AUD',
  ...extra,
});

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000050101');
  // Another tenant in the same database, so its signed-in user reaches this API.
  other = await createLedgerFixture('01900000-0000-7000-8000-000000050102', { tdb: f.tdb });
  for (const [who, p] of Object.entries(people)) {
    const fx = p.tenant === 'other' ? other : f;
    await fx.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, fx.tenantId, `${who}@bank-zone.test`, who],
    );
    for (const role of p.roles)
      await fx.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [fx.tenantId, p.id, role],
      );
  }
  c = await f.inTenant(async (trx) => {
    const co = await trx
      .insertInto('app.company')
      .values({ name: 'Bay Street Studio', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const [code, name] of [
      ['1010', 'Operating account'],
      ['1020', 'Payroll account'],
      ['1030', 'Spare account'],
    ] as const) {
      const a = await trx
        .insertInto('app.account')
        .values({
          company_id: co.id,
          code,
          name,
          type: 'asset',
          subtype: 'bank',
          normal_balance: 'debit',
          currency: 'AUD',
          default_tax_code: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      gl[code] = a.id;
    }
    return co.id;
  });
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    kms,
    documentOutbox: {
      publish: async (_trx, e) => {
        published.push({ topic: e.topic, aggregateId: e.aggregateId });
      },
    },
  });
  noOutbox = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {}, kms });
  for (const [who, p] of Object.entries(people)) {
    const fx = p.tenant === 'other' ? other : f;
    for (const via of [api, noOutbox]) {
      if (!via.sessions) throw new Error('sessions not configured');
      const cookie = await via.sessions.create(fx.tenantId, {
        userId: p.id,
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(Date.now() - 30 * 60 * 1000),
      });
      cookies.set(via === api ? who : `${who}:noOutbox`, cookie);
    }
  }
}, 180_000);

afterAll(async () => {
  await (noOutbox as Api | undefined)?.close();
  await (api as Api | undefined)?.close();
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-558 the statement time zone over HTTP [T-0500]', () => {
  it('SS-PLAT-558 added without a zone: the suggestion for the BSB, not confirmed; with a zone: confirmed by the person adding it', async () => {
    await stepUp('fa');
    const r1 = await call('POST', '/setup/bank-accounts', 'fa', {
      body: account('1010', 'Bankwest Operating', '302-100'),
    });
    expect(r1.status).toBe(201);
    const a1 = (await json(r1))['account'] as Record<string, unknown>;
    bankwest = a1['id'] as string;
    expect(a1).toMatchObject({
      statement_timezone: 'Australia/Perth',
      statement_timezone_confirmed: false,
      statement_timezone_suggestion: {
        zone: 'Australia/Perth',
        reason: expect.stringContaining('Bankwest') as unknown,
      },
    });
    expect(await row(bankwest)).toEqual({
      zone: 'Australia/Perth',
      set_by: null,
      confirmed: false,
    });

    const r2 = await call('POST', '/setup/bank-accounts', 'fa', {
      body: account('1020', 'Payroll', '062-000', { statement_timezone: 'Australia/Sydney' }),
    });
    expect(r2.status).toBe(201);
    const a2 = (await json(r2))['account'] as Record<string, unknown>;
    sydney = a2['id'] as string;
    expect(a2).toMatchObject({
      statement_timezone: 'Australia/Sydney',
      statement_timezone_confirmed: true,
    });
    expect(await row(sydney)).toEqual({
      zone: 'Australia/Sydney',
      set_by: people.fa?.id,
      confirmed: true,
    });

    const bad = await call('POST', '/setup/bank-accounts', 'fa', {
      body: account('1030', 'Spare', '062-000', { statement_timezone: 'UTC' }),
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await json(bad))).toContain('Australia/Perth');
  });

  it('SS-PLAT-558 the list shows the zone, whether it is confirmed, and the suggestion', async () => {
    const r = await call('GET', `/setup/bank-accounts?company_id=${c}`, 'accountant');
    expect(r.status).toBe(200);
    const accounts = (await json(r))['accounts'] as Record<string, unknown>[];
    expect(
      accounts.map((a) => [a['name'], a['statement_timezone'], a['statement_timezone_confirmed']]),
    ).toEqual([
      ['Bankwest Operating', 'Australia/Perth', false],
      ['Payroll', 'Australia/Sydney', true],
    ]);
  });

  it('SS-PLAT-558 the change needs settings.setup.manage, a recent step-up and an Idempotency-Key; another tenant cannot change it', async () => {
    const accountant = await put(bankwest, 'Australia/Perth', 'accountant');
    expect(accountant.status).toBe(403);
    const stale = await put(bankwest, 'Australia/Perth', 'stale');
    expect(stale.status).toBe(401);
    expect(await json(stale)).toEqual({ error: 'step_up_required', max_age: 300 });
    await stepUp('fa');
    const noKey = await put(bankwest, 'Australia/Perth', 'fa', { key: null });
    expect(noKey.status).toBe(400);
    await stepUp('stranger');
    const stranger = await put(bankwest, 'Australia/Perth', 'stranger');
    expect(stranger.status).toBe(404);
    expect(await row(bankwest)).toEqual({
      zone: 'Australia/Perth',
      set_by: null,
      confirmed: false,
    });
    expect(await zoneAudits(bankwest)).toEqual([]);
  });

  it('SS-PLAT-558 an unlisted zone is 400; another company’s account 404; without the outbox 503 and nothing changes', async () => {
    await stepUp('fa');
    for (const zone of ['UTC', 'America/New_York', 'Australia/Lord_Howe', 7]) {
      const r = await put(bankwest, zone);
      expect(r.status, String(zone)).toBe(400);
    }
    const unknown = await put(randomUUID(), 'Australia/Perth');
    expect(unknown.status).toBe(404);
    expect((await json(unknown))['error']).toBe('UNKNOWN_BANK_ACCOUNT');
    await stepUp('fa:noOutbox', noOutbox);
    const r = await call(
      'PUT',
      `/setup/bank-accounts/${bankwest}/statement-timezone`,
      'fa:noOutbox',
      {
        via: noOutbox,
        body: {
          company_id: c,
          statement_timezone: 'Australia/Perth',
          previewed_statement_timezone: 'Australia/Perth',
        },
      },
    );
    expect(r.status).toBe(503);
    expect((await json(r))['error']).toBe('outbox_unavailable');
    expect(await row(bankwest)).toEqual({
      zone: 'Australia/Perth',
      set_by: null,
      confirmed: false,
    });
  });
});

describe('SS-PLAT-559 the preview and the change over HTTP [T-0500]', () => {
  it('SS-PLAT-559 the preview answers before saving and changes nothing', async () => {
    const r = await call(
      'GET',
      `/setup/bank-accounts/${bankwest}/statement-timezone/preview?company_id=${c}&zone=Australia/Sydney`,
      'accountant',
    );
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      statement_timezone: 'Australia/Perth',
      statement_timezone_confirmed: false,
      zone: 'Australia/Sydney',
      become_late: [],
      no_longer_late: [],
    });
    const badZone = await call(
      'GET',
      `/setup/bank-accounts/${bankwest}/statement-timezone/preview?company_id=${c}&zone=UTC`,
      'accountant',
    );
    expect(badZone.status).toBe(400);
    const elsewhere = await call(
      'GET',
      `/setup/bank-accounts/${randomUUID()}/statement-timezone/preview?company_id=${c}&zone=Australia/Perth`,
      'accountant',
    );
    expect(elsewhere.status).toBe(404);
    expect(await row(bankwest)).toEqual({
      zone: 'Australia/Perth',
      set_by: null,
      confirmed: false,
    });
  });

  it('SS-PLAT-559 confirming the suggestion records who and when, audits once; the same zone again is changed:false', async () => {
    await stepUp('fa');
    const r = await put(bankwest, 'Australia/Perth');
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(body).toMatchObject({
      changed: true,
      became_late: [],
      no_longer_late: [],
      account: { statement_timezone: 'Australia/Perth', statement_timezone_confirmed: true },
    });
    expect(await row(bankwest)).toEqual({
      zone: 'Australia/Perth',
      set_by: people.fa?.id,
      confirmed: true,
    });
    expect(await zoneAudits(bankwest)).toEqual([
      {
        actor: people.fa?.id,
        before: { statement_timezone: 'Australia/Perth', confirmed: false },
        after: expect.objectContaining({
          statement_timezone: 'Australia/Perth',
          confirmed: true,
        }) as unknown,
      },
    ]);
    const again = await put(bankwest, 'Australia/Perth');
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ changed: false });
    expect(await zoneAudits(bankwest)).toHaveLength(1);
    expect(published).toEqual([]);
  });

  it('SS-PLAT-559 a change of zone is audited with before and after, as the user who made it', async () => {
    await stepUp('fa');
    const r = await put(sydney, 'Australia/Melbourne');
    expect(r.status).toBe(200);
    expect(await zoneAudits(sydney)).toEqual([
      expect.objectContaining({
        actor: people.fa?.id,
        before: { statement_timezone: 'Australia/Sydney', confirmed: true },
      }),
    ]);
  });

  it('SS-PLAT-559 a change made from a preview of another zone is 409 ZONE_CHANGED; without the previewed zone 400; nothing changes', async () => {
    await stepUp('fa');
    // Stored: Melbourne (test above). An old request, previewed under Sydney, replayed with a new key.
    const r = await put(sydney, 'Australia/Brisbane', 'fa', { previewed: 'Australia/Sydney' });
    expect(r.status).toBe(409);
    expect((await json(r))['error']).toBe('ZONE_CHANGED');
    const none = await put(sydney, 'Australia/Brisbane', 'fa', { previewed: undefined });
    expect(none.status).toBe(400);
    expect((await row(sydney))?.zone).toBe('Australia/Melbourne');
    expect(await zoneAudits(sydney)).toHaveLength(1);
  });

  it('SS-PLAT-559 an archived account’s zone can still be corrected (its old matches are judged by it)', async () => {
    await stepUp('fa');
    const a = await call('POST', `/setup/bank-accounts/${sydney}/archive`, 'fa', {
      body: { company_id: c },
    });
    expect(a.status).toBe(200);
    const r = await put(sydney, 'Australia/Sydney');
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ changed: true });
    expect((await row(sydney))?.zone).toBe('Australia/Sydney');
  });
});
