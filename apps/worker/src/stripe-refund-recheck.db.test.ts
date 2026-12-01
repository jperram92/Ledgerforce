/**
 * The post-withdrawal Stripe window (T-0255, ADR-0113, RQ-0189 addendum; security review r13 L1 of
 * T-0207). Real PostgreSQL as lf_app; pg-boss through the outbox harness (TestClock, no sleeps);
 * Stripe is the local stub replaying the documented re-check fixture, which answers list requests
 * only: any create would be a mismatch.
 *
 * SS-UC11-25 (AC-1): withdrawing a Stripe refund document publishes, in the same transaction, one
 * `ar.refund.stripe_unrecorded` re-check whose delivery job starts 10 minutes later. Delivered
 * then, the read-only handler finds the refund Stripe completed after all and dead-letters it into
 * one open Sync issue; nothing is recorded and nothing is created at Stripe.
 *
 * SS-UC11-26 (AC-2): while that re-check is waiting, or its Sync issue is open, a bank refund for
 * the customer is refused (AWAITING_STRIPE_CHECK): neither a new request nor the approval of an
 * earlier one. Once the re-check completed with nothing at Stripe, or a person ignored its issue,
 * the bank refund goes ahead.
 */
import { randomUUID } from 'node:crypto';
import {
  approveCustomerRefund,
  createCustomerRefund,
  getCustomerRefund,
  stripeHoldReleases,
  type CustomerRefundView,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  assertStripeRefundable,
  cancelStripeCustomerRefund,
  STRIPE_REFUND_RECHECK_DELAY_SECONDS,
  STRIPE_REFUND_UNRECORDED,
  STRIPE_REFUND_UNRECORDED_HANDLER,
  StripeClient,
  stripeRefundUnrecordedHandler,
} from '@ledgerforce/connector-stripe';
import {
  loadCassette,
  REFUND_RECHECK_FIXTURE,
  seedStripePaidCredit,
  startRecordedStripe,
  type RecordedStripe,
  type StripePaidCredit,
} from '@ledgerforce/connector-stripe/testing';
import { withTenant, type Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  enqueue,
  getSyncIssue,
  HandlerRegistry,
  ignoreSyncIssue,
  recordSyncIssue,
  type SyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import type { Transaction } from 'kysely';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOutboxWorker } from './outbox-worker.ts';
import { stripeRefundHandlers } from './stripe-refund-sweep.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

let f: LedgerFixture;
let h: OutboxHarness;
let stub: RecordedStripe;
let client: StripeClient;
let profiles: Awaited<ReturnType<typeof seedBillingCompany>>;
let boss: PgBoss;
let outbox: DocumentOutbox;
const clerk = randomUUID();
const approver = randomUUID();
const running: PgBoss[] = [];

async function runtime(): Promise<PgBoss> {
  const b = await h.startRuntime();
  running.push(b);
  return b;
}
async function stop(b: PgBoss): Promise<void> {
  await b.stop({ graceful: true, timeout: 5_000 });
  running.splice(running.indexOf(b), 1);
}

const registry = () => new HandlerRegistry().register(stripeRefundUnrecordedHandler({ client }));

/** One outbox worker pass that ends when `jobId` is settled. */
async function outboxPass(jobId: string, reg: HandlerRegistry = registry()): Promise<JobResult> {
  const w = await runtime();
  let resolve: (r: JobResult) => void = () => {};
  const settled = new Promise<JobResult>((r) => {
    resolve = r;
  });
  await startOutboxWorker({
    boss: w,
    db: h.app,
    registry: reg,
    onResult: (j, r) => {
      if (j.id === jobId) resolve(r);
    },
  });
  const result = await settled;
  await stop(w);
  return result;
}

/** One dead-letter worker pass that ends when the dead letter of `eventId` became an issue. */
async function deadLetterPass(eventId: string): Promise<SyncIssue> {
  const w = await runtime();
  let resolve: (r: SyncIssue) => void = () => {};
  const recorded = new Promise<SyncIssue>((r) => {
    resolve = r;
  });
  await startSyncIssueWorker({
    boss: w,
    db: h.app,
    onRecorded: (issue) => {
      if (issue.eventId === eventId) resolve(issue);
    },
  });
  const issue = await recorded;
  await stop(w);
  return issue;
}

/** The app's transactions run on the harness's lf_app pool, so jobs carry the fake clock. */
const inApp = <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
  withTenant(h.app, f.tenantId, fn);

async function seedCustomer(prefix: string): Promise<StripePaidCredit> {
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: `Recheck${prefix}`,
    billDate: '2026-11-01',
  });
  return seedStripePaidCredit(f, {
    professionalServicesProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
    partyId: party,
    clearingAccountId: f.acct['1210'] ?? '',
  });
}

const stripeRequest = (credit: StripePaidCredit, amount: string) =>
  inApp((trx) =>
    createCustomerRefund(
      trx,
      {
        companyId: f.companyId,
        id: randomUUID(),
        partyId: credit.partyId,
        refundDate: '2026-11-24',
        amount,
        method: 'stripe',
        createdBy: clerk,
      },
      { stripeCheck: assertStripeRefundable },
    ),
  );

const bankRequest = (party: string, amount: string) =>
  inApp((trx) =>
    createCustomerRefund(trx, {
      companyId: f.companyId,
      id: randomUUID(),
      partyId: party,
      refundDate: '2026-11-24',
      amount,
      method: 'bank_batch',
      createdBy: clerk,
    }),
  );

const approveBank = (refundId: string) =>
  inApp((trx) =>
    approveCustomerRefund(trx, { companyId: f.companyId, refundId, approvedBy: approver }),
  );

const withdraw = (r: CustomerRefundView) =>
  inApp((trx) =>
    cancelStripeCustomerRefund(trx, client, outbox, {
      companyId: f.companyId,
      refundId: r.refundId,
    }),
  );

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e as { code?: string }).code ?? String(e),
  );

function useVars(prefix: string, credit: StripePaidCredit, r: CustomerRefundView) {
  Object.assign(stub.vars, {
    tenantId: f.tenantId,
    companyId: f.companyId,
    [`${prefix}RefundId`]: r.refundId,
    [`${prefix}RefundNo`]: r.refundNo,
    [`${prefix}CreditNoteId`]: credit.creditNoteId,
    [`${prefix}CreditNoteNo`]: credit.creditNoteNo,
    [`${prefix}PaymentIntentId`]: credit.paymentIntentId,
    [`${prefix}StripeRefundId`]: `re_1SQbT0255${prefix}`,
  });
}

/** The re-check events of one document, with their delivery job's delay. */
const rechecks = async (refundId: string) =>
  (
    await f.admin.query<{ id: string; payload: Record<string, unknown>; delay_s: number | null }>(
      `SELECT e.id::text, e.payload,
              (SELECT extract(epoch FROM j.start_after - j.created_on)::int
                 FROM pgboss.job j WHERE j.id = e.id) AS delay_s
         FROM app.outbox_event e
        WHERE e.tenant_id = $1 AND e.topic = $2 AND e.aggregate_id = $3
        ORDER BY e.created_at, e.id`,
      [f.tenantId, STRIPE_REFUND_UNRECORDED, refundId],
    )
  ).rows;

const recordedState = async () =>
  (
    await f.admin.query<{ entries: number; recorded: number }>(
      `SELECT (SELECT count(*)::int FROM app.journal_entry WHERE tenant_id = $1) AS entries,
              (SELECT count(*)::int FROM app.stripe_refund WHERE tenant_id = $1) AS recorded`,
      [f.tenantId],
    )
  ).rows[0];

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(REFUND_RECHECK_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000025501');
  h = await createOutboxHarness(f.tdb);
  for (const id of [clerk, approver]) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [id, f.tenantId, `${id}@t0255.test`],
    );
  }
  profiles = await seedBillingCompany(f);
  boss = await runtime();
  outbox = {
    publish: async (trx, e) => {
      await enqueue(trx, boss, e);
    },
  };
}, 240_000);

afterAll(async () => {
  for (const b of [...running]) await b.stop({ graceful: false });
  await (h as OutboxHarness | undefined)?.close();
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-UC11-25 a withdrawn Stripe refund is asked about again at Stripe 10 minutes later', () => {
  it('SS-UC11-25 the withdrawal queues one delayed read-only re-check; a refund Stripe completed after all becomes one open Sync issue; nothing recorded or created', async () => {
    const credit = await seedCustomer('Withdrawn');
    const r = await stripeRequest(credit, '200.00');
    useVars('withdrawn', credit, r);
    const before = await recordedState();

    const cancelled = await withdraw(r);
    expect(cancelled).toMatchObject({ status: 'cancelled', replayed: false });
    const evs = await rechecks(r.refundId);
    expect(evs).toEqual([
      {
        id: expect.any(String) as unknown,
        payload: { refundId: r.refundId, refundNo: r.refundNo, recheck: 'withdrawn' },
        delay_s: STRIPE_REFUND_RECHECK_DELAY_SECONDS,
      },
    ]);
    expect(STRIPE_REFUND_RECHECK_DELAY_SECONDS).toBeGreaterThanOrEqual(5 * 60);
    expect(STRIPE_REFUND_RECHECK_DELAY_SECONDS).toBeLessThanOrEqual(15 * 60);
    // A repeat of the withdrawal replays and queues nothing more.
    expect(await withdraw(r)).toMatchObject({ status: 'cancelled', replayed: true });
    expect(await rechecks(r.refundId)).toHaveLength(1);
    const eventId = evs[0]?.id ?? '';

    // SS-UC11-26: meanwhile the freed credit cannot be refunded by bank.
    const waiting = await bankRequest(credit.partyId, '200.00').then(
      () => null,
      (e: unknown) => e as { code?: string; message?: string },
    );
    expect(waiting).toMatchObject({ code: 'AWAITING_STRIPE_CHECK' });
    expect(waiting?.message).toContain(r.refundNo);

    // Ten minutes later the re-check is due; Stripe now holds the refund it received.
    await h.clock.tick((STRIPE_REFUND_RECHECK_DELAY_SECONDS + 1) * 1000);
    expect((await outboxPass(eventId)).status).toBe('deadletter');
    const issue = await deadLetterPass(eventId);
    expect(issue).toMatchObject({ handler: STRIPE_REFUND_UNRECORDED_HANDLER, status: 'open' });
    const stored = await inApp((trx) => getSyncIssue(trx, issue.id));
    expect(JSON.stringify(stored)).toContain('HELD_AT_STRIPE');
    expect(JSON.stringify(stored)).toContain(`cancelled refund ${r.refundNo}`);
    expect(JSON.stringify(stored)).toContain('re_1SQbT0255withdrawn');

    // While the issue is open the bank refund stays refused, naming the issue.
    const held = await bankRequest(credit.partyId, '200.00').then(
      () => null,
      (e: unknown) => e as { code?: string; message?: string },
    );
    expect(held).toMatchObject({ code: 'AWAITING_STRIPE_CHECK' });
    expect(held?.message).toMatch(/Sync issues/);

    // Read-only throughout: no create at Stripe, no journal, no Stripe record, still cancelled.
    expect(stub.received.filter((x) => x.method !== 'GET')).toEqual([]);
    expect(stub.mismatches).toEqual([]);
    expect(await recordedState()).toEqual(before);
    expect((await inApp((trx) => getCustomerRefund(trx, f.companyId, r.refundId))).status).toBe(
      'cancelled',
    );

    // A person who dealt with it (and says so by ignoring the issue) releases the hold.
    await inApp((trx) => ignoreSyncIssue(trx, issue.id, approver, 'repaid by the card refund'));
    expect((await bankRequest(credit.partyId, '20.00')).status).toBe('requested');
    expect(h.errors).toEqual([]);
  });
});

describe('SS-UC11-26 no bank refund for the customer while a withdrawn Stripe refund is unchecked', () => {
  it('SS-UC11-26 a new bank request and the approval of an earlier one are refused until the re-check found nothing at Stripe; then both go ahead', async () => {
    const credit = await seedCustomer('Quiet');
    // An earlier bank request of 20.00, then a Stripe request of the remaining 200.00.
    const earlier = await bankRequest(credit.partyId, '20.00');
    const r = await stripeRequest(credit, '200.00');
    useVars('quiet', credit, r);
    await withdraw(r);
    const [ev] = await rechecks(r.refundId);
    expect(await codeOf(bankRequest(credit.partyId, '50.00'))).toBe('AWAITING_STRIPE_CHECK');
    expect(await codeOf(approveBank(earlier.refundId))).toBe('AWAITING_STRIPE_CHECK');
    // A Stripe request is not held by this guard: its own lookup at Stripe protects it (r10 M1(c)).
    expect(await codeOf(stripeRequest(credit, '50.00'))).toBe('resolved');

    await h.clock.tick((STRIPE_REFUND_RECHECK_DELAY_SECONDS + 1) * 1000);
    expect((await outboxPass(ev?.id ?? '')).status).toBe('completed');
    expect((await approveBank(earlier.refundId)).approval).toBe('approved');
    expect((await bankRequest(credit.partyId, '50.00')).status).toBe('requested');
    expect(stub.received.filter((x) => x.method !== 'GET')).toEqual([]);
    expect(stub.mismatches).toEqual([]);
  });
});

describe('SS-UC11-26 security review r14: the hold always ends in something a person can act on', () => {
  it('SS-UC11-26 M1 a worker without a Stripe key still registers the re-check: it dead-letters STRIPE_NOT_CONFIGURED into a Sync issue, and ignoring it with a note releases the hold', async () => {
    // The worker's Stripe handlers without a client: the read-only checks are always there.
    const noKey = stripeRefundHandlers({ client: null, outbox, posting: {} });
    expect(noKey.map((x) => x.name)).toEqual(
      expect.arrayContaining([
        STRIPE_REFUND_UNRECORDED_HANDLER,
        'stripe.refund.failure_sweep_check',
        'stripe.refund.failed_notice',
        'stripe.refund.failure_not_postable',
      ]),
    );
    // T-0257: the send is registered too (SS-UC11-30, stripe-refund-keyless-send.db.test.ts).
    expect(noKey.map((x) => x.name)).toContain('stripe.refund.send');
    const credit = await seedCustomer('NoKey');
    const r = await stripeRequest(credit, '200.00');
    useVars('nokey', credit, r);
    await withdraw(r);
    const [ev] = await rechecks(r.refundId);
    await h.clock.tick((STRIPE_REFUND_RECHECK_DELAY_SECONDS + 1) * 1000);
    const reg = new HandlerRegistry();
    for (const x of noKey) reg.register(x);
    expect((await outboxPass(ev?.id ?? '', reg)).status).toBe('deadletter');
    const issue = await deadLetterPass(ev?.id ?? '');
    expect(issue).toMatchObject({ handler: STRIPE_REFUND_UNRECORDED_HANDLER, status: 'open' });
    const stored = await inApp((trx) => getSyncIssue(trx, issue.id));
    expect(stored?.errorCode).toBe('STRIPE_NOT_CONFIGURED');
    expect(stored?.retryable).toBe(false);
    expect(await codeOf(bankRequest(credit.partyId, '20.00'))).toBe('AWAITING_STRIPE_CHECK');
    await inApp((trx) =>
      ignoreSyncIssue(trx, issue.id, approver, 'checked in the Stripe Dashboard: none'),
    );
    expect((await bankRequest(credit.partyId, '20.00')).status).toBe('requested');
  });

  it('SS-UC11-26 L1 a dead letter without handler output (worker died holding the job) holds, and ignoring that generic issue with a note releases it', async () => {
    const credit = await seedCustomer('Abandoned');
    const r = await stripeRequest(credit, '200.00');
    useVars('abandoned', credit, r);
    await withdraw(r);
    const [ev] = await rechecks(r.refundId);
    const issue = await inApp((trx) =>
      recordSyncIssue(trx, {
        eventId: ev?.id ?? '',
        attempts: 11,
        deadLetterJobId: randomUUID(),
        output: null,
      }),
    );
    expect(issue).toMatchObject({ handler: 'outbox.deliver', status: 'open' });
    const held = await bankRequest(credit.partyId, '20.00').then(
      () => null,
      (e: unknown) => e as { code?: string; message?: string },
    );
    expect(held).toMatchObject({ code: 'AWAITING_STRIPE_CHECK' });
    expect(held?.message).toMatch(/Sync issues/);
    // L2: an issue ignored without a note does not release the hold.
    await inApp((trx) => ignoreSyncIssue(trx, issue.id, approver, null));
    expect(await codeOf(bankRequest(credit.partyId, '20.00'))).toBe('AWAITING_STRIPE_CHECK');
    // A later dead letter re-opens it; ignored with a note, it releases.
    await inApp((trx) =>
      recordSyncIssue(trx, {
        eventId: ev?.id ?? '',
        attempts: 1,
        deadLetterJobId: randomUUID(),
        output: null,
      }),
    );
    await inApp((trx) => ignoreSyncIssue(trx, issue.id, approver, 'redelivered by hand: clear'));
    expect((await bankRequest(credit.partyId, '20.00')).status).toBe('requested');
    // The job itself is still due later; deliver it so later tests' passes find only their own.
    await h.clock.tick((STRIPE_REFUND_RECHECK_DELAY_SECONDS + 1) * 1000);
    expect((await outboxPass(ev?.id ?? '')).status).toBe('completed');
  });

  it('SS-UC11-26 L2 a released hold is shown (who, when, note) and its releaser may not approve a bank refund of that customer; another approver may', async () => {
    const credit = await seedCustomer('Released');
    const earlier = await bankRequest(credit.partyId, '20.00');
    const r = await stripeRequest(credit, '200.00');
    useVars('released', credit, r);
    await withdraw(r);
    const [ev] = await rechecks(r.refundId);
    await h.clock.tick((STRIPE_REFUND_RECHECK_DELAY_SECONDS + 1) * 1000);
    expect((await outboxPass(ev?.id ?? '')).status).toBe('deadletter');
    const issue = await deadLetterPass(ev?.id ?? '');
    const releaser = approver;
    await inApp((trx) =>
      ignoreSyncIssue(trx, issue.id, releaser, 'customer confirmed card refund'),
    );
    const shown = await inApp((trx) => stripeHoldReleases(trx, f.companyId, credit.partyId));
    expect(shown).toEqual([
      {
        refundId: r.refundId,
        refundNo: r.refundNo,
        issueId: issue.id,
        releasedBy: releaser,
        releasedAt: expect.any(String) as unknown,
        note: 'customer confirmed card refund',
      },
    ]);
    expect(await codeOf(approveBank(earlier.refundId))).toBe('SOD_HOLD_RELEASE_SELF_APPROVAL');
    const other = randomUUID();
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [other, f.tenantId, `${other}@t0255r14.test`],
    );
    const ok = await inApp((trx) =>
      approveCustomerRefund(trx, {
        companyId: f.companyId,
        refundId: earlier.refundId,
        approvedBy: other,
      }),
    );
    expect(ok.approval).toBe('approved');
  });
});
