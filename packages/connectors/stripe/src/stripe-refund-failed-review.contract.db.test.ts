/**
 * T-0229 review r13 fixes (ADR-0112 addendum, RQ-0194 addendum, GP-053). Real PostgreSQL as
 * lf_app; the refunds are sent through the local Stripe stub replaying the documented fixture and
 * the webhook bodies come from the same fixture, signed here. Never the network.
 *
 * M1 (SS-UC11-22): a failed refund no longer counts against the payment's refundable amount, so a
 * failed refund of the payment's FULL amount can be refunded again through Stripe.
 * M2 (SS-UC11-24): a reversal the engine refuses (AR-locked period, policy reject) still answers
 * NOT_POSTABLE (503, Stripe retries) and writes nothing of the reversal, but a separate committed
 * write publishes one `ar.refund.stripe_failure_not_postable` event per Stripe refund (its
 * read-only handler's dead letter is the Sync issue) and a structured log line is written.
 * L2 (SS-UC11-21): with the redirect policy the allocation reversal, the entry reversal and the
 * failure record all carry the engine's effective date.
 * L1 (SS-UC11-22): the database refuses paid → cancelled when the failure row's reversal entry is
 * not the reversal of the document's entry, or its Stripe refund belongs to another entry.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  approveCustomerRefund,
  createCustomerRefund,
  customerCredit,
  getCustomerRefund,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  DEFAULT_PERIOD_SETTINGS,
  reverse,
  reverseAllocation,
  setPeriodSettings,
  setPeriodStatus,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { SeededProfiles } from '@ledgerforce/products';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import { assertStripeRefundable, sendStripeCustomerRefund } from './refund.ts';
import {
  STRIPE_REFUND_FAILURE_NOT_POSTABLE,
  STRIPE_REFUND_FAILURE_NOT_POSTABLE_HANDLER,
  stripeRefundFailureNotPostableHandler,
} from './refund-failed.ts';
import {
  loadCassette,
  REFUND_FAILED_FIXTURE,
  seedStripePaidCredit,
  startRecordedStripe,
  type RecordedStripe,
  type StripePaidCredit,
} from './testing/index.ts';
import { handleStripeWebhook, StripeWebhookError, type StripeWebhookConfig } from './webhook.ts';

/** 2026-11-24 11:00 in Sydney: the sends. */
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
const logs: Record<string, unknown>[] = [];
/** The document outbox writes app.outbox_event in the caller's transaction, as the API's does. */
const outbox: DocumentOutbox = {
  publish: async (trx, e) => {
    await sql`INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
      VALUES (${e.companyId}, ${e.topic}, ${e.aggregateType}, ${e.aggregateId},
              ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
  },
};
const clerk = randomUUID();
const approver = randomUUID();
const financeAdmin = randomUUID();

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(REFUND_FAILED_FIXTURE));
  client = new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000022902');
  profiles = await seedBillingCompany(f);
  for (const id of [clerk, approver, financeAdmin]) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [id, f.tenantId, `${id}@t0229r.test`],
    );
  }
  await f.admin.query('INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)', [
    f.tenantId,
    financeAdmin,
    'finance_admin',
  ]);
  cfg = { secrets: [secret], mode: 'test', outbox, log: (line) => logs.push(line) };
  Object.assign(stub.vars, { tenantId: f.tenantId, companyId: f.companyId });
}, 180_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const seedCredit = async (prefix: string, creditLineAmount?: string) => {
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix,
    billDate: '2026-11-01',
  });
  return seedStripePaidCredit(f, {
    professionalServicesProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
    partyId: party,
    clearingAccountId: f.acct['1210'] ?? '',
    ...(creditLineAmount ? { creditLineAmount } : {}),
  });
};

/** Request (clerk), approve (another person) and send once; the document is paid. */
async function paidStripeRefund(
  prefix: string,
  credit: StripePaidCredit,
  re: string,
  amount: string,
  refundDate = '2026-11-24',
  now = NOW,
) {
  const r = await f.inTenant((trx) =>
    createCustomerRefund(
      trx,
      {
        companyId: f.companyId,
        id: randomUUID(),
        partyId: credit.partyId,
        refundDate,
        amount,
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
  const posts = stub.received.filter((x) => x.method === 'POST').length;
  const sent = await f.inTenant(async (trx) => {
    await approveCustomerRefund(trx, {
      companyId: f.companyId,
      refundId: r.refundId,
      approvedBy: approver,
      today: refundDate,
    });
    return sendStripeCustomerRefund(trx, client, {
      companyId: f.companyId,
      refundId: r.refundId,
      now,
    });
  });
  expect(stub.mismatches).toEqual([]);
  expect(stub.received.filter((x) => x.method === 'POST').length).toBe(posts + 1);
  return sent;
}

function eventBody(name: string): { id: string; body: string } {
  const tpl = fixture.events.find((x) => x.name === name);
  if (!tpl) throw new Error(`no fixture event ${name}`);
  const id = `evt_${randomBytes(12).toString('hex')}`;
  const vars: Record<string, string> = { ...stub.vars, eventId: id };
  return {
    id,
    body: JSON.stringify(tpl.body).replace(
      /\{\{(\w+)\}\}/g,
      (_m, k: string) => vars[k] ?? `{{${k}}}`,
    ),
  };
}

const deliver = (body: string) => {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex');
  return handleStripeWebhook(f.db, Buffer.from(body), `t=${String(t)},v1=${v1}`, cfg);
};

const rows = async <T>(q: string, params: unknown[]) =>
  (await f.admin.query(q, params)).rows as T[];

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e as { code?: string }).code ?? String(e),
  );

let againDoc: { refundId: string; entryId: string; creditNoteEntryId: string };

describe('SS-UC11-22 review r13 M1: a failed refund of the payment’s full amount can be refunded again through Stripe', () => {
  it('SS-UC11-22 M1 a failed 1,375.00 refund (the whole payment) is reversed and a new 1,375.00 Stripe refund is requested, approved and sent once', async () => {
    const credit = await seedCredit('Whole', '1250.00');
    const re = `re_${randomBytes(10).toString('hex')}`;
    const sent = await paidStripeRefund('whole', credit, re, '1375.00');
    expect(sent.refund).toMatchObject({ status: 'paid', amount: '1375.0000' });
    const out = await deliver(eventBody('whole-refund-updated-failed').body);
    expect(out).toMatchObject({ kind: 'refund_reversed', stripeRefundId: re, status: 'failed' });
    const freed = await f.inTenant((trx) => customerCredit(trx, f.companyId, credit.partyId));
    expect(freed).toMatchObject({ requested: '0.0000', available: '1375.0000' });

    // The failed refund no longer counts as refunded against the payment (Stripe excludes it).
    const again = `re_${randomBytes(10).toString('hex')}`;
    const resent = await paidStripeRefund(
      'wholeAgain',
      credit,
      again,
      '1375.00',
      '2026-11-28',
      new Date('2026-11-28T00:00:00Z'),
    );
    expect(resent).toMatchObject({ stripeRefundId: again, replayed: false });
    expect(resent.refund).toMatchObject({ status: 'paid', approvedBy: approver });
    const after = await f.inTenant((trx) => customerCredit(trx, f.companyId, credit.partyId));
    expect(after).toMatchObject({ requested: '0.0000', available: '0.0000' });
    againDoc = {
      refundId: resent.refund.refundId,
      entryId: resent.entryId,
      creditNoteEntryId: credit.creditNoteEntryId,
    };
  });
});

describe('SS-UC11-22 review r13 L1: the database ties the failure row to the document’s own entry, reversal and Stripe refund', () => {
  /**
   * Inside one transaction that always rolls back: reverse the document's entry through the
   * engine, insert a failure row built by `row`, then try paid → cancelled as lf_app.
   */
  const attempt = (
    row: (c: { reversalId: string; stripeRefundId: string }) => {
      reversalEntryId: string;
      stripeRefundId: string;
    },
  ) =>
    codeOf(
      f.inTenant(async (trx) => {
        const [item] = await subledgerEntriesOf(trx, againDoc.entryId);
        const allocs = (
          await sql<{ id: string }>`SELECT id::text FROM app.allocation
             WHERE reversal_of_id IS NULL AND (from_entry_id = ${item?.id ?? ''}::uuid
                OR to_entry_id = ${item?.id ?? ''}::uuid)`.execute(trx)
        ).rows;
        for (const a of allocs) {
          await reverseAllocation(trx, {
            companyId: f.companyId,
            idempotencyKey: `l1:${a.id}`,
            allocationId: a.id,
            allocationDate: '2026-11-30',
          });
        }
        const rev = await reverse(trx, {
          companyId: f.companyId,
          entryId: againDoc.entryId,
          idempotencyKey: `l1:${randomUUID()}`,
          entryDate: '2026-11-30',
        });
        const own = (
          await sql<{ id: string }>`SELECT stripe_refund_id AS id FROM app.stripe_refund
             WHERE entry_id = ${againDoc.entryId}::uuid`.execute(trx)
        ).rows[0]?.id;
        const links = row({ reversalId: rev.entryId, stripeRefundId: own ?? '' });
        await sql`INSERT INTO app.stripe_refund_failure
            (company_id, stripe_refund_id, refund_id, event_id, event_type, livemode,
             event_created_at, stripe_status, entry_id, reversal_entry_id, failed_on)
          VALUES (${f.companyId}::uuid, ${links.stripeRefundId}, ${againDoc.refundId}::uuid,
                  ${`evt_${randomBytes(8).toString('hex')}`}, 'refund.updated', false,
                  clock_timestamp(), 'failed', ${againDoc.entryId}::uuid,
                  ${links.reversalEntryId}::uuid, '2026-11-30')`.execute(trx);
        await sql`UPDATE app.customer_refund SET status = 'cancelled', entry_id = NULL, paid_on = NULL
           WHERE id = ${againDoc.refundId}::uuid`.execute(trx);
        throw new Error('rolled back: the guard allowed it');
      }),
    );

  it('SS-UC11-22 L1 a failure row whose reversal entry is another entry, or whose Stripe refund belongs to another entry, cannot cancel the paid document', async () => {
    // Positive control: the right links pass the guard (then the transaction is rolled back).
    expect(
      await attempt((c) => ({ reversalEntryId: c.reversalId, stripeRefundId: c.stripeRefundId })),
    ).toMatch(/rolled back: the guard allowed it/);
    // The reversal entry is not the reversal of the document's entry.
    expect(
      await attempt((c) => ({
        reversalEntryId: againDoc.creditNoteEntryId,
        stripeRefundId: c.stripeRefundId,
      })),
    ).toMatch(/cannot move from paid to cancelled|check_violation|23514/);
    const still = await f.inTenant((trx) => getCustomerRefund(trx, f.companyId, againDoc.refundId));
    expect(still).toMatchObject({ status: 'paid', entryId: againDoc.entryId });
  });

  it('SS-UC11-22 L1 a Stripe refund recorded against another entry cannot be named by the failure row', async () => {
    const code = await codeOf(
      f.inTenant(async (trx) => {
        const stray = `re_${randomBytes(10).toString('hex')}`;
        // A recorded Stripe refund of the same credit note whose entry is another entry.
        await sql`INSERT INTO app.stripe_refund
            (company_id, credit_note_id, payment_intent_id, amount, currency, refund_date,
             stripe_refund_id, stripe_status, idempotency_key, entry_id)
          SELECT company_id, credit_note_id, payment_intent_id, amount, currency, refund_date,
                 ${stray}, 'succeeded', ${`l1-${stray}`}, ${againDoc.creditNoteEntryId}::uuid
            FROM app.stripe_refund WHERE entry_id = ${againDoc.entryId}::uuid`.execute(trx);
        const [item] = await subledgerEntriesOf(trx, againDoc.entryId);
        const allocs = (
          await sql<{ id: string }>`SELECT id::text FROM app.allocation
             WHERE reversal_of_id IS NULL AND (from_entry_id = ${item?.id ?? ''}::uuid
                OR to_entry_id = ${item?.id ?? ''}::uuid)`.execute(trx)
        ).rows;
        for (const a of allocs) {
          await reverseAllocation(trx, {
            companyId: f.companyId,
            idempotencyKey: `l1b:${a.id}`,
            allocationId: a.id,
            allocationDate: '2026-11-30',
          });
        }
        const rev = await reverse(trx, {
          companyId: f.companyId,
          entryId: againDoc.entryId,
          idempotencyKey: `l1b:${randomUUID()}`,
          entryDate: '2026-11-30',
        });
        await sql`INSERT INTO app.stripe_refund_failure
            (company_id, stripe_refund_id, refund_id, event_id, event_type, livemode,
             event_created_at, stripe_status, entry_id, reversal_entry_id, failed_on)
          VALUES (${f.companyId}::uuid, ${stray}, ${againDoc.refundId}::uuid,
                  ${`evt_${randomBytes(8).toString('hex')}`}, 'refund.updated', false,
                  clock_timestamp(), 'failed', ${againDoc.entryId}::uuid,
                  ${rev.entryId}::uuid, '2026-11-30')`.execute(trx);
        await sql`UPDATE app.customer_refund SET status = 'cancelled', entry_id = NULL, paid_on = NULL
           WHERE id = ${againDoc.refundId}::uuid`.execute(trx);
        throw new Error('rolled back: the guard allowed it');
      }),
    );
    expect(code).toMatch(/cannot move from paid to cancelled|check_violation|23514/);
  });
});

describe('SS-UC11-24 review r13 M2 and SS-UC11-21 L2: a refused reversal is reported, and a redirected one is dated at the engine’s date', () => {
  it('SS-UC11-24 M2 an AR-locked period with policy reject: NOT_POSTABLE (nothing reversed), one committed not-postable event per Stripe refund, a structured log line; SS-UC11-21 L2 then the redirect policy dates allocation reversal, entry reversal and failure record 2026-12-01', async () => {
    const credit = await seedCredit('Locked');
    const re = `re_${randomBytes(10).toString('hex')}`;
    const sent = await paidStripeRefund('locked', credit, re, '220.00');
    const november =
      (
        await rows<{ id: string }>(
          `SELECT id::text FROM app.fiscal_period WHERE company_id = $1
            AND start_date <= '2026-11-27' AND end_date >= '2026-11-27'`,
          [f.companyId],
        )
      )[0]?.id ?? '';
    const policy = (lockDatePolicy: 'reject' | 'post_to_first_open_date_with_note') =>
      f.inTenant((trx) =>
        setPeriodSettings(trx, {
          settings: { ...DEFAULT_PERIOD_SETTINGS, lockDatePolicy },
          setBy: financeAdmin,
          reason: `policy ${lockDatePolicy} for the T-0229 r13 scenario`,
        }),
      );
    await f.inTenant((trx) =>
      setPeriodStatus(trx, { periodId: november, status: 'ar_locked', actorId: financeAdmin }),
    );
    const notPostable = () =>
      rows<{ payload: { stripeRefundId: string } }>(
        `SELECT payload FROM app.outbox_event WHERE company_id = $1 AND topic = $2
            AND aggregate_id = $3`,
        [f.companyId, STRIPE_REFUND_FAILURE_NOT_POSTABLE, sent.refund.refundId],
      );
    try {
      await policy('reject');
      const ev = eventBody('locked-refund-updated-failed');
      const refused = await deliver(ev.body).then(
        () => null,
        (e: unknown) => e,
      );
      expect(refused).toBeInstanceOf(StripeWebhookError);
      expect(refused).toMatchObject({ code: 'NOT_POSTABLE' });
      // Nothing of the reversal was written.
      expect(
        await rows('SELECT 1 FROM app.stripe_refund_failure WHERE stripe_refund_id = $1', [re]),
      ).toEqual([]);
      const doc = await f.inTenant((trx) =>
        getCustomerRefund(trx, f.companyId, sent.refund.refundId),
      );
      expect(doc).toMatchObject({ status: 'paid', entryId: sent.entryId });
      // One committed report, and a structured log line.
      expect((await notPostable()).map((x) => x.payload.stripeRefundId)).toEqual([re]);
      expect(logs.at(-1)).toMatchObject({
        level: 'warn',
        event: 'stripe.refund_failure_not_postable',
        tenantId: f.tenantId,
        companyId: f.companyId,
        refundId: sent.refund.refundId,
        stripeRefundId: re,
        stripeEventId: ev.id,
        engineCode: 'PERIOD_LOCKED',
      });

      // Stripe retries: refused again, a second log line, still one report.
      const before = logs.length;
      expect(await codeOf(deliver(ev.body))).toBe('NOT_POSTABLE');
      expect(logs.length).toBe(before + 1);
      expect(await notPostable()).toHaveLength(1);

      // The report's handler fails permanently (dead letter → Sync issue) naming the document.
      const handler = stripeRefundFailureNotPostableHandler();
      expect(handler).toMatchObject({
        name: STRIPE_REFUND_FAILURE_NOT_POSTABLE_HANDLER,
        topics: [STRIPE_REFUND_FAILURE_NOT_POSTABLE],
      });
      const event = {
        companyId: f.companyId,
        aggregateId: sent.refund.refundId,
        payload: { stripeRefundId: re, engineCode: 'PERIOD_LOCKED' },
      };
      const notice = await f
        .inTenant((trx) => handler.handle(trx, event))
        .then(
          () => null,
          (e: unknown) => e as { code: string; retryable: boolean; message: string },
        );
      expect(notice).toMatchObject({ code: 'REFUND_FAILURE_NOT_POSTED', retryable: false });
      expect(notice?.message).toContain(sent.refund.refundNo);
      expect(notice?.message).toContain(re);

      // L2: with the redirect policy the reversal goes to the first open date, and so do the
      // allocation reversal and the failure record.
      await policy('post_to_first_open_date_with_note');
      const out = await deliver(ev.body);
      expect(out).toMatchObject({
        kind: 'refund_reversed',
        stripeRefundId: re,
        failedOn: '2026-12-01',
      });
      const reversalId = out.kind === 'refund_reversed' ? out.reversalEntryId : '';
      expect(
        await rows<{ d: string }>(
          `SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM app.journal_entry WHERE id = $1`,
          [reversalId],
        ),
      ).toEqual([{ d: '2026-12-01' }]);
      expect(
        await rows<{ d: string }>(
          `SELECT to_char(failed_on, 'YYYY-MM-DD') AS d FROM app.stripe_refund_failure
            WHERE stripe_refund_id = $1`,
          [re],
        ),
      ).toEqual([{ d: '2026-12-01' }]);
      const reversedAllocations = await rows<{ d: string }>(
        `SELECT to_char(a.allocation_date, 'YYYY-MM-DD') AS d FROM app.allocation a
           JOIN app.subledger_entry s ON s.tenant_id = a.tenant_id
            AND (s.id = a.from_entry_id OR s.id = a.to_entry_id)
          WHERE s.entry_id = $1 AND a.reversal_of_id IS NOT NULL`,
        [credit.creditNoteEntryId],
      );
      expect(reversedAllocations).toEqual([{ d: '2026-12-01' }]);
      const audit = await rows<{ after: { failedOn: string } }>(
        `SELECT after FROM audit.audit_log WHERE action = 'stripe.refund_failed' AND entity_id = $1`,
        [sent.refund.refundId],
      );
      expect(audit.map((a) => a.after.failedOn)).toEqual(['2026-12-01']);
      // Recorded now: the report's handler succeeds (a retried issue resolves).
      await f.inTenant((trx) => handler.handle(trx, event));
    } finally {
      await policy('reject');
      await f.inTenant((trx) =>
        setPeriodStatus(trx, {
          periodId: november,
          status: 'open',
          actorId: financeAdmin,
          reason: 'end of the T-0229 r13 scenario',
        }),
      );
    }
  });
});
