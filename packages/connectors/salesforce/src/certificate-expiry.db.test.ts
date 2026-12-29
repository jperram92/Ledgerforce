/**
 * SS-PLAT-578 (T-0518, ADR-0151 decision 6, DL-1829): from 60 days before the certificate of the
 * active connection expires, a Sync issue `salesforce_certificate_expiring` is raised once per
 * connection. `raiseCertificateExpiryIssues` publishes one outbox event per connection; its
 * handler throws a permanent error while the certificate is still expiring (so the outbox
 * dead-letters it into the Sync issues inbox, as inbound issues are) and settles once the key has
 * been replaced or the connection disconnected. Real PostgreSQL as lf_app.
 */
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { allowCompanies, createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { randomBytes } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CERTIFICATE_EXPIRING_TOPIC,
  raiseCertificateExpiryIssues,
  salesforceCertificateHandler,
  type ExpiryEvent,
} from './certificate-expiry.ts';
import {
  connectSalesforce,
  disableConnection,
  prepareKeyPair,
  type ConnectionEvent,
  type TenantRun,
} from './connection-setup.ts';
import { startFakeTokenEndpoint, type FakeTokenEndpoint } from './testing/fake-token-endpoint.ts';
import { generateTestKeyPair, selfSignedCertificate } from './testing/keys.ts';

const T = '01900000-0000-7000-8000-000000051821';
const DAY = 86_400_000;
const USER = 'integration@harbour.example';
const KEY = ['3MVG9', randomBytes(12).toString('hex')].join('');
let tdb: TestDatabase;
let db: Kysely<Database>;
let su: Kysely<Database>;
let fake: FakeTokenEndpoint;
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const run: TenantRun = (fn) => withTenant(db, T, fn);
const inTenant = <R>(fn: (trx: Transaction<Database>) => Promise<R>) => withTenant(db, T, fn);
const published: ExpiryEvent[] = [];
const expiryEvents = {
  publish: (_trx: Transaction<Database>, e: ExpiryEvent) => {
    published.push(e);
    return Promise.resolve();
  },
};
const connectionEvents = {
  publish: (_trx: Transaction<Database>, _e: ConnectionEvent) => Promise.resolve(),
};
let n = 0;

async function connected(notAfterDays: number) {
  n += 1;
  const co = await inTenant(async (trx) => {
    const r = await trx
      .insertInto('app.company')
      .values({ name: `Expiry ${String(n)} Pty Ltd`, base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
  const kp = await inTenant((trx) => prepareKeyPair(trx, kms, co, {}));
  fake.trust(kp.certificatePem);
  fake.orgId = '00DTEST00000000AAA';
  const c = await connectSalesforce(run, kms, co, {
    keyPairId: kp.keyPairId,
    consumerKey: KEY,
    username: USER,
    environment: 'sandbox',
    http: fake.http,
    events: connectionEvents,
  });
  // cert_not_after is never updated by the app (insert-only); the superuser moves it here.
  await sql`
    UPDATE app.salesforce_connection SET cert_not_after = ${new Date(Date.now() + notAfterDays * DAY)}
     WHERE id = ${c.connectionId}`.execute(su);
  return { co, connectionId: c.connectionId };
}

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 3);
  su = createDb(tdb.url('superuser'), 1);
  await su.insertInto('app.tenant').values({ id: T, name: 'Expiry Pty Ltd' }).execute();
  await allowCompanies(tdb.admin, T); // several companies in one tenant (ADR-0150)
  const now = new Date();
  fake = await startFakeTokenEndpoint({
    certificatePem: selfSignedCertificate(
      generateTestKeyPair(),
      now,
      new Date(now.getTime() + DAY),
    ),
    consumerKey: KEY,
    audience: 'https://test.salesforce.com',
    users: { [USER]: { preauthorized: true } },
  });
}, 120_000);

afterAll(async () => {
  await fake.close();
  await su.destroy();
  await db.destroy();
  await tdb.close();
});

describe('SS-PLAT-578 certificate expiry raises a Sync issue 60 days ahead, once per connection [T-0518]', () => {
  it('raises one event for a certificate within 60 days, none at 61 days, and never twice', async () => {
    const soon = await connected(59.5);
    const later = await connected(61.5);
    const asOf = new Date();
    const first = await inTenant((trx) => raiseCertificateExpiryIssues(trx, asOf, expiryEvents));
    const mine = published.filter((e) => [soon.co, later.co].includes(e.companyId));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      topic: CERTIFICATE_EXPIRING_TOPIC,
      companyId: soon.co,
      aggregateType: 'salesforce_connection',
      aggregateId: soon.connectionId,
    });
    expect(first).toBeGreaterThanOrEqual(1);
    const before = published.length;
    await inTenant((trx) => raiseCertificateExpiryIssues(trx, asOf, expiryEvents));
    expect(published.length).toBe(before);
  });

  it('the handler throws a permanent, plain-words error while the certificate is expiring, and settles once it was replaced or disconnected', async () => {
    const a = await connected(30);
    await inTenant((trx) => raiseCertificateExpiryIssues(trx, new Date(), expiryEvents));
    const e = published.find((x) => x.aggregateId === a.connectionId);
    expect(e).toBeDefined();
    const h = salesforceCertificateHandler();
    expect(h.topics).toEqual([CERTIFICATE_EXPIRING_TOPIC]);
    const err = await inTenant((trx) =>
      h.handle(trx, { companyId: a.co, aggregateId: a.connectionId, payload: e?.payload ?? {} }),
    ).then(
      () => null,
      (x: unknown) => x as Error & { errorCode?: string },
    );
    // The outbox dead-letters at once what says `retryable === false` (isPermanentFailure).
    expect((err as { retryable?: unknown } | null)?.retryable).toBe(false);
    expect(err?.errorCode).toBe('salesforce_certificate_expiring');
    expect(err?.message).toMatch(/expires on \d{1,2} \w{3} \d{4}/);
    expect(err?.message).toContain('Prepare a new certificate');
    await inTenant((trx) => disableConnection(trx, a.co, { events: connectionEvents }));
    await expect(
      inTenant((trx) =>
        h.handle(trx, { companyId: a.co, aggregateId: a.connectionId, payload: e?.payload ?? {} }),
      ),
    ).resolves.toBeUndefined();
  });
});
