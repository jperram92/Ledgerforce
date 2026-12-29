/**
 * SS-PLAT-537 (API part; T-0482, T-0457 security re-review 3, DL-1677, DL-1746): the report time
 * zone (`sod_settings.report_timezone`) decides on which day a note counts as held and a lodgement
 * as recorded, and the BAS recorder reads it in many statements. So `POST /sod/settings` holds the
 * BAS recording fence in SHARE mode for every company of the tenant (in id order) before it reads
 * or writes anything else of its own: a settings change waits while a lodged BAS is being
 * recorded, and while it waits it holds no row or advisory lock, only the shared catalogue and
 * table read locks a request takes (which a recorder never waits for).
 *
 * Security review 1 (DL-1769):
 * - L2: two changes that wait together do not overwrite each other. After the fence, an exclusive
 *   per-tenant lock serialises them, and each applies only the fields it sent to the settings it
 *   then reads.
 * - L3: the body is validated first, and the fence is taken only when the time zone really
 *   changes. A threshold change or an invalid body answers at once during a recording. The wait
 *   is bounded: past it the answer is 409 bas_recording_in_progress, "A BAS is being recorded;
 *   try again in a moment."
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { closeBasRecordingFence, createDb, withTenant, type Database } from '@ledgerforce/db';
import { allowCompanies, createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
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
  await allowCompanies(tdb.admin, T); // two companies in one tenant (ADR-0150)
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

const post = (body: Record<string, unknown>) =>
  fetch(`${api.url}/sod/settings`, {
    method: 'POST',
    headers: {
      cookie: `lf_session=${cookie}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'idempotency-key': `fence-${randomUUID()}`,
    },
    body: JSON.stringify({ reason: 'Head office moved', ...body }),
  });
const change = (zone: string) => post({ report_timezone: zone });

/** A stand-in recorder holding the company's fence until released. */
async function holdRecorder(company: string) {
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
  return async () => {
    release();
    await recorder;
  };
}
const latest = async (n = 1) =>
  (
    await tdb.admin.query<{
      report_timezone: string;
      small_team_mode: boolean;
      bill_self_approval_threshold: string;
    }>(
      `SELECT report_timezone, small_team_mode, bill_self_approval_threshold::text
         FROM app.sod_settings WHERE tenant_id = $1 ORDER BY set_at DESC, id DESC LIMIT $2`,
      [T, n],
    )
  ).rows;
/** Settles within `ms`, or 'pending' (a bound for a broken test, not a sleep deciding success). */
const within = <R>(p: Promise<R>, ms: number) =>
  Promise.race([p, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);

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

describe('SS-PLAT-537 security review 1: no lost update, fence only for a zone change, bounded wait [T-0482]', () => {
  it('SS-PLAT-537 L3: during a recording a threshold change answers 201 and an invalid body 400, at once', async () => {
    const release = await holdRecorder(companies[0] ?? '');
    try {
      const ok = await within(post({ thresholds: { bill_self_approval: '1500' } }), 5_000);
      expect(ok === 'pending' ? 'pending' : ok.status).toBe(201);
      const bad = await within(post({ thresholds: { bill_self_approval: 'x' } }), 5_000);
      expect(bad === 'pending' ? 'pending' : bad.status).toBe(400);
    } finally {
      await release();
    }
  }, 60_000);

  it('SS-PLAT-537 L2: two changes of different fields sent together during a recording both stay', async () => {
    const release = await holdRecorder(companies[1] ?? '');
    const a = post({ report_timezone: 'Australia/Adelaide', small_team_mode: true });
    const b = post({
      report_timezone: 'Australia/Adelaide',
      thresholds: { bill_self_approval: '2500' },
    });
    // Both are waiting for the recording before it ends.
    for (let i = 0; i < 400; i++) {
      const n = (
        await tdb.admin.query<{ n: number }>(
          `SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
        )
      ).rows[0]?.n;
      if (n === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await release();
    expect([(await a).status, (await b).status]).toEqual([201, 201]);
    expect((await latest())[0]).toEqual({
      report_timezone: 'Australia/Adelaide',
      small_team_mode: true,
      bill_self_approval_threshold: '2500.0000',
    });
  }, 60_000);

  it('SS-PLAT-537 L2: two changes of the same field sent together both commit, one after the other', async () => {
    const release = await holdRecorder(companies[0] ?? '');
    const a = post({ report_timezone: 'Australia/Darwin' });
    const b = post({ report_timezone: 'Australia/Hobart' });
    for (let i = 0; i < 400; i++) {
      const n = (
        await tdb.admin.query<{ n: number }>(
          `SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
        )
      ).rows[0]?.n;
      if (n === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await release();
    expect([(await a).status, (await b).status]).toEqual([201, 201]);
    const [last, before] = await latest(2);
    expect(new Set([last?.report_timezone, before?.report_timezone])).toEqual(
      new Set(['Australia/Darwin', 'Australia/Hobart']),
    );
    // Neither wrote back an older copy of the other fields.
    for (const r of [last, before]) {
      expect(r).toMatchObject({ small_team_mode: true, bill_self_approval_threshold: '2500.0000' });
    }
  }, 60_000);

  it('SS-PLAT-537 L2: two full forms, as the settings page sends them, each changing one field, both stay', async () => {
    const now = (await (
      await fetch(`${api.url}/sod/settings`, { headers: { cookie: `lf_session=${cookie}` } })
    ).json()) as {
      small_team_mode: boolean;
      thresholds: Record<string, string>;
      report_timezone: string;
    };
    const zone =
      now.report_timezone === 'Australia/Brisbane' ? 'Australia/Sydney' : 'Australia/Brisbane';
    const release = await holdRecorder(companies[0] ?? '');
    const a = post({
      thresholds: now.thresholds,
      small_team_mode: !now.small_team_mode,
      report_timezone: zone,
    });
    const b = post({
      thresholds: { ...now.thresholds, journal_approval: '7777' },
      small_team_mode: now.small_team_mode,
      report_timezone: zone,
    });
    for (let i = 0; i < 400; i++) {
      const n = (
        await tdb.admin.query<{ n: number }>(
          `SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
        )
      ).rows[0]?.n;
      if (n === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await release();
    expect([(await a).status, (await b).status]).toEqual([201, 201]);
    const last = (
      await tdb.admin.query<{
        small_team_mode: boolean;
        journal_approval_threshold: string;
        report_timezone: string;
      }>(
        `SELECT small_team_mode, journal_approval_threshold::text, report_timezone
           FROM app.sod_settings WHERE tenant_id = $1 ORDER BY set_at DESC, id DESC LIMIT 1`,
        [T],
      )
    ).rows[0];
    expect(last).toEqual({
      small_team_mode: !now.small_team_mode,
      journal_approval_threshold: '7777.0000',
      report_timezone: zone,
    });
  }, 60_000);

  it('SS-PLAT-537 L3: a zone change waits at most the bound, then 409 with a clear message', async () => {
    const release = await holdRecorder(companies[1] ?? '');
    try {
      const r = await post({ report_timezone: 'Australia/Perth' });
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({
        error: 'bas_recording_in_progress',
        message: 'A BAS is being recorded; try again in a moment.',
      });
    } finally {
      await release();
    }
    expect((await latest())[0]?.report_timezone).not.toBe('Australia/Perth');
  }, 60_000);
});
