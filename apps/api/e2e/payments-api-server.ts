/**
 * The real API for the customer payment browser test (T-0537, T-0124; SS-PLAT-589 to 592): the
 * same set-up as real-api-server.ts (a throw-away PostgreSQL, migrated; the API compiled by SWC),
 * seeded with a company converted on 1 Nov 2026 whose opening balance brings over two Acme
 * invoices (GP-037: INV-0991 1,375.00 and INV-1004 550.00), a bank account with the Harbour
 * November statement (its "Direct credit Acme" line is 1,375.00) and an Owner (bank.reconcile and
 * ar.receipt.record). Prints one JSON line `{api, cookie, companyId, accountId, statementId,
 * lineId}`; stops and cleans up when stdin closes or on SIGTERM.
 *
 * Not part of the API build (outside src/); Node runs it with type stripping. Test data only; no
 * secrets (the role password is the fixed test value of packages/db global-setup; the keyring is
 * random per run).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { entrySeriesFor, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createCompanyBankAccount, importStatement, validateCsvMapping } from '@ledgerforce/bank';
import { parseOpenItemsCsv, parseTrialBalanceCsv, postOpeningBalance } from '@ledgerforce/setup';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import {
  bootstrapCluster,
  bootstrapDatabase,
  createDb,
  createPool,
  migrate,
} from '@ledgerforce/db';
import { startTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { createLedgerFixture } from '@ledgerforce/ledger/testing';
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

  // 3. The seed (as packages/modules/setup/src/receipts.opening.db.test.ts, GP-037).
  const f = await createLedgerFixture('01900000-0000-7000-8000-000000053702', { tdb });
  cleanups.push(() => f.close());
  const owner = await f.addUser('owner');
  const FIX = resolve(API, '..', '..', 'packages', 'modules', 'bank', 'fixtures');
  const kms = LocalKeyringKms.fromJson(
    JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
  );
  const seeded = await f.inTenant(async (trx) => {
    const series = [
      ...new Set([
        ...Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)),
        'ar_receipt_document',
      ]),
    ];
    for (const [i, code] of series.entries())
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `P${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    for (const [name, role] of [
      ['Acme', 'customer'],
      ['Supplier', 'supplier'],
    ] as const) {
      const p = await trx
        .insertInto('app.party')
        .values({ company_id: f.companyId, legal_name: `${name} Pty Ltd`, status: 'active' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.party_role')
        .values({ company_id: f.companyId, party_id: p.id, role })
        .execute();
    }
    const csv = (rows: string[]) => rows.join('\n');
    const head = 'party,document_no,document_date,due_date,amount,gst_amount';
    await postOpeningBalance(trx, {
      companyId: f.companyId,
      conversionDate: '2026-11-01',
      trialBalance: parseTrialBalanceCsv(
        csv([
          'account_code,account_name,debit,credit',
          '1010,Operating account,12400.00,',
          '1200,Trade debtors,1925.00,',
          '1500,Office equipment,3000.00,',
          '1820,GST paid,120.00,',
          '6230,Office expenses,2515.00,',
          '2000,Trade creditors,,660.00',
          '2310,GST collected,,300.00',
          '3200,Retained earnings,,10000.00',
          '4110,Professional services,,9000.00',
        ]),
      ),
      items: [
        ...parseOpenItemsCsv(
          csv([
            head,
            'Acme Pty Ltd,INV-0991,2026-09-15,2026-10-15,1375.00,125.00',
            'Acme Pty Ltd,INV-1004,2026-10-15,2026-11-14,550.00,50.00',
          ]),
          'ar',
        ),
        ...parseOpenItemsCsv(
          csv([head, 'Supplier Pty Ltd,B-77,2026-10-08,2026-11-07,-660.00,-60.00']),
          'ap',
        ),
      ],
      idempotencyKey: 'e2e-opening',
    });
    const accountId = await createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: validateCsvMapping(
        JSON.parse(readFileSync(join(FIX, 'harbour-csv-mapping.json'), 'utf8')),
      ),
    });
    const imp = await importStatement(trx, {
      bankAccountId: accountId,
      content: readFileSync(join(FIX, 'harbour-2026-11.csv')),
    });
    const line = await trx
      .selectFrom('app.bank_statement_line')
      .select('id')
      .where('statement_id', '=', imp.statementId)
      .where('description', 'like', 'Direct credit Acme%')
      .executeTakeFirstOrThrow();
    return { accountId, statementId: imp.statementId, lineId: line.id };
  });

  // 4. The API on a free port, with a session for the Owner (step-up fresh).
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
    userId: owner,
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
