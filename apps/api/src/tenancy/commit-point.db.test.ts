/**
 * SS-PLAT-222 — the request commit point `TenantTx.commit(audit)` (T-0265, ADR-0119, RQ-0201 Q2).
 * Real PostgreSQL as lf_app through createApi with a pool of ONE connection, so any design that
 * took a second pooled connection would hang here (security review r13 F1).
 *
 * - The work before the commit point is durable even when the handler throws afterwards, and it
 *   has its own audit row; the work after it rolls back with the request.
 * - The request goes on in a new transaction on the same backend, still in the tenant's context
 *   (RLS), and a successful request also writes its normal audit row.
 * - The access checks are repeated at the commit point: a step-up that went stale meanwhile is
 *   401 step_up_required after the commit, and the rest of the handler does not run.
 * - Refused (nothing committed) on a read-method route, on an @SoD route, and when the
 *   transaction is already aborted (COMMIT would silently roll back).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Controller, Get, Post } from '@nestjs/common';
import { withTenant, createDb } from '@ledgerforce/db';
import { allowCompanies, createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';
import { AnyMember, RequirePermission, RequireStepUp } from '../authz/permission.decorator.ts';
import { fromBody, SoD } from '../sod/sod.decorator.ts';
import { CommitPoint } from './commit-point.decorator.ts';
import { OwnTransactions } from './own-transactions.decorator.ts';
import { AuditTrail, TenantTx } from './tenant-tx.ts';

const A = '01900000-0000-7000-8000-000000026501';
const MEMBER = '01900000-0000-7000-8000-000000026511';
const APPROVER = '01900000-0000-7000-8000-000000026512';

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

const ran = { afterCommit: false };

const refusal = (e: unknown) => (e instanceof Error ? e.message : String(e));

@Controller('t265')
class CommitPointController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
  ) {}

  private async company(name: string): Promise<string> {
    const row = await this.tx
      .get()
      .insertInto('app.company')
      .values({ name, base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  private async backend(): Promise<number> {
    const r = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(this.tx.get());
    return Number(r.rows[0]?.pid);
  }

  @Post('then-throw')
  @AnyMember()
  @CommitPoint('ADR-0119 test route')
  async thenThrow(): Promise<never> {
    const first = await this.company(`Kept ${randomUUID()}`);
    await this.tx.commit({ entityType: 'company', entityId: first, after: { kept: true } });
    await this.company('Rolled back after the commit point');
    throw new Error('the handler fails after the commit point');
  }

  @Post('ok')
  @AnyMember()
  @CommitPoint('ADR-0119 test route')
  async ok(): Promise<Record<string, unknown>> {
    const pid0 = await this.backend();
    const first = await this.company(`First ${randomUUID()}`);
    await this.tx.commit({ entityType: 'company', entityId: first });
    const tenant = await sql<{
      t: string;
    }>`SELECT current_setting('app.tenant_id', true) AS t`.execute(this.tx.get());
    const second = await this.company(`Second ${randomUUID()}`);
    this.audit.describe({ entityType: 'company', entityId: second });
    return {
      first,
      second,
      sameBackend: pid0 === (await this.backend()),
      tenant: tenant.rows[0]?.t,
    };
  }

  @Post('step-up')
  @AnyMember()
  @CommitPoint('ADR-0119 test route')
  @RequireStepUp(300)
  async stepUp(): Promise<{ ok: true }> {
    const first = await this.company(`Before stale ${randomUUID()}`);
    await pause();
    await this.tx.commit({ entityType: 'company', entityId: first });
    ran.afterCommit = true;
    await this.company('Never written: the step-up went stale');
    return { ok: true };
  }

  @Get('read')
  @AnyMember()
  async read(): Promise<{ refused: string }> {
    return this.tx.commit({ entityType: 'request' }).then(
      () => ({ refused: '' }),
      (e: unknown) => ({ refused: refusal(e) }),
    );
  }

  @Post('sod')
  @RequirePermission('ap.bill.approve')
  @SoD('bill.approve', fromBody('id'))
  async sod(): Promise<{ refused: string }> {
    await this.company(`SoD route ${randomUUID()}`);
    return this.tx.commit({ entityType: 'request' }).then(
      () => ({ refused: '' }),
      (e: unknown) => ({ refused: refusal(e) }),
    );
  }

  @Post('aborted')
  @AnyMember()
  @CommitPoint('ADR-0119 test route')
  async aborted(): Promise<{ refused: string }> {
    await this.company(`Before the failed statement ${randomUUID()}`);
    try {
      await sql`SELECT 1 / 0`.execute(this.tx.get());
    } catch {
      // swallowed on purpose: the transaction is now aborted
    }
    return this.tx.commit({ entityType: 'request' }).then(
      () => ({ refused: '' }),
      (e: unknown) => ({ refused: refusal(e) }),
    );
  }

  /** Undeclared (r15 M1): a mutating route without @CommitPoint has no commit point. */
  @Post('undeclared')
  @AnyMember()
  async undeclared(): Promise<{ ok: true }> {
    await this.company(`Undeclared ${randomUUID()}`);
    await this.tx.commit({ entityType: 'request' });
    return { ok: true };
  }

  @Post('savepoint-open')
  @AnyMember()
  @CommitPoint('ADR-0119 test route')
  async savepointOpen(): Promise<{ ok: true }> {
    await this.company(`Savepoint open ${randomUUID()}`);
    await sql`SAVEPOINT t265_open`.execute(this.tx.get());
    await this.tx.commit({ entityType: 'request' });
    return { ok: true };
  }

  @Post('savepoint-closed')
  @AnyMember()
  @CommitPoint('ADR-0119 test route')
  async savepointClosed(): Promise<{ ok: true }> {
    const trx = this.tx.get();
    await sql`SAVEPOINT t265_a`.execute(trx);
    await sql`SAVEPOINT t265_b`.execute(trx);
    await sql`RELEASE SAVEPOINT t265_a`.execute(trx); // releases b too
    await sql`SAVEPOINT t265_c`.execute(trx);
    await sql`ROLLBACK TO SAVEPOINT t265_c`.execute(trx); // c stays open
    await sql`RELEASE t265_c`.execute(trx);
    const id = await this.company(`Savepoints closed ${randomUUID()}`);
    await this.tx.commit({ entityType: 'company', entityId: id });
    throw new Error('after the commit point');
  }
}

/** r15 L3: an @OwnTransactions route has no request transaction and so no commit point. */
@Controller('t265-own')
class OwnCommitController {
  constructor(private readonly tx: TenantTx) {}

  @Get('commit')
  @AnyMember()
  @OwnTransactions()
  async commit(): Promise<{ refused: string }> {
    return this.tx.commit({ entityType: 'request' }).then(
      () => ({ refused: '' }),
      (e: unknown) => ({ refused: refusal(e) }),
    );
  }
}

let tdb: TestDatabase;
let api: Api;
let now = Date.now();
const clock = { now: () => new Date(now) };

const names = async (like: string) =>
  (
    await tdb.admin.query<{ name: string }>(
      'SELECT name FROM app.company WHERE tenant_id = $1 AND name LIKE $2 ORDER BY name',
      [A, like],
    )
  ).rows.map((r) => r.name);
const auditRows = async (action: string) =>
  (
    await tdb.admin.query<{ entity_type: string; entity_id: string | null; after: unknown }>(
      'SELECT entity_type, entity_id, after FROM audit.audit_log WHERE tenant_id = $1 AND action = $2 ORDER BY id',
      [A, action],
    )
  ).rows;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  const seed = createDb(tdb.url('lf_app'), 1);
  await withTenant(seed, A, (trx) =>
    trx.insertInto('app.tenant').values({ id: A, name: 'T-0265 Pty Ltd' }).execute(),
  );
  await allowCompanies(tdb.admin, A); // the routes under test add companies (ADR-0150)
  await withTenant(seed, A, async (trx) => {
    for (const [u, role] of [
      [MEMBER, 'ar_clerk'],
      [APPROVER, 'owner'],
    ] as const) {
      await trx
        .insertInto('app.app_user')
        .values({ id: u, email: `${u}@t265.test`, display_name: 'U', status: 'active' })
        .execute();
      await trx.insertInto('app.user_role').values({ user_id: u, role }).execute();
    }
  });
  await seed.destroy();
  api = await createApi({
    databaseUrl: tdb.url('lf_app'),
    poolSize: 1,
    sessions: { clock },
    testControllers: [CommitPointController, OwnCommitController],
  });
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (tdb as TestDatabase | undefined)?.close();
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

async function post(path: string, cookie: string, body: unknown = {}) {
  const res = await fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: {
      'sec-fetch-site': 'same-origin',
      cookie: `lf_session=${cookie}`,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Record<string, unknown> };
}

describe('SS-PLAT-222 r15: the commit point only where declared, never across an open savepoint', () => {
  it('SS-PLAT-222 M1 an undeclared POST calling commit is refused and commits nothing', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const res = await post('/t265/undeclared', cookie);
    expect(res.status).toBe(500);
    expect(await names('Undeclared %')).toEqual([]);
    expect(await auditRows('POST /t265/undeclared')).toEqual([]);
  });

  it('SS-PLAT-222 L3 an @OwnTransactions route has no commit point', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const res = await fetch(`${api.url}/t265-own/commit`, {
      headers: { 'sec-fetch-site': 'same-origin', cookie: `lf_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { refused: string }).refused).toMatch(/commit point/);
  });

  it('SS-PLAT-222 L1 refused while a savepoint is open: nothing is committed', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const res = await post('/t265/savepoint-open', cookie);
    expect(res.status).toBe(500);
    expect(await names('Savepoint open %')).toEqual([]);
    expect(await auditRows('POST /t265/savepoint-open')).toEqual([]);
  });

  it('SS-PLAT-222 L1 savepoints released (directly, through an outer one, or after ROLLBACK TO) allow the commit', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const res = await post('/t265/savepoint-closed', cookie);
    expect(res.status).toBe(500);
    expect(await names('Savepoints closed %')).toHaveLength(1);
    expect(await auditRows('POST /t265/savepoint-closed')).toHaveLength(1);
  });
});

describe('SS-PLAT-222: the request commit point keeps the work before it', () => {
  it('SS-PLAT-222 the handler throws after the commit point: the work before it stays, with its own audit row; the work after it is rolled back', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const res = await post('/t265/then-throw', cookie);
    expect(res.status).toBe(500);
    const kept = await names('Kept %');
    expect(kept).toHaveLength(1);
    expect(await names('Rolled back%')).toEqual([]);
    const rows = await auditRows('POST /t265/then-throw');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_type: 'company',
      after: { kept: true, commit_point: true },
    });
  });

  it('SS-PLAT-222 a successful request goes on in the tenant context on the same backend and writes both audit rows', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const res = await post('/t265/ok', cookie);
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ sameBackend: true, tenant: A });
    const rows = await auditRows('POST /t265/ok');
    expect(rows.map((r) => r.entity_id)).toEqual([res.json['first'], res.json['second']]);
    // r15 L2: the commit-point row is marked; the request's final row is not.
    expect(rows.map((r) => r.after)).toEqual([{ commit_point: true }, null]);
  });

  it('SS-PLAT-222 the access checks run again at the commit point: a step-up gone stale is 401 and the rest of the handler does not run', async () => {
    now = Date.now();
    ran.afterCommit = false;
    const cookie = await session(MEMBER);
    const g = gate();
    const pending = post('/t265/step-up', cookie);
    await g.waiting;
    now += 6 * 60_000;
    g.release();
    const res = await pending;
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: 'step_up_required' });
    expect(ran.afterCommit).toBe(false);
    expect(await names('Never written%')).toEqual([]);
    // The work before the commit point was committed with its audit row.
    expect(await names('Before stale %')).toHaveLength(1);
    expect(await auditRows('POST /t265/step-up')).toHaveLength(1);
  });

  it('SS-PLAT-222 refused on a read-method route, on an @SoD route and on an aborted transaction; nothing is committed', async () => {
    now = Date.now();
    const cookie = await session(MEMBER);
    const read = await fetch(`${api.url}/t265/read`, {
      headers: { 'sec-fetch-site': 'same-origin', cookie: `lf_session=${cookie}` },
    });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { refused: string }).refused).toMatch(/commit point/);

    const approver = await session(APPROVER);
    const sod = await post('/t265/sod', approver, { id: randomUUID() });
    expect(sod.status).toBe(201);
    expect(String(sod.json['refused'])).toMatch(/commit point/);
    expect(await names('SoD route %')).toHaveLength(1); // committed once, by the request

    const aborted = await post('/t265/aborted', cookie);
    expect(aborted.status).toBe(500);
    expect(await names('Before the failed statement %')).toEqual([]);
    expect(await auditRows('POST /t265/aborted')).toEqual([]);
  });
});
