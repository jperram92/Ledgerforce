/**
 * A Stripe refund that fails after it was recorded paid (T-0229, ADR-0112, RQ-0194, GP-053;
 * security review r10 I1). Real PostgreSQL as lf_app. The refunds are sent and recorded through
 * the connector against the local Stripe stub replaying the documented fixture; the webhook bodies
 * come from the same fixture and are signed here with a per-run secret. Never the network.
 *
 * SS-UC11-21: `refund.updated` to `failed` for a recorded refund reverses its GP-006 Stripe entry
 * once (GP-053: allocation reversed, entry reversed, dated the failure in the tenant's zone) and
 * the customer's credit is refundable again; a replay, `refund.failed` and `charge.refund.updated`
 * for the same failure change nothing.
 * SS-UC11-22: the document's history shows the failure and a new refund for the reopened credit
 * is requested, approved by another person and sent as normal; the database refuses a paid →
 * cancelled move without a recorded failure and any change of the failure record.
 * SS-UC11-23: the webhook refuses a bad signature, ignores live statuses, unknown or foreign
 * refunds, mismatched amounts and the other mode, and never calls Stripe.
 * SS-UC11-24: the failure opens a Sync issue (the notice handler fails permanently, naming the
 * document) until a new refund of the customer exists.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  approveCustomerRefund,
  createCustomerRefund,
  customerCredit,
  getCustomerRefund,
  type CustomerRefundView,
  type DocumentEvent,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { approvedTables, parsePostings } from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { SeededProfiles } from '@ledgerforce/products';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import { assertStripeRefundable, sendStripeCustomerRefund } from './refund.ts';
import {
  STRIPE_REFUND_FAILED,
  STRIPE_REFUND_FAILED_HANDLER,
  stripeRefundFailedHandler,
  stripeRefundFailureOf,
} from './refund-failed.ts';
import {
  loadCassette,
  REFUND_FAILED_FIXTURE,
  seedStripePaidCredit,
  startRecordedStripe,
  type RecordedStripe,
  type StripePaidCredit,
} from './testing/index.ts';
import { handleStripeWebhook, type StripeWebhookConfig } from './webhook.ts';
import { WebhookSignatureError } from './webhook-signature.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const gp053 = approvedTables(parsePostings(readFileSync(FILE, 'utf8'))).filter(
  (t) => t.entryId === 'GP-053',
);

/** 2026-11-24 11:00 in Sydney: the send. */
const NOW = new Date('2026-11-24T00:00:00Z');
const secret = `whsec_${randomBytes(24).toString('hex')}`;
const fixture = JSON.parse(readFileSync(REFUND_FAILED_FIXTURE, 'utf8')) as {
  events: { name: string; body: Record<string, unknown> }[];
};

let f: LedgerFixture;
let stub: RecordedStripe;
let client: StripeClient;
let profiles: SeededProfiles;
let cfg: StripeWebhookConfig;
const published: DocumentEvent[] = [];
const outbox: DocumentOutbox = {
  publish: async (_t, e) => {
    published.push(e);
  },
};
const clerk = randomUUID();
const approver = randomUUID();

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(REFUND_FAILED_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000022901');
  profiles = await seedBillingCompany(f);
  for (const id of [clerk, approver]) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [id, f.tenantId, `${id}@t0229.test`],
    );
  }
  cfg = { secrets: [secret], mode: 'test', outbox };
  Object.assign(stub.vars, { tenantId: f.tenantId, companyId: f.companyId });
}, 180_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const seedCredit = async (prefix: string) => {
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix,
    billDate: '2026-11-01',
  });
  return seedStripePaidCredit(f, {
    professionalServicesProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
    partyId: party,
    clearingAccountId: f.acct['1210'] ?? '',
  });
};

/** Request (clerk), approve (another person) and send through the stub; the document is paid. */
async function paidStripeRefund(prefix: string, credit: StripePaidCredit, re: string) {
  const r = await f.inTenant((trx) =>
    createCustomerRefund(
      trx,
      {
        companyId: f.companyId,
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
    [`${prefix}RefundId`]: r.refundId,
    [`${prefix}RefundNo`]: r.refundNo,
    [`${prefix}CreditNoteId`]: credit.creditNoteId,
    [`${prefix}CreditNoteNo`]: credit.creditNoteNo,
    [`${prefix}PaymentIntentId`]: credit.paymentIntentId,
    [`${prefix}StripeRefundId`]: re,
  });
  return f.inTenant(async (trx) => {
    await approveCustomerRefund(trx, {
      companyId: f.companyId,
      refundId: r.refundId,
      approvedBy: approver,
      today: '2026-11-24',
    });
    return sendStripeCustomerRefund(trx, client, {
      companyId: f.companyId,
      refundId: r.refundId,
      now: NOW,
    });
  });
}

/** A fixture event with a fresh id, its placeholders filled, then `patch` applied to the refund. */
function eventBody(
  name: string,
  patch: (o: Record<string, unknown>, e: Record<string, unknown>) => void = () => {},
): { id: string; body: string } {
  const tpl = fixture.events.find((x) => x.name === name);
  if (!tpl) throw new Error(`no fixture event ${name}`);
  const id = `evt_${randomBytes(12).toString('hex')}`;
  const vars: Record<string, string> = { ...stub.vars, eventId: id };
  const e = JSON.parse(
    JSON.stringify(tpl.body).replace(/\{\{(\w+)\}\}/g, (_m, k: string) => vars[k] ?? `{{${k}}}`),
  ) as Record<string, unknown>;
  patch((e['data'] as { object: Record<string, unknown> }).object, e);
  return { id, body: JSON.stringify(e) };
}

const sign = (body: string, s = secret) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${String(t)},v1=${createHmac('sha256', s)
    .update(`${String(t)}.${body}`)
    .digest('hex')}`;
};

const deliver = (body: string, header = sign(body)) =>
  handleStripeWebhook(f.db, Buffer.from(body), header, cfg);

const one = async <T>(q: string, params: unknown[]): Promise<T> =>
  (await f.admin.query(q, params)).rows[0] as T;

const count = async (q: string, params: unknown[]) =>
  Number((await one<{ n: string }>(q, params)).n);

const balanceOf = async (accountId: string) =>
  (
    await one<{ b: string }>(
      `SELECT coalesce(sum(debit - credit), 0)::numeric(19,4)::text AS b FROM app.journal_line l
         JOIN app.journal_entry e ON e.id = l.entry_id
        WHERE e.company_id = $1 AND l.account_id = $2`,
      [f.companyId, accountId],
    )
  ).b;

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e as { code?: string }).code ?? String(e),
  );

const handlerEvent = (refundId: string) => ({ companyId: f.companyId, aggregateId: refundId });

let failedDoc: CustomerRefundView;
let failedCredit: StripePaidCredit;
const failedRe = `re_${randomBytes(10).toString('hex')}`;

describe('SS-UC11-21 a recorded Stripe refund that Stripe fails is reversed once (GP-053) and the credit reopens', () => {
  it('SS-UC11-21 refund.updated → failed reverses the GP-006 Stripe entry, restores clearing and AR, reopens the credit; replays and the sibling events are duplicates', async () => {
    failedCredit = await seedCredit('Failed');
    const clearing = f.acct['1210'] ?? '';
    const clearingBefore = await balanceOf(clearing);
    const sent = await paidStripeRefund('lapsed', failedCredit, failedRe);
    expect(sent).toMatchObject({ stripeRefundId: failedRe, replayed: false });
    expect(sent.refund).toMatchObject({ status: 'paid', paidOn: '2026-11-24' });
    const held = await f.inTenant((trx) => customerCredit(trx, f.companyId, failedCredit.partyId));
    expect(held).toMatchObject({ requested: '0.0000', available: '0.0000' });
    const asked = stub.received.length;

    const ev = eventBody('refund-updated-failed');
    const out = await deliver(ev.body);
    expect(out).toMatchObject({
      kind: 'refund_reversed',
      eventId: ev.id,
      refundId: sent.refund.refundId,
      stripeRefundId: failedRe,
      status: 'failed',
      failedOn: '2026-11-27',
    });
    const reversalId = out.kind === 'refund_reversed' ? out.reversalEntryId : '';

    // GP-053: the original is reversed by a mirror dated the failure date in Sydney.
    const original = await one<{ status: string }>(
      'SELECT status FROM app.journal_entry WHERE id = $1',
      [sent.entryId],
    );
    expect(original.status).toBe('reversed');
    const rev = await one<{ source_type: string; reversal_of_id: string; entry_date: string }>(
      `SELECT source_type, reversal_of_id::text, to_char(entry_date, 'YYYY-MM-DD') AS entry_date
         FROM app.journal_entry WHERE id = $1`,
      [reversalId],
    );
    expect(rev).toEqual({
      source_type: 'ledger_reversal',
      reversal_of_id: sent.entryId,
      entry_date: '2026-11-27',
    });
    const lines = (
      await f.admin.query(
        `SELECT a.code, l.debit::text, l.credit::text, l.party_id::text FROM app.journal_line l
           JOIN app.account a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY l.line_no`,
        [reversalId],
      )
    ).rows as { code: string; debit: string; credit: string; party_id: string | null }[];
    const b53 = gp053.find((t) => t.label === 'b');
    expect(b53?.lines.map((l) => [l.binding, l.debit, l.credit, l.party])).toEqual([
      ['system:AR_CONTROL', '0', '220.00', 'Acme'],
      ['setting:stripe.clearing_account', '220.00', '0', null],
    ]);
    expect(lines).toEqual([
      { code: '1200', debit: '0.0000', credit: '220.0000', party_id: failedCredit.partyId },
      { code: '1210', debit: '220.0000', credit: '0.0000', party_id: null },
    ]);
    expect(await balanceOf(clearing)).toBe(clearingBefore);

    // The credit note is open again; the refund and reversal items close each other.
    const cnOpen = await one<{ o: string }>(
      `SELECT open_amount::text AS o FROM app.subledger_entry
        WHERE entry_id = $1 AND control_role = 'AR_CONTROL'`,
      [failedCredit.creditNoteEntryId],
    );
    expect(cnOpen.o).toBe('-220.0000');
    const freed = await f.inTenant((trx) => customerCredit(trx, f.companyId, failedCredit.partyId));
    expect(freed).toMatchObject({ requested: '0.0000', available: '220.0000' });

    // Never a Stripe call from the webhook.
    expect(stub.received.length).toBe(asked);
    expect(published.filter((e) => e.topic === STRIPE_REFUND_FAILED)).toEqual([
      expect.objectContaining({
        aggregateType: 'customer_refund',
        aggregateId: sent.refund.refundId,
      }),
    ]);

    // Replay of the same event, and the two sibling events of the same failure: nothing more.
    for (const body of [
      ev.body,
      eventBody('refund-failed').body,
      eventBody('charge-refund-updated-failed').body,
    ]) {
      expect(await deliver(body)).toMatchObject({
        kind: 'refund_duplicate',
        stripeRefundId: failedRe,
      });
    }
    expect(
      await count(
        `SELECT count(*) AS n FROM app.journal_entry WHERE company_id = $1 AND reversal_of_id = $2`,
        [f.companyId, sent.entryId],
      ),
    ).toBe(1);
    expect(
      await count(
        'SELECT count(*) AS n FROM app.stripe_refund_failure WHERE stripe_refund_id = $1',
        [failedRe],
      ),
    ).toBe(1);
    expect(published.filter((e) => e.topic === STRIPE_REFUND_FAILED)).toHaveLength(1);
    expect(stub.received.length).toBe(asked);
    failedDoc = sent.refund;
  });
});

describe('SS-UC11-24 a refund that failed at Stripe after it was recorded opens a Sync issue naming the document', () => {
  it('SS-UC11-24 the notice handler of ar.refund.stripe_failed fails permanently (dead letter → Sync issue) with the refund number, Stripe refund and reason', async () => {
    const handler = stripeRefundFailedHandler();
    expect(handler.name).toBe(STRIPE_REFUND_FAILED_HANDLER);
    expect(handler.topics).toEqual([STRIPE_REFUND_FAILED]);
    const notice = await f
      .inTenant((trx) => handler.handle(trx, handlerEvent(failedDoc.refundId)))
      .then(
        () => null,
        (e: unknown) => e as { code: string; retryable: boolean; message: string },
      );
    expect(notice).toMatchObject({ code: 'REFUND_FAILED_AT_STRIPE', retryable: false });
    expect(notice?.message).toContain(failedDoc.refundNo);
    expect(notice?.message).toContain(failedRe);

    expect(notice?.message).toContain('expired_or_canceled_card');
  });
});

describe('SS-UC11-22 the failed document keeps its history; a new refund of the reopened credit goes the normal way', () => {
  it('SS-UC11-22 the document is cancelled with its failure, reversal and audit row; a new refund is approved by another person and sent once', async () => {
    const doc = await f.inTenant((trx) => getCustomerRefund(trx, f.companyId, failedDoc.refundId));
    expect(doc).toMatchObject({ status: 'cancelled', entryId: null, paidOn: null });
    const failure = await f.inTenant((trx) =>
      stripeRefundFailureOf(trx, f.companyId, failedDoc.refundId),
    );
    expect(failure).toMatchObject({
      stripeRefundId: failedRe,
      status: 'failed',
      failureReason: 'expired_or_canceled_card',
      failedOn: '2026-11-27',
      entryId: failedDoc.entryId,
    });
    const audit = await one<{ actor_type: string; before: unknown; after: unknown }>(
      `SELECT actor_type, before, after FROM audit.audit_log
        WHERE action = 'stripe.refund_failed' AND entity_id = $1`,
      [failedDoc.refundId],
    );
    expect(audit).toMatchObject({
      actor_type: 'integration',
      before: { status: 'paid', entryId: failedDoc.entryId },
      after: {
        status: 'cancelled',
        stripeRefundId: failedRe,
        stripeStatus: 'failed',
        failureReason: 'expired_or_canceled_card',
        reversalEntryId: failure?.reversalEntryId,
      },
    });

    // The database keeps the failure record as written (append-only for lf_app).
    expect(
      await codeOf(
        f.inTenant((trx) =>
          sql`UPDATE app.stripe_refund_failure SET failure_reason = 'unknown'`.execute(trx),
        ),
      ),
    ).toMatch(/permission denied|42501/);

    const handler = stripeRefundFailedHandler();

    // A new refund of the reopened credit: requested, approved by another person, sent once.
    const again = `re_${randomBytes(10).toString('hex')}`;
    const r = await f.inTenant((trx) =>
      createCustomerRefund(
        trx,
        {
          companyId: f.companyId,
          id: randomUUID(),
          partyId: failedCredit.partyId,
          refundDate: '2026-11-28',
          amount: '220.00',
          method: 'stripe',
          createdBy: clerk,
        },
        { stripeCheck: assertStripeRefundable },
      ),
    );
    Object.assign(stub.vars, {
      againRefundId: r.refundId,
      againRefundNo: r.refundNo,
      againCreditNoteId: failedCredit.creditNoteId,
      againCreditNoteNo: failedCredit.creditNoteNo,
      againStripeRefundId: again,
    });
    const posts = stub.received.filter((x) => x.method === 'POST').length;
    const sent = await f.inTenant(async (trx) => {
      await approveCustomerRefund(trx, {
        companyId: f.companyId,
        refundId: r.refundId,
        approvedBy: approver,
        today: '2026-11-28',
      });
      return sendStripeCustomerRefund(trx, client, {
        companyId: f.companyId,
        refundId: r.refundId,
        now: new Date('2026-11-28T00:00:00Z'),
      });
    });
    expect(stub.mismatches).toEqual([]);
    expect(sent).toMatchObject({ stripeRefundId: again, replayed: false });
    expect(sent.refund).toMatchObject({ status: 'paid', approvedBy: approver });
    expect(stub.received.filter((x) => x.method === 'POST').length).toBe(posts + 1);
    const after = await f.inTenant((trx) => customerCredit(trx, f.companyId, failedCredit.partyId));
    expect(after).toMatchObject({ requested: '0.0000', available: '0.0000' });

    // SS-UC11-24: the Sync issue's handler now succeeds (a retried issue resolves).
    await f.inTenant((trx) => handler.handle(trx, handlerEvent(failedDoc.refundId)));
  });
});

describe('SS-UC11-23 the refund-status webhook acts only on a verified, matching failure and never calls Stripe', () => {
  it('SS-UC11-23 bad signature, live status, unknown/foreign refund, wrong amount, other mode: nothing changes; the guard refuses a cancel without a failure; canceled is then reversed', async () => {
    const credit = await seedCredit('Canceled');
    const re = `re_${randomBytes(10).toString('hex')}`;
    const sent = await paidStripeRefund('withdrawn', credit, re);
    const asked = stub.received.length;

    // The database refuses paid → cancelled without a recorded failure (lf_app).
    expect(
      await codeOf(
        f.inTenant((trx) =>
          sql`UPDATE app.customer_refund SET status = 'cancelled', entry_id = NULL, paid_on = NULL
               WHERE id = ${sent.refund.refundId}::uuid`.execute(trx),
        ),
      ),
    ).toMatch(/cannot move|check_violation|23514/);

    const bad = eventBody('refund-updated-canceled');
    await expect(deliver(bad.body, sign(bad.body, 'whsec_other'))).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    const cases: [string, Parameters<typeof eventBody>[1], string][] = [
      ['refund-updated-canceled-live', undefined, 'refund_live'],
      [
        'refund-updated-canceled',
        (o) => {
          o['amount'] = 21000;
        },
        'refund_mismatch',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          o['currency'] = 'nzd';
        },
        'refund_mismatch',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          (o['metadata'] as Record<string, string>)['lf_refund_id'] = randomUUID();
        },
        'refund_mismatch',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          o['id'] = `re_${randomBytes(8).toString('hex')}`;
        },
        'unknown_refund',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          (o['metadata'] as Record<string, string>)['lf_tenant_id'] = randomUUID();
        },
        'unknown_refund',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          (o['metadata'] as Record<string, string>)['lf_company_id'] = f.otherCompanyId;
        },
        'unknown_refund',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          o['metadata'] = {};
        },
        'not_ledgerforce',
      ],
      [
        'refund-updated-canceled',
        (o, e) => {
          o['livemode'] = true;
          e['livemode'] = true;
        },
        'livemode_mismatch',
      ],
      [
        'refund-updated-canceled',
        (o) => {
          o['status'] = 'mystery';
        },
        'malformed_refund',
      ],
    ];
    for (const [name, patch, reason] of cases) {
      const e = eventBody(name, patch);
      expect(await deliver(e.body), reason).toEqual({ kind: 'ignored', eventId: e.id, reason });
    }
    const still = await f.inTenant((trx) =>
      getCustomerRefund(trx, f.companyId, sent.refund.refundId),
    );
    expect(still).toMatchObject({ status: 'paid', entryId: sent.entryId });
    expect(
      await count(
        'SELECT count(*) AS n FROM app.stripe_refund_failure WHERE stripe_refund_id = $1',
        [re],
      ),
    ).toBe(0);

    // The real `canceled` is reversed (GP-053 variant), with no Stripe call at all.
    const ok = eventBody('refund-updated-canceled');
    expect(await deliver(ok.body)).toMatchObject({
      kind: 'refund_reversed',
      stripeRefundId: re,
      status: 'canceled',
    });
    const failure = await f.inTenant((trx) =>
      stripeRefundFailureOf(trx, f.companyId, sent.refund.refundId),
    );
    expect(failure).toMatchObject({ status: 'canceled', failureReason: null });
    const freed = await f.inTenant((trx) => customerCredit(trx, f.companyId, credit.partyId));
    expect(freed).toMatchObject({ requested: '0.0000', available: '220.0000' });
    expect(stub.received.length).toBe(asked);
  });
});
