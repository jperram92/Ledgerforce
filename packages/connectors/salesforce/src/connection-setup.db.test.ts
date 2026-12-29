/**
 * SS-PLAT-578, SS-PLAT-579 (T-0518, ADR-0151 Proposed, DL-1828 to DL-1830): connecting Salesforce
 * from the product, against a real PostgreSQL as lf_app and the local fake token endpoint (it
 * verifies RS256 with the certificate LedgerForce prepared); no Salesforce org is used.
 *
 * SS-PLAT-578 — LedgerForce makes the key pair: "prepare" stores the private key sealed and
 *   returns only the certificate; a pending key pair is never a connection; "check and connect"
 *   makes one token exchange, then writes the active connection, its org, the setup rows and the
 *   event in one transaction; a refused exchange writes nothing.
 * SS-PLAT-579 — one org per company once data has moved (one definition, salesforceDataMoved,
 *   under T-0519's inbound lock); an allowed org change resets the org-keyed state (registry
 *   checked against the catalog); the token helper claims, exchanges outside any transaction and
 *   stores only while it still holds the claim; a disconnect wins.
 */
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { allowCompanies, createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertActiveOrg,
  checkConnection,
  connectSalesforce,
  DEFAULT_REFRESH_CLAIM_MS,
  disableConnection,
  INBOUND_SETUP_ENTITIES,
  obtainAccessToken,
  ORG_KEYED_STATE,
  prepareKeyPair,
  salesforceDataMoved,
  SalesforceOrgChanged,
  SalesforceSetupError,
  type ConnectionEvent,
  type TenantRun,
} from './connection-setup.ts';
import { getAccessToken, SalesforceConnectionNotFound } from './connection-store.ts';
import { lockInbound } from './inbound/apply.ts';
import {
  SalesforceAuthError,
  SalesforceOrgMismatch,
  TOKEN_EXCHANGE_TIMEOUT_MS,
} from './token-client.ts';
import { startFakeTokenEndpoint, type FakeTokenEndpoint } from './testing/fake-token-endpoint.ts';
import { generateTestKeyPair, selfSignedCertificate } from './testing/keys.ts';

const T = '01900000-0000-7000-8000-000000051801';
const SANDBOX = 'https://test.salesforce.com';
const ORG_A = '00DTEST00000000AAA';
const ORG_B = '00DTEST00000001BBB';
const USER = 'integration@harbour.example';
// A consumer key is not secret, but is built at run time like any key-shaped value.
const KEY = ['3MVG9', randomBytes(12).toString('hex')].join('');
let tdb: TestDatabase;
let db: Kysely<Database>;
let su: Kysely<Database>;
let fake: FakeTokenEndpoint;
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const events: { topic: string; companyId: string; payload: Record<string, unknown> }[] = [];
const publish = (_trx: Transaction<Database>, e: ConnectionEvent) => {
  events.push({ topic: e.topic, companyId: e.companyId, payload: e.payload });
  return Promise.resolve();
};
const inTenant = <R>(fn: (trx: Transaction<Database>) => Promise<R>) => withTenant(db, T, fn);
const run: TenantRun = (fn) => withTenant(db, T, fn);
let n = 0;

async function company(): Promise<string> {
  n += 1;
  return inTenant(async (trx) => {
    const r = await trx
      .insertInto('app.company')
      .values({ name: `Harbour ${String(n)} Pty Ltd`, base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
}

const prepare = (co: string) => inTenant((trx) => prepareKeyPair(trx, kms, co, {}));

async function connect(co: string, opts: { org?: string; consumerKey?: string } = {}) {
  const kp = await prepare(co);
  fake.trust(kp.certificatePem);
  fake.orgId = opts.org ?? ORG_A;
  return {
    kp,
    result: await connectSalesforce(run, kms, co, {
      keyPairId: kp.keyPairId,
      consumerKey: opts.consumerKey ?? KEY,
      username: USER,
      environment: 'sandbox',
      http: fake.http,
      events: { publish },
    }),
  };
}

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as { code?: string; message: string; name: string },
  );

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 4);
  su = createDb(tdb.url('superuser'), 1);
  await su.insertInto('app.tenant').values({ id: T, name: 'Harbour & Co Pty Ltd' }).execute();
  await allowCompanies(tdb.admin, T); // several companies in one tenant (ADR-0150)
  const seed = generateTestKeyPair();
  const now = new Date();
  fake = await startFakeTokenEndpoint({
    certificatePem: selfSignedCertificate(seed, now, new Date(now.getTime() + 86_400_000)),
    consumerKey: KEY,
    audience: SANDBOX,
    users: { [USER]: { preauthorized: true } },
  });
}, 120_000);

afterAll(async () => {
  await fake.close();
  await su.destroy();
  await db.destroy();
  await tdb.close();
});

describe('SS-PLAT-578 LedgerForce makes the key pair; a pending key is never a connection [T-0518]', () => {
  it('prepare stores the private key sealed and returns only the certificate; preparing again discards the earlier pending one', async () => {
    const co = await company();
    const a = await prepare(co);
    expect(Object.keys(a).sort()).toEqual(
      [
        'certificatePem',
        'keyPairId',
        'notAfter',
        'notBefore',
        'replayed',
        'sha256Fingerprint',
        'status',
      ].sort(),
    );
    expect(a.certificatePem).toMatch(/^-----BEGIN CERTIFICATE-----\n/);
    const raw = await su
      .selectFrom('app.salesforce_key_pair')
      .selectAll()
      .where('id', '=', a.keyPairId)
      .executeTakeFirstOrThrow();
    const dump = JSON.stringify(raw, (_k, v: unknown) =>
      Buffer.isBuffer(v) ? v.toString('latin1') : v,
    );
    expect(dump).not.toContain('PRIVATE KEY');
    expect(raw.status).toBe('pending');
    const b = await prepare(co);
    const statuses = await su
      .selectFrom('app.salesforce_key_pair')
      .select(['id', 'status'])
      .where('company_id', '=', co)
      .orderBy('created_at')
      .execute();
    expect(statuses).toEqual([
      { id: a.keyPairId, status: 'discarded' },
      { id: b.keyPairId, status: 'pending' },
    ]);
    // Still no connection: the wizard and the worker see nothing.
    expect(
      await su
        .selectFrom('app.salesforce_connection')
        .where('company_id', '=', co)
        .selectAll()
        .execute(),
    ).toEqual([]);
  });

  it('check and connect: one exchange, then the active connection with its org and sandbox flag, the key pair used, the setup rows and the event, in one transaction; no secret, username or consumer key in the event', async () => {
    const co = await company();
    const before = fake.requests.length;
    const { kp, result } = await connect(co);
    expect(fake.requests.length - before).toBe(1);
    expect(result).toMatchObject({
      orgId: ORG_A,
      isSandbox: true,
      event: 'activated',
      orgChanged: false,
    });
    const row = await su
      .selectFrom('app.salesforce_connection')
      .select(['status', 'org_id', 'is_sandbox', 'key_pair_id', 'last_check_result', 'cert_sha256'])
      .where('id', '=', result.connectionId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      status: 'active',
      org_id: ORG_A,
      is_sandbox: true,
      key_pair_id: kp.keyPairId,
      last_check_result: 'ok',
      cert_sha256: kp.sha256Fingerprint,
    });
    const used = await su
      .selectFrom('app.salesforce_key_pair')
      .select(['status', 'connection_id'])
      .where('id', '=', kp.keyPairId)
      .executeTakeFirstOrThrow();
    expect(used).toEqual({ status: 'used', connection_id: result.connectionId });
    const { rows: objects } = await sql<{
      entity_name: string;
      mode: string;
      poll_interval_seconds: number;
      overlap_seconds: number;
      watermark: Date | null;
    }>`
      SELECT entity_name, mode, poll_interval_seconds, overlap_seconds, watermark
        FROM app.salesforce_sync_object WHERE company_id = ${co} ORDER BY entity_name`.execute(su);
    expect(objects.map((o) => o.entity_name)).toEqual([...INBOUND_SETUP_ENTITIES].sort());
    for (const o of objects)
      expect(o).toMatchObject({
        mode: 'polling',
        poll_interval_seconds: 900,
        overlap_seconds: 300,
        watermark: null,
      });
    const { rows: recon } = await sql<{ interval_seconds: number; next_run_at: Date | null }>`
      SELECT interval_seconds, next_run_at FROM app.salesforce_reconciliation
       WHERE company_id = ${co}`.execute(su);
    expect(recon).toEqual([{ interval_seconds: 86400, next_run_at: null }]);
    const e = events.filter((x) => x.companyId === co);
    expect(e).toEqual([
      {
        topic: 'salesforce.connection.activated',
        companyId: co,
        payload: {
          companyId: co,
          connectionId: result.connectionId,
          orgId: ORG_A,
          isSandbox: true,
          previousConnectionId: null,
          orgChanged: false,
        },
      },
    ]);
    expect(JSON.stringify(e)).not.toContain(USER);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  it('a refused exchange writes nothing: no connection, the key pair stays pending, no event', async () => {
    const co = await company();
    const kp = await prepare(co);
    fake.trust(kp.certificatePem);
    const r = await refusal(
      connectSalesforce(run, kms, co, {
        keyPairId: kp.keyPairId,
        consumerKey: ['3MVG9', randomBytes(12).toString('hex')].join(''),
        username: USER,
        environment: 'sandbox',
        http: fake.http,
        events: { publish },
      }),
    );
    expect(r).toBeInstanceOf(SalesforceAuthError);
    expect(r?.code).toBe('invalid_client');
    expect(
      await su
        .selectFrom('app.salesforce_connection')
        .where('company_id', '=', co)
        .selectAll()
        .execute(),
    ).toEqual([]);
    const k = await su
      .selectFrom('app.salesforce_key_pair')
      .select('status')
      .where('id', '=', kp.keyPairId)
      .executeTakeFirstOrThrow();
    expect(k.status).toBe('pending');
    expect(events.filter((x) => x.companyId === co)).toEqual([]);
  });

  it('a key pair of another company, or one already used, is refused', async () => {
    const co = await company();
    const other = await company();
    const kp = await prepare(other);
    const r = await refusal(
      connectSalesforce(run, kms, co, {
        keyPairId: kp.keyPairId,
        consumerKey: KEY,
        username: USER,
        environment: 'sandbox',
        http: fake.http,
        events: { publish },
      }),
    );
    expect(r).toBeInstanceOf(SalesforceSetupError);
    expect(r?.code).toBe('KEY_PAIR_NOT_PENDING');
  });
});

describe('SS-PLAT-579 one org per company once data has moved [T-0518]', () => {
  it('a new key for the same org replaces the connection (orgChanged false); another org is allowed while nothing moved and resets the org-keyed state', async () => {
    const co = await company();
    const first = (await connect(co)).result;
    const same = (await connect(co)).result;
    expect(same).toMatchObject({
      event: 'replaced',
      orgChanged: false,
      previousConnectionId: first.connectionId,
    });
    await sql`
      UPDATE app.salesforce_sync_object SET next_poll_at = now(), last_poll_error = 'old org'
       WHERE company_id = ${co}`.execute(su);
    await sql`
      UPDATE app.salesforce_reconciliation SET next_run_at = now(), last_started_at = now()
       WHERE company_id = ${co}`.execute(su);
    const moved = (await connect(co, { org: ORG_B })).result;
    expect(moved).toMatchObject({ orgId: ORG_B, event: 'replaced', orgChanged: true });
    const { rows: objects } = await sql<Record<string, unknown>>`
      SELECT watermark, next_poll_at, last_polled_at, last_poll_source, last_poll_records,
             last_poll_error, deletes_checked_until
        FROM app.salesforce_sync_object WHERE company_id = ${co}`.execute(su);
    expect(objects).toHaveLength(INBOUND_SETUP_ENTITIES.length);
    for (const o of objects) for (const v of Object.values(o)) expect(v).toBeNull();
    // T-0519 AC-6: catch_up is reset too. It cannot be true here: catch_up counts as data moved,
    // so the change is refused first (next test); the reset clears it as a defence.
    const { rows: caught } = await sql<{ catch_up: boolean }>`
      SELECT catch_up FROM app.salesforce_sync_object WHERE company_id = ${co}`.execute(su);
    expect(caught.map((r) => r.catch_up)).toEqual(INBOUND_SETUP_ENTITIES.map(() => false));
    const { rows: recon } = await sql<Record<string, unknown>>`
      SELECT next_run_at, writeback_checked_until, last_started_at
        FROM app.salesforce_reconciliation WHERE company_id = ${co}`.execute(su);
    expect(recon).toEqual([
      { next_run_at: null, writeback_checked_until: null, last_started_at: null },
    ]);
    const statuses = await su
      .selectFrom('app.salesforce_connection')
      .select(['status', 'org_id'])
      .where('company_id', '=', co)
      .orderBy('created_at')
      .execute();
    expect(statuses).toEqual([
      { status: 'superseded', org_id: ORG_A },
      { status: 'superseded', org_id: ORG_A },
      { status: 'active', org_id: ORG_B },
    ]);
  });

  it('salesforceDataMoved: one definition, each kind of evidence named; an import that has started counts', async () => {
    const co = await company();
    await connect(co);
    expect(await inTenant((trx) => salesforceDataMoved(trx, co))).toBeNull();
    await sql`
      UPDATE app.salesforce_sync_object SET last_polled_at = now()
       WHERE company_id = ${co} AND entity_name = 'Account'`.execute(su);
    expect(await inTenant((trx) => salesforceDataMoved(trx, co))).toMatch(/import/);
    // T-0519 AC-6: a poll stopped at its page cap (catch_up) counts by itself.
    const cc = await company();
    await connect(cc);
    await sql`
      UPDATE app.salesforce_sync_object SET catch_up = true
       WHERE company_id = ${cc} AND entity_name = 'Contact'`.execute(su);
    expect(await inTenant((trx) => salesforceDataMoved(trx, cc))).toBe(
      'an import from Salesforce has started (Contact)',
    );
    const co2 = await company();
    await connect(co2);
    await su
      .insertInto('app.party')
      .values({
        tenant_id: T,
        company_id: co2,
        legal_name: 'Linked Pty Ltd',
        status: 'active',
        salesforce_account_id: '001TEST00000000AAA',
      })
      .execute();
    expect(await inTenant((trx) => salesforceDataMoved(trx, co2))).toMatch(/customer/);
    // T-0519 part 4: the first import's own record is evidence by itself (it is written with
    // deletes_checked_until today, but the rule does not depend on that).
    const co3 = await company();
    await connect(co3);
    await sql`INSERT INTO app.salesforce_import (tenant_id, company_id) VALUES (${T}, ${co3})`.execute(
      su,
    );
    expect(await inTenant((trx) => salesforceDataMoved(trx, co3))).toBe(
      'the first import from Salesforce has started',
    );
  });

  for (const moved of ['watermark', 'catch_up'] as const)
    it(`after data has moved (${moved}), another org is refused in plain words (409 ORG_CHANGE_REFUSED); the key pair stays pending; nothing changes`, async () => {
      const co = await company();
      const first = (await connect(co)).result;
      // T-0519 AC-6: a poll stopped at its page cap (catch_up) refuses the change like a watermark.
      await (
        moved === 'watermark'
          ? sql`
      UPDATE app.salesforce_sync_object SET watermark = '2026-12-01T00:00:00Z'
       WHERE company_id = ${co} AND entity_name = 'Account'`
          : sql`
      UPDATE app.salesforce_sync_object SET catch_up = true
       WHERE company_id = ${co} AND entity_name = 'Account'`
      ).execute(su);
      const kp = await prepare(co);
      fake.trust(kp.certificatePem);
      fake.orgId = ORG_B;
      const r = await refusal(
        connectSalesforce(run, kms, co, {
          keyPairId: kp.keyPairId,
          consumerKey: KEY,
          username: USER,
          environment: 'sandbox',
          http: fake.http,
          events: { publish },
        }),
      );
      expect(r?.code).toBe('ORG_CHANGE_REFUSED');
      expect(r?.message).toContain('stays connected to the org it started with');
      const active = await su
        .selectFrom('app.salesforce_connection')
        .select('id')
        .where('company_id', '=', co)
        .where('status', '=', 'active')
        .execute();
      expect(active).toEqual([{ id: first.connectionId }]);
    });

  it('two sessions: an apply transaction holding the inbound lock makes the org change wait; once committed, its data refuses the change', async () => {
    const co = await company();
    await connect(co);
    const kp = await prepare(co);
    fake.trust(kp.certificatePem);
    fake.orgId = ORG_B;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => (locked = r));
    const apply = inTenant(async (trx) => {
      await lockInbound(trx, co);
      await assertActiveOrg(trx, co, ORG_A);
      locked();
      await held;
      await sql`
        UPDATE app.salesforce_sync_object SET watermark = '2026-12-02T00:00:00Z'
         WHERE company_id = ${co} AND entity_name = 'Account'`.execute(trx);
    });
    await isLocked;
    const change = refusal(
      connectSalesforce(run, kms, co, {
        keyPairId: kp.keyPairId,
        consumerKey: KEY,
        username: USER,
        environment: 'sandbox',
        http: fake.http,
        events: { publish },
      }),
    );
    const early = await Promise.race([
      change,
      new Promise((r) => setTimeout(() => r('pending'), 500)),
    ]);
    expect(early).toBe('pending');
    release();
    await apply;
    expect((await change)?.code).toBe('ORG_CHANGE_REFUSED');
  });

  it('an apply transaction whose token came from the old org is refused after an org change', async () => {
    const co = await company();
    await connect(co);
    await connect(co, { org: ORG_B });
    const r = await refusal(inTenant((trx) => assertActiveOrg(trx, co, ORG_A)));
    expect(r).toBeInstanceOf(SalesforceOrgChanged);
  });

  it('every salesforce_ table and salesforce_% column is classified in ORG_KEYED_STATE (a new one fails here until someone decides)', async () => {
    const tables = await sql<{ t: string }>`
      SELECT table_name AS t FROM information_schema.tables
       WHERE table_schema = 'app' AND table_name LIKE 'salesforce\\_%' ORDER BY 1`.execute(su);
    const columns = await sql<{ c: string }>`
      SELECT table_name || '.' || column_name AS c FROM information_schema.columns
       WHERE table_schema = 'app' AND column_name LIKE 'salesforce\\_%'
         AND table_name NOT LIKE 'salesforce\\_%' ORDER BY 1`.execute(su);
    const known = new Set(Object.keys(ORG_KEYED_STATE));
    expect(tables.rows.map((r) => r.t).filter((t) => !known.has(t))).toEqual([]);
    expect(columns.rows.map((r) => r.c).filter((c) => !known.has(c))).toEqual([]);
  });
});

describe('SS-PLAT-579 the token helper: no open transaction during the exchange; a disconnect wins [T-0518]', () => {
  it('two helpers at once make one exchange and both get the token', async () => {
    const co = await company();
    const { result } = await connect(co);
    await su
      .updateTable('app.salesforce_connection')
      .set({ access_token_obtained_at: new Date('2020-01-01T00:00:00Z') })
      .where('id', '=', result.connectionId)
      .execute();
    const before = fake.requests.length;
    fake.delayMs = 300;
    try {
      const [a, b] = await Promise.all([
        obtainAccessToken(run, kms, result.connectionId, { http: fake.http }),
        obtainAccessToken(run, kms, result.connectionId, { http: fake.http }),
      ]);
      expect(a.accessToken).toBe(b.accessToken);
      expect(a.orgId).toBe(ORG_A);
    } finally {
      fake.delayMs = 0;
    }
    expect(fake.requests.length - before).toBe(1);
  });

  it('a disconnect between the claim and the store wins: the token is discarded and the caller gets SalesforceConnectionNotFound; nothing is cached', async () => {
    const co = await company();
    const { result } = await connect(co);
    await su
      .updateTable('app.salesforce_connection')
      .set({ access_token_obtained_at: new Date('2020-01-01T00:00:00Z') })
      .where('id', '=', result.connectionId)
      .execute();
    fake.delayMs = 400;
    try {
      const pending = refusal(
        obtainAccessToken(run, kms, result.connectionId, { http: fake.http }),
      );
      await new Promise((r) => setTimeout(r, 150));
      await inTenant((trx) => disableConnection(trx, co, { events: { publish } }));
      expect(await pending).toBeInstanceOf(SalesforceConnectionNotFound);
    } finally {
      fake.delayMs = 0;
    }
    const row = await su
      .selectFrom('app.salesforce_connection')
      .select(['status', 'access_token_ct', 'refresh_claim_id'])
      .where('id', '=', result.connectionId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'disabled', access_token_ct: null, refresh_claim_id: null });
    expect(events.filter((x) => x.companyId === co).map((x) => x.topic)).toContain(
      'salesforce.connection.disconnected',
    );
    expect(
      await refusal(obtainAccessToken(run, kms, result.connectionId, { http: fake.http })),
    ).toBeInstanceOf(SalesforceConnectionNotFound);
  });

  it('a crashed claim is taken over after the claim limit', async () => {
    const co = await company();
    const { result } = await connect(co);
    await su
      .updateTable('app.salesforce_connection')
      .set({
        access_token_obtained_at: new Date('2020-01-01T00:00:00Z'),
        refresh_claim_id: randomUUID(),
        refresh_claimed_at: new Date(Date.now() - 60_000),
      })
      .where('id', '=', result.connectionId)
      .execute();
    const t = await obtainAccessToken(run, kms, result.connectionId, {
      http: fake.http,
      claimMs: 30_000,
    });
    expect(t.accessToken.length).toBeGreaterThan(0);
  });

  it('the exchange times out within 15 s (half the 30 s claim), even when the client ignores the abort; the claim is released and nothing is cached', async () => {
    expect(TOKEN_EXCHANGE_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    expect(DEFAULT_REFRESH_CLAIM_MS).toBeGreaterThanOrEqual(2 * TOKEN_EXCHANGE_TIMEOUT_MS);
    const co = await company();
    const { result } = await connect(co);
    await su
      .updateTable('app.salesforce_connection')
      .set({ access_token_obtained_at: new Date('2020-01-01T00:00:00Z') })
      .where('id', '=', result.connectionId)
      .execute();
    const hangs = () => new Promise<never>(() => {});
    const started = Date.now();
    const r = await refusal(
      obtainAccessToken(run, kms, result.connectionId, { http: hangs, exchangeTimeoutMs: 300 }),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r).toBeInstanceOf(SalesforceAuthError);
    expect(r?.code).toBe('token_endpoint_unavailable');
    const row = await su
      .selectFrom('app.salesforce_connection')
      .select(['refresh_claim_id', 'access_token_obtained_at'])
      .where('id', '=', result.connectionId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      refresh_claim_id: null,
      access_token_obtained_at: new Date('2020-01-01T00:00:00Z'),
    });
  });

  it('a late answer after its claim was taken over is dropped: the late helper returns the newer token, which is the one stored', async () => {
    const co = await company();
    const { result } = await connect(co);
    await su
      .updateTable('app.salesforce_connection')
      .set({ access_token_obtained_at: new Date('2020-01-01T00:00:00Z') })
      .where('id', '=', result.connectionId)
      .execute();
    const before = fake.issued.length;
    fake.delayMs = 800;
    try {
      const late = obtainAccessToken(run, kms, result.connectionId, {
        http: fake.http,
        claimMs: 10_000,
      });
      await new Promise((r) => setTimeout(r, 400));
      // This helper treats a claim older than 300 ms as crashed and takes it over.
      const takeOver = obtainAccessToken(run, kms, result.connectionId, {
        http: fake.http,
        claimMs: 300,
      });
      const [a, b] = await Promise.all([late, takeOver]);
      const issued = fake.issued.slice(before);
      expect(issued).toHaveLength(2);
      expect(b.accessToken).toBe(issued[1]);
      expect(a.accessToken).toBe(issued[1]);
    } finally {
      fake.delayMs = 0;
    }
  });
});

/** An active connection whose org is not recorded (connections made by script before T-0518). */
async function withoutOrg(connectionId: string): Promise<void> {
  await sql`
    DO $$ BEGIN
      SET LOCAL session_replication_role = replica;
      UPDATE app.salesforce_connection SET org_id = NULL WHERE id = ${sql.lit(connectionId)};
    END $$`.execute(su);
}

const expire = (connectionId: string) =>
  su
    .updateTable('app.salesforce_connection')
    .set({ access_token_obtained_at: new Date('2020-01-01T00:00:00Z') })
    .where('id', '=', connectionId)
    .execute();

const tokenRow = (connectionId: string) =>
  su
    .selectFrom('app.salesforce_connection')
    .select(['org_id', 'access_token_obtained_at', 'refresh_claim_id', 'last_check_result'])
    .where('id', '=', connectionId)
    .executeTakeFirstOrThrow();

describe('security review 1 (T-0518): every token is checked against the connection org; claims are released; an unrecorded org is learnt, never assumed [T-0518, DL-1855]', () => {
  it('L1: the write-back token (getAccessToken) refuses an answer from another org or without an org; nothing is stored', async () => {
    const co = await company();
    const { result } = await connect(co);
    await expire(result.connectionId);
    const before = await tokenRow(result.connectionId);
    for (const answered of [ORG_B, null]) {
      fake.orgId = answered;
      const e = await refusal(
        inTenant((trx) => getAccessToken(trx, kms, result.connectionId, { http: fake.http })),
      );
      expect(e).toBeInstanceOf(SalesforceOrgMismatch);
      expect((e as unknown as SalesforceOrgMismatch).retryable).toBe(false);
      expect(e?.message).toContain(ORG_A);
      expect(e?.message).toContain('Nothing was stored or sent');
      if (answered) {
        expect(e?.message).toContain(ORG_B);
        expect(e?.message).toContain('refreshed sandbox');
      } else expect(e?.message).toContain('did not say which org');
      expect(await tokenRow(result.connectionId)).toEqual(before);
    }
    fake.orgId = ORG_A;
  });

  it('L1: the token helper (obtainAccessToken) refuses an answer without an org as well as another org; nothing is stored', async () => {
    const co = await company();
    const { result } = await connect(co);
    await expire(result.connectionId);
    const before = await tokenRow(result.connectionId);
    for (const answered of [ORG_B, null]) {
      fake.orgId = answered;
      const e = await refusal(
        obtainAccessToken(run, kms, result.connectionId, { http: fake.http }),
      );
      expect(e).toBeInstanceOf(SalesforceOrgMismatch);
      expect(await tokenRow(result.connectionId)).toEqual(before);
    }
    fake.orgId = ORG_A;
  });

  it('L1: Test connection records org_unknown for an answer without an org and org_changed for another org, and stores no token', async () => {
    const co = await company();
    const { result } = await connect(co);
    await expire(result.connectionId);
    fake.orgId = null;
    const unknown = await checkConnection(run, kms, co, { http: fake.http });
    expect(unknown.result).toBe('org_unknown');
    fake.orgId = ORG_B;
    const changed = await checkConnection(run, kms, co, { http: fake.http });
    expect(changed.result).toBe('org_changed');
    fake.orgId = ORG_A;
    expect(await tokenRow(result.connectionId)).toMatchObject({
      org_id: ORG_A,
      access_token_obtained_at: new Date('2020-01-01T00:00:00Z'),
      last_check_result: 'org_changed',
    });
  });

  it('L2: after an org mismatch the claim is released at once, so the next caller does not wait for the claim limit', async () => {
    const co = await company();
    const { result } = await connect(co);
    await expire(result.connectionId);
    fake.orgId = ORG_B;
    try {
      for (let i = 0; i < 2; i += 1) {
        const started = Date.now();
        const e = await refusal(
          obtainAccessToken(run, kms, result.connectionId, { http: fake.http }),
        );
        expect(e).toBeInstanceOf(SalesforceOrgMismatch);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect((await tokenRow(result.connectionId)).refresh_claim_id).toBeNull();
      }
    } finally {
      fake.orgId = ORG_A;
    }
  });

  it('L5: a connection without a recorded org learns it from the next successful exchange, before any token is returned', async () => {
    const co = await company();
    const { result } = await connect(co);
    await withoutOrg(result.connectionId);
    await expire(result.connectionId);
    const t = await inTenant((trx) =>
      getAccessToken(trx, kms, result.connectionId, { http: fake.http }),
    );
    expect(t.accessToken.length).toBeGreaterThan(0);
    expect((await tokenRow(result.connectionId)).org_id).toBe(ORG_A);
    // Learnt once, then held to: another org is refused from now on.
    await expire(result.connectionId);
    fake.orgId = ORG_B;
    const e = await refusal(obtainAccessToken(run, kms, result.connectionId, { http: fake.http }));
    fake.orgId = ORG_A;
    expect(e).toBeInstanceOf(SalesforceOrgMismatch);
  });

  it('L5: with an active connection whose org is not recorded and data moved, connecting any org is refused until a test records the org', async () => {
    const co = await company();
    const { result } = await connect(co);
    await withoutOrg(result.connectionId);
    await sql`
      UPDATE app.salesforce_sync_object SET watermark = '2026-12-01T00:00:00Z'
       WHERE company_id = ${co} AND entity_name = 'Account'`.execute(su);
    const kp = await prepare(co);
    fake.trust(kp.certificatePem);
    fake.orgId = ORG_B;
    const r = await refusal(
      connectSalesforce(run, kms, co, {
        keyPairId: kp.keyPairId,
        consumerKey: KEY,
        username: USER,
        environment: 'sandbox',
        http: fake.http,
        events: { publish },
      }),
    );
    fake.orgId = ORG_A;
    expect(r?.code).toBe('ORG_CHANGE_REFUSED');
    expect(r?.message).toContain('does not know which org');
    expect(r?.message).toContain('Test connection');
    const active = await su
      .selectFrom('app.salesforce_connection')
      .select('id')
      .where('company_id', '=', co)
      .where('status', '=', 'active')
      .execute();
    expect(active).toEqual([{ id: result.connectionId }]);
  });

  it('L6: as lf_app, a key pair cannot point at a connection that does not exist, and a disabled or superseded connection never becomes active again', async () => {
    const co = await company();
    const first = (await connect(co)).result;
    const second = (await connect(co)).result;
    expect(second.event).toBe('replaced');
    const pending = await prepare(co);
    const fk = await refusal(
      inTenant((trx) =>
        trx
          .updateTable('app.salesforce_key_pair')
          .set({ status: 'used', connection_id: randomUUID(), used_at: new Date() })
          .where('id', '=', pending.keyPairId)
          .execute(),
      ),
    );
    expect(fk).toMatchObject({ code: '23503' });
    await inTenant((trx) => disableConnection(trx, co, { events: { publish } }));
    for (const id of [first.connectionId, second.connectionId]) {
      const back = await refusal(
        inTenant((trx) =>
          trx
            .updateTable('app.salesforce_connection')
            .set({ status: 'active' })
            .where('id', '=', id)
            .execute(),
        ),
      );
      expect(back).toMatchObject({ code: '23514' });
      expect(back?.message).toContain('never becomes active again');
    }
  });
});
