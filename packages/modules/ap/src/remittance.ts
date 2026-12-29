/**
 * Remittance advices for a confirmed payment batch (T-0057, T-0531, UC-06 step 4, ADR-0046,
 * ADR-0153 point 4, DL-0304, DL-1854).
 *
 * sendBatchRemittances emails each supplier paid by the batch one advice (@ledgerforce/email
 * sendRemittanceAdvice: To = the supplier's active Remittance contacts) listing the bills paid —
 * our bill number (or the old bill number of a bill brought over at conversion), the supplier's
 * own invoice number and the amount — with the batch number as the payment reference, the
 * confirmation date as the payment date, the last three characters of the account paid, and the
 * payer's ABN. Each advice is sent once (app.email_delivery dedupe key
 * remittance:<party>:<batch no>), so a repeat sends nothing more. Each attempt is recorded in
 * app.payment_batch_remittance (sent, already sent, or no recipient; recipients masked).
 *
 * paymentOutboxHandlers (registered by the worker when an email sender is configured):
 * - `email.remittance_advice` runs on the `ledger.entry.posted` event of the confirmation's GP-009
 *   entry. It sends only for a confirmation whose `remittance_auto` is true (new ones; migration
 *   0126 set it false for the confirmations made before, so an old event delivered to this newly
 *   registered handler sends nothing — RQ-0273 Q6). A supplier without a Remittance contact is
 *   recorded (no_recipient) and reported with a `ap.remittance.no_recipient` event in the same
 *   transaction; the other suppliers' advices are not held back.
 * - `ap.remittance_no_recipient` handles that report: once the supplier has a Remittance contact it
 *   sends the advice and succeeds; until then it fails permanently, so the report is a Sync issue
 *   naming the supplier and what to add (retrying it after adding the contact sends the advice).
 *
 * resendRemittance (POST …/remittances/:partyId/resend) sends the advice again with a new dedupe
 * key per attempt.
 */
import type { Database } from '@ledgerforce/db';
import { resolveRecipients, sendRemittanceAdvice, type EmailSender } from '@ledgerforce/email';
import { LEDGER_ENTRY_POSTED, type OutboxEvent, type OutboxHandler } from '@ledgerforce/outbox';
import { sql, type Transaction } from 'kysely';
import { batchPayments, PAYMENT_SOURCE_TYPE } from './payment-confirmation.ts';
import { getPaymentBatch, PaymentBatchError, type PaymentBatchView } from './payment-batches.ts';

type Trx = Transaction<Database>;

/** The report topic for a supplier paid without a Remittance contact. */
export const REMITTANCE_NO_RECIPIENT = 'ap.remittance.no_recipient';
/** A person asked for a supplier's advice to be sent again (the worker sends it). */
export const REMITTANCE_RESEND = 'ap.remittance.resend_requested';

export interface RemittanceRun {
  /** Suppliers emailed now. */
  readonly sent: readonly string[];
  /** Suppliers whose advice had already been sent. */
  readonly alreadySent: readonly string[];
  /** Suppliers without a Remittance contact (nothing sent). */
  readonly noRecipient: readonly string[];
}

export interface RemittanceAttempt {
  readonly partyId: string;
  readonly partyName: string;
  readonly attempt: number;
  readonly origin: 'auto' | 'resend';
  readonly status: 'sent' | 'already_sent' | 'no_recipient';
  /** Masked: first character and the domain (r***@alpha.example). */
  readonly recipients: readonly string[];
  readonly sentBy: string | null;
  readonly createdAt: Date;
}

/** The report's publisher (the worker's document outbox). */
export interface RemittanceReportOutbox {
  publish(
    trx: Trx,
    e: {
      companyId: string;
      topic: string;
      aggregateType: string;
      aggregateId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<unknown>;
}

/** A supplier paid without a Remittance contact: permanent until one is added (a Sync issue). */
export class RemittanceNoRecipientError extends Error {
  readonly retryable = false;
  readonly errorCode = 'NO_REMITTANCE_CONTACT';
  constructor(message: string) {
    super(message.slice(0, 1000));
    this.name = 'RemittanceNoRecipient';
  }
}

const mask = (email: string) => {
  const [local = '', domain = ''] = email.toLowerCase().split('@');
  return `${local.slice(0, 1)}***@${domain}`;
};

async function requireConfirmed(trx: Trx, companyId: string, batchId: string) {
  const batch = await getPaymentBatch(trx, companyId, batchId);
  const confirmation = batch.confirmation;
  if (!confirmation) {
    throw new PaymentBatchError(
      'NOT_CONFIRMED',
      `payment batch ${batch.batchNo} is not confirmed by the bank; no remittance advice is sent before`,
    );
  }
  return { batch, confirmation };
}

async function last3Of(trx: Trx, batch: PaymentBatchView, partyId: string): Promise<string | null> {
  const account =
    batch.payments.find((x) => x.partyId === partyId)?.bankAccountId ??
    batch.openingItems.find((x) => x.partyId === partyId)?.bankAccountId;
  if (!account) return null;
  const r = await trx
    .selectFrom('app.party_bank_account')
    .select('account_number_last3')
    .where('id', '=', account)
    .executeTakeFirst();
  return r?.account_number_last3 ?? null;
}

async function nextAttempt(trx: Trx, batchId: string, partyId: string): Promise<number> {
  const r = await sql<{ n: number }>`
    SELECT coalesce(max(attempt), 0)::int AS n FROM app.payment_batch_remittance
     WHERE batch_id = ${batchId}::uuid AND party_id = ${partyId}::uuid`.execute(trx);
  return (r.rows[0]?.n ?? 0) + 1;
}

/** Send (or record the lack of a recipient for) one supplier's advice, as attempt `attempt`. */
async function sendOne(
  trx: Trx,
  c: {
    companyId: string;
    batch: PaymentBatchView;
    confirmedOn: string;
    partyId: string;
    attempt: number;
    origin: 'auto' | 'resend';
    sentBy?: string;
  },
  deps: { sender: EmailSender },
): Promise<RemittanceAttempt['status']> {
  const recipients = await resolveRecipients(trx, c.companyId, c.partyId, 'remittance');
  let status: RemittanceAttempt['status'] = 'no_recipient';
  if (recipients.to.length > 0) {
    const payments = (await batchPayments(trx, c.batch)).filter((x) => x.partyId === c.partyId);
    const last3 = await last3Of(trx, c.batch, c.partyId);
    const sent = await sendRemittanceAdvice(
      trx,
      {
        companyId: c.companyId,
        partyId: c.partyId,
        paymentReference: c.batch.batchNo,
        paymentDate: c.confirmedOn,
        bills: payments.map((x) => ({
          billNo: x.billNo,
          amount: x.amount,
          ...(x.kind === 'bill' ? { reference: x.supplierRef } : {}),
        })),
        ...(last3 ? { accountLast3: last3 } : {}),
        attempt: c.attempt,
      },
      deps,
    );
    status = sent ? 'sent' : 'already_sent';
  }
  await trx
    .insertInto('app.payment_batch_remittance')
    .values({
      company_id: c.companyId,
      batch_id: c.batch.batchId,
      party_id: c.partyId,
      attempt: c.attempt,
      origin: c.origin,
      status,
      recipients: [...recipients.to, ...recipients.cc].map(mask).slice(0, 20),
      sent_by: c.sentBy ?? null,
    })
    .execute();
  return status;
}

const partiesOf = async (trx: Trx, batch: PaymentBatchView) => [
  ...new Set((await batchPayments(trx, batch)).map((x) => x.partyId)),
];

/**
 * Email the remittance advices of a confirmed batch (idempotent per supplier). A supplier that
 * already has an attempt recorded is not sent or recorded again (a redelivery changes nothing).
 */
export async function sendBatchRemittances(
  trx: Trx,
  c: { companyId: string; batchId: string },
  deps: { sender: EmailSender },
): Promise<RemittanceRun> {
  return (await runBatch(trx, c, deps)).run;
}

async function runBatch(
  trx: Trx,
  c: { companyId: string; batchId: string },
  deps: { sender: EmailSender },
): Promise<{ run: RemittanceRun; recordedNoRecipient: string[] }> {
  const companyId = c.companyId.toLowerCase();
  const { batch, confirmation } = await requireConfirmed(trx, companyId, c.batchId);
  const run = { sent: [] as string[], alreadySent: [] as string[], noRecipient: [] as string[] };
  const recordedNoRecipient: string[] = [];
  const prior = await listBatchRemittances(trx, companyId, batch.batchId);
  for (const partyId of await partiesOf(trx, batch)) {
    const mine = prior.filter((r) => r.partyId === partyId);
    if (mine.length > 0) {
      (mine.some((r) => r.status !== 'no_recipient') ? run.alreadySent : run.noRecipient).push(
        partyId,
      );
      continue;
    }
    const status = await sendOne(
      trx,
      {
        companyId,
        batch,
        confirmedOn: confirmation.confirmedOn,
        partyId,
        attempt: 1,
        origin: 'auto',
      },
      deps,
    );
    if (status === 'no_recipient') recordedNoRecipient.push(partyId);
    (status === 'sent'
      ? run.sent
      : status === 'already_sent'
        ? run.alreadySent
        : run.noRecipient
    ).push(partyId);
  }
  return { run, recordedNoRecipient };
}

/** Send one supplier's advice again by hand (a new email, a new attempt). */
export async function resendRemittance(
  trx: Trx,
  c: { companyId: string; batchId: string; partyId: string; sentBy?: string },
  deps: { sender: EmailSender },
): Promise<RemittanceAttempt> {
  const companyId = c.companyId.toLowerCase();
  const { batch, confirmation } = await requireConfirmed(trx, companyId, c.batchId);
  const partyId = c.partyId.toLowerCase();
  if (!(await partiesOf(trx, batch)).includes(partyId)) {
    throw new PaymentBatchError(
      'INVALID_BATCH',
      `batch ${batch.batchNo} pays nothing to ${partyId}`,
    );
  }
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`ap-remittance:${batch.batchId}:${partyId}`}))`.execute(
    trx,
  );
  const attempt = await nextAttempt(trx, batch.batchId, partyId);
  await sendOne(
    trx,
    {
      companyId,
      batch,
      confirmedOn: confirmation.confirmedOn,
      partyId,
      attempt,
      origin: 'resend',
      ...(c.sentBy ? { sentBy: c.sentBy } : {}),
    },
    deps,
  );
  const rows = await listBatchRemittances(trx, companyId, batch.batchId);
  const row = rows.find((r) => r.partyId === partyId && r.attempt === attempt);
  if (!row) throw new Error('resendRemittance: attempt not readable after insert');
  return row;
}

/**
 * Ask the worker to send one supplier's advice again (POST …/remittances/:partyId/resend): the
 * batch must be confirmed and pay the supplier. One request per `requestKey` (the request's
 * Idempotency-Key): a repeat queues nothing more.
 */
export async function requestRemittanceResend(
  trx: Trx,
  c: {
    companyId: string;
    batchId: string;
    partyId: string;
    requestedBy?: string;
    requestKey: string;
  },
  deps: { outbox: RemittanceReportOutbox },
): Promise<{ queued: true; replayed: boolean }> {
  const companyId = c.companyId.toLowerCase();
  const { batch } = await requireConfirmed(trx, companyId, c.batchId);
  const partyId = c.partyId.toLowerCase();
  if (!(await partiesOf(trx, batch)).includes(partyId)) {
    throw new PaymentBatchError(
      'INVALID_BATCH',
      `batch ${batch.batchNo} pays nothing to ${partyId}`,
    );
  }
  const first = await sql<{ id: string }>`
    SELECT id::text FROM app.outbox_event
     WHERE topic = ${REMITTANCE_RESEND} AND aggregate_id = ${batch.batchId}
       AND payload->>'requestKey' = ${c.requestKey} LIMIT 1`.execute(trx);
  if (first.rows.length > 0) return { queued: true, replayed: true };
  await deps.outbox.publish(trx, {
    companyId,
    topic: REMITTANCE_RESEND,
    aggregateType: 'payment_batch',
    aggregateId: batch.batchId,
    payload: {
      batchId: batch.batchId,
      partyId,
      requestedBy: c.requestedBy ?? null,
      requestKey: c.requestKey,
    },
  });
  return { queued: true, replayed: false };
}

/** The worker's side of a request to send again. */
export function remittanceResendHandler(deps: { sender: EmailSender }): OutboxHandler {
  return {
    name: 'ap.remittance_resend',
    topics: [REMITTANCE_RESEND],
    async handle(trx: Trx, event: OutboxEvent): Promise<void> {
      const p = event.payload;
      if (
        !event.companyId ||
        typeof p['batchId'] !== 'string' ||
        typeof p['partyId'] !== 'string'
      ) {
        throw new RemittanceNoRecipientError(
          'the request to send again names no batch or supplier',
        );
      }
      const by = typeof p['requestedBy'] === 'string' ? p['requestedBy'] : undefined;
      await resendRemittance(
        trx,
        {
          companyId: event.companyId,
          batchId: p['batchId'],
          partyId: p['partyId'],
          ...(by ? { sentBy: by } : {}),
        },
        deps,
      );
    },
  };
}

/** Every advice attempt of a batch, by supplier and attempt. */
export async function listBatchRemittances(
  trx: Trx,
  companyId: string,
  batchId: string,
): Promise<RemittanceAttempt[]> {
  const rows = await sql<{
    party_id: string;
    party_name: string;
    attempt: number;
    origin: 'auto' | 'resend';
    status: RemittanceAttempt['status'];
    recipients: string[];
    sent_by: string | null;
    created_at: Date;
  }>`
    SELECT r.party_id::text, p.legal_name AS party_name, r.attempt, r.origin, r.status,
           r.recipients, r.sent_by::text, r.created_at
      FROM app.payment_batch_remittance r
      JOIN app.party p ON p.tenant_id = r.tenant_id AND p.id = r.party_id
     WHERE r.company_id = ${companyId.toLowerCase()}::uuid AND r.batch_id = ${batchId}::uuid
     ORDER BY r.created_at, r.id`.execute(trx);
  return rows.rows.map((r) => ({
    partyId: r.party_id,
    partyName: r.party_name,
    attempt: r.attempt,
    origin: r.origin,
    status: r.status,
    recipients: r.recipients,
    sentBy: r.sent_by,
    createdAt: new Date(r.created_at),
  }));
}

/** Outbox handler: remittance advices when a payment batch's GP-009 entry is posted (any batch). */
export function remittanceAdviceHandler(deps: {
  sender: EmailSender;
  outbox?: RemittanceReportOutbox;
}): OutboxHandler {
  return {
    name: 'email.remittance_advice',
    topics: [LEDGER_ENTRY_POSTED],
    async handle(trx: Trx, event: OutboxEvent): Promise<void> {
      if (event.payload['sourceType'] !== PAYMENT_SOURCE_TYPE || !event.companyId) return;
      const confirmation = await trx
        .selectFrom('app.payment_batch_confirmation')
        .select(['batch_id', 'remittance_auto'])
        .where('company_id', '=', event.companyId)
        .where('entry_id', '=', event.aggregateId)
        .executeTakeFirst();
      if (!confirmation) {
        throw new PaymentBatchError(
          'NOT_CONFIRMED',
          `payment entry ${event.aggregateId} has no batch confirmation`,
        );
      }
      // Confirmed before migration 0126: sent by hand only (RQ-0273 Q6, DL-1854).
      if (!confirmation.remittance_auto) return;
      const { recordedNoRecipient } = await runBatch(
        trx,
        { companyId: event.companyId, batchId: confirmation.batch_id },
        deps,
      );
      for (const partyId of recordedNoRecipient) {
        await deps.outbox?.publish(trx, {
          companyId: event.companyId,
          topic: REMITTANCE_NO_RECIPIENT,
          aggregateType: 'payment_batch',
          aggregateId: confirmation.batch_id,
          payload: { batchId: confirmation.batch_id, partyId },
        });
      }
    },
  };
}

/** The report's handler: sends once a Remittance contact exists, else fails permanently. */
export function remittanceNoRecipientHandler(deps: { sender: EmailSender }): OutboxHandler {
  return {
    name: 'ap.remittance_no_recipient',
    topics: [REMITTANCE_NO_RECIPIENT],
    async handle(trx: Trx, event: OutboxEvent): Promise<void> {
      const batchId = event.payload['batchId'];
      const partyId = event.payload['partyId'];
      if (!event.companyId || typeof batchId !== 'string' || typeof partyId !== 'string') {
        throw new RemittanceNoRecipientError('the remittance report names no batch or supplier');
      }
      const { batch, confirmation } = await requireConfirmed(trx, event.companyId, batchId);
      const recipients = await resolveRecipients(trx, event.companyId, partyId, 'remittance');
      if (recipients.to.length === 0) {
        const party = await trx
          .selectFrom('app.party')
          .select('legal_name')
          .where('id', '=', partyId)
          .executeTakeFirst();
        throw new RemittanceNoRecipientError(
          `${party?.legal_name ?? partyId} has no Remittance contact, so the remittance advice for payment batch ${batch.batchNo} was not emailed. Add a Remittance contact with an email address on the supplier page (Purchases → Suppliers), then retry this issue to send it.`,
        );
      }
      const prior = await listBatchRemittances(trx, event.companyId, batchId);
      if (prior.some((r) => r.partyId === partyId && r.status !== 'no_recipient')) return;
      await sendOne(
        trx,
        {
          companyId: event.companyId,
          batch,
          confirmedOn: confirmation.confirmedOn,
          partyId,
          attempt: await nextAttempt(trx, batchId, partyId),
          origin: 'auto',
        },
        deps,
      );
    },
  };
}

/** The worker's payment handlers (registered when an email sender is configured). */
export function paymentOutboxHandlers(deps: {
  sender: EmailSender;
  outbox: RemittanceReportOutbox;
}): OutboxHandler[] {
  return [
    remittanceAdviceHandler(deps),
    remittanceNoRecipientHandler(deps),
    remittanceResendHandler(deps),
  ];
}
