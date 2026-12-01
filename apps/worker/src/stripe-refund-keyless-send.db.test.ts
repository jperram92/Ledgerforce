/**
 * Approval send retries on a worker without a Stripe key (T-0257, DL-1080..; security review r14
 * M1 root cause, DL-1062). Real PostgreSQL as lf_app; pg-boss through the outbox harness
 * (TestClock, no sleeps); Stripe is the local stub replaying the documented keyless-send fixture,
 * whose interactions each answer once, so a second create would be a mismatch.
 *
 * The approve route publishes `ar.refund.stripe_approved` with every Stripe approval and sends in a
 * savepoint; the worker's `stripe.refund.send` retries a send that failed there. A worker without
 * LF_STRIPE_SECRET_KEY used to register no send handler, so the outbox completed the event with
 * nothing sent, no retry and no Sync issue.
 *
 * SS-UC11-30 (AC-1): the worker's Stripe handlers always include the send. Without a key, an
 * approval whose send did not happen dead-letters into one open Sync issue STRIPE_NOT_CONFIGURED
 * (not retryable automatically); Stripe is not asked, nothing is created, nothing is posted. An
 * approval already sent at approval completes on that worker with nothing reported.
 *
 * SS-UC11-31 (AC-2): retrying that issue on a worker with the key sends once with the document's
 * key (lf-refund-v2-<refund id>, within the 23-hour window), posts once and resolves the issue; a
 * further delivery or retry sends nothing.
 *
 * SS-UC11-32 (AC-3): the cancel rules hold as for any other failed send (security review r10
 * M1(b)): SEND_NOT_FINISHED while the event waits, within 15 minutes of the keyless failure, and
 * while a retry runs; once the send has stopped and gone quiet the cancel asks Stripe (read-only)
 * and cancels; a retry of the issue afterwards sends nothing.
 */
import { randomUUID } from 'node:crypto';
import {
  approveCustomerRefund,
  createCustomerRefund,
  getCustomerRefund,
  type CustomerRefundView,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  assertStripeRefundable,
  cancelStripeCustomerRefund,
  STRIPE_REFUND_APPROVED,
  STRIPE_REFUND_SEND_HANDLER,
  StripeClient,
  trySendStripeCustomerRefund,
} from '@ledgerforce/connector-stripe';
import {
  loadCassette,
  REFUND_KEYLESS_SEND_FIXTURE,
  seedStripePaidCredit,
  startRecordedStripe,
  type RecordedStripe,
  type StripePaidCredit,
} from '@ledgerforce/connector-stripe/testing';
import { withTenant, type Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  bossRequeue,
  describeFailure,
  enqueue,
  getSyncIssue,
  HandlerRegistry,
  retrySyncIssue,
  type SyncIssue,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { sql, type Transaction } from 'kysely';
import type { JobResult, PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOutboxWorker } from './outbox-worker.ts';
import { stripeRefundHandlers } from './stripe-refund-sweep.ts';
import { startSyncIssueWorker } from './sync-issue-worker.ts';

let f: LedgerFixture;
let h: OutboxHarness;
let stub: RecordedStripe;
let client: StripeClient;
/** The API's client during an outage: nothing listens there, so the send at approval is pending. */
let unreachable: StripeClient;
let profiles: Awaited<ReturnType<typeof seedBillingCompany>>;
let boss: PgBoss;
let outbox: DocumentOutbox;
const clerk = randomUUID();
const approver = randomUUID();
const accountant = randomUUID();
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

/** The worker's registry as main.ts builds it, with or without a Stripe key. */
function workerRegistry(c: StripeClient | null): HandlerRegistry {
  const reg = new HandlerRegistry();
  for (const x of stripeRefundHandlers({ client: c, outbox, posting: {} })) reg.register(x);
  return reg;
}

/** One outbox worker pass that ends when `jobId` is settled. */
async function outboxPass(jobId: string, reg: HandlerRegistry): Promise<JobResult> {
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

const inApp = <T>(fn: (trx: Transaction<Database>) => Promise<T>) =>
  withTenant(h.app, f.tenantId, fn);

async function seedCustomer(prefix: string): Promise<StripePaidCredit> {
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: `Keyless${prefix}`,
    billDate: '2026-11-01',
  });
  return seedStripePaidCredit(f, {
    professionalServicesProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
    partyId: party,
    clearingAccountId: f.acct['1210'] ?? '',
  });
}

const stripeRequest = (credit: StripePaidCredit) =>
  inApp((trx) =>
    createCustomerRefund(
      trx,
      {
        companyId: f.companyId,
        id: randomUUID(),
        partyId: credit.partyId,
        refundDate: '2026-11-24',
        amount: '200.00',
        method: 'stripe',
        createdBy: clerk,
      },
      { stripeCheck: assertStripeRefundable },
    ),
  );

/**
 * What the approve route does (apps/api refunds.controller): approve, publish the approval event
 * with its delivery job, then send in a savepoint with the API's client; all in one transaction.
 */
const approveAndSend = (r: CustomerRefundView, api: StripeClient) =>
  inApp(async (trx) => {
    await approveCustomerRefund(trx, {
      companyId: f.companyId,
      refundId: r.refundId,
      approvedBy: approver,
      today: '2026-11-24',
    });
    await outbox.publish(trx, {
      companyId: f.companyId,
      topic: STRIPE_REFUND_APPROVED,
      aggregateType: 'customer_refund',
      aggregateId: r.refundId,
      payload: { refundId: r.refundId, refundNo: r.refundNo },
    });
    return trySendStripeCustomerRefund(trx, api, {
      companyId: f.companyId,
      refundId: r.refundId,
      now: new Date(),
      createdBy: approver,
    });
  });

const cancel = (r: CustomerRefundView) =>
  inApp((trx) =>
    cancelStripeCustomerRefund(trx, client, outbox, {
      companyId: f.companyId,
      refundId: r.refundId,
    }),
  );

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'resolved', message: '' }),
    (e: unknown) => ({
      code: (e as { code?: string }).code ?? String(e),
      message: (e as { message?: string }).message ?? '',
    }),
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
    [`${prefix}StripeRefundId`]: `re_1SQbT0257${prefix}`,
  });
}

/** Stripe requests about one customer's payment (lists carry it in the query, creates in the form). */
const askedAbout = (credit: Pick<StripePaidCredit, 'paymentIntentId'>) =>
  stub.received.filter((x) => JSON.stringify(x).includes(credit.paymentIntentId));

const approvalEvents = async (refundId: string) =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id::text FROM app.outbox_event
        WHERE tenant_id = $1 AND topic = $2 AND aggregate_id = $3 ORDER BY created_at, id`,
      [f.tenantId, STRIPE_REFUND_APPROVED, refundId],
    )
  ).rows;

const issuesOf = async (eventId: string) =>
  (
    await f.admin.query<{ id: string; status: string }>(
      `SELECT id::text, status FROM app.sync_issue WHERE event_id = $1`,
      [eventId],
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

/**
 * Move every recorded send activity of the document an hour back (superuser, triggers off: the
 * records are append-only), as if the 15-minute quiet window had passed (as the T-0190 tests do).
 */
async function anHourAgo(refundId: string) {
  const id = refundId.toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('not a uuid');
  await f.admin.query(`
    BEGIN;
    SET LOCAL session_replication_role = replica;
    UPDATE app.customer_refund_approval SET approved_at = approved_at - interval '1 hour'
     WHERE refund_id = '${id}';
    UPDATE app.outbox_delivery_failure d SET failed_at = d.failed_at - interval '1 hour'
      FROM app.outbox_event e WHERE e.id = d.event_id AND e.aggregate_id = '${id}';
    UPDATE app.sync_issue i
       SET last_failed_at = i.last_failed_at - interval '1 hour',
           first_failed_at = i.first_failed_at - interval '1 hour',
           status_changed_at = i.status_changed_at - interval '1 hour',
           created_at = i.created_at - interval '1 hour'
      FROM app.outbox_event e WHERE e.id = i.event_id AND e.aggregate_id = '${id}';
    UPDATE app.outbox_event SET created_at = created_at - interval '1 hour'
     WHERE aggregate_id = '${id}';
    COMMIT;`);
}

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(REFUND_KEYLESS_SEND_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
  unreachable = new StripeClient({
    secretKey: 'sk_test_dummy',
    mode: 'test',
    baseUrl: 'http://127.0.0.1:9',
    timeoutMs: 2_000,
  });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000025701');
  h = await createOutboxHarness(f.tdb);
  for (const id of [clerk, approver, accountant]) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [id, f.tenantId, `${id}@t0257.test`],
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

describe('SS-UC11-30 a worker without a Stripe key reports an approval it cannot send', () => {
  it('SS-UC11-30 the send handler is registered without a key; a send that failed at approval dead-letters STRIPE_NOT_CONFIGURED into one open Sync issue; nothing asked, created or posted', async () => {
    const names = stripeRefundHandlers({ client: null, outbox, posting: {} }).map((x) => x.name);
    expect(names).toContain(STRIPE_REFUND_SEND_HANDLER);

    const credit = await seedCustomer('Report');
    const r = await stripeRequest(credit);
    useVars('keyless', credit, r);
    // The API's send at approval did not reach Stripe (pending: the outbox owns the retry).
    expect((await approveAndSend(r, unreachable)).status).toBe('pending');
    const [ev] = await approvalEvents(r.refundId);
    const before = await recordedState();

    expect((await outboxPass(ev?.id ?? '', workerRegistry(null))).status).toBe('deadletter');
    const issue = await deadLetterPass(ev?.id ?? '');
    expect(issue).toMatchObject({
      handler: STRIPE_REFUND_SEND_HANDLER,
      connector: 'stripe',
      status: 'open',
      errorCode: 'STRIPE_NOT_CONFIGURED',
      retryable: false,
      aggregateId: r.refundId,
    });
    const stored = await inApp((trx) => getSyncIssue(trx, issue.id));
    expect(stored?.errorMessage).toContain(r.refundNo);
    expect(stored?.errorMessage).toMatch(/nothing was sent/i);
    expect(stored?.errorMessage).toContain('LF_STRIPE_SECRET_KEY');
    expect(await issuesOf(ev?.id ?? '')).toHaveLength(1);

    // Stripe was not asked, nothing was recorded or posted, the document still awaits its send.
    expect(askedAbout(credit)).toEqual([]);
    expect(await recordedState()).toEqual(before);
    const now = await inApp((trx) => getCustomerRefund(trx, f.companyId, r.refundId));
    expect(now).toMatchObject({ status: 'requested', approval: 'approved' });
    expect(h.errors).toEqual([]);
  });

  it('SS-UC11-30 an approval already sent at approval completes on the keyless worker with nothing reported or asked', async () => {
    const credit = await seedCustomer('Paid');
    const r = await stripeRequest(credit);
    useVars('keylessPaid', credit, r);
    expect((await approveAndSend(r, client)).status).toBe('sent');
    const asked = askedAbout(credit).length;
    expect(askedAbout(credit).map((x) => [x.method, x.matched])).toEqual([
      ['GET', 'list-refunds-none-keylessPaid'],
      ['POST', 'refund-document-keylessPaid'],
    ]);
    const [ev] = await approvalEvents(r.refundId);
    const before = await recordedState();
    expect((await outboxPass(ev?.id ?? '', workerRegistry(null))).status).toBe('completed');
    expect(await issuesOf(ev?.id ?? '')).toEqual([]);
    expect(askedAbout(credit)).toHaveLength(asked);
    expect(await recordedState()).toEqual(before);
    expect(stub.mismatches).toEqual([]);
  });
});

describe('SS-UC11-31 retrying the Sync issue on a worker with the key sends once', () => {
  it('SS-UC11-31 the retry sends once with lf-refund-v2-<refund id>, posts once and resolves the issue; nothing is sent again', async () => {
    const r = await inApp(async (trx) =>
      getCustomerRefund(trx, f.companyId, String(stub.vars['keylessRefundId'])),
    );
    const credit = { paymentIntentId: String(stub.vars['keylessPaymentIntentId']) };
    const [ev] = await approvalEvents(r.refundId);
    const [open] = await issuesOf(ev?.id ?? '');
    expect(open?.status).toBe('open');
    const before = await recordedState();

    const retried = await inApp((trx) =>
      retrySyncIssue(trx, bossRequeue(boss), open?.id ?? '', accountant),
    );
    expect(retried.status).toBe('retried');
    expect((await outboxPass(retried.retryJobId ?? '', workerRegistry(client))).status).toBe(
      'completed',
    );

    const sent = askedAbout(credit);
    expect(sent.map((x) => [x.method, x.matched])).toEqual([
      ['GET', 'list-refunds-none-keyless'],
      ['POST', 'refund-document-keyless'],
    ]);
    expect(sent[1]?.idempotencyKey).toBe(`lf-refund-v2-${r.refundId}`);
    const paid = await inApp((trx) => getCustomerRefund(trx, f.companyId, r.refundId));
    expect(paid.status).toBe('paid');
    expect(await recordedState()).toEqual({
      entries: (before?.entries ?? 0) + 1,
      recorded: (before?.recorded ?? 0) + 1,
    });
    const resolved = await inApp((trx) => getSyncIssue(trx, open?.id ?? ''));
    expect(resolved?.status).toBe('resolved');

    // Never twice: a resolved issue is not retried, and a redelivery of the event replays.
    await expect(
      inApp((trx) => retrySyncIssue(trx, bossRequeue(boss), open?.id ?? '', accountant)),
    ).rejects.toMatchObject({ reason: 'NOT_RETRYABLE' });
    const handler = stripeRefundHandlers({ client, outbox, posting: {} }).find(
      (x) => x.name === STRIPE_REFUND_SEND_HANDLER,
    );
    await inApp((trx) =>
      (handler as { handle(t: unknown, e: unknown): Promise<void> }).handle(trx, {
        companyId: f.companyId,
        aggregateId: r.refundId,
      }),
    );
    expect(askedAbout(credit)).toHaveLength(2);
    expect(await recordedState()).toEqual({
      entries: (before?.entries ?? 0) + 1,
      recorded: (before?.recorded ?? 0) + 1,
    });
    expect(stub.mismatches).toEqual([]);
    expect(h.errors).toEqual([]);
  });
});

describe('SS-UC11-32 the cancel rules hold for a send the keyless worker could not make', () => {
  it('SS-UC11-32 SEND_NOT_FINISHED while waiting, within 15 minutes of the failure and while retried; once stopped and quiet the cancel asks Stripe and cancels; a retry then sends nothing', async () => {
    const credit = await seedCustomer('Cancel');
    const r = await stripeRequest(credit);
    useVars('keylessCancel', credit, r);
    expect((await approveAndSend(r, unreachable)).status).toBe('pending');
    const [ev] = await approvalEvents(r.refundId);
    const eventId = ev?.id ?? '';
    const before = await recordedState();

    // r10 M1(b): while the event waits for the worker, the send has not finished.
    const waiting = await refusal(cancel(r));
    expect(waiting.code).toBe('SEND_NOT_FINISHED');
    expect(waiting.message).toMatch(/still being sent/);

    // The keyless worker gives up at once: an open issue, but the quiet window has not passed.
    expect((await outboxPass(eventId, workerRegistry(null))).status).toBe('deadletter');
    const issue = await deadLetterPass(eventId);
    expect(issue).toMatchObject({ status: 'open', errorCode: 'STRIPE_NOT_CONFIGURED' });
    const early = await refusal(cancel(r));
    expect(early.code).toBe('SEND_NOT_FINISHED');
    expect(early.message).toMatch(/15 minutes/);

    // Quiet for an hour, then a person retries it on the keyless worker: while retried it is
    // being sent again, and its new dead letter restarts the quiet window.
    await anHourAgo(r.refundId);
    const retried = await inApp((trx) =>
      retrySyncIssue(trx, bossRequeue(boss), issue.id, accountant),
    );
    const retrying = await refusal(cancel(r));
    expect(retrying.code).toBe('SEND_NOT_FINISHED');
    expect(retrying.message).toMatch(/still being sent/);
    expect((await outboxPass(retried.retryJobId ?? '', workerRegistry(null))).status).toBe(
      'deadletter',
    );
    const again = await deadLetterPass(eventId);
    expect(again).toMatchObject({ id: issue.id, status: 'open' });
    expect((await refusal(cancel(r))).message).toMatch(/15 minutes/);
    // Stripe was never asked so far.
    expect(askedAbout(credit)).toEqual([]);

    // Stopped and quiet: the cancel asks Stripe once (read-only), finds nothing and cancels.
    await anHourAgo(r.refundId);
    expect(await cancel(r)).toMatchObject({ status: 'cancelled', replayed: false });
    expect(askedAbout(credit).map((x) => [x.method, x.matched])).toEqual([
      ['GET', 'list-refunds-none-keylessCancel'],
    ]);

    // A retry of the issue on a worker with the key now sends nothing: the document is done.
    const last = await inApp((trx) => retrySyncIssue(trx, bossRequeue(boss), issue.id, accountant));
    expect((await outboxPass(last.retryJobId ?? '', workerRegistry(client))).status).toBe(
      'completed',
    );
    expect(askedAbout(credit)).toHaveLength(1);
    expect((await inApp((trx) => getSyncIssue(trx, issue.id)))?.status).toBe('resolved');
    expect(await recordedState()).toEqual(before);
    expect(stub.mismatches).toEqual([]);
  });
});

/** The worker's `stripe.refund.send` handler, with or without a Stripe key (T-0277). */
function sendHandler(c: StripeClient | null) {
  const x = stripeRefundHandlers({ client: c, outbox, posting: {} }).find(
    (y) => y.name === STRIPE_REFUND_SEND_HANDLER,
  );
  if (!x) throw new Error('no send handler');
  return x as unknown as {
    handle(
      trx: Transaction<Database>,
      e: { companyId: string; aggregateId: string },
    ): Promise<void>;
  };
}

/** What the handler throws for one delivery of the approval event, as the outbox sees it. */
const delivered = (c: StripeClient | null, refundId: string, before?: string) =>
  refusal(
    inApp(async (trx) => {
      if (before) await sql.raw(before).execute(trx);
      await sendHandler(c).handle(trx, { companyId: f.companyId, aggregateId: refundId });
    }),
  );

describe('SS-UC11-33 a keyless worker re-throws a transient read error (retryable), not a permanent "no approved refund"', () => {
  it('SS-UC11-33 a lock timeout while reading the refund surfaces as itself and is retryable on both workers; a refund that does not exist is still NOT_APPROVED', async () => {
    const credit = await seedCustomer('Transient');
    const r = await stripeRequest(credit);
    useVars('keylessTransient', credit, r);
    expect((await approveAndSend(r, unreachable)).status).toBe('pending');
    const before = await recordedState();

    // Another session holds the refund table: the handler's read times out (55P03), a transient
    // database error that must stay retryable instead of becoming a permanent Sync issue.
    const blocker = await f.admin.connect();
    let keyless: { code: string; message: string };
    let keyed: { code: string; message: string };
    let raw: unknown;
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE app.customer_refund IN ACCESS EXCLUSIVE MODE');
      const timeout = `SET LOCAL lock_timeout = '300ms'`;
      keyless = await delivered(null, r.refundId, timeout);
      keyed = await delivered(unreachable, r.refundId, timeout);
      raw = await inApp(async (trx) => {
        await sql.raw(timeout).execute(trx);
        await sendHandler(null).handle(trx, { companyId: f.companyId, aggregateId: r.refundId });
      }).catch((e: unknown) => e);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(keyless.code).toBe('55P03');
    expect(keyless.message).not.toMatch(/no approved refund/);
    expect(keyed.code).toBe('55P03');
    expect(describeFailure(raw)).toMatchObject({ retryable: true, errorCode: null });

    // REFUND_NOT_FOUND alone still maps to the permanent NOT_APPROVED, on both workers.
    const missing = randomUUID();
    for (const c of [null, unreachable]) {
      const gone = await delivered(c, missing);
      expect(gone.code).toBe('NOT_APPROVED');
      expect(gone.message).toContain(`there is no approved refund ${missing}`);
    }

    // Nothing was asked, recorded or posted; the document still awaits its send.
    expect(askedAbout(credit)).toEqual([]);
    expect(await recordedState()).toEqual(before);
    const now = await inApp((trx) => getCustomerRefund(trx, f.companyId, r.refundId));
    expect(now).toMatchObject({ status: 'requested', approval: 'approved' });
  });
});

describe('SS-UC11-34 a keyless worker refuses a paid refund with no Stripe refund (NOT_PAYABLE) and an unapproved one (NOT_APPROVED), as a worker with the key does', () => {
  it('SS-UC11-34 a paid Stripe refund with no recorded Stripe refund is NOT_PAYABLE on both workers; nothing is asked or posted', async () => {
    const credit = await seedCustomer('Unbacked');
    const r = await stripeRequest(credit);
    useVars('keylessUnbacked', credit, r);
    expect((await approveAndSend(r, unreachable)).status).toBe('pending');
    // An anomaly only a bug could reach (superuser, guards off): the document is paid against a
    // journal entry with no Stripe refund recorded for it.
    const entry = (
      await f.admin.query<{ id: string }>(
        `SELECT id::text FROM app.journal_entry WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
        [f.tenantId],
      )
    ).rows[0]?.id;
    expect(entry).toBeDefined();
    const admin = await f.admin.connect();
    try {
      await admin.query('BEGIN');
      await admin.query('SET LOCAL session_replication_role = replica');
      await admin.query(
        `UPDATE app.customer_refund SET status = 'paid', entry_id = $2, paid_on = '2026-11-25'
          WHERE id = $1`,
        [r.refundId, entry],
      );
      await admin.query('COMMIT');
    } finally {
      admin.release();
    }
    const before = await recordedState();

    const keyless = await delivered(null, r.refundId);
    const keyed = await delivered(unreachable, r.refundId);
    expect(keyless).toEqual({
      code: 'NOT_PAYABLE',
      message: `refund ${r.refundNo} was not paid through Stripe`,
    });
    expect(keyed).toEqual(keyless);
    expect(askedAbout(credit)).toEqual([]);
    expect(await recordedState()).toEqual(before);
  });

  it('SS-UC11-34 an unapproved Stripe refund is NOT_APPROVED on both workers, never described as approved', async () => {
    const credit = await seedCustomer('Unapproved');
    const r = await stripeRequest(credit);
    useVars('keylessUnapproved', credit, r);
    const before = await recordedState();

    const keyless = await delivered(null, r.refundId);
    const keyed = await delivered(unreachable, r.refundId);
    expect(keyless.code).toBe('NOT_APPROVED');
    expect(keyless.message).toContain(`refund ${r.refundNo} is not approved`);
    expect(keyless.message).not.toMatch(/was approved/);
    expect(keyed).toEqual(keyless);
    expect(askedAbout(credit)).toEqual([]);
    expect(await recordedState()).toEqual(before);
    const now = await inApp((trx) => getCustomerRefund(trx, f.companyId, r.refundId));
    expect(now).toMatchObject({ status: 'requested', approval: 'pending' });
  });
});
