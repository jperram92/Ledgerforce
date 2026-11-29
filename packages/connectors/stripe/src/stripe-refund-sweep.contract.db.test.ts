/**
 * The nightly sweep for Stripe refunds that no refund document records (T-0208 AC-2, RQ-0185,
 * ADR-0103; review r8 R2, r10 M1(c)). Real PostgreSQL as lf_app; Stripe is the local stub replaying
 * the documented sweep fixture, which answers list requests only: any create would be a mismatch.
 *
 * SS-UC11-17: per Stripe refund document (requested, or cancelled in the last 30 days), the sweep
 * runs the read-only lookup under the party lock and publishes one `ar.refund.stripe_unrecorded`
 * event per document Stripe holds a live refund for. It records nothing (no journal, no
 * stripe_refund row, no status change), creates nothing at Stripe, publishes nothing twice while
 * the first report is open, and never sees another tenant's documents. The event's handler repeats
 * the read-only look: it fails permanently (so the dead letter becomes the Sync issue) while the
 * stray is there, and succeeds once the document is recorded by a person's "Check with Stripe".
 *
 * SS-UC11-28 (T-0253, RQ-0195): the sweep also looks at paid Stripe documents of the last 120 days
 * whose recorded Stripe refund has no failure record. One that Stripe now reports failed (the
 * webhook never arrived) is reported once as `ar.refund.stripe_failure_unseen`; the report's
 * handler fetches Stripe's own refund event (read-only Events API) and performs the same GP-053
 * reversal as the webhook (`processRefundEvent`), once. A live one is never reported. Nothing is
 * ever created at Stripe. SS-UC11-29: when Stripe no longer lists the event, or the engine refuses
 * the reversal, the handler fails permanently (the dead letter is the Sync issue) and changes
 * nothing; once the period is open its retry reverses.
 */
import { randomUUID } from 'node:crypto';
import {
  approveCustomerRefund,
  cancelCustomerRefund,
  createCustomerRefund,
  getCustomerRefund,
  type CustomerRefundView,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { DEFAULT_PERIOD_SETTINGS, setPeriodSettings, setPeriodStatus } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { SeededProfiles } from '@ledgerforce/products';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import {
  assertStripeRefundable,
  checkStripeCustomerRefund,
  sendStripeCustomerRefund,
} from './refund.ts';
import {
  processRefundEvent,
  refundFactsOf,
  STRIPE_REFUND_FAILED,
  type RefundEventType,
} from './refund-failed.ts';
import type { StripeEvent } from './webhook-signature.ts';
import {
  STRIPE_REFUND_FAILURE_UNSEEN,
  STRIPE_REFUND_FAILURE_UNSEEN_HANDLER,
  stripeFailureSweepCandidates,
  stripeRefundFailureUnseenHandler,
  sweepStripeRefundFailure,
  SWEEP_PAID_DAYS,
  STRIPE_REFUND_UNRECORDED,
  STRIPE_REFUND_UNRECORDED_HANDLER,
  stripeRefundSweepCandidates,
  stripeRefundUnrecordedHandler,
  sweepStripeRefund,
} from './refund-sweep.ts';
import {
  loadCassette,
  REFUND_FAILURE_SWEEP_FIXTURE,
  REFUND_SWEEP_FIXTURE,
  seedStripePaidCredit,
  startRecordedStripe,
  type RecordedStripe,
  type StripePaidCredit,
} from './testing/index.ts';

const NOW = new Date('2026-11-24T00:00:00Z');

let f: LedgerFixture;
let other: LedgerFixture;
let stub: RecordedStripe;
let client: StripeClient;
let profiles: SeededProfiles;
let otherProfiles: SeededProfiles;
const clerk = randomUUID();
const approver = randomUUID();

/** Writes the event as the outbox would (the job itself is the worker's, tested there). */
const outbox: DocumentOutbox = {
  publish: async (trx, e) => {
    await sql`INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
      VALUES (${e.companyId}::uuid, ${e.topic}, ${e.aggregateType}, ${e.aggregateId}::uuid,
              ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
  },
};

interface Doc {
  credit: StripePaidCredit;
  refund: CustomerRefundView;
}

async function seedDoc(fx: LedgerFixture, p: SeededProfiles, prefix: string): Promise<Doc> {
  const [party = ''] = await seedBillableCustomers(fx, p, {
    count: 1,
    prefix: `Sweep${prefix}`,
    billDate: '2026-11-01',
  });
  const credit = await seedStripePaidCredit(fx, {
    professionalServicesProfileId: p.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
    partyId: party,
    clearingAccountId: fx.acct['1210'] ?? '',
  });
  const refund = await fx.inTenant((trx) =>
    createCustomerRefund(
      trx,
      {
        companyId: fx.companyId,
        id: randomUUID(),
        partyId: credit.partyId,
        refundDate: '2026-11-24',
        amount: '220.00',
        method: 'stripe',
        createdBy: clerk,
      },
      { stripeCheck: assertStripeRefundable },
    ),
  );
  Object.assign(stub.vars, {
    [`${prefix}RefundId`]: refund.refundId,
    [`${prefix}RefundNo`]: refund.refundNo,
    [`${prefix}CreditNoteId`]: credit.creditNoteId,
    [`${prefix}CreditNoteNo`]: credit.creditNoteNo,
    [`${prefix}PaymentIntentId`]: credit.paymentIntentId,
    [`${prefix}StripeRefundId`]: `re_1SQbT0208${prefix}`,
    [`${prefix}StripeRefundIdA`]: `re_1SQbT0208${prefix}A`,
    [`${prefix}StripeRefundIdB`]: `re_1SQbT0208${prefix}B`,
  });
  return { credit, refund };
}

const approve = (fx: LedgerFixture, d: Doc) =>
  fx.inTenant((trx) =>
    approveCustomerRefund(trx, {
      companyId: fx.companyId,
      refundId: d.refund.refundId,
      approvedBy: approver,
      today: '2026-11-24',
    }),
  );

const docs: Record<string, Doc> = {};

/** What the sweep must never change: journals, Stripe records, document status. */
const ledgerState = async (fx: LedgerFixture) =>
  (
    await fx.admin.query<{ entries: number; recorded: number; statuses: string }>(
      `SELECT (SELECT count(*)::int FROM app.journal_entry WHERE tenant_id = $1) AS entries,
              (SELECT count(*)::int FROM app.stripe_refund WHERE tenant_id = $1) AS recorded,
              (SELECT string_agg(id::text || ':' || status, ',' ORDER BY id)
                 FROM app.customer_refund WHERE tenant_id = $1) AS statuses`,
      [fx.tenantId],
    )
  ).rows[0];

const reported = async (fx: LedgerFixture) =>
  (
    await fx.admin.query<{ aggregate_id: string; payload: Record<string, unknown> }>(
      `SELECT aggregate_id::text, payload FROM app.outbox_event
        WHERE tenant_id = $1 AND topic = $2 ORDER BY created_at, id`,
      [fx.tenantId, STRIPE_REFUND_UNRECORDED],
    )
  ).rows;

const sweepAll = async (fx: LedgerFixture) => {
  const ids = await fx.inTenant((trx) => stripeRefundSweepCandidates(trx, fx.companyId));
  const out: Record<string, string | null> = {};
  for (const refundId of ids) {
    // One tenant transaction per document, as the worker does.
    const r = await fx.inTenant((trx) =>
      sweepStripeRefund(trx, client, outbox, { companyId: fx.companyId, refundId }),
    );
    out[refundId] = r.published ? r.finding : null;
  }
  return { ids, out };
};

beforeAll(async () => {
  // T-0253: the failure-sweep fixture's interactions (sends, later lookups, events) next to T-0208's.
  const sweep = loadCassette(REFUND_SWEEP_FIXTURE);
  const failures = loadCassette(REFUND_FAILURE_SWEEP_FIXTURE);
  stub = await startRecordedStripe({
    ...sweep,
    interactions: [...sweep.interactions, ...failures.interactions],
  });
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000020801');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000020802');
  for (const fx of [f, other]) {
    for (const id of [clerk, approver]) {
      await fx.admin.query(
        `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
        [id, fx.tenantId, `${id}@t0208.test`],
      );
    }
  }
  profiles = await seedBillingCompany(f);
  otherProfiles = await seedBillingCompany(other);
  Object.assign(stub.vars, { tenantId: f.tenantId, companyId: f.companyId });
  docs['unapproved'] = await seedDoc(f, profiles, 'unapproved');
  docs['unrecorded'] = await seedDoc(f, profiles, 'unrecorded');
  docs['cancelled'] = await seedDoc(f, profiles, 'cancelled');
  docs['clean'] = await seedDoc(f, profiles, 'clean');
  docs['failedonly'] = await seedDoc(f, profiles, 'failedonly');
  docs['twice'] = await seedDoc(f, profiles, 'twice');
  for (const k of ['unrecorded', 'cancelled', 'clean', 'failedonly', 'twice']) {
    const d = docs[k];
    if (d) await approve(f, d);
  }
  // A cancelled document whose create landed at Stripe after the cancel (r10 M1(c)).
  const c = docs['cancelled'];
  if (c)
    await f.inTenant((trx) =>
      cancelCustomerRefund(
        trx,
        { companyId: f.companyId, refundId: c.refund.refundId },
        { heldAtStripe: async () => null, sendNotFinished: async () => null },
      ),
    );
}, 240_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
  await (other as LedgerFixture | undefined)?.close();
});

describe('SS-UC11-17 the nightly sweep reports Stripe refunds no document records, and records and creates nothing', () => {
  it('SS-UC11-17 one report per stray document (unapproved, approved-unrecorded, cancelled, two live); none for clean or failed-only; no create, no journal; a second sweep adds nothing', async () => {
    const before = await ledgerState(f);
    const first = await sweepAll(f);
    const id = (k: string) => docs[k]?.refund.refundId ?? '';
    expect([...first.ids].sort()).toEqual(
      ['unapproved', 'unrecorded', 'cancelled', 'clean', 'failedonly', 'twice'].map(id).sort(),
    );
    expect(first.out).toEqual({
      [id('unapproved')]: 'held_unapproved',
      [id('unrecorded')]: 'held_unrecorded',
      [id('cancelled')]: 'held_cancelled',
      [id('twice')]: 'several_live',
      [id('clean')]: null,
      [id('failedonly')]: null,
    });
    const events = await reported(f);
    expect(events.map((e) => e.aggregate_id).sort()).toEqual(
      ['unapproved', 'unrecorded', 'cancelled', 'twice'].map(id).sort(),
    );
    expect(events.find((e) => e.aggregate_id === id('unrecorded'))?.payload).toEqual({
      refundId: id('unrecorded'),
      refundNo: docs['unrecorded']?.refund.refundNo,
      finding: 'held_unrecorded',
      stripeRefundIds: ['re_1SQbT0208unrecorded'],
    });
    // Read-only: no create at Stripe, nothing recorded, no status changed.
    expect(stub.received.filter((x) => x.method !== 'GET')).toEqual([]);
    expect(stub.mismatches).toEqual([]);
    expect(await ledgerState(f)).toEqual(before);

    // Idempotent: while the first reports are not delivered, a second sweep publishes nothing.
    const second = await sweepAll(f);
    expect(Object.values(second.out).filter((x) => x !== null)).toEqual([]);
    expect(await reported(f)).toHaveLength(4);
    expect(await ledgerState(f)).toEqual(before);
  });

  it("SS-UC11-17 tenant isolation: one tenant's sweep never sees, asks Stripe about or reports another tenant's documents", async () => {
    Object.assign(stub.vars, { tenantId: other.tenantId, companyId: other.companyId });
    const foreign = await seedDoc(other, otherProfiles, 'foreign');
    Object.assign(stub.vars, { tenantId: f.tenantId, companyId: f.companyId });
    const asked = stub.received.length;
    const mine = await f.inTenant((trx) => stripeRefundSweepCandidates(trx, f.companyId));
    expect(mine).not.toContain(foreign.refund.refundId);
    // Another company's id is never found under this tenant (RLS): nothing asked, nothing reported.
    const cross = await f.inTenant((trx) =>
      sweepStripeRefund(trx, client, outbox, {
        companyId: other.companyId,
        refundId: foreign.refund.refundId,
      }).then(
        (r) => r,
        (e: unknown) => (e as { code?: string }).code ?? String(e),
      ),
    );
    expect(cross).toBe('REFUND_NOT_FOUND');
    expect(stub.received.length).toBe(asked);
    expect(await reported(other)).toEqual([]);
    // Its own sweep, in its own tenant, reports its own stray.
    Object.assign(stub.vars, { tenantId: other.tenantId, companyId: other.companyId });
    const own = await sweepAll(other);
    expect(own.out).toEqual({ [foreign.refund.refundId]: 'held_unapproved' });
    expect((await reported(other)).map((e) => e.aggregate_id)).toEqual([foreign.refund.refundId]);
    Object.assign(stub.vars, { tenantId: f.tenantId, companyId: f.companyId });
  });

  it('SS-UC11-17 the report handler repeats the read-only look: a permanent HELD_AT_STRIPE error while the stray is there, success once a person recorded it', async () => {
    const handler = stripeRefundUnrecordedHandler({ client });
    expect(handler.name).toBe(STRIPE_REFUND_UNRECORDED_HANDLER);
    expect(handler.topics).toEqual([STRIPE_REFUND_UNRECORDED]);
    const d = docs['unrecorded'];
    if (!d) throw new Error('no doc');
    const event = {
      id: randomUUID(),
      tenantId: f.tenantId,
      companyId: f.companyId,
      topic: STRIPE_REFUND_UNRECORDED,
      aggregateType: 'customer_refund',
      aggregateId: d.refund.refundId,
      payload: { refundId: d.refund.refundId },
      createdAt: NOW,
    };
    const before = await ledgerState(f);
    const err = await f
      .inTenant((trx) => handler.handle(trx, event))
      .then(
        () => null,
        (e: unknown) => e as { code?: string; retryable?: boolean; message?: string },
      );
    expect(err).toMatchObject({ code: 'HELD_AT_STRIPE', retryable: false });
    expect(err?.message).toContain('re_1SQbT0208unrecorded');
    expect(err?.message).toContain(d.refund.refundNo);
    expect(err?.message).toContain('Check with Stripe');
    expect(await ledgerState(f)).toEqual(before);

    const unapproved = docs['unapproved'];
    if (!unapproved) throw new Error('no doc');
    const e2 = await f
      .inTenant((trx) => handler.handle(trx, { ...event, aggregateId: unapproved.refund.refundId }))
      .then(
        () => null,
        (e: unknown) => e as { code?: string; message?: string },
      );
    expect(e2?.code).toBe('HELD_AT_STRIPE');
    expect(e2?.message).toMatch(/not approved/);

    // A person records it with "Check with Stripe" (the T-0189 path, which records once).
    const c = await f.inTenant((trx) =>
      checkStripeCustomerRefund(trx, client, {
        companyId: f.companyId,
        refundId: d.refund.refundId,
        now: NOW,
        createdBy: approver,
      }),
    );
    expect(c.outcome).toBe('recorded');
    expect(
      (await f.inTenant((trx) => getCustomerRefund(trx, f.companyId, d.refund.refundId))).status,
    ).toBe('paid');
    // The retry of the report now succeeds (the Sync issue resolves), and records nothing more.
    const after = await ledgerState(f);
    await f.inTenant((trx) => handler.handle(trx, event));
    expect(await ledgerState(f)).toEqual(after);
    // A paid document is no longer a sweep candidate.
    expect(await f.inTenant((trx) => stripeRefundSweepCandidates(trx, f.companyId))).not.toContain(
      d.refund.refundId,
    );
    expect(stub.received.filter((x) => x.method !== 'GET')).toEqual([]);
  });
});

const financeAdmin = randomUUID();

/** Request, approve (another person) and send once through the stub: the document is paid. */
async function paidStripeDoc(prefix: string) {
  const d = await seedDoc(f, profiles, prefix);
  const posts = stub.received.filter((x) => x.method === 'POST').length;
  const sent = await f.inTenant(async (trx) => {
    await approveCustomerRefund(trx, {
      companyId: f.companyId,
      refundId: d.refund.refundId,
      approvedBy: approver,
      today: '2026-11-24',
    });
    return sendStripeCustomerRefund(trx, client, {
      companyId: f.companyId,
      refundId: d.refund.refundId,
      now: NOW,
    });
  });
  expect(stub.received.filter((x) => x.method === 'POST').length).toBe(posts + 1);
  expect(sent.refund.status).toBe('paid');
  return { ...d, entryId: sent.entryId, stripeRefundId: sent.stripeRefundId };
}

const failureReports = (refundId: string) =>
  f.admin
    .query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id::text, payload FROM app.outbox_event
        WHERE tenant_id = $1 AND topic = $2 AND aggregate_id = $3 ORDER BY created_at, id`,
      [f.tenantId, STRIPE_REFUND_FAILURE_UNSEEN, refundId],
    )
    .then((r) => r.rows);

const failureRows = (refundId: string) =>
  f.admin
    .query<{ event_id: string; stripe_status: string; reversal_entry_id: string }>(
      `SELECT event_id, stripe_status, reversal_entry_id::text FROM app.stripe_refund_failure
        WHERE tenant_id = $1 AND refund_id = $2`,
      [f.tenantId, refundId],
    )
    .then((r) => r.rows);

const reversalsOf = (entryId: string) =>
  f.admin
    .query<{ id: string }>(
      `SELECT id::text FROM app.journal_entry WHERE tenant_id = $1 AND reversal_of_id = $2`,
      [f.tenantId, entryId],
    )
    .then((r) => r.rows);

const unseenEvent = (refundId: string) => ({
  id: randomUUID(),
  tenantId: f.tenantId,
  companyId: f.companyId,
  topic: STRIPE_REFUND_FAILURE_UNSEEN,
  aggregateType: 'customer_refund',
  aggregateId: refundId,
  payload: { refundId },
  createdAt: NOW,
});

const sweepFailure = (refundId: string) =>
  f.inTenant((trx) =>
    sweepStripeRefundFailure(trx, client, outbox, { companyId: f.companyId, refundId }),
  );

describe('SS-UC11-28 T-0253 the nightly sweep finds recorded Stripe refunds that Stripe failed without a webhook', () => {
  it('SS-UC11-28 AC-1 a paid document whose Stripe refund failed at Stripe (no failure row) is reported once; the handler reverses it once (GP-053) from Stripe’s own event; a second run changes nothing', async () => {
    expect(SWEEP_PAID_DAYS).toBe(120);
    const missed = await paidStripeDoc('missed');
    const candidates = await f.inTenant((trx) => stripeFailureSweepCandidates(trx, f.companyId));
    expect(candidates).toContain(missed.refund.refundId);

    const first = await sweepFailure(missed.refund.refundId);
    expect(first).toEqual({ finding: 'failed_at_stripe', published: true });
    expect(await failureReports(missed.refund.refundId)).toEqual([
      {
        id: expect.any(String) as unknown,
        payload: {
          refundId: missed.refund.refundId,
          refundNo: missed.refund.refundNo,
          stripeRefundId: missed.stripeRefundId,
          stripeStatus: 'failed',
        },
      },
    ]);
    // The sweep itself records nothing: still paid, no failure row, no reversal.
    expect(await failureRows(missed.refund.refundId)).toEqual([]);
    expect(await reversalsOf(missed.entryId)).toEqual([]);
    // Reported once: a second sweep while the report is undelivered publishes nothing.
    expect(await sweepFailure(missed.refund.refundId)).toEqual({
      finding: 'failed_at_stripe',
      published: false,
    });
    expect(await failureReports(missed.refund.refundId)).toHaveLength(1);

    // The report's handler: Stripe's refund.failed event, then the webhook's GP-053 reversal.
    const handler = stripeRefundFailureUnseenHandler({ client, outbox });
    expect(handler).toMatchObject({
      name: STRIPE_REFUND_FAILURE_UNSEEN_HANDLER,
      topics: [STRIPE_REFUND_FAILURE_UNSEEN],
    });
    await f.inTenant((trx) => handler.handle(trx, unseenEvent(missed.refund.refundId)));
    const rowsAfter = await failureRows(missed.refund.refundId);
    expect(rowsAfter).toHaveLength(1);
    expect(rowsAfter[0]).toMatchObject({ stripe_status: 'failed' });
    expect(rowsAfter[0]?.event_id).toMatch(/^evt_1SR0253Missed/);
    expect(await reversalsOf(missed.entryId)).toEqual([{ id: rowsAfter[0]?.reversal_entry_id }]);
    expect(
      await f.inTenant((trx) => getCustomerRefund(trx, f.companyId, missed.refund.refundId)),
    ).toMatchObject({ status: 'cancelled', entryId: null });
    // The failure notice (ADR-0112) tells a person, as for the webhook.
    const notices = await f.admin.query(
      `SELECT 1 FROM app.outbox_event WHERE tenant_id = $1 AND topic = $2 AND aggregate_id = $3`,
      [f.tenantId, STRIPE_REFUND_FAILED, missed.refund.refundId],
    );
    expect(notices.rows).toHaveLength(1);

    // Idempotent: the handler again, and the next night, change nothing.
    await f.inTenant((trx) => handler.handle(trx, unseenEvent(missed.refund.refundId)));
    expect(await failureRows(missed.refund.refundId)).toHaveLength(1);
    expect(await reversalsOf(missed.entryId)).toHaveLength(1);
    expect(await f.inTenant((trx) => stripeFailureSweepCandidates(trx, f.companyId))).not.toContain(
      missed.refund.refundId,
    );
    expect(stub.received.filter((x) => x.method === 'POST' && x.matched === null)).toEqual([]);
    expect(
      stub.received.filter(
        (x) => x.method === 'POST' && x.form['metadata[lf_refund_id]'] === missed.refund.refundId,
      ),
    ).toHaveLength(1);
    expect(stub.mismatches).toEqual([]);
  });

  it('SS-UC11-28 AC-2 a paid document whose Stripe refund is live is not reported; nothing is created at Stripe and nothing changes', async () => {
    const live = await paidStripeDoc('live');
    const posts = stub.received.filter((x) => x.method === 'POST').length;
    const before = await ledgerState(f);
    expect(await sweepFailure(live.refund.refundId)).toEqual({ finding: null, published: false });
    expect(await failureReports(live.refund.refundId)).toEqual([]);
    // The handler on a stale report does nothing either.
    await f.inTenant((trx) =>
      stripeRefundFailureUnseenHandler({ client, outbox }).handle(
        trx,
        unseenEvent(live.refund.refundId),
      ),
    );
    expect(await ledgerState(f)).toEqual(before);
    expect(stub.received.filter((x) => x.method === 'POST').length).toBe(posts);
    expect(
      await f.inTenant((trx) => getCustomerRefund(trx, f.companyId, live.refund.refundId)),
    ).toMatchObject({ status: 'paid', entryId: live.entryId });
    expect(stub.mismatches).toEqual([]);
  });
});

describe('SS-UC11-29 T-0253 a failure the sweep cannot reverse stays a Sync issue and changes nothing', () => {
  it('SS-UC11-29 no event listed any more: the handler fails permanently (FAILURE_EVENT_GONE) naming the document, and records nothing', async () => {
    const gone = await paidStripeDoc('gone');
    expect((await sweepFailure(gone.refund.refundId)).published).toBe(true);
    const before = await ledgerState(f);
    const err = await f
      .inTenant((trx) =>
        stripeRefundFailureUnseenHandler({ client, outbox }).handle(
          trx,
          unseenEvent(gone.refund.refundId),
        ),
      )
      .then(
        () => null,
        (e: unknown) => e as { code?: string; retryable?: boolean; message?: string },
      );
    expect(err).toMatchObject({ code: 'FAILURE_EVENT_GONE', retryable: false });
    expect(err?.message).toContain(gone.refund.refundNo);
    expect(err?.message).toContain(gone.stripeRefundId);
    expect(await ledgerState(f)).toEqual(before);
    expect(await failureRows(gone.refund.refundId)).toEqual([]);
  });

  it('SS-UC11-29 an AR-locked period: the handler fails permanently (REFUND_FAILURE_NOT_POSTED) and writes nothing; once the period is open the retry reverses once', async () => {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [financeAdmin, f.tenantId, `${financeAdmin}@t0253.test`],
    );
    await f.admin.query(
      'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
      [f.tenantId, financeAdmin, 'finance_admin'],
    );
    const locked = await paidStripeDoc('locked');
    expect((await sweepFailure(locked.refund.refundId)).published).toBe(true);
    const november =
      (
        await f.admin.query<{ id: string }>(
          `SELECT id::text FROM app.fiscal_period WHERE company_id = $1
            AND start_date <= '2026-11-27' AND end_date >= '2026-11-27'`,
          [f.companyId],
        )
      ).rows[0]?.id ?? '';
    await f.inTenant((trx) =>
      setPeriodSettings(trx, {
        settings: { ...DEFAULT_PERIOD_SETTINGS, lockDatePolicy: 'reject' },
        setBy: financeAdmin,
        reason: 'policy reject for the T-0253 scenario',
      }),
    );
    await f.inTenant((trx) =>
      setPeriodStatus(trx, { periodId: november, status: 'ar_locked', actorId: financeAdmin }),
    );
    const handler = stripeRefundFailureUnseenHandler({ client, outbox });
    try {
      const before = await ledgerState(f);
      const err = await f
        .inTenant((trx) => handler.handle(trx, unseenEvent(locked.refund.refundId)))
        .then(
          () => null,
          (e: unknown) => e as { code?: string; retryable?: boolean; message?: string },
        );
      expect(err).toMatchObject({ code: 'REFUND_FAILURE_NOT_POSTED', retryable: false });
      expect(err?.message).toContain(locked.refund.refundNo);
      expect(err?.message).toContain('PERIOD_LOCKED');
      expect(await ledgerState(f)).toEqual(before);
      expect(await failureRows(locked.refund.refundId)).toEqual([]);
    } finally {
      await f.inTenant((trx) =>
        setPeriodStatus(trx, {
          periodId: november,
          status: 'open',
          actorId: financeAdmin,
          reason: 'end of the T-0253 scenario',
        }),
      );
    }
    // The Sync issue's retry, with the period open: reversed once.
    await f.inTenant((trx) => handler.handle(trx, unseenEvent(locked.refund.refundId)));
    expect(await failureRows(locked.refund.refundId)).toHaveLength(1);
    expect(await reversalsOf(locked.entryId)).toHaveLength(1);
    expect(stub.mismatches).toEqual([]);
  });
});

/** The failure event the fixture lists for `prefix`, filled with the run's ids (the webhook body). */
function listedFailureEvent(prefix: string) {
  const it = loadCassette(REFUND_FAILURE_SWEEP_FIXTURE).interactions.find(
    (x) => x.name === `list-events-${prefix}`,
  );
  const body = JSON.parse(
    JSON.stringify(it?.response.body ?? {}).replace(
      /\{\{(\w+)\}\}/g,
      (_m, k: string) => stub.vars[k] ?? `{{${k}}}`,
    ),
  ) as { data: StripeEvent[] };
  const ev = body.data[0];
  if (!ev) throw new Error(`no listed event for ${prefix}`);
  return ev as StripeEvent & { type: RefundEventType };
}

/** What the signed webhook does once its signature is verified (handleStripeWebhook). */
const webhook = (ev: StripeEvent & { type: RefundEventType }) =>
  f.inTenant((trx) => {
    const facts = refundFactsOf(ev);
    if (typeof facts !== 'object') throw new Error(`not refund facts: ${facts}`);
    return processRefundEvent(trx, ev, facts, { mode: 'test', outbox });
  });

describe('SS-UC11-28 security review r14 L4: the webhook and the sweep reverse a failure once, in either order', () => {
  it('SS-UC11-28 L4 webhook first: the sweep finds nothing and a stale report does nothing', async () => {
    const d = await paidStripeDoc('raceA');
    const ev = listedFailureEvent('raceA');
    expect(await webhook(ev)).toMatchObject({ kind: 'refund_reversed' });
    expect(await sweepFailure(d.refund.refundId)).toEqual({ finding: null, published: false });
    const before = await ledgerState(f);
    await f.inTenant((trx) =>
      stripeRefundFailureUnseenHandler({ client, outbox }).handle(
        trx,
        unseenEvent(d.refund.refundId),
      ),
    );
    expect(await ledgerState(f)).toEqual(before);
    expect(await failureRows(d.refund.refundId)).toHaveLength(1);
    expect(await reversalsOf(d.entryId)).toHaveLength(1);
  });

  it('SS-UC11-28 L4 sweep first: the late webhook is refund_duplicate and changes nothing', async () => {
    const d = await paidStripeDoc('raceB');
    expect((await sweepFailure(d.refund.refundId)).published).toBe(true);
    await f.inTenant((trx) =>
      stripeRefundFailureUnseenHandler({ client, outbox }).handle(
        trx,
        unseenEvent(d.refund.refundId),
      ),
    );
    const before = await ledgerState(f);
    expect(await webhook(listedFailureEvent('raceB'))).toMatchObject({ kind: 'refund_duplicate' });
    expect(await ledgerState(f)).toEqual(before);
    expect(await failureRows(d.refund.refundId)).toHaveLength(1);
    expect(await reversalsOf(d.entryId)).toHaveLength(1);
  });
});

describe('SS-UC11-29 security review r14 L4: a listed event that is not this tenant’s, or of the other mode, is never used', () => {
  it('SS-UC11-29 L4 another tenant in the event metadata: FAILURE_EVENT_GONE, nothing written', async () => {
    Object.assign(stub.vars, { otherTenantId: other.tenantId });
    const d = await paidStripeDoc('alien');
    const before = await ledgerState(f);
    const err = await f
      .inTenant((trx) =>
        stripeRefundFailureUnseenHandler({ client, outbox }).handle(
          trx,
          unseenEvent(d.refund.refundId),
        ),
      )
      .then(
        () => null,
        (e: unknown) => e as { code?: string; retryable?: boolean },
      );
    expect(err).toMatchObject({ code: 'FAILURE_EVENT_GONE', retryable: false });
    expect(await ledgerState(f)).toEqual(before);
    expect(await failureRows(d.refund.refundId)).toEqual([]);
  });

  it('SS-UC11-29 L4 a live-mode event on a test-mode deployment: refused (livemode_mismatch), nothing written', async () => {
    const d = await paidStripeDoc('livemode');
    const before = await ledgerState(f);
    const err = await f
      .inTenant((trx) =>
        stripeRefundFailureUnseenHandler({ client, outbox }).handle(
          trx,
          unseenEvent(d.refund.refundId),
        ),
      )
      .then(
        () => null,
        (e: unknown) => e as { code?: string; retryable?: boolean; message?: string },
      );
    expect(err).toMatchObject({ code: 'FAILURE_EVENT_GONE', retryable: false });
    expect(err?.message).toContain('livemode_mismatch');
    expect(await ledgerState(f)).toEqual(before);
    expect(await failureRows(d.refund.refundId)).toEqual([]);
    expect(stub.mismatches).toEqual([]);
  });
});
