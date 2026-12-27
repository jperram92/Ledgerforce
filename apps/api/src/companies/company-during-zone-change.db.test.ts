/**
 * T-0507 AC-3, decided in T-0516 (RQ-0270, ADR-0150): a company created while a report time zone
 * change waits for a BAS being recorded is not fenced by that change, and that is harmless.
 *
 * `POST /sod/settings` holds the BAS recording fence of every company that exists when it starts
 * (holdBasRecordingFenceForTenant, T-0482). A company created after it started is not in that
 * list. The fence protects a lodged BAS being recorded under one time zone and its notes counted
 * under another; a new company has no BAS recorded and none being recorded, so there is nothing to
 * protect. The test shows the three things RQ-0270 asks for:
 *  1. creating company B (POST /companies) does not wait for the change waiting on company A;
 *  2. once the change commits, B's BAS default period is worked out in the new time zone;
 *  3. A is unaffected: the change still waits for A's recording and is saved after it.
 * The tenant may hold two companies here (allowCompanies, as the database administrator).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { closeBasRecordingFence, createDb, withTenant, type Database } from '@ledgerforce/db';
import { allowCompanies, createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { basDefaultPeriod } from '@ledgerforce/tax';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const T = '01900000-0000-7000-8000-000000051601';
const OWNER = '01900000-0000-7000-8000-000000051602';
let tdb: TestDatabase;
let db: Kysely<Database>;
let api: Api;
let cookie = '';
let companyA = '';

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  await tdb.admin.query('INSERT INTO app.tenant (id, name) VALUES ($1, $2)', [T, 'Zone Pty Ltd']);
  await allowCompanies(tdb.admin, T, 2);
  await tdb.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [OWNER, T, 'owner@zone.test', 'owner'],
  );
  await tdb.admin.query(
    'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
    [T, OWNER, 'owner'],
  );
  const a = await tdb.admin.query<{ id: string }>(
    `INSERT INTO app.company (tenant_id, name, base_currency) VALUES ($1, 'Zone A', 'AUD') RETURNING id`,
    [T],
  );
  companyA = a.rows[0]?.id ?? '';
  db = createDb(tdb.url('lf_app'), 2);
  api = await createApi({ databaseUrl: tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  cookie = await api.sessions.create(T, {
    userId: OWNER,
    amr: ['pwd', 'otp'],
    acr: 'urn:ledgerforce:loa:mfa',
    authTime: new Date(),
  });
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (db as Kysely<Database> | undefined)?.destroy();
  await (tdb as TestDatabase | undefined)?.close();
});

const call = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}${path}`, {
    method,
    headers: {
      cookie: `lf_session=${cookie}`,
      'sec-fetch-site': 'same-origin',
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json', 'idempotency-key': `zone-${randomUUID()}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Settles within `ms`, or 'pending' (a bound for a broken test, not a sleep deciding success). */
const within = <R>(p: Promise<R>, ms: number) =>
  Promise.race([p, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);

describe('T-0507 AC-3: a company created while a time zone change waits [T-0516]', () => {
  it('SS-PLAT-575 creating B does not wait, B reads the new zone once the change commits, A still fences the change', async () => {
    // A recorder holds company A's fence until released.
    let release = () => {};
    let closed = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fenced = new Promise<void>((r) => (closed = r));
    const recorder = withTenant(db, T, async (trx) => {
      await closeBasRecordingFence(trx, companyA);
      closed();
      await gate;
    });
    await fenced;

    const before = (
      await tdb.admin.query<{ z: string }>(
        `SELECT coalesce((SELECT report_timezone FROM app.sod_settings WHERE tenant_id = $1
                           ORDER BY set_at DESC, id DESC LIMIT 1), 'Australia/Sydney') AS z`,
        [T],
      )
    ).rows[0]?.z;
    const zone = before === 'Australia/Perth' ? 'Australia/Brisbane' : 'Australia/Perth';
    let changed = false;
    const change = call('POST', '/sod/settings', {
      reason: 'Head office moved',
      report_timezone: zone,
    }).then((r) => {
      changed = true;
      return r;
    });
    // Bounded poll: the change is waiting on A's fence.
    let waiting = false;
    for (let i = 0; i < 400 && !waiting && !changed; i++) {
      waiting =
        (
          await tdb.admin.query(
            `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          )
        ).rowCount === 1;
      if (!waiting) await new Promise((r) => setTimeout(r, 25));
    }
    expect(waiting).toBe(true);

    try {
      // 1. B is created while the change waits, without waiting itself.
      const opts = (await (
        await call(
          'GET',
          '/companies/setup-options?fiscal_year_start_month=7&bas_frequency=quarterly',
        )
      ).json()) as { first_bas_periods: { from: string }[] };
      const created = await within(
        call('POST', '/companies', {
          legal_name: 'Zone B Pty Ltd',
          abn: '51824753556',
          fiscal_year_start_month: 7,
          gst_registered: true,
          gst_basis: 'accrual',
          bas_frequency: 'quarterly',
          first_bas_period_from: opts.first_bas_periods[0]?.from,
        }),
        10_000,
      );
      expect(created === 'pending' ? 'pending' : created.status).toBe(201);
      const b =
        created === 'pending' ? '' : ((await created.json()) as { company_id: string }).company_id;
      // 3. The change is still waiting for A's recording.
      expect(changed).toBe(false);
      release();
      await recorder;
      expect((await change).status).toBe(201);

      // 2. B's default BAS period is worked out in the zone now in force.
      const period = await withTenant(db, T, (trx) => basDefaultPeriod(trx, { companyId: b }));
      const today = (
        await tdb.admin.query<{ d: string }>(
          `SELECT to_char(now() AT TIME ZONE $1, 'YYYY-MM-DD') AS d`,
          [zone],
        )
      ).rows[0]?.d;
      expect(period.timeZone).toBe(zone);
      expect(period.today).toBe(today);
      // The tax settings start at the period chosen (the current one), and none of it has ended.
      expect(period.from).toBe(opts.first_bas_periods[0]?.from);
      expect(period.ended).toBe(false);
    } finally {
      release();
      await recorder;
    }
  }, 60_000);
});
