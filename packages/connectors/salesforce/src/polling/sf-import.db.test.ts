/**
 * SS-PLAT-581 — the first import of a company's Salesforce data (T-0519 part 4; ADR-0152 decision 3;
 * DL-1833). Real PostgreSQL as lf_app; Salesforce is the local fake of the documented REST query
 * resources (no org).
 *
 *  - The seven objects are read in reference order (Account, Contact, Product2, Opportunity, Order,
 *    OpportunityLineItem, OrderItem), in bounded steps; ordinary polls and the nightly replay wait
 *    until the import is done; progress counts come from the processed changes themselves.
 *  - Two workers: one step at a time per company (a lease); a dead holder's lease expires.
 *  - A crash at any request of any step: the next step goes on, and the end state is the same —
 *    every record applied exactly once, nothing lost.
 *  - A restore with an old watermark: reading everything again applies nothing twice.
 * The import mirrors only: drafting invoices for sources the import reads is part 5 (invoice_from,
 * DL-1834).
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { auServicesSmb } from '@ledgerforce/gl';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { toSalesforceId18 } from '@ledgerforce/parties';
import { seedPostingProfiles } from '@ledgerforce/products';
import { sql, type Transaction } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { inboundIssueMessage, type InboundIssue } from '../inbound/index.ts';
import {
  startFakeSalesforceQuery,
  type FakeSalesforceQuery,
} from '../testing/fake-salesforce-query.ts';
import { testInstanceOrigin } from '../testing/origin.ts';
import {
  IMPORT_ORDER,
  importProgress,
  reconcileInbound,
  runImportStep,
  runPollingCycle,
} from './index.ts';
import type { QuerySession } from './query-client.ts';

function must<T>(x: T | null | undefined): T {
  if (x === null || x === undefined) throw new Error('expected a value');
  return x;
}

const INSTANCE = testInstanceOrigin('https://import-dev-ed.develop.my.salesforce.com');
const TOKEN = ['00DTEST', '000000000', '!IMPORT'].join('');
const sfId = (prefix: string, n: number) =>
  toSalesforceId18(`${prefix}${String(n).padStart(12, '0')}`);
const acc = (n: number) => sfId('001', n);
const con = (n: number) => sfId('003', n);
const prd = (n: number) => sfId('01t', n);
const T0 = Date.parse('2026-10-01T00:00:00Z');
const at = (ms: number) => new Date(T0 + ms);
const MIN = 60_000;
const NOW = new Date(T0 + 30 * 86_400_000);

const open: { f: LedgerFixture; fake: FakeSalesforceQuery }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.fake.close();
    await o.f.close();
  }
});

let tenantSeq = 0;
/** A company and an org with 4 Accounts, 2 Contacts and 1 product; pages of 3 records. */
async function setup(opts: { failAtRequest?: number; gate?: Promise<void> } = {}) {
  tenantSeq += 1;
  const tenant = `01900000-0000-7000-8000-0000000581${tenantSeq.toString(16).padStart(2, '0')}`;
  const f = await createLedgerFixture(tenant);
  await f.inTenant((trx) =>
    seedPostingProfiles(trx, f.companyId, auServicesSmb, new Map(Object.entries(f.acct))),
  );
  const fake = await startFakeSalesforceQuery({
    instanceUrl: INSTANCE,
    acceptToken: (t) => t === TOKEN,
    pageSize: 3,
  });
  open.push({ f, fake });
  fake.define('Account', ['Name', 'Type', 'BillingCity']);
  fake.define('Contact', ['AccountId', 'FirstName', 'LastName', 'Email']);
  fake.define('Product2', ['Name', 'ProductCode', 'Description', 'Family', 'IsActive']);
  fake.define('Opportunity', ['Name', 'AccountId', 'StageName', 'IsWon', 'CloseDate', 'Amount']);
  fake.define('Order', ['AccountId', 'Status', 'StatusCode', 'EffectiveDate', 'TotalAmount']);
  fake.define('OpportunityLineItem', [
    'OpportunityId',
    'Product2Id',
    'Quantity',
    'UnitPrice',
    'TotalPrice',
  ]);
  fake.define('OrderItem', ['OrderId', 'Product2Id', 'Quantity', 'UnitPrice', 'TotalPrice']);
  for (let n = 1; n <= 4; n += 1) {
    fake.upsert('Account', acc(n), { Name: `Customer ${String(n)} Pty Ltd` }, at(n * MIN));
  }
  for (let n = 1; n <= 2; n += 1) {
    fake.upsert(
      'Contact',
      con(n),
      { AccountId: acc(n), FirstName: 'Mia', LastName: `Chen ${String(n)}`, Email: null },
      at(10 * MIN + n * MIN),
    );
  }
  fake.upsert(
    'Product2',
    prd(1),
    { Name: 'Onboarding workshop', ProductCode: 'ONB-1', Family: 'Training', IsActive: true },
    at(20 * MIN),
  );
  let requests = 0;
  let failed = false;
  const http: QuerySession['http'] = async (url, init) => {
    requests += 1;
    if (opts.gate) await opts.gate;
    if (!failed && opts.failAtRequest === requests) {
      failed = true;
      throw new Error('worker crashed');
    }
    return fake.http(url, init);
  };
  const session: QuerySession = { http, instanceUrl: INSTANCE, accessToken: TOKEN };
  const reportIssue = async (trx: Transaction<Database>, issue: InboundIssue) => {
    const m = inboundIssueMessage(f.companyId, issue);
    const { rows } = await sql<{ id: string }>`
      INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
      VALUES (${m.companyId}, ${m.topic}, ${m.aggregateType}, ${m.aggregateId},
              ${JSON.stringify(m.payload)}::jsonb)
      RETURNING id`.execute(trx);
    return must(rows[0]).id;
  };
  const ctx = (now: Date = NOW) => ({
    db: f.db,
    tenantId: tenant,
    companyId: f.companyId,
    session,
    reportIssue,
    now: () => now,
  });
  const count = async (q: string) =>
    Number(
      (
        await f.inTenant((trx) =>
          sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.raw(q)}`.execute(trx),
        )
      ).rows[0]?.n,
    );
  /** Applied (or archived) processed changes per record: each record exactly once. */
  const appliedPerRecord = async () =>
    (
      await f.inTenant((trx) =>
        sql<{ record_id: string; n: string }>`
          SELECT record_id, count(*) AS n FROM app.salesforce_inbound_change
           WHERE outcome IN ('applied', 'archived') GROUP BY record_id`.execute(trx),
      )
    ).rows.map((r) => Number(r.n));
  const endState = async () => ({
    parties: await count(`app.party WHERE salesforce_account_id IS NOT NULL`),
    contacts: await count(`app.party_contact WHERE salesforce_contact_id IS NOT NULL`),
    products: await count(`app.product WHERE salesforce_product2_id IS NOT NULL`),
    applied: (await appliedPerRecord()).sort(),
  });
  const progress = () => f.inTenant((trx) => importProgress(trx, f.companyId));
  return { f, fake, tenant, ctx, endState, progress, requests: () => requests };
}

/** Steps until the import is done (bounded), recording the object of each step. */
async function importAll(
  s: Awaited<ReturnType<typeof setup>>,
  opts: { maxPages?: number; tolerateErrors?: boolean } = {},
) {
  const objects: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    const r = await runImportStep({ ...s.ctx(), maxPages: opts.maxPages ?? 1 }).catch(
      (e: unknown) => {
        if (!opts.tolerateErrors) throw e;
        return null;
      },
    );
    if (r === null) continue;
    if (r.kind === 'done') return objects;
    if (r.kind === 'step') objects.push(r.entity);
  }
  throw new Error('import did not finish');
}

describe('SS-PLAT-581: the first import reads every object in order, in bounded steps, once', () => {
  it('SS-PLAT-581: reference order, one page per step, counts from the processed changes; polls and the nightly replay wait until it is done', async () => {
    const s = await setup();
    expect(IMPORT_ORDER).toEqual([
      'Account',
      'Contact',
      'Product2',
      'Opportunity',
      'Order',
      'OpportunityLineItem',
      'OrderItem',
    ]);
    const first = await runImportStep({ ...s.ctx(), maxPages: 1 });
    expect(first).toMatchObject({ kind: 'step', entity: 'Account', more: true });
    // While the import runs, ordinary polls and the nightly replay read nothing.
    const before = s.requests();
    expect(await runPollingCycle(s.ctx())).toMatchObject({ polled: [], waitingForImport: true });
    expect(await reconcileInbound(s.ctx())).toEqual([]);
    expect(s.requests()).toBe(before);
    expect(await s.progress()).toMatchObject({
      status: 'running',
      objects: [
        { entity: 'Account', done: false, applied: 3 },
        { entity: 'Contact', done: false, applied: 0 },
        { entity: 'Product2', done: false },
        { entity: 'Opportunity', done: false },
        { entity: 'Order', done: false },
        { entity: 'OpportunityLineItem', done: false },
        { entity: 'OrderItem', done: false },
      ],
    });
    const rest = await importAll(s);
    expect(['Account', ...rest]).toEqual([
      'Account',
      'Account',
      'Contact',
      'Product2',
      'Opportunity',
      'Order',
      'OpportunityLineItem',
      'OrderItem',
    ]);
    const done = await s.progress();
    expect(done.status).toBe('done');
    expect(done.finishedAt).not.toBeNull();
    expect(done.objects.map((o) => [o.entity, o.done, o.applied, o.issues])).toEqual([
      ['Account', true, 4, 0],
      ['Contact', true, 2, 0],
      ['Product2', true, 1, 0],
      ['Opportunity', true, 0, 0],
      ['Order', true, 0, 0],
      ['OpportunityLineItem', true, 0, 0],
      ['OrderItem', true, 0, 0],
    ]);
    expect(await s.endState()).toEqual({
      parties: 4,
      contacts: 2,
      products: 1,
      applied: [1, 1, 1, 1, 1, 1, 1],
    });
    // Deletions are checked from the import's start, not from the beginning of time.
    const checked = await s.f.inTenant((trx) =>
      sql<{ n: string }>`SELECT count(*) AS n FROM app.salesforce_sync_object
                          WHERE deletes_checked_until IS NULL`.execute(trx),
    );
    expect(Number(checked.rows[0]?.n)).toBe(0);
    expect(await runImportStep(s.ctx())).toEqual({ kind: 'done' });
    expect(await runPollingCycle(s.ctx(new Date(NOW.getTime() + 3_600_000)))).toMatchObject({
      waitingForImport: false,
    });
  }, 120_000);

  it('SS-PLAT-581: two workers: while one step runs, the other is told the company is busy; a dead holder’s lease expires and the next step goes on', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await setup({ gate });
    const a = runImportStep({ ...s.ctx(), maxPages: 1 });
    // Wait (by database reads, no timer) until A holds the step lease; its first request then
    // waits at the gate.
    const held = async () =>
      (
        await s.f.admin.query<{ held: boolean }>(
          `SELECT coalesce(bool_or(step_lease_until > clock_timestamp()), false) AS held
             FROM app.salesforce_import WHERE tenant_id = $1`,
          [s.tenant],
        )
      ).rows[0]?.held === true;
    for (let i = 0; i < 2000 && !(await held()); i += 1);
    expect(await held()).toBe(true);
    expect(await runImportStep({ ...s.ctx(), maxPages: 1 })).toEqual({ kind: 'busy' });
    release();
    expect(await a).toMatchObject({ kind: 'step', entity: 'Account' });
    // A holder that died keeps its lease until it expires.
    await s.f.admin.query(
      `UPDATE app.salesforce_import SET step_holder = gen_random_uuid(),
              step_lease_until = clock_timestamp() + interval '1 hour' WHERE tenant_id = $1`,
      [s.tenant],
    );
    expect(await runImportStep({ ...s.ctx(), maxPages: 1 })).toEqual({ kind: 'busy' });
    await s.f.admin.query(
      `UPDATE app.salesforce_import SET step_lease_until = clock_timestamp() - interval '1 second'
        WHERE tenant_id = $1`,
      [s.tenant],
    );
    await importAll(s);
    expect(await s.endState()).toMatchObject({ parties: 4, contacts: 2, products: 1 });
  }, 120_000);

  it('SS-PLAT-581: a crash at any request of any step: the end state is the same, every record applied once, nothing lost', async () => {
    // A clean import makes this many requests (describe and query pages, all objects).
    const clean = await setup();
    await importAll(clean);
    const total = clean.requests();
    const expected = await clean.endState();
    expect(total).toBeGreaterThan(10);
    for (let k = 1; k <= total; k += 1) {
      const s = await setup({ failAtRequest: k });
      await importAll(s, { tolerateErrors: true });
      expect(await s.endState(), `crash at request ${String(k)}`).toEqual(expected);
      expect((await s.progress()).status).toBe('done');
      await s.fake.close();
      await s.f.close();
      open.splice(
        open.findIndex((o) => o.f === s.f),
        1,
      );
    }
  }, 600_000);

  it('SS-PLAT-581: a restore with an old watermark reads everything again and applies nothing twice', async () => {
    const s = await setup();
    await importAll(s);
    const expected = await s.endState();
    // The restored database has the sync rows as they were before the import's reads (the
    // never-backward triggers are bypassed only to build the restored state).
    await s.f.admin.query(
      `BEGIN;
       SET LOCAL session_replication_role = replica;
       UPDATE app.salesforce_sync_object SET watermark = NULL, next_poll_at = NULL, catch_up = false
        WHERE tenant_id = '${s.tenant}';
       COMMIT;`,
    );
    const cycle = await runPollingCycle(s.ctx(new Date(NOW.getTime() + 3_600_000)));
    expect(cycle.failed).toEqual([]);
    expect(cycle.polled.reduce((t, p) => t + p.applied, 0)).toBe(0);
    expect(cycle.polled.reduce((t, p) => t + p.duplicates, 0)).toBe(7);
    expect(await s.endState()).toEqual(expected);
  }, 120_000);

  it('SS-PLAT-581: a finished import stays finished, progress never moves backward, and nothing is deleted (lf_app)', async () => {
    const s = await setup();
    await importAll(s);
    const refused = (q: string) =>
      expect(s.f.inTenant((trx) => sql.raw(q).execute(trx))).rejects.toThrow();
    await refused(`UPDATE app.salesforce_import SET status = 'running', finished_at = NULL`);
    await refused(`UPDATE app.salesforce_import_object SET done_at = NULL`);
    await refused(`UPDATE app.salesforce_import_object SET read_count = 0`);
    await refused(`DELETE FROM app.salesforce_import_object`);
    await refused(`DELETE FROM app.salesforce_import`);
    expect((await s.progress()).status).toBe('done');
  }, 120_000);

  it('SS-PLAT-581: the import of one company does not hold another company of the tenant', async () => {
    const s = await setup();
    await runImportStep({ ...s.ctx(), maxPages: 1 });
    const other = await withTenant(s.f.db, s.tenant, (trx) =>
      importProgress(trx, s.f.otherCompanyId),
    );
    expect(other).toMatchObject({ status: 'none', objects: [] });
    expect(await runPollingCycle({ ...s.ctx(), companyId: s.f.otherCompanyId })).toMatchObject({
      waitingForImport: false,
    });
  }, 120_000);
});

describe('SS-PLAT-582: the first import decides invoice_from once, with the invoicing steps wired in [T-0519 part 5]', () => {
  const opp = (n: number) => sfId('006', n);
  const oli = (n: number) => sfId('00k', n);
  const ord = (n: number) => sfId('801', n);

  it('SS-PLAT-582: a won deal before invoice_from is left out and counted in the progress; one from invoice_from is evaluated for invoicing during the import; an Order’s ActivatedDate is read when the org has it', async () => {
    const s = await setup();
    s.fake.define('Order', [
      'AccountId',
      'Status',
      'StatusCode',
      'EffectiveDate',
      'ActivatedDate',
      'TotalAmount',
    ]);
    await s.f.inTenant((trx) =>
      sql`INSERT INTO app.salesforce_billing_settings (company_id, invoice_trigger, invoice_from)
          VALUES (${s.f.companyId}, 'opportunity', '2026-11-01')`.execute(trx),
    );
    const won = { StageName: 'Closed Won', IsWon: true, Amount: '100' };
    // Account 9 is not in the org: a deal that is evaluated for invoicing raises UNKNOWN_ACCOUNT.
    s.fake.upsert(
      'Opportunity',
      opp(1),
      { Name: 'Old deal', AccountId: acc(9), CloseDate: '2026-10-20', ...won },
      at(30 * MIN),
    );
    s.fake.upsert(
      'Opportunity',
      opp(2),
      { Name: 'New deal', AccountId: acc(9), CloseDate: '2026-11-02', ...won },
      at(31 * MIN),
    );
    for (const n of [1, 2]) {
      s.fake.upsert(
        'OpportunityLineItem',
        oli(n),
        {
          OpportunityId: opp(n),
          Product2Id: prd(1),
          Quantity: '1',
          UnitPrice: '100',
          TotalPrice: '100',
        },
        at((40 + n) * MIN),
      );
    }
    s.fake.upsert(
      'Order',
      ord(1),
      {
        AccountId: acc(1),
        Status: 'Activated',
        StatusCode: 'Activated',
        EffectiveDate: '2026-11-05',
        ActivatedDate: '2026-10-20T01:00:00.000+0000',
        TotalAmount: '0',
      },
      at(32 * MIN),
    );
    const issues: InboundIssue[] = [];
    const ctx = () => ({
      ...s.ctx(),
      reportIssue: async (trx: Transaction<Database>, issue: InboundIssue) => {
        issues.push(issue);
        return s.ctx().reportIssue(trx, issue);
      },
      billing: { outbox: { publish: async () => undefined } },
    });
    for (let i = 0; i < 40; i += 1) {
      const r = await runImportStep({ ...ctx(), maxPages: 1 });
      if (r.kind === 'done') break;
    }
    expect((await s.progress()).status).toBe('done');
    expect((await s.progress()).leftOut).toBe(2);
    const decided = await s.f.inTenant(
      async (trx) =>
        (
          await sql<{ record_id: string; import_decision: string; won_date_seen: string | null }>`
            SELECT record_id, import_decision, to_char(won_date_seen, 'YYYY-MM-DD') AS won_date_seen
              FROM app.salesforce_billing_source ORDER BY record_id`.execute(trx)
        ).rows,
    );
    expect(decided).toEqual([
      { record_id: opp(1), import_decision: 'left_out', won_date_seen: '2026-10-20' },
      { record_id: opp(2), import_decision: 'eligible', won_date_seen: '2026-11-02' },
      { record_id: ord(1), import_decision: 'left_out', won_date_seen: '2026-10-20' },
    ]);
    // The eligible deal was evaluated (billing wired into the import); the left-out one was not.
    const messages = issues.map((i) => i.message).filter((m) => m.includes('Opportunity'));
    expect(
      messages.some((m) => m.includes(opp(2)) && m.includes('is not a LedgerForce party')),
    ).toBe(true);
    expect(messages.some((m) => m.includes(opp(1)))).toBe(false);
  }, 120_000);
});
