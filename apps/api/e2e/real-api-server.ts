/**
 * The real API for an end-to-end test (T-0464 accounting review 1 B1, DL-1784): a throw-away
 * PostgreSQL (packages/db startTestDatabase: local, docker or LF_TEST_DATABASE_URL), migrated and
 * seeded with a lodged October BAS that left out a variation decrease (GP-057b, no adjustment
 * note), and the API compiled by SWC (decorator metadata, DL-0061) into a temp folder and started
 * on a free port, with the page's origin (LF_E2E_PUBLIC_ORIGIN) as its public origin. Run as a child process by a Playwright spec: it prints one JSON line
 * `{api, cookie, companyId, lodgementId, variation, septemberId}` and, when stdin closes or on SIGTERM, stops
 * the API, the database and removes every temp folder it made.
 *
 * Not part of the API build (outside src/); Node runs it with type stripping. The seed uses the
 * same module commands as apps/api/src/tax/bas.db.test.ts. Test data only; no secrets (the role
 * password is the fixed test value of packages/db global-setup).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import 'reflect-metadata';
import {
  createSingleSupplyContract,
  recordLodgedBas,
  recordSingleSupplyReceipt,
  recordSingleSupplyVariation,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  bootstrapCluster,
  bootstrapDatabase,
  createDb,
  createPool,
  migrate,
} from '@ledgerforce/db';
import { startTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { createLedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import pg from 'pg';

const API = resolve(import.meta.dirname, '..');
// The fixed test value of packages/db global-setup, built at run time (no secret-shaped literal).
const ROLE_PASSWORD =
  process.env['LF_TEST_ROLE_PASSWORD'] ?? ['lf', 'test', 'only', 'password'].join('_');
const cleanups: (() => Promise<void> | void)[] = [];
let stopping = false;
async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const c of cleanups.reverse()) {
    try {
      await c();
    } catch (e) {
      process.stderr.write(`[real-api] cleanup: ${String(e)}\n`);
    }
  }
  process.exit(code);
}
process.on('SIGTERM', () => void stop(0));
process.stdin.on('end', () => void stop(0));
process.stdin.resume();

try {
  // 1. The API compiled as in production (SWC), beside a link to its node_modules.
  const out = mkdtempSync(join(tmpdir(), 'lf-e2e-api-'));
  cleanups.push(() => {
    rmSync(out, { recursive: true, force: true });
  });
  execFileSync(
    join(API, 'node_modules', '.bin', 'swc'),
    ['src', '-d', join(out, 'dist'), '--strip-leading-paths', '--ignore', '**/*.test.ts'],
    { cwd: API, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  copyFileSync(join(API, 'package.json'), join(out, 'package.json'));
  symlinkSync(join(API, 'node_modules'), join(out, 'node_modules'), 'dir');

  // 2. A throw-away database, bootstrapped and migrated as in packages/db global-setup.
  const server = await startTestDatabase();
  cleanups.push(() => server.stop());
  const root = new pg.Client({ connectionString: server.connectionString('postgres') });
  await root.connect();
  const name = `lf_e2e_${randomBytes(6).toString('hex')}`;
  try {
    // Two specs may share one server (DL-1863): only one sets up its roles at a time. The lock ends
    // with this connection.
    await root.query(`SELECT pg_advisory_lock(hashtext('lf-e2e-bootstrap'))`);
    await bootstrapCluster(root, {
      migrator: ROLE_PASSWORD,
      app: ROLE_PASSWORD,
      backup: ROLE_PASSWORD,
    });
    await root.query(`CREATE DATABASE ${name}`);
  } finally {
    await root.end();
  }
  const url = (user: string) =>
    user === 'superuser'
      ? server.connectionString(name)
      : server.connectionString(name, user, ROLE_PASSWORD);
  const admin = createPool({ connectionString: url('superuser'), max: 2 });
  await bootstrapDatabase(admin);
  const m = new pg.Client({ connectionString: url('lf_migrator') });
  await m.connect();
  try {
    await migrate(m);
  } finally {
    await m.end();
  }
  const app = createDb(url('lf_app'), 2);
  const tdb: TestDatabase = {
    name,
    admin,
    app,
    url: (r) => url(r),
    close: async () => {
      await app.destroy();
      await admin.end();
    },
  };
  cleanups.push(() => tdb.close());

  // 3. The seed: Northwind, monthly accrual GST, a contract varied down in October (GST 100, no
  // adjustment note), October lodged on 21 November and recorded with its snapshot.
  const f = await createLedgerFixture('01900000-0000-7000-8000-000000046e01', { tdb });
  cleanups.push(() => f.close());
  const owner = await f.addUser('owner');
  const accountant = await f.addUser('accountant');
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const seeded = await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
    const c = await createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: 'BAS-7',
      contractDate: '2026-10-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: 'e2e-contract',
    });
    await recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-10-01',
      gross: '3300.00',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: 'e2e-receipt',
    });
    const v = await recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      variationDate: '2026-10-20',
      variedNet: '9000.00',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: 'e2e-vary',
      createdBy: owner,
    });
    // T-0464 re-review 2: September lodged before October, an earlier BAS October can correct.
    const sep = await recordLodgedBas(trx, {
      companyId: f.companyId,
      from: '2026-09-01',
      to: '2026-09-30',
      lodgedOn: '2026-10-21',
      recordedBy: accountant,
    });
    const l = await recordLodgedBas(trx, {
      companyId: f.companyId,
      from: '2026-10-01',
      to: '2026-10-31',
      lodgedOn: '2026-11-21',
      recordedBy: accountant,
    });
    return {
      variation: v.variationId,
      lodgementId: l.lodgement.lodgementId,
      septemberId: sep.lodgement.lodgementId,
    };
  });

  // T-0465 (ADR-0140 A12): with LF_E2E_SEED=lodged-change, a contract receipt dated in September
  // (GP-040a, GST 1,000) is posted after September was recorded as lodged: a change of a lodged
  // period. Other specs leave it unset and see the seed above only.
  if (process.env['LF_E2E_SEED'] === 'lodged-change') {
    await f.inTenant(async (trx) => {
      const c = await createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: acme,
        reference: 'LPC-9',
        contractDate: '2026-09-15',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'e2e-lpc-contract',
      });
      await recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        receiptDate: '2026-09-15',
        gross: '3300.00',
        depositTo: { accountId: f.acct['1010'] ?? '' },
        idempotencyKey: 'e2e-lpc-receipt',
      });
    });
  }

  // 4. The API on a free port, with a session for the accountant (step-up fresh).
  const mod = (await import(pathToFileURL(join(out, 'dist', 'app.js')).href)) as {
    createApi: (o: Record<string, unknown>) => Promise<{
      url: string;
      close(): Promise<void>;
      sessions?: { create(t: string, s: Record<string, unknown>): Promise<string> };
    }>;
  };
  // The page's origin (the Vite server) is the API's public origin, as LF_PUBLIC_URL is in
  // production: the CSRF guard (ADR-0076) checks a POST's Origin against it.
  const publicOrigin = process.env['LF_E2E_PUBLIC_ORIGIN'];
  const api = await mod.createApi({
    databaseUrl: url('lf_app'),
    sessions: {},
    ...(publicOrigin ? { security: { publicOrigin } } : {}),
  });
  cleanups.push(() => api.close());
  if (!api.sessions) throw new Error('sessions not configured');
  const cookie = await api.sessions.create(f.tenantId, {
    userId: accountant,
    amr: ['pwd', 'otp'],
    acr: null,
    authTime: new Date(Date.now() - 30 * 60 * 1000),
  });
  process.stdout.write(
    `${JSON.stringify({ api: api.url, cookie, companyId: f.companyId, ...seeded })}\n`,
  );
} catch (e) {
  process.stderr.write(
    `[real-api] failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
  );
  await stop(1);
}
