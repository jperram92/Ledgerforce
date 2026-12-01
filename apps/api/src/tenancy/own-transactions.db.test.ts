/**
 * SS-PLAT-210 / SS-PLAT-212 — @OwnTransactions routes (ADR-0108 and its T-0256 addendum,
 * security review r13 M1, L1, L2, RQ-0196). Real PostgreSQL as lf_app.
 *
 * SS-PLAT-210 (AC-1): TenantInterceptor's per-request refusal. A POST route, or a read route with
 * @SoD, marked @OwnTransactions answers 500 before any SQL: the handler does not run, nothing is
 * written and no audit row appears. A controller-level @OwnTransactions is ignored: the route
 * gets the normal single transaction (and a POST its request audit row). These routes are mounted
 * in a bare Nest module without the bootstrap check (SS-PLAT-211), which would refuse to start.
 *
 * SS-PLAT-212 (AC-3): each TenantTx.run repeats the access check and publishes its result
 * (permissions, step-up) to the handler; an API token whose owner loses the role meanwhile is
 * refused with 403 and a denial audit row, and the run's work does not happen.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Get, Post, SetMetadata, type INestApplication } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import type { Request } from 'express';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';
import { defaultMfaPolicy } from '../authz/mfa.ts';
import { AnyMember, RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { fromBody, SoD } from '../sod/sod.decorator.ts';
import { CLOCK, DB, MFA_POLICY } from '../tokens.ts';
import { OWN_TRANSACTIONS, OwnTransactions } from './own-transactions.decorator.ts';
import { TENANT_RESOLVER, type TenantResolver } from './tenant-resolver.ts';
import { AuditTrail, scope, TenantTx } from './tenant-tx.ts';
import { TenantInterceptor } from './tenant.interceptor.ts';

const A = '01900000-0000-7000-8000-000000025601';
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const VIEWER = id(0x25611); // ar_clerk, loses the role while the handler waits
const STEPPER = id(0x25612); // ar_clerk, session ages past the step-up while the handler waits
const PERM = id(0x25613); // ar_clerk, loses the role; route needs ar.read
const OWNER = id(0x25614); // owner: revokes roles

const ran = { post: false, sod: false, runFn: false };

/** Misused routes (would not boot in createApi: SS-PLAT-211). */
@Controller('t256')
@AnyMember()
class MisuseController {
  constructor(private readonly tx: TenantTx) {}

  @Post('post')
  @OwnTransactions()
  async post(): Promise<{ ok: boolean }> {
    ran.post = true;
    await this.tx.run((trx) =>
      trx
        .insertInto('app.company')
        .values({ name: 'Should not exist', base_currency: 'AUD' })
        .execute(),
    );
    return { ok: true };
  }

  @Get('sod')
  @RequirePermission('ap.bill.approve')
  @SoD('bill.approve', fromBody('id'))
  @OwnTransactions()
  sod(): { ok: boolean } {
    ran.sod = true;
    return { ok: true };
  }
}

/** The decorator on the class (not supported: the interceptor reads the handler only). */
@Controller('t256-class')
@AnyMember()
@SetMetadata(OWN_TRANSACTIONS, true)
class ClassLevelController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
  ) {}

  @Post('write')
  async write(): Promise<{ id: string }> {
    const row = await this.tx
      .get()
      .insertInto('app.company')
      .values({ name: 'Class-level Co', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    this.audit.describe({ entityType: 'company', entityId: row.id });
    return row;
  }

  @Get('read')
  async read(): Promise<{ inTx: boolean; runRefused: boolean }> {
    const inTx = this.tx.get() !== null;
    const runRefused = await this.tx
      .run(async () => false)
      .then(
        () => false,
        (e: unknown) => /only for @OwnTransactions routes/.test(String(e)),
      );
    return { inTx, runRefused };
  }
}

let hold: { reached: () => void; release: Promise<void> } | null = null;
async function pause(): Promise<void> {
  const h = hold;
  if (h) {
    h.reached();
    await h.release;
  }
}
function gate() {
  let release!: () => void;
  let reached!: () => void;
  const waiting = new Promise<void>((r) => {
    reached = r;
  });
  const released = new Promise<void>((r) => {
    release = r;
  });
  hold = { reached, release: released };
  return {
    waiting,
    release: () => {
      hold = null;
      release();
    },
  };
}

/** Correct @OwnTransactions routes that report what the handler sees before and after a run. */
@Controller('t256-own')
class OwnRunController {
  constructor(private readonly tx: TenantTx) {}

  @Get('view')
  @AnyMember()
  @OwnTransactions()
  async view(): Promise<Record<string, boolean>> {
    const has = () => scope().access.permissions.has('ar.read');
    const before = has();
    await pause();
    const inside = await this.tx.run(async () => has());
    return { before, inside, after: has() };
  }

  @Get('step-up')
  @AnyMember()
  @RequireStepUp(300, async () => false)
  @OwnTransactions()
  async stepUp(): Promise<Record<string, boolean>> {
    const before = this.tx.stepUpVerified(300);
    await pause();
    const inside = await this.tx.run(async () => this.tx.stepUpVerified(300));
    return { before, inside, after: this.tx.stepUpVerified(300) };
  }

  @Get('perm')
  @RequirePermission('ar.read')
  @OwnTransactions()
  async perm(): Promise<{ ok: boolean }> {
    await pause();
    await this.tx.run(async () => {
      ran.runFn = true;
    });
    return { ok: true };
  }
}

let tdb: TestDatabase;
let bareDb: Kysely<Database>;
let bare: INestApplication;
let bareUrl: string;
let api: Api;
let queries = 0;
let now = Date.now();
const clock = { now: () => new Date(now) };

const resolver: TenantResolver = {
  async resolve(req: Request) {
    return req.headers.authorization === 'Bearer t256' ? A : null;
  },
};

const count = async (sqlText: string, params: unknown[] = []) =>
  Number((await tdb.admin.query<{ n: string }>(sqlText, params)).rows[0]?.n);
const companies = () =>
  count('SELECT count(*)::text AS n FROM app.company WHERE tenant_id = $1', [A]);
const audits = () =>
  count('SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1', [A]);

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  const seed = createDb(tdb.url('lf_app'), 1);
  await withTenant(seed, A, async (trx) => {
    await trx.insertInto('app.tenant').values({ id: A, name: 'T-0256 Pty Ltd' }).execute();
    for (const [u, role] of [
      [VIEWER, 'ar_clerk'],
      [STEPPER, 'ar_clerk'],
      [PERM, 'ar_clerk'],
      [OWNER, 'owner'],
    ] as const) {
      await trx
        .insertInto('app.app_user')
        .values({ id: u, email: `${u}@t256.test`, display_name: 'U', status: 'active' })
        .execute();
      await trx.insertInto('app.user_role').values({ user_id: u, role }).execute();
    }
  });
  await seed.destroy();

  bareDb = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: tdb.url('lf_app'), max: 2 }),
    }),
    log: (e) => {
      if (e.level === 'query') queries += 1;
    },
  });
  const mod = await Test.createTestingModule({
    controllers: [MisuseController, ClassLevelController],
    providers: [
      { provide: DB, useValue: bareDb },
      { provide: TENANT_RESOLVER, useValue: resolver },
      { provide: CLOCK, useValue: clock },
      { provide: MFA_POLICY, useValue: defaultMfaPolicy },
      TenantTx,
      AuditTrail,
      { provide: APP_INTERCEPTOR, useClass: TenantInterceptor },
    ],
  }).compile();
  bare = mod.createNestApplication({ logger: false });
  await bare.listen(0, '127.0.0.1');
  bareUrl = `http://127.0.0.1:${String((bare.getHttpServer().address() as AddressInfo).port)}`;

  api = await createApi({
    databaseUrl: tdb.url('lf_app'),
    sessions: { clock },
    testControllers: [OwnRunController],
  });
}, 180_000);

afterAll(async () => {
  await (bare as INestApplication | undefined)?.close();
  await (bareDb as Kysely<Database> | undefined)?.destroy();
  await (api as Api | undefined)?.close();
  await (tdb as TestDatabase | undefined)?.close();
});

const bareCall = (method: string, path: string) =>
  fetch(`${bareUrl}${path}`, {
    method,
    headers: {
      authorization: 'Bearer t256',
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify({ id: randomUUID() }) }),
  });

describe('SS-PLAT-210: the interceptor refuses a misused @OwnTransactions route before any work', () => {
  it('SS-PLAT-210 POST + @OwnTransactions: 500, the handler never runs, no SQL, no write, no audit row', async () => {
    const [c0, a0] = [await companies(), await audits()];
    const q0 = queries;
    const res = await bareCall('POST', '/t256/post');
    expect(res.status).toBe(500);
    expect(queries).toBe(q0);
    expect(ran.post).toBe(false);
    expect([await companies(), await audits()]).toEqual([c0, a0]);
  });

  it('SS-PLAT-210 GET + @OwnTransactions + @SoD: 500, the handler never runs, no SQL, no audit row', async () => {
    const a0 = await audits();
    const q0 = queries;
    const res = await bareCall('GET', '/t256/sod');
    expect(res.status).toBe(500);
    expect(queries).toBe(q0);
    expect(ran.sod).toBe(false);
    expect(await audits()).toBe(a0);
  });

  it('SS-PLAT-210 a controller-level @OwnTransactions is ignored: one request transaction, the POST is audited', async () => {
    const [c0, a0] = [await companies(), await audits()];
    const write = await bareCall('POST', '/t256-class/write');
    expect(write.status).toBe(201);
    const { id: companyId } = (await write.json()) as { id: string };
    expect([await companies(), await audits()]).toEqual([c0 + 1, a0 + 1]);
    const row = (
      await tdb.admin.query<{ action: string; entity_id: string }>(
        `SELECT action, entity_id FROM audit.audit_log WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1`,
        [A],
      )
    ).rows[0];
    expect(row).toEqual({ action: 'POST /t256-class/write', entity_id: companyId });

    const read = await bareCall('GET', '/t256-class/read');
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ inTx: true, runRefused: true });
  });
});

async function session(user: string) {
  if (!api.sessions) throw new Error('sessions not configured');
  return api.sessions.create(A, {
    userId: user,
    amr: ['pwd', 'otp'],
    acr: null,
    authTime: new Date(now),
  });
}

const apiCall = (
  method: string,
  path: string,
  auth: { cookie?: string; bearer?: string },
  body?: unknown,
) => {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  if (auth.cookie) h.cookie = `lf_session=${auth.cookie}`;
  if (auth.bearer) h.authorization = `Bearer ${auth.bearer}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};

async function token(user: string, scopes: string[]): Promise<{ id: string; token: string }> {
  const res = await apiCall(
    'POST',
    '/api-tokens',
    { cookie: await session(user) },
    {
      name: 'T-0256',
      scopes,
    },
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string };
}

async function revokeRole(user: string, role: string) {
  const res = await apiCall(
    'POST',
    `/users/${user}/roles/${role}/revoke`,
    { cookie: await session(OWNER) },
    { reason: 'T-0256 role removed during the handler' },
  );
  expect(res.status).toBe(200);
}

describe('SS-PLAT-212: each TenantTx.run checks access again and shows the handler the result', () => {
  it('SS-PLAT-212 a role removed while the handler waits: the run and the rest of the handler see the new permissions', async () => {
    now = Date.now();
    const t = await token(VIEWER, ['ar.read']);
    const g = gate();
    const pending = apiCall('GET', '/t256-own/view', { bearer: t.token });
    await g.waiting;
    try {
      await revokeRole(VIEWER, 'ar_clerk');
    } finally {
      g.release();
    }
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ before: true, inside: false, after: false });
  });

  it('SS-PLAT-212 a step-up that goes stale while the handler waits is no longer reported as verified', async () => {
    now = Date.now();
    const cookie = await session(STEPPER);
    const g = gate();
    const pending = apiCall('GET', '/t256-own/step-up', { cookie });
    await g.waiting;
    now += 6 * 60_000;
    g.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ before: true, inside: false, after: false });
  });

  it('SS-PLAT-212 an API token whose owner loses the role meanwhile: 403, a permission_denied audit row, the run’s work not done', async () => {
    now = Date.now();
    ran.runFn = false;
    const t = await token(PERM, ['ar.read']);
    const g = gate();
    const pending = apiCall('GET', '/t256-own/perm', { bearer: t.token });
    await g.waiting;
    try {
      await revokeRole(PERM, 'ar_clerk');
    } finally {
      g.release();
    }
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden', permission: 'ar.read' });
    expect(ran.runFn).toBe(false);
    const rows = (
      await tdb.admin.query<{ actor_user_id: string; api_token_id: string; entity_id: string }>(
        `SELECT actor_user_id, api_token_id, entity_id FROM audit.audit_log
          WHERE tenant_id = $1 AND action = 'permission_denied' AND actor_user_id = $2`,
        [A, PERM],
      )
    ).rows;
    expect(rows).toEqual([{ actor_user_id: PERM, api_token_id: t.id, entity_id: 'ar.read' }]);
  });
});
