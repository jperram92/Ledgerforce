/**
 * SS-PLAT-537 (API part; T-0482, T-0457 security re-review 3, DL-1677, DL-1746): the report time
 * zone (`sod_settings.report_timezone`) decides on which day a note counts as held and a lodgement
 * as recorded, and the BAS recorder reads it in many statements. So `POST /sod/settings` holds the
 * BAS recording fence in SHARE mode for every company of the tenant (in id order) before it reads
 * or writes anything else of its own: a settings change waits while a lodged BAS is being
 * recorded, and while it waits it holds no row or advisory lock, only the shared catalogue and
 * table read locks a request takes (which a recorder never waits for).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { closeBasRecordingFence, createDb, withTenant, type Database } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const T = '01900000-0000-7000-8000-000000048201';
const OWNER = '01900000-0000-7000-8000-000000048202';
let tdb: TestDatabase;
let db: Kysely<Database>;
let api: Api;
let cookie = '';
const companies: string[] = [];

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  await tdb.admin.query('INSERT INTO app.tenant (id, name) VALUES ($1, $2)', [T, 'Fence Pty Ltd']);
  await tdb.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [OWNER, T, 'owner@fence.test', 'owner'],
  );
  await tdb.admin.query(
    'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
    [T, OWNER, 'owner'],
  );
  for (const name of ['Fence Pty Ltd', 'Fence Two Pty Ltd']) {
    const r = await tdb.admin.query<{ id: string }>(
      `INSERT INTO app.company (tenant_id, name, base_currency) VALUES ($1, $2, 'AUD') RETURNING id`,
      [T, name],
    );
    companies.push(r.rows[0]?.id ?? '');
  }
  db = createDb(tdb.url('lf_app'), 2);
  api = await createApi({ databaseUrl: tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  cookie = await api.sessions.create(T, {
    userId: OWNER,
    amr: ['pwd', 'otp'],
    acr: null,
    authTime: new Date(),
  });
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (db as Kysely<Database> | undefined)?.destroy();
  await (tdb as TestDatabase | undefined)?.close();
});

const change = (zone: string) =>
  fetch(`${api.url}/sod/settings`, {
    method: 'POST',
    headers: {
      cookie: `lf_session=${cookie}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'idempotency-key': `fence-${randomUUID()}`,
    },
    body: JSON.stringify({ report_timezone: zone, reason: 'Head office moved' }),
  });

describe('SS-PLAT-537 a report time zone change waits for a BAS being recorded [T-0482]', () => {
  it('SS-PLAT-537 POST /sod/settings waits for the recorder of either company, holding no row or advisory lock', async () => {
    for (const company of companies) {
      let release = () => {};
      let closed = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const fenced = new Promise<void>((r) => (closed = r));
      const recorder = withTenant(db, T, async (trx) => {
        await closeBasRecordingFence(trx, company);
        closed();
        await gate;
      });
      await fenced;
      let done = false;
      const zone = company === companies[0] ? 'Australia/Perth' : 'Australia/Brisbane';
      const res = change(zone).then((r) => {
        done = true;
        return r;
      });
      let waiter: number | undefined;
      for (let i = 0; i < 400 && waiter === undefined && !done; i++) {
        waiter = (
          await tdb.admin.query<{ pid: number }>(
            `SELECT pid FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          )
        ).rows[0]?.pid;
        if (waiter === undefined) await new Promise((r) => setTimeout(r, 25));
      }
      expect(done).toBe(false);
      expect(waiter).toBeDefined();
      const held = (
        await tdb.admin.query<{ locktype: string; mode: string }>(
          `SELECT locktype, mode FROM pg_locks
            WHERE pid = $1 AND granted AND locktype NOT IN ('virtualxid', 'transactionid')`,
          [waiter],
        )
      ).rows;
      // Shared fences of companies earlier in id order may be held; nothing else but read locks.
      expect(
        held.filter(
          (l) =>
            !(l.locktype === 'relation' && l.mode === 'AccessShareLock') &&
            !(l.locktype === 'advisory' && l.mode === 'ShareLock'),
        ),
      ).toEqual([]);
      const zoneNow = (
        await tdb.admin.query<{ z: string }>(
          `SELECT report_timezone AS z FROM app.sod_settings WHERE tenant_id = $1
            ORDER BY set_at DESC, id DESC LIMIT 1`,
          [T],
        )
      ).rows[0]?.z;
      expect(zoneNow).not.toBe(zone);
      release();
      await recorder;
      expect((await res).status).toBe(201);
    }
  }, 60_000);
});
