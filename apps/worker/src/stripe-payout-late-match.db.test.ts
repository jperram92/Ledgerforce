/**
 * A Stripe payout failure posted after its GP-027 entry was matched to a statement line dated after
 * the failure raises ONE open Sync issue per payout, through the real outbox (T-0466, DL-1716;
 * SS-PLAT-515). Real PostgreSQL; pg-boss through the outbox harness (no sleeps); Stripe is an
 * in-memory client. The handler-level cases (both commit orders, unmatch) are SS-PLAT-514 in
 * packages/modules/bank/src/payout-late-match.db.test.ts.
 *
 * Payout D arrived 05/11 and its GP-027 is matched to a line dated 08/11; payout E arrived 05/11 and
 * is matched to a line dated 06/11. Both are then reported failed on 06/11 with the posting outbox
 * of the worker (ledgerOutbox), and Stripe redelivers D's failure twice more. The outbox worker runs
 * stripe.payout.late_match on every ledger.entry.posted event: D's GP-061 event dead-letters into one
 * open Sync issue naming the payout, the line and the dates; E's and the GP-027 events complete.
 *
 * The bank account, statement, lines and matches are written as lf_app with plain SQL (the worker
 * does not depend on @ledgerforce/bank; the account-number ciphertext columns get random bytes of
 * the checked lengths, nothing is decrypted here). Nothing writes a ledger table except the
 * connector's postings.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  processPayoutObject,
  setStripeSettings,
  STRIPE_PAYOUT_LATE_MATCH_HANDLER,
  stripePayoutLateMatchHandler,
  type RetrievedBalanceTransaction,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import { withTenant, type Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  HandlerRegistry,
  ledgerOutbox,
  listSyncIssues,
  OUTBOX_DEAD_LETTER_QUEUE,
  type SyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { sql, type Transaction } from 'kysely';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOutboxWorker } from './outbox-worker.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

const D = 'po_1T0466WorkD0001';
const E = 'po_1T0466WorkE0001';

let f: LedgerFixture;
let h: OutboxHarness;
let accountant = '';
let bankAccountId = '';
const lineOf: Record<string, string> = {};
const running: PgBoss[] = [];
const epoch = (d: string) => Date.parse(`${d}T09:00:00Z`) / 1000;
const failedOnOf: Record<string, string> = {};
const centsOf: Record<string, number> = {};
const entryOf: Record<string, string> = {};
const failureEntryOf: Record<string, string> = {};
const hex = (n: number) => n.toString(16).padStart(64, '0');

/** One charge of `cents` + 10.00 with a 10.00 fee (0.91 GST), and the payout of `cents`. */
function txns(id: string, cents: number): StripeBalanceTransaction[] {
  return [
    {
      id: `txn_${id}C`,
      type: 'charge',
      amount: cents + 1000,
      fee: 1000,
      net: cents,
      currency: 'aud',
      fee_details: [
        {
          amount: 909,
          currency: 'aud',
          description: 'Stripe processing fees',
          type: 'stripe_fee',
          application: null,
        },
        { amount: 91, currency: 'aud', description: 'GST', type: 'tax', application: null },
      ],
    },
    {
      id: `txn_${id}P`,
      type: 'payout',
      amount: -cents,
      fee: 0,
      net: -cents,
      currency: 'aud',
      fee_details: [],
    },
  ];
}

const client = {
  listPayoutBalanceTransactions: (id: string) =>
    Promise.resolve(txns(id.slice(3), centsOf[id] ?? 0)),
  retrieveBalanceTransaction: (txn: string): Promise<RetrievedBalanceTransaction> => {
    const id = `po_${txn.slice(4, -1)}`;
    const cents = centsOf[id] ?? 0;
    return Promise.resolve({
      id: txn,
      type: 'payout_failure',
      amount: cents,
      fee: 0,
      net: cents,
      currency: 'aud',
      fee_details: [],
      created: epoch(failedOnOf[id] ?? '2026-11-30'),
      source: id,
    });
  },
};

function payoutObject(id: string, arrival: string, failed: boolean) {
  return {
    id,
    object: 'payout',
    amount: centsOf[id],
    arrival_date: epoch(arrival),
    automatic: true,
    balance_transaction: `txn_${id.slice(3)}P`,
    created: epoch(arrival) - 86_400,
    currency: 'aud',
    description: 'STRIPE PAYOUT',
    failure_balance_transaction: failed ? `txn_${id.slice(3)}F` : null,
    failure_code: failed ? 'account_closed' : null,
    failure_message: null,
    livemode: false,
    metadata: {},
    method: 'standard',
    reconciliation_status: 'completed',
    source_type: 'card',
    statement_descriptor: null,
    status: failed ? 'failed' : 'paid',
    trace_id: null,
    type: 'bank_account',
  };
}

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}
async function stop(b: PgBoss): Promise<void> {
  await b.stop({ graceful: true, timeout: 5_000 });
  running.splice(running.indexOf(b), 1);
}
const deliverPayout = (boss: PgBoss, id: string, arrival: string, failedOn: string | null) =>
  processPayoutObject(
    h.app,
    payoutObject(id, arrival, failedOn !== null),
    {
      mode: 'test',
      payouts: { tenantId: f.tenantId, companyId: f.companyId, client },
      posting: { outbox: ledgerOutbox(boss) },
      log: () => undefined,
    },
    { stripeEventId: null, via: 'webhook' },
  );
const inTenant = <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
  withTenant(h.app, f.tenantId, fn);
const postedEvents = () =>
  inTenant(
    async (trx) =>
      (
        await sql<{ id: string; aggregate_id: string }>`
          SELECT id::text, aggregate_id::text FROM app.outbox_event
           WHERE topic = 'ledger.entry.posted' ORDER BY created_at, id`.execute(trx)
      ).rows,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046602');
  h = await createOutboxHarness(f.tdb);
  await seedBillingCompany(f);
  accountant = await f.addUser('accountant');
  await f.inTenant(async (trx) => {
    const p = await trx
      .insertInto('app.party')
      .values({
        company_id: f.companyId,
        legal_name: 'Stripe Payments Australia Pty Ltd',
        status: 'active',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.party_role')
      .values({ company_id: f.companyId, party_id: p.id, role: 'supplier' })
      .execute();
    await setStripeSettings(trx, f.companyId, {
      clearingAccountId: f.acct['1210'] ?? '',
      feeAccountId: f.acct['6120'] ?? '',
      payoutAccountId: f.acct['1010'] ?? '',
      stripePartyId: p.id,
    });
    bankAccountId = randomUUID();
    await sql`
      INSERT INTO app.bank_account (id, company_id, gl_account_id, name, currency, bsb, account_name,
                                    account_number_last3, account_number_ct, account_number_iv,
                                    account_number_tag, dek_wrapped, kek_id, enc_version)
      VALUES (${bankAccountId}, ${f.companyId}, ${f.acct['1010'] ?? ''}, 'Operating', 'AUD',
              '062-000', 'Harbour & Co Pty Ltd', '678', ${randomBytes(8)}, ${randomBytes(12)},
              ${randomBytes(16)}, ${randomBytes(60)}, 'k1', 1)`.execute(trx);
  });
}, 240_000);

afterAll(async () => {
  for (const b of running.splice(0)) await b.stop({ graceful: false });
  await (h as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-515 a late failure on a payout matched to a later line becomes one open Sync issue [T-0466]', () => {
  it('SS-PLAT-515 D (line after the failure) raises one open issue however often Stripe redelivers; E (line on the failure date) none', async () => {
    const boss = await runtime();
    for (const [id, cents] of [
      [D, 20000],
      [E, 21000],
    ] as const) {
      centsOf[id] = cents;
      const out = await deliverPayout(boss, id, '2026-11-05', null);
      if (out.kind !== 'payout_posted') throw new Error(`${id}: ${out.kind}`);
      entryOf[id] = out.entryId;
    }
    // One statement with D's deposit on 08/11 and E's on 06/11, each matched to its GP-027.
    await inTenant(async (trx) => {
      const s = await sql<{ id: string }>`
        INSERT INTO app.bank_statement (company_id, bank_account_id, currency, format, file_name,
                                        file_sha256, lines_total)
        VALUES (${f.companyId}, ${bankAccountId}, 'AUD', 'csv', 'nov.csv', ${hex(0x4660)}, 2)
        RETURNING id::text`.execute(trx);
      const statementId = s.rows[0]?.id ?? '';
      for (const [k, id, date, amount] of [
        [1, D, '2026-11-08', '200.00'],
        [2, E, '2026-11-06', '210.00'],
      ] as const) {
        const l = await sql<{ id: string }>`
          INSERT INTO app.bank_statement_line (company_id, bank_account_id, statement_id, line_no,
                                               posted_on, amount, description, dedupe_key, status)
          VALUES (${f.companyId}, ${bankAccountId}, ${statementId}, ${k}, ${date}, ${amount},
                  ${`STRIPE ${id}`}, ${`h:${hex(0x4670 + k)}`}, 'matched')
          RETURNING id::text`.execute(trx);
        const lineId = l.rows[0]?.id ?? '';
        lineOf[id] = lineId;
        await sql`
          INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id,
                                      journal_entry_id, source_kind, source_id, method, matched_by)
          VALUES (${f.companyId}, ${bankAccountId}, ${lineId}, ${entryOf[id] ?? ''},
                  'journal_entry', ${entryOf[id] ?? ''}, 'manual', ${accountant})`.execute(trx);
      }
    });
    // Both fail on 06/11; Stripe then redelivers D's failure twice.
    for (const id of [D, E]) {
      failedOnOf[id] = '2026-11-06';
      const out = await deliverPayout(boss, id, '2026-11-05', '2026-11-06');
      if (out.kind !== 'payout_failure_posted') throw new Error(`${id}: ${out.kind}`);
      failureEntryOf[id] = out.failureEntryId;
    }
    for (let i = 0; i < 2; i++) {
      expect((await deliverPayout(boss, D, '2026-11-05', '2026-11-06')).kind).toBe(
        'payout_failure_duplicate',
      );
    }
    await stop(boss);

    // Four postings, four events: GP-027 and GP-061 of each payout; the redeliveries add none.
    const events = await postedEvents();
    expect(events.map((e) => e.aggregate_id).sort()).toEqual(
      [entryOf[D], entryOf[E], failureEntryOf[D], failureEntryOf[E]].sort(),
    );
    const eventOf = (entryId: string | undefined) =>
      events.find((e) => e.aggregate_id === entryId)?.id ?? '';
    const lateEvent = eventOf(failureEntryOf[D]);

    const w = await runtime();
    const results = new Map<string, JobResult>();
    await startOutboxWorker({
      boss: w,
      db: h.app,
      registry: new HandlerRegistry().register(stripePayoutLateMatchHandler()),
      onResult: (j, r) => {
        results.set(j.id, r);
      },
    });
    // The harness clock drives the polls (no sleeps): one job per poll.
    while (!events.every((e) => results.has(e.id))) await h.clock.tick(2_000);
    await stop(w);
    for (const e of events) {
      expect([e.aggregate_id, results.get(e.id)?.status]).toEqual([
        e.aggregate_id,
        e.id === lateEvent ? 'deadletter' : 'completed',
      ]);
    }

    const d = await runtime();
    let record: (i: SyncIssue) => void = () => {};
    const recorded = new Promise<SyncIssue>((r) => {
      record = r;
    });
    await startSyncIssueWorker({
      boss: d,
      db: h.app,
      onRecorded: (i) => {
        if (i.eventId === lateEvent) record(i);
      },
    });
    const issue = await recorded;
    await stop(d);
    expect(issue).toMatchObject({
      status: 'open',
      companyId: f.companyId,
      handler: STRIPE_PAYOUT_LATE_MATCH_HANDLER,
      connector: 'stripe',
      retryable: false,
      errorName: 'StripePayoutLateMatch',
      errorCode: 'PAYOUT_LATE_MATCH',
      topic: 'ledger.entry.posted',
      aggregateId: failureEntryOf[D],
    });
    expect(issue.errorMessage).toContain(D);
    // T-0466 review L3: the line by bank account and date, never its internal id.
    expect(issue.errorMessage).not.toContain(lineOf[D]);
    expect(issue.errorMessage).toContain('on bank account ');
    expect(issue.errorMessage).not.toContain('GP-027');
    expect(issue.errorMessage).toContain('2026-11-08');
    expect(issue.errorMessage).toContain('2026-11-06');
    expect(issue.errorMessage).not.toContain(E);
    // Exactly one issue in the inbox, open, for D.
    const issues = await inTenant((trx) => listSyncIssues(trx));
    expect(issues.map((i) => [i.handler, i.status, i.aggregateId])).toEqual([
      [STRIPE_PAYOUT_LATE_MATCH_HANDLER, 'open', failureEntryOf[D]],
    ]);
    expect(h.errors).toEqual([]);
    for (const j of await h.owner.findJobs(OUTBOX_DEAD_LETTER_QUEUE, { queued: true })) {
      await h.owner.cancel(OUTBOX_DEAD_LETTER_QUEUE, j.id);
    }
  });
});
