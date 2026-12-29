/**
 * T-0487 (RQ-0258, DL-1712..DL-1714): a person resolves a legacy invoice PDF that needs review
 * (stored before migration 0118; the company has had a remittance account since, so it may print a
 * replaced account). Real PostgreSQL as lf_app, the real PDF job and the real stored invoice email.
 *
 * SS-PLAT-511 — after a `reissue` review the PDF job renders today's invoice (with a snapshot and
 *   the account in force) as version 2; the version list shows version 1 replaced. Refusal paths:
 *   no review, a changed invoice before the decision (digest) and after it (REVIEW_OUTDATED),
 *   missing confirmations or reason, a PDF that needs no review, a reused key; a `mismatch` prints
 *   and sends nothing and closes the Sync issues with a note naming the review.
 * SS-PLAT-512 — the invoice email held because of the legacy PDF is sent once after the review,
 *   with the new PDF and a body from its snapshot, never twice; an invoice whose email was not held
 *   gets no email from the review.
 *
 * T-0487 security review 1 (DL-1736..DL-1738):
 * SS-PLAT-526 — before the decision the view says whether an email will go out, to whom (masked)
 *   and how much is still owed; nothing owed (paid or credited): the PDF is issued again and no email
 *   is sent; a payment after the review is caught at send time under the per-invoice lock; part paid:
 *   the email states the balance owing, the total and what was received, never the total as due.
 * SS-PLAT-527 — after a person records a mismatch, the same person cannot record a reissue (any
 *   details); another person with the permission can.
 * SS-PLAT-528 — no second review while a reissue is pending; parallel reviews record one (the second
 *   waits on the per-invoice lock); parallel deliveries of the held email send one email.
 * SS-PLAT-529 — a mismatch keeps the invoice's Sync issues open (the email stays held, reminders stay
 *   off); a review touches only this invoice's REISSUE_NEEDS_REVIEW
 *   issues of the PDF job and the invoice email in this company; an email held before failures
 *   carried an error code (T-0470 alone) counts as held and its issue is resolved by the review.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { invoiceEmailHeld, RECEIPT_NUMBER_SERIES, recordReceipt } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import { stripePaymentLinkPrepareHandler } from '@ledgerforce/connector-stripe';
import {
  confirmHeldEmailRecipients,
  CUSTOMER_INVOICE,
  undeliveredInvoiceEmail,
  formatMoney,
  heldRecipientChange,
  INVOICE_PAYMENT_LINK_REQUESTED,
  invoiceRecipientsDigest,
  NO_RECIPIENTS_DIGEST,
  findCurrentDocumentRendition,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  invoiceReviewView,
  listInvoiceRenditionVersions,
  recordRenditionReview,
  type PdfRenderPort,
  type RecordRenditionReviewInput,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
  designateRemittanceAccount,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import {
  NOTHING_OWED_NOTE,
  storedInvoiceEmailHandler,
  type EmailMessage,
  type EmailSender,
} from '@ledgerforce/email';
import {
  deliver,
  describeFailure,
  enqueue,
  HandlerRegistry,
  recordDeliveryFailure,
  type OutboxEvent,
  type OutboxHandler,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import type { Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { invoicePdfHandler, type InvoiceEventOutbox } from './invoice-pdf-job.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
let base: PostedInvoiceFixture;
let h: OutboxHarness;
let publisher: PgBoss;
const fixtures: PostedInvoiceFixture[] = [];
let seq = 0;

/** A fake renderer whose "PDF" carries the HTML, so the test reads what was printed. */
const renderer: PdfRenderPort = {
  render: async (html: string) => new TextEncoder().encode(`%PDF-1.7\n${html}\n%%EOF`),
};

class CapturingSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  /** While set, every send waits for it (to hold a delivery open mid-send). */
  gate: Promise<void> | null = null;
  async send(m: EmailMessage): Promise<string> {
    this.sent.push(m);
    if (this.gate) await this.gate;
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

/** A promise and the function that settles it. */
function latch(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

/** Sessions of the test database waiting for an advisory lock (the per-invoice locks). */
const advisoryWaiters = async () =>
  (
    await base.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`,
    )
  ).rows[0]?.n ?? 0;

interface Published {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}
function recordingOutbox(): InvoiceEventOutbox & { events: Published[] } {
  const events: Published[] = [];
  return {
    events,
    publish: async (trx, e) => {
      events.push({ id: await enqueue(trx, publisher, e), topic: e.topic, payload: e.payload });
    },
  };
}

const inApp = <R>(x: PostedInvoiceFixture, fn: (trx: Transaction<Database>) => Promise<R>) =>
  withTenant(h.app, x.f.tenantId, fn);

const event = (x: PostedInvoiceFixture, topic: string, payload: Record<string, unknown> = {}) =>
  inApp(x, (trx) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload: { partyId: x.partyId, ...payload },
    }),
  );

const run = (x: PostedInvoiceFixture, handler: OutboxHandler, eventId: string) =>
  deliver(h.app, new HandlerRegistry().register(handler), { tenantId: x.f.tenantId, eventId });

/** Runs a delivery that must fail; records the failure and an open Sync issue as the worker would. */
async function failAsWorker(
  x: PostedInvoiceFixture,
  handler: OutboxHandler,
  eventId: string,
): Promise<{ error: unknown; issueId: string }> {
  const error = await run(x, handler, eventId).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  const failure = describeFailure(error);
  await inApp(x, (trx) =>
    recordDeliveryFailure(trx, { eventId, handler: handler.name, attempt: 1, failure }),
  );
  const { rows } = await base.f.admin.query<{ id: string }>(
    `INSERT INTO app.sync_issue
       (tenant_id, company_id, event_id, handler, connector, status, attempts, error_name,
        error_code, retryable, error_message, dead_letter_job_id, first_failed_at, last_failed_at)
     VALUES ($1, $2, $3, $4, $5, 'open', 1, $6, $7, $8, $9, gen_random_uuid(),
             clock_timestamp(), clock_timestamp())
     RETURNING id`,
    [
      x.f.tenantId,
      x.f.companyId,
      eventId,
      handler.name,
      handler.name.split('.')[0],
      failure.errorName,
      failure.errorCode,
      failure.retryable,
      failure.message,
    ],
  );
  return { error, issueId: rows[0]?.id ?? '' };
}

/** A legacy PDF (no marker, no snapshot) of a company that has had a remittance account. */
async function legacyScenario() {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005112${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  const accounts = await addRemittanceAccounts(x, kms);
  const content = Buffer.from('%PDF-1.7\nlegacy, stored before 0118\n%%EOF');
  await x.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: x.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: x.invoiceId,
        file_name: `${x.invoiceNo}.pdf`,
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
      })
      .execute(),
  );
  const reviewer = await x.f.addUser('approver');
  return { x, reviewer, ...accounts };
}

/** The invoice email, held because its legacy PDF needs review (REISSUE_NEEDS_REVIEW). */
async function holdEmail(x: PostedInvoiceFixture, sender: CapturingSender) {
  const outbox = recordingOutbox();
  const storedEvent = await event(x, INVOICE_PDF_STORED);
  const { error, issueId } = await failAsWorker(
    x,
    storedInvoiceEmailHandler({ sender, kms, outbox }),
    storedEvent,
  );
  expect(error).toMatchObject({ code: 'REISSUE_NEEDS_REVIEW' });
  expect(sender.sent).toEqual([]);
  return { storedEvent, issueId };
}

const view = (x: PostedInvoiceFixture, viewerId?: string) =>
  inApp(x, (trx) =>
    invoiceReviewView(trx, {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      ...(viewerId ? { viewerId } : {}),
    }),
  );

/** A customer receipt allocated to the invoice (posted through the engine, as the app does). */
const pay = (x: PostedInvoiceFixture, amount: string) =>
  inApp(x, async (trx) => {
    await trx
      .insertInto('app.number_series')
      .values({ company_id: x.f.companyId, code: RECEIPT_NUMBER_SERIES, prefix: 'RCT-' })
      .onConflict((oc) => oc.doNothing())
      .execute();
    return recordReceipt(trx, {
      companyId: x.f.companyId,
      partyId: x.partyId,
      receiptDate: '2026-12-01',
      amount,
      method: 'eft',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: randomUUID(),
      allocations: [{ invoiceId: x.invoiceId, amount }],
    });
  });

/** An open Sync issue on an event (as the worker records one), with the given handler and code. */
async function openIssue(
  x: PostedInvoiceFixture,
  e: { companyId: string; eventId: string; handler: string; code: string | null; message?: string },
): Promise<string> {
  const { rows } = await base.f.admin.query<{ id: string }>(
    `INSERT INTO app.sync_issue
       (tenant_id, company_id, event_id, handler, connector, status, attempts, error_name,
        error_code, retryable, error_message, dead_letter_job_id, first_failed_at, last_failed_at)
     VALUES ($1, $2, $3, $4, $5, 'open', 1, 'RenditionError', $6, false, $7,
             gen_random_uuid(), clock_timestamp(), clock_timestamp())
     RETURNING id`,
    [
      x.f.tenantId,
      e.companyId,
      e.eventId,
      e.handler,
      e.handler.split('.')[0],
      e.code,
      e.message ?? 'failed',
    ],
  );
  return rows[0]?.id ?? '';
}

const decide = (
  x: PostedInvoiceFixture,
  outbox: InvoiceEventOutbox,
  input: Omit<RecordRenditionReviewInput, 'companyId' | 'invoiceId'>,
) =>
  inApp(x, (trx) =>
    recordRenditionReview(trx, outbox, {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      ...input,
    }),
  );

const reissueDecision = (reviewer: string, digest: string) => ({
  outcome: 'reissue' as const,
  digest,
  reason: 'Compared the old PDF with today: same seller, buyer, lines and amounts.',
  sellerMatches: true,
  buyerMatches: true,
  linesMatch: true,
  reviewedBy: reviewer,
  idempotencyKey: randomUUID(),
});

const current = (x: PostedInvoiceFixture) =>
  inApp(x, (trx) =>
    findCurrentDocumentRendition(trx, x.f.companyId, CUSTOMER_INVOICE, x.invoiceId),
  );

const issueOf = async (id: string) =>
  (
    await base.f.admin.query<{ status: string; note: string | null; status_changed_by: string }>(
      `SELECT status, note, status_changed_by FROM app.sync_issue WHERE id = $1`,
      [id],
    )
  ).rows[0];

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000511200');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-511 a person resolves a legacy PDF that needs review [T-0487]', () => {
  it('SS-PLAT-511 the view shows today’s document and the masked account; a reissue review lets the PDF job store version 2 with a snapshot', async () => {
    const { x, reviewer, aud2 } = await legacyScenario();
    await designateRemittanceAccount(x, aud2);
    const outbox = recordingOutbox();
    // Without a review the PDF job refuses, as before (T-0470).
    await expect(
      run(x, invoicePdfHandler({ renderer, outbox, kms }), await event(x, INVOICE_PDF_REQUESTED)),
    ).rejects.toMatchObject({ code: 'REISSUE_NEEDS_REVIEW' });

    const v = await view(x);
    expect(v.version).toBe(1);
    expect(v.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(v.document.supplier).toEqual({ legalName: 'Harbour Co Pty Ltd', abn: '51824753556' });
    expect(v.document.invoiceNo).toBe(x.invoiceNo);
    expect(v.document.gross).toBe('1375.0000');
    expect(v.remittance).toEqual({ name: 'Harbour Co Pty Ltd', bsb: '063-000', last3: '080' });
    expect(JSON.stringify(v)).not.toContain('50607080');
    expect(v.emailHeld).toBe(false);
    expect(v.latestReview).toBeNull();

    outbox.events.length = 0;
    const r = await decide(x, outbox, reissueDecision(reviewer, v.digest));
    expect(r).toMatchObject({ created: true, requested: 'reissue_only' });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    expect(request?.payload).toMatchObject({ purpose: 'reissue_only', reviewId: r.review.id });

    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const v2 = await current(x);
    expect(v2?.version).toBe(2);
    expect(v2?.printed).toEqual({ kind: 'account', bankAccountId: aud2 });
    expect(v2?.snapshot).toMatchObject({ invoiceNo: x.invoiceNo });
    const printed = Buffer.from(v2?.content ?? new Uint8Array()).toString('utf8');
    expect(printed).toContain('063-000');
    expect(printed).not.toContain('062-000');

    const versions = await inApp(x, (trx) =>
      listInvoiceRenditionVersions(trx, x.f.companyId, x.invoiceId),
    );
    expect(versions.map((w) => [w.version, w.state, w.printed, w.reason])).toEqual([
      [2, 'current', 'in_force', 'remittance_unknown'],
      [1, 'replaced', 'not_recorded', null],
    ]);
  }, 60_000);

  it('SS-PLAT-511 refusals: details changed before the decision, missing confirmations, a short reason, no review needed, no PDF, a reused key', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const v = await view(x);
    await expect(
      decide(x, outbox, { ...reissueDecision(reviewer, v.digest), linesMatch: false }),
    ).rejects.toMatchObject({ reason: 'NOT_CONFIRMED' });
    await expect(
      decide(x, outbox, { ...reissueDecision(reviewer, v.digest), reason: ' too short ' }),
    ).rejects.toMatchObject({ reason: 'INVALID_REASON' });
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    await expect(decide(x, outbox, reissueDecision(reviewer, v.digest))).rejects.toMatchObject({
      reason: 'DETAILS_CHANGED',
    });
    expect(outbox.events).toEqual([]);

    // A PDF in force needs no review; an invoice without a PDF has none to review.
    const fresh = await createPostedInvoiceFixture(
      `01900000-0000-7000-8000-0000005112f${String(seq)}`,
      { tdb: base.f.tdb },
    );
    fixtures.push(fresh);
    await expect(view(fresh)).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await run(
      fresh,
      invoicePdfHandler({ renderer, outbox, kms }),
      await event(fresh, INVOICE_PDF_REQUESTED),
    );
    await expect(view(fresh)).rejects.toMatchObject({ reason: 'NOT_NEEDED' });

    // Replay: the same reviewer and key return the stored review and queue nothing more.
    const now = await view(x);
    const decision = reissueDecision(reviewer, now.digest);
    outbox.events.length = 0;
    const first = await decide(x, outbox, decision);
    const again = await decide(x, outbox, decision);
    expect(again).toMatchObject({
      created: false,
      requested: null,
      review: { id: first.review.id },
    });
    expect(outbox.events.filter((e) => e.topic === INVOICE_PDF_REQUESTED)).toHaveLength(1);
    // The same key for another invoice of the company is refused.
    await expect(
      inApp(x, (trx) =>
        recordRenditionReview(trx, outbox, {
          companyId: x.f.companyId,
          invoiceId: x.draftId,
          ...decision,
        }),
      ),
    ).rejects.toMatchObject({ reason: 'KEY_REUSED' });
  }, 60_000);

  it('SS-PLAT-511 details changed after the decision: the PDF job stores nothing (REVIEW_OUTDATED); a new review then works', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    await expect(
      run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? ''),
    ).rejects.toMatchObject({ code: 'REVIEW_OUTDATED', retryable: false });
    expect((await current(x))?.version).toBe(1);
    const again = await view(x);
    expect(again.latestReview?.id).toBe(r.review.id);
    outbox.events.length = 0;
    await decide(x, outbox, reissueDecision(reviewer, again.digest));
    const next = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), next?.id ?? '');
    const v2 = await current(x);
    expect(v2?.version).toBe(2);
    expect(Buffer.from(v2?.content ?? new Uint8Array()).toString('utf8')).toContain(
      'Other Buyer Pty Ltd',
    );
  }, 60_000);

  it('SS-PLAT-511 SS-PLAT-529 a mismatch prints and sends nothing, keeps the PDF blocked and keeps the Sync issues open with a note saying what to do', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { issueId } = await holdEmail(x, sender);
    const outbox = recordingOutbox();
    const pdfRequest = await event(x, INVOICE_PDF_REQUESTED, { purpose: 'reissue_only' });
    const { issueId: pdfIssue } = await failAsWorker(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      pdfRequest,
    );
    outbox.events.length = 0;
    const r = await decide(x, outbox, {
      ...reissueDecision(reviewer, (await view(x)).digest),
      outcome: 'mismatch',
      buyerMatches: false,
      reason: 'The customer was renamed after the invoice was issued.',
    });
    expect(r).toMatchObject({ created: true, requested: null });
    expect(outbox.events).toEqual([]);
    expect([...r.review.syncIssueIds].sort()).toEqual([issueId, pdfIssue].sort());
    // Security review L-2 (DL-1738): the invoice stays visible as needing action (an open issue's
    // text cannot change without a status change, so it stays as recorded).
    for (const id of [issueId, pdfIssue]) {
      expect(await issueOf(id)).toMatchObject({ status: 'open', note: null });
    }
    await expect(
      run(x, invoicePdfHandler({ renderer, outbox, kms }), await event(x, INVOICE_PDF_REQUESTED)),
    ).rejects.toMatchObject({ code: 'REISSUE_NEEDS_REVIEW' });
    expect((await current(x))?.version).toBe(1);
    expect(sender.sent).toEqual([]);
    expect((await view(x)).emailHeld).toBe(true);
  }, 60_000);
});

describe('SS-PLAT-512 the held invoice email is sent once after the review [T-0487]', () => {
  it('SS-PLAT-512 held email: one email with the new PDF and a body from its snapshot; retries send nothing more', async () => {
    const { x, reviewer, aud2 } = await legacyScenario();
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    const { storedEvent, issueId } = await holdEmail(x, sender);
    const v = await view(x);
    expect(v.emailHeld).toBe(true);
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, v.digest));
    expect(r.requested).toBe('invoice_email');
    expect(await issueOf(issueId)).toMatchObject({
      status: 'ignored',
      note: `Resolved by PDF review ${r.review.id} (reissue)`,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload).toMatchObject({ purpose: 'invoice_email' });
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await run(x, email, stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    const v2 = await current(x);
    expect(v2?.version).toBe(2);
    expect(
      Buffer.from(m?.attachments?.[0]?.content ?? new Uint8Array()).equals(
        Buffer.from(v2?.content ?? new Uint8Array()),
      ),
    ).toBe(true);
    expect(m?.subject).toBe(`Tax invoice ${x.invoiceNo} from Harbour Co Pty Ltd`);
    expect(m?.html).toContain('063-000');
    expect(m?.html).not.toContain('062-000');

    // The old held event retried, the request replayed, a second stored event: still one email.
    await run(x, email, storedEvent);
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    await run(x, email, await event(x, INVOICE_PDF_STORED, { purpose: 'invoice_email' }));
    expect(sender.sent).toHaveLength(1);
    expect((await current(x))?.version).toBe(2);
    expect((await view(x).catch((e: unknown) => e)) as object).toMatchObject({
      reason: 'NOT_NEEDED',
    });
  }, 60_000);

  it('SS-PLAT-512 an invoice whose email was not held gets no email from the review', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest));
    expect(r.requested).toBe('reissue_only');
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload).toMatchObject({ purpose: 'reissue_only' });
    const sender = new CapturingSender();
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
    expect(sender.sent).toEqual([]);
    expect((await current(x))?.version).toBe(2);
  }, 60_000);
});

describe('SS-PLAT-526 before the decision the person sees whether an email goes out, to whom and what is owed [T-0487]', () => {
  it('SS-PLAT-526 the view names the masked recipient and the amount owed; paid in full, the PDF is issued again and the held email still goes out once, saying nothing is owed and giving no way to pay; the email is then no longer held [re-review 1 K-1, L-5]', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { storedEvent } = await holdEmail(x, sender);
    const before = await view(x);
    expect(before.email).toEqual({
      sends: true,
      reason: 'held',
      // In full: the person who decides may send there (T-0508 security review 1 L-2, DL-1835).
      to: ['ap@acme.example'],
      cc: [],
      recipientsDigest: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    });
    expect(before.amounts).toEqual({ total: '1375.0000', owed: '1375.0000' });

    await pay(x, '1375.00');
    const paid = await view(x);
    // Nothing owed does not change what happens to the email (DL-1760): it is the customer's
    // first copy of the invoice, sent as a record.
    expect(paid.email).toEqual(before.email);
    expect(paid.amounts).toEqual({ total: '1375.0000', owed: '0.0000' });
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, {
      ...reissueDecision(reviewer, paid.digest),
      emailPromised: true,
      // T-0508 R-3: a decision that sends carries whom the page showed it going to.
      emailRecipientsDigest: paid.email.recipientsDigest,
    });
    expect(r.requested).toBe('invoice_email');
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    expect((await current(x))?.version).toBe(2);
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await run(x, email, stored?.id ?? '');
    await run(x, email, storedEvent);
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    for (const [where, body] of [
      ['text', m?.text ?? ''],
      ['html', m?.html ?? ''],
    ] as const) {
      expect(body, where).toContain(NOTHING_OWED_NOTE);
      for (const p of ['How to pay', 'Pay by bank transfer', '063-000', '062-000', 'Amount due:'])
        expect(body, `${where} has ${p}`).not.toContain(p);
    }
    // L-5: not held any more, so a later balance (a reversed payment) is reminded as usual.
    expect(await inApp(x, (trx) => invoiceEmailHeld(trx, x.f.companyId, x.invoiceId))).toBe(false);
  }, 60_000);

  it('SS-PLAT-526 a payment after the review: the email still goes out once, saying nothing is owed; retrying the old held event sends nothing more', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { storedEvent } = await holdEmail(x, sender);
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest));
    expect(r.requested).toBe('invoice_email');
    await pay(x, '1375.00');
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload).toMatchObject({ purpose: 'invoice_email' });
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await run(x, email, stored?.id ?? '');
    await run(x, email, storedEvent);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.text).toContain(NOTHING_OWED_NOTE);
    expect(sender.sent[0]?.html).not.toContain('How to pay');
  }, 60_000);

  it('SS-PLAT-526 the decision carries what the page promised about the email; when that changed it is refused and nothing is recorded [re-review 1 L-6]', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    expect(v.email.sends).toBe(true);
    // The page promised no email (an older view), but the email is held with a recipient now.
    const outbox = recordingOutbox();
    await expect(
      decide(x, outbox, { ...reissueDecision(reviewer, v.digest), emailPromised: false }),
    ).rejects.toMatchObject({ reason: 'EMAIL_CHANGED' });
    // The Billing To contact is removed after the page promised an email.
    await base.f.admin.query(
      `UPDATE app.party_contact_role SET active = false WHERE party_id = $1 AND role = 'billing_to'`,
      [x.partyId],
    );
    await expect(
      decide(x, outbox, { ...reissueDecision(reviewer, v.digest), emailPromised: true }),
    ).rejects.toMatchObject({ reason: 'EMAIL_CHANGED' });
    expect(outbox.events).toEqual([]);
    expect((await view(x)).latestReview).toBeNull();
  }, 60_000);

  it('SS-PLAT-526 no Billing To contact: the view says so and promises no email [re-review 1 L-10]', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    await base.f.admin.query(
      `UPDATE app.party_contact_role SET active = false WHERE party_id = $1 AND role = 'billing_to'`,
      [x.partyId],
    );
    const v = await view(x);
    expect(v.email).toEqual({
      sends: false,
      reason: 'no_recipient',
      to: [],
      cc: [],
      recipientsDigest: null,
    });
    // Deciding on that promise is accepted; the email stays held until a contact is added.
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: false,
    });
    expect(r.requested).toBe('invoice_email');
  }, 60_000);

  it('SS-PLAT-526 part paid: the email states the balance owing, the total and what was received, never the total as due', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    await pay(x, '375.00');
    const v = await view(x);
    expect(v.amounts).toEqual({ total: '1375.0000', owed: '1000.0000' });
    expect(v.email).toMatchObject({ sends: true, reason: 'held' });
    const outbox = recordingOutbox();
    await decide(x, outbox, reissueDecision(reviewer, v.digest));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    for (const [where, text] of [
      ['text', m?.text ?? ''],
      ['html', m?.html ?? ''],
    ] as const) {
      expect(text, where).toContain(`Amount due: ${formatMoney('1000.0000')}`);
      expect(text, where).toContain(`Invoice total ${formatMoney('1375.0000')}`);
      expect(text, where).toContain(`payments and credits received ${formatMoney('375.0000')}`);
      expect(text, where).not.toContain(`Amount due: ${formatMoney('1375.0000')}`);
    }
  }, 60_000);
});

describe('SS-PLAT-527 after a mismatch, only another person may record a reissue [T-0487]', () => {
  it('SS-PLAT-527 the person who recorded the mismatch is refused and told why, also after a change and change back; another person may issue it', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const v = await view(x, reviewer);
    expect(v).toMatchObject({ reissueAllowed: true, mismatchByViewer: false });
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      outcome: 'mismatch',
      buyerMatches: false,
      reason: 'The customer on the PDF is not the customer today.',
    });
    expect(await view(x, reviewer)).toMatchObject({
      reissueAllowed: false,
      mismatchByViewer: true,
    });
    await expect(
      decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest)),
    ).rejects.toMatchObject({ reason: 'NEEDS_ANOTHER_PERSON' });
    // A trivial change and change back gives other digests on the way; still refused.
    await base.f.admin.query(`UPDATE app.party SET legal_name = 'Acme Pty Ltd ' WHERE id = $1`, [
      x.partyId,
    ]);
    await expect(
      decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest)),
    ).rejects.toMatchObject({ reason: 'NEEDS_ANOTHER_PERSON' });
    await base.f.admin.query(`UPDATE app.party SET legal_name = 'Acme Pty Ltd' WHERE id = $1`, [
      x.partyId,
    ]);
    expect(outbox.events).toEqual([]);
    const other = await x.f.addUser('owner');
    expect(await view(x, other)).toMatchObject({ reissueAllowed: true, mismatchByViewer: false });
    const r = await decide(x, outbox, reissueDecision(other, (await view(x)).digest));
    expect(r).toMatchObject({ created: true, requested: 'reissue_only' });
  }, 60_000);
});

describe('SS-PLAT-527 every earlier review is shown with who decided and why [re-review 1 L-9]', () => {
  it('SS-PLAT-527 after A’s mismatch and B’s reissue that became outdated, C sees both, newest first, with names and reasons', async () => {
    const { x, reviewer: a } = await legacyScenario();
    const b = await x.f.addUser('owner');
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, {
      ...reissueDecision(a, v.digest),
      outcome: 'mismatch',
      buyerMatches: false,
      reason: 'The buyer on the old PDF is a different company.',
    });
    await decide(x, outbox, {
      ...reissueDecision(b, v.digest),
      reason: 'Checked again with the customer: the PDF is right.',
    });
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    const c = await x.f.addUser('owner');
    const seen = await view(x, c);
    expect(
      seen.reviews.map((r) => ({ outcome: r.outcome, reason: r.reason, by: r.reviewedBy })),
    ).toEqual([
      { outcome: 'reissue', reason: 'Checked again with the customer: the PDF is right.', by: b },
      { outcome: 'mismatch', reason: 'The buyer on the old PDF is a different company.', by: a },
    ]);
    for (const r of seen.reviews) expect(r.reviewerName).not.toBe('');
  }, 60_000);
});

describe('SS-PLAT-528 one review at a time, one email per invoice [T-0487]', () => {
  it('SS-PLAT-528 a second review is refused while a reissue is pending', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, reissueDecision(reviewer, v.digest));
    expect(await view(x)).toMatchObject({ pending: true, reissueAllowed: false });
    const other = await x.f.addUser('owner');
    await expect(decide(x, outbox, reissueDecision(other, v.digest))).rejects.toMatchObject({
      reason: 'PENDING',
    });
    await expect(
      decide(x, outbox, {
        ...reissueDecision(other, v.digest),
        outcome: 'mismatch',
        buyerMatches: false,
      }),
    ).rejects.toMatchObject({ reason: 'PENDING' });
    expect(outbox.events.filter((e) => e.topic === INVOICE_PDF_REQUESTED)).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-528 a download reissues the PDF before the review’s own request is handled: the promised email still goes out, once [re-review 1 L-7]', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { storedEvent } = await holdEmail(x, sender);
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest));
    expect(r.requested).toBe('invoice_email');
    const reviewRequest = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    // A download asks for a reissue first and is handled first.
    outbox.events.length = 0;
    const download = await event(x, INVOICE_PDF_REQUESTED, { purpose: 'reissue_only' });
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), download);
    expect((await current(x))?.version).toBe(2);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    for (const e of outbox.events.filter((y) => y.topic === INVOICE_PDF_STORED))
      await run(x, email, e.id);
    expect(sender.sent).toEqual([]);
    // Then the review's request: version 2 is in force, nothing is rendered, the email goes out.
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), reviewRequest?.id ?? '');
    expect((await current(x))?.version).toBe(2);
    for (const e of outbox.events.filter((y) => y.topic === INVOICE_PDF_STORED))
      await run(x, email, e.id);
    await run(x, email, storedEvent);
    expect(sender.sent).toHaveLength(1);
    expect(await inApp(x, (trx) => invoiceEmailHeld(trx, x.f.companyId, x.invoiceId))).toBe(false);
  }, 60_000);

  it('SS-PLAT-528 a detail changed after the decision and changed back: the failed request does not leave the invoice stuck; a new decision issues it and closes the failure [re-review 1 L-8]', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, reissueDecision(reviewer, v.digest));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    const { issueId } = await failAsWorker(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      request?.id ?? '',
    );
    await base.f.admin.query(`UPDATE app.party SET legal_name = 'Acme Pty Ltd' WHERE id = $1`, [
      x.partyId,
    ]);
    const back = await view(x);
    expect(back.digest).toBe(v.digest);
    expect(back).toMatchObject({ pending: false, reissueAllowed: true });
    outbox.events.length = 0;
    const r = await decide(x, outbox, reissueDecision(reviewer, back.digest));
    expect(r.review.syncIssueIds).toContain(issueId);
    expect((await issueOf(issueId))?.status).toBe('ignored');
    const next = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), next?.id ?? '');
    expect((await current(x))?.version).toBe(2);
  }, 60_000);

  it('SS-PLAT-528 two reviews at the same time: the second waits on the per-invoice lock and is then refused; one review, one request', async () => {
    const { x, reviewer } = await legacyScenario();
    const other = await x.f.addUser('owner');
    const outbox = recordingOutbox();
    const v = await view(x);
    const hold = latch();
    // The second review starts only once the first holds the lock (security re-review 3 L-e).
    const recorded = latch();
    const first = inApp(x, async (trx) => {
      const r = await recordRenditionReview(trx, outbox, {
        companyId: x.f.companyId,
        invoiceId: x.invoiceId,
        ...reissueDecision(reviewer, v.digest),
      });
      recorded.open();
      await hold.promise; // keep the transaction open
      return r;
    });
    await Promise.race([recorded.promise, first]);
    const second = decide(x, outbox, reissueDecision(other, v.digest)).then(
      () => 'recorded',
      (e: unknown) => (e as { reason?: string }).reason ?? String(e),
    );
    try {
      await expect.poll(advisoryWaiters, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    } finally {
      hold.open();
    }
    await first;
    expect(await second).toBe('PENDING');
    const { rows } = await base.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.document_rendition_review WHERE document_id = $1`,
      [x.invoiceId],
    );
    expect(rows[0]?.n).toBe(1);
  }, 60_000);

  it('SS-PLAT-528 two deliveries of the held email at the same time send one email', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const outbox = recordingOutbox();
    await decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    // Two copies of the review's stored event (with its approved recipients: an event without them
    // is refused after a review, T-0508 security review 1 L-1).
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    const a = await event(x, INVOICE_PDF_STORED, stored?.payload);
    const b = await event(x, INVOICE_PDF_STORED, stored?.payload);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const hold = latch();
    sender.gate = hold.promise;
    const first = run(x, email, a);
    await expect.poll(() => sender.sent.length, { timeout: 10_000 }).toBe(1);
    const second = run(x, email, b).then(
      () => null,
      (e: unknown) => e,
    );
    try {
      await expect.poll(advisoryWaiters, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    } finally {
      hold.open();
    }
    await first;
    expect(await second, 'the second delivery succeeds without sending').toBeNull();
    expect(sender.sent).toHaveLength(1);
  }, 60_000);
});

describe('SS-PLAT-529 which Sync issues a review touches, and held emails from before error codes [T-0487]', () => {
  it('SS-PLAT-529 a reissue review resolves only this invoice’s REISSUE_NEEDS_REVIEW issues of the PDF job and the invoice email in this company', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { storedEvent, issueId } = await holdEmail(x, sender);
    const otherEvent = (companyId: string, aggregateId: string, topic: string) =>
      inApp(x, (trx) =>
        enqueue(trx, publisher, {
          companyId,
          topic,
          aggregateType: 'sales_invoice',
          aggregateId,
          payload: { partyId: x.partyId },
        }),
      );
    const untouched = [
      // Same invoice and handler, another error.
      await openIssue(x, {
        companyId: x.f.companyId,
        eventId: await otherEvent(x.f.companyId, x.invoiceId, INVOICE_PDF_STORED),
        handler: 'email.invoice_posted',
        code: 'NO_RECIPIENT',
      }),
      // Another invoice of the company.
      await openIssue(x, {
        companyId: x.f.companyId,
        eventId: await otherEvent(x.f.companyId, randomUUID(), INVOICE_PDF_STORED),
        handler: 'email.invoice_posted',
        code: 'REISSUE_NEEDS_REVIEW',
      }),
      // Same invoice, another handler.
      await openIssue(x, {
        companyId: x.f.companyId,
        eventId: storedEvent,
        handler: 'salesforce.invoice_writeback',
        code: 'REISSUE_NEEDS_REVIEW',
      }),
      // Another company of the tenant, an event naming the same invoice id.
      await openIssue(x, {
        companyId: x.f.otherCompanyId,
        eventId: await otherEvent(x.f.otherCompanyId, x.invoiceId, INVOICE_PDF_STORED),
        handler: 'email.invoice_posted',
        code: 'REISSUE_NEEDS_REVIEW',
      }),
    ];
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, (await view(x)).digest));
    expect(r.review.syncIssueIds).toEqual([issueId]);
    expect(await issueOf(issueId)).toMatchObject({ status: 'ignored' });
    for (const id of untouched) expect((await issueOf(id))?.status, id).toBe('open');
  }, 60_000);

  it('SS-PLAT-529 an email held before failures carried an error code counts as held, and the review resolves its issue', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const storedEvent = await event(x, INVOICE_PDF_STORED);
    const handler = storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox() });
    const error = await run(x, handler, storedEvent).then(
      () => null,
      (e: unknown) => e,
    );
    // As T-0470 alone recorded it: the same failure without an error code.
    const failure = { ...describeFailure(error), errorCode: null };
    await inApp(x, (trx) =>
      recordDeliveryFailure(trx, {
        eventId: storedEvent,
        handler: handler.name,
        attempt: 1,
        failure,
      }),
    );
    const issueId = await openIssue(x, {
      companyId: x.f.companyId,
      eventId: storedEvent,
      handler: handler.name,
      code: null,
      message: failure.message,
    });
    const v = await view(x);
    expect(v.emailHeld).toBe(true);
    expect(v.email).toMatchObject({ sends: true, reason: 'held' });
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, reissueDecision(reviewer, v.digest));
    expect(r.requested).toBe('invoice_email');
    expect(r.review.syncIssueIds).toEqual([issueId]);
  }, 60_000);

  it('SS-PLAT-529 after a mismatch the email stays held, so the invoice is not reminded, and another person’s reissue resolves the issues', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { issueId } = await holdEmail(x, sender);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, (await view(x)).digest),
      outcome: 'mismatch',
      buyerMatches: false,
      reason: 'The buyer differs from the one on the PDF.',
    });
    expect(await issueOf(issueId)).toMatchObject({ status: 'open' });
    expect((await view(x)).emailHeld).toBe(true);
    const other = await x.f.addUser('owner');
    const r = await decide(x, outbox, reissueDecision(other, (await view(x)).digest));
    expect(r.review.syncIssueIds).toEqual([issueId]);
    expect(await issueOf(issueId)).toMatchObject({
      status: 'ignored',
      note: `Resolved by PDF review ${r.review.id} (reissue)`,
    });
  }, 60_000);
});

/** Points the customer's Billing To contact at another address (as an edit of the contact does). */
const changeBillingTo = (x: PostedInvoiceFixture, email: string) =>
  base.f.admin.query(
    `UPDATE app.party_contact SET email = $2
      WHERE id IN (SELECT contact_id FROM app.party_contact_role
                    WHERE party_id = $1 AND role = 'billing_to')`,
    [x.partyId, email],
  );

/** A further failure of the same delivery: the worker re-opens its Sync issue with the new error. */
async function failAgainAsWorker(
  x: PostedInvoiceFixture,
  handler: OutboxHandler,
  eventId: string,
  issueId: string,
): Promise<unknown> {
  const error = await run(x, handler, eventId).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  const failure = describeFailure(error);
  await inApp(x, (trx) =>
    recordDeliveryFailure(trx, { eventId, handler: handler.name, attempt: 2, failure }),
  );
  await base.f.admin.query(
    `UPDATE app.sync_issue
        SET status = 'open', attempts = attempts + 1, dead_letter_job_id = gen_random_uuid(),
            error_name = $2, error_code = $3, retryable = $4, error_message = $5,
            last_failed_at = clock_timestamp()
      WHERE id = $1`,
    [issueId, failure.errorName, failure.errorCode, failure.retryable, failure.message],
  );
  return error;
}

/** A Sync issue left as the worker leaves one, then moved to a status by a person. */
/** What the PDF page shows of a held email whose recipients changed (T-0508 security review 1). */
const heldChange = (x: PostedInvoiceFixture) =>
  inApp(x, (trx) => heldRecipientChange(trx, x.f.companyId, x.invoiceId));

/** A person with the review permission confirms the recipients the PDF page showed. */
const confirm = (
  x: PostedInvoiceFixture,
  outbox: InvoiceEventOutbox,
  by: string,
  recipientsDigest: string,
  idempotencyKey: string = randomUUID(),
) =>
  inApp(x, (trx) =>
    confirmHeldEmailRecipients(trx, outbox, {
      companyId: x.f.companyId,
      invoiceId: x.invoiceId,
      confirmedBy: by,
      recipientsDigest,
      idempotencyKey,
    }),
  );

const setIssueStatus = (id: string, status: 'ignored' | 'retried', by: string) =>
  base.f.admin.query(
    `UPDATE app.sync_issue
        SET status = $2, status_changed_by = $3,
            retry_job_id = CASE WHEN $2 = 'retried' THEN gen_random_uuid() ELSE retry_job_id END
      WHERE id = $1`,
    [id, status, by],
  );

describe('SS-PLAT-571 an ignored failure does not leave the review stuck [T-0508 R-1]', () => {
  it('SS-PLAT-571 the review’s request failed (REVIEW_OUTDATED), the detail was changed back and the issue ignored: a new decision is allowed and issues the invoice', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, reissueDecision(reviewer, v.digest));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    const { issueId } = await failAsWorker(
      x,
      invoicePdfHandler({ renderer, outbox, kms }),
      request?.id ?? '',
    );
    await base.f.admin.query(`UPDATE app.party SET legal_name = 'Acme Pty Ltd' WHERE id = $1`, [
      x.partyId,
    ]);
    await setIssueStatus(issueId, 'ignored', reviewer);
    const back = await view(x);
    expect(back).toMatchObject({ pending: false, reissueAllowed: true, pendingIssueId: null });
    outbox.events.length = 0;
    await decide(x, outbox, reissueDecision(reviewer, back.digest));
    const next = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), next?.id ?? '');
    expect((await current(x))?.version).toBe(2);
  }, 60_000);

  it('SS-PLAT-571 any other failure of the request: ignored, a new decision is allowed; still open, the view names the issue to retry', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const v = await view(x);
    const first = await decide(x, outbox, reissueDecision(reviewer, v.digest));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    const issueId = await openIssue(x, {
      companyId: x.f.companyId,
      eventId: request?.id ?? '',
      handler: 'documents.invoice_pdf',
      code: 'RENDER_FAILED',
    });
    const open = await view(x);
    expect(open).toMatchObject({ pending: true, reissueAllowed: false, pendingIssueId: issueId });
    expect(open.latestReview?.id).toBe(first.review.id);
    await setIssueStatus(issueId, 'ignored', reviewer);
    expect(await view(x)).toMatchObject({
      pending: false,
      reissueAllowed: true,
      pendingIssueId: null,
    });
    // Retried by a person: the request runs again, so the invoice is pending again.
    await setIssueStatus(issueId, 'retried', reviewer);
    expect(await view(x)).toMatchObject({ pending: true, pendingIssueId: null });
  }, 60_000);
});

describe('SS-PLAT-571 the decision is bound to the recipient shown; a change before the send asks again [T-0508 R-3]', () => {
  it('SS-PLAT-571 the Billing To contact changed after the page was shown: the decision is refused, nothing recorded, and the page then shows the new recipient', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    expect(v.email).toMatchObject({ sends: true, to: ['ap@acme.example'] });
    expect(v.email.recipientsDigest).toMatch(/^[0-9a-f]{64}$/);
    await changeBillingTo(x, 'new.accounts@acme.example');
    const outbox = recordingOutbox();
    await expect(
      decide(x, outbox, {
        ...reissueDecision(reviewer, v.digest),
        emailPromised: true,
        emailRecipientsDigest: v.email.recipientsDigest,
      }),
    ).rejects.toMatchObject({ reason: 'RECIPIENT_CHANGED' });
    // A decision that names no recipient, while the email would be sent, is refused too.
    await expect(
      decide(x, outbox, { ...reissueDecision(reviewer, v.digest), emailPromised: true }),
    ).rejects.toMatchObject({ reason: 'RECIPIENT_CHANGED' });
    expect(outbox.events).toEqual([]);
    const again = await view(x);
    expect(again.latestReview).toBeNull();
    expect(again.email.to).toEqual(['new.accounts@acme.example']);
    expect(again.email.recipientsDigest).not.toBe(v.email.recipientsDigest);
    const r = await decide(x, outbox, {
      ...reissueDecision(reviewer, again.digest),
      emailPromised: true,
      emailRecipientsDigest: again.email.recipientsDigest,
    });
    expect(r.requested).toBe('invoice_email');
  }, 60_000);

  it('SS-PLAT-571 the contact changes after the decision, before the send: nothing is sent, the email stays held and the issue names the new recipient (masked); a retry only checks again; the person confirms the recipient they see in full on the PDF page, and a further change asks again [security review 1 L-2, L-4, DL-1835]', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: true,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload).toMatchObject({
      purpose: 'invoice_email',
      recipientsSha256: v.email.recipientsDigest,
    });
    await changeBillingTo(x, 'new.accounts@acme.example');
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const { error, issueId } = await failAsWorker(x, email, stored?.id ?? '');
    expect(error).toMatchObject({ errorCode: 'RECIPIENT_CHANGED', retryable: false });
    const message = (error as Error).message;
    expect(message).toMatch(/^check [0-9a-f]{16}: /);
    expect(message).toContain('n•••@acme.example');
    expect(message).not.toContain('new.accounts@acme.example');
    expect(message).toContain('PDF page');
    expect(sender.sent).toEqual([]);
    expect(await inApp(x, (trx) => invoiceEmailHeld(trx, x.f.companyId, x.invoiceId))).toBe(true);
    // A retry from the Sync issues inbox is not a confirmation (L-4): it checks again.
    await setIssueStatus(issueId, 'retried', reviewer);
    const retried = await failAgainAsWorker(x, email, stored?.id ?? '', issueId);
    expect(retried).toMatchObject({ errorCode: 'RECIPIENT_CHANGED' });
    expect(sender.sent).toEqual([]);
    // The PDF page shows the held email and whom it would go to, in full (L-2, L-3).
    const shown = await heldChange(x);
    expect(shown).toMatchObject({
      issueId,
      to: ['new.accounts@acme.example'],
      cc: [],
      reference: message.slice(6, 22),
    });
    // Changed again before the person confirms: the confirmation of what they saw is refused.
    await changeBillingTo(x, 'third.accounts@acme.example');
    await expect(confirm(x, outbox, reviewer, shown?.recipientsDigest ?? '')).rejects.toMatchObject(
      { reason: 'RECIPIENT_CHANGED' },
    );
    const latest = await heldChange(x);
    expect(latest?.to).toEqual(['third.accounts@acme.example']);
    outbox.events.length = 0;
    const key = randomUUID();
    const confirmed = await confirm(x, outbox, reviewer, latest?.recipientsDigest ?? '', key);
    expect(confirmed).toMatchObject({
      created: true,
      recipientsSha256: latest?.recipientsDigest,
    });
    const again = outbox.events.filter((e) => e.topic === INVOICE_PDF_STORED);
    expect(again).toHaveLength(1);
    expect(again[0]?.payload).toMatchObject({
      purpose: 'invoice_email',
      reviewId: stored?.payload['reviewId'],
      recipientsSha256: latest?.recipientsDigest,
    });
    // The same key replays the confirmation and queues nothing more.
    expect(await confirm(x, outbox, reviewer, latest?.recipientsDigest ?? '', key)).toMatchObject({
      created: false,
    });
    expect(outbox.events.filter((e) => e.topic === INVOICE_PDF_STORED)).toHaveLength(1);
    await run(x, email, again[0]?.id ?? '');
    expect(sender.sent.map((m) => m.to)).toEqual([['third.accounts@acme.example']]);
    expect(await inApp(x, (trx) => invoiceEmailHeld(trx, x.f.companyId, x.invoiceId))).toBe(false);
    expect(await heldChange(x)).toBeNull();
  }, 60_000);

  it('SS-PLAT-571 an unchanged contact sends as before; a stored event without a review is not checked', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: true,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
    expect(sender.sent.map((m) => m.to)).toEqual([['ap@acme.example']]);
  }, 60_000);
});

describe('SS-PLAT-571 every way to the send keeps the recipients the person approved [T-0508 security review 1 M-1, L-1, L-3, L-6, DL-1835]', () => {
  /** The review decided with what its page showed; the PDF job then stores the new PDF. */
  async function approvedAndStored(x: PostedInvoiceFixture, reviewer: string) {
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: v.email.sends,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    outbox.events.length = 0;
    return { v, outbox, request, stored };
  }
  const noLinkStored = { lookup: async () => ({ kind: 'missing' as const }) };
  const acceptStripe = (x: PostedInvoiceFixture) =>
    base.f.admin.query(
      `UPDATE app.ar_settings SET accepted_payment_methods = ARRAY['bank_transfer', 'stripe']
        WHERE company_id = $1`,
      [x.f.companyId],
    );

  it('SS-PLAT-571 (a) the payment link request and the event after it carry the approved recipients; a change in between asks again and sends nothing', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    await acceptStripe(x);
    const { v, outbox, stored } = await approvedAndStored(x, reviewer);
    const email = storedInvoiceEmailHandler({
      sender,
      kms,
      outbox,
      paymentLinkStore: noLinkStored,
    });
    await run(x, email, stored?.id ?? '');
    const link = outbox.events.find((e) => e.topic === INVOICE_PAYMENT_LINK_REQUESTED);
    expect(link?.payload).toMatchObject({
      purpose: 'invoice_email',
      reviewId: stored?.payload['reviewId'],
      recipientsSha256: v.email.recipientsDigest,
    });
    outbox.events.length = 0;
    await changeBillingTo(x, 'mallory@other.example');
    await run(x, stripePaymentLinkPrepareHandler({ client: null, outbox }), link?.id ?? '');
    const after = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(after?.payload).toMatchObject({
      paymentLink: 'unavailable',
      reviewId: stored?.payload['reviewId'],
      recipientsSha256: v.email.recipientsDigest,
    });
    await expect(run(x, email, after?.id ?? '')).rejects.toMatchObject({
      errorCode: 'RECIPIENT_CHANGED',
    });
    expect(sender.sent).toEqual([]);
  }, 60_000);

  it('SS-PLAT-571 (b) a bank account changed after the PDF was stored: the new PDF request carries the approved recipients; a change in between asks again', async () => {
    const s = await legacyScenario();
    const { x, reviewer } = s;
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const { v, outbox, stored } = await approvedAndStored(x, reviewer);
    await designateRemittanceAccount(x, s.aud2);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await run(x, email, stored?.id ?? '');
    const again = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    expect(again?.payload).toMatchObject({
      purpose: 'invoice_email',
      reviewId: stored?.payload['reviewId'],
      recipientsSha256: v.email.recipientsDigest,
    });
    outbox.events.length = 0;
    await changeBillingTo(x, 'mallory@other.example');
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), again?.id ?? '');
    const restored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(restored?.payload).toMatchObject({ recipientsSha256: v.email.recipientsDigest });
    await expect(run(x, email, restored?.id ?? '')).rejects.toMatchObject({
      errorCode: 'RECIPIENT_CHANGED',
    });
    expect(sender.sent).toEqual([]);
  }, 60_000);

  it('SS-PLAT-571 (c) no Billing To contact at the decision: the request carries the digest of no recipients, so a contact added later is asked about, not sent to', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    await base.f.admin.query(
      `UPDATE app.party_contact_role SET active = false WHERE party_id = $1`,
      [x.partyId],
    );
    expect(NO_RECIPIENTS_DIGEST).toBe(invoiceRecipientsDigest({ to: [], cc: [] }));
    const { v, outbox, request, stored } = await approvedAndStored(x, reviewer);
    expect(v.email).toMatchObject({ sends: false, reason: 'no_recipient' });
    expect(request?.payload).toMatchObject({
      purpose: 'invoice_email',
      recipientsSha256: NO_RECIPIENTS_DIGEST,
    });
    expect(stored?.payload).toMatchObject({ recipientsSha256: NO_RECIPIENTS_DIGEST });
    await base.f.admin.query(
      `UPDATE app.party_contact_role SET active = true WHERE party_id = $1`,
      [x.partyId],
    );
    await changeBillingTo(x, 'mallory@other.example');
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await expect(run(x, email, stored?.id ?? '')).rejects.toMatchObject({
      errorCode: 'RECIPIENT_CHANGED',
    });
    expect(sender.sent).toEqual([]);
  }, 60_000);

  it('SS-PLAT-571 (d) recipients confirmed on the PDF page, then the payment link: the follow-up events carry the confirmed recipients and the email goes there, once', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    await acceptStripe(x);
    const { outbox, stored } = await approvedAndStored(x, reviewer);
    await changeBillingTo(x, 'new.accounts@acme.example');
    const email = storedInvoiceEmailHandler({
      sender,
      kms,
      outbox,
      paymentLinkStore: noLinkStored,
    });
    await failAsWorker(x, email, stored?.id ?? '');
    const shown = await heldChange(x);
    await confirm(x, outbox, reviewer, shown?.recipientsDigest ?? '');
    const confirmed = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    outbox.events.length = 0;
    await run(x, email, confirmed?.id ?? '');
    const link = outbox.events.find((e) => e.topic === INVOICE_PAYMENT_LINK_REQUESTED);
    expect(link?.payload).toMatchObject({ recipientsSha256: shown?.recipientsDigest });
    outbox.events.length = 0;
    await run(x, stripePaymentLinkPrepareHandler({ client: null, outbox }), link?.id ?? '');
    const after = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(after?.payload).toMatchObject({ recipientsSha256: shown?.recipientsDigest });
    await run(x, email, after?.id ?? '');
    expect(sender.sent.map((m) => m.to)).toEqual([['new.accounts@acme.example']]);
  }, 60_000);

  it('SS-PLAT-571 (L-1) after a review, the older held request is never sent to recipients nobody approved, even when retried: it waits for a confirmation on the PDF page, as does a reviewed request without recipients [security review 2 M-2 changed the refusal into this wait, DL-1843]', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const { storedEvent, issueId } = await holdEmail(x, sender);
    const { stored } = await approvedAndStored(x, reviewer);
    expect((await issueOf(issueId))?.status).toBe('ignored');
    await changeBillingTo(x, 'mallory@other.example');
    await setIssueStatus(issueId, 'retried', reviewer);
    const outbox = recordingOutbox();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const old = await run(x, email, storedEvent).then(
      () => null,
      (e: unknown) => e,
    );
    expect(old).toMatchObject({ errorCode: 'RECIPIENT_CHANGED', retryable: false });
    expect((old as Error).message).toContain('PDF page');
    expect((old as Error).message).toContain('not yet approved');
    expect((old as Error).message).not.toContain('mallory');
    // A reviewed request that lost its recipients (queued by an older version) is never sent.
    const bare = await event(x, INVOICE_PDF_STORED, {
      purpose: 'invoice_email',
      reviewId: stored?.payload['reviewId'],
    });
    await expect(run(x, email, bare)).rejects.toMatchObject({ errorCode: 'RECIPIENT_CHANGED' });
    expect(sender.sent).toEqual([]);
    expect(outbox.events).toEqual([]);
  }, 60_000);

  it('SS-PLAT-571 (L-3) a changed-recipient issue that was ignored still leaves the email held and the PDF page offering the confirmation; an unrelated invoice offers none', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    expect(await heldChange(x)).toBeNull();
    const { outbox, stored } = await approvedAndStored(x, reviewer);
    await changeBillingTo(x, 'new.accounts@acme.example');
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const { issueId } = await failAsWorker(x, email, stored?.id ?? '');
    await setIssueStatus(issueId, 'ignored', reviewer);
    expect(await inApp(x, (trx) => invoiceEmailHeld(trx, x.f.companyId, x.invoiceId))).toBe(true);
    expect(await heldChange(x)).toMatchObject({
      issueId,
      issueStatus: 'ignored',
      to: ['new.accounts@acme.example'],
    });
    const other = await legacyScenario();
    expect(await heldChange(other.x)).toBeNull();
    await expect(
      confirm(other.x, outbox, other.reviewer, NO_RECIPIENTS_DIGEST),
    ).rejects.toMatchObject({ reason: 'NOT_HELD' });
  }, 60_000);

  it('SS-PLAT-571 (L-6) a resolved failure of the review’s request ends the pending state, as an ignored one does', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: true,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    const issueId = await openIssue(x, {
      companyId: x.f.companyId,
      eventId: request?.id ?? '',
      handler: 'documents.invoice_pdf',
      code: 'RENDER_FAILED',
    });
    expect(await view(x)).toMatchObject({ pending: true, pendingIssueId: issueId });
    await setIssueStatus(issueId, 'retried', reviewer);
    await base.f.admin.query(`UPDATE app.sync_issue SET status = 'resolved' WHERE id = $1`, [
      issueId,
    ]);
    expect(await view(x)).toMatchObject({ pending: false, pendingIssueId: null });
  }, 60_000);
});

/** Switches every contact role of the customer on or off (no Billing To contact while off). */
const contactRoles = (x: PostedInvoiceFixture, active: boolean) =>
  base.f.admin.query(`UPDATE app.party_contact_role SET active = $2 WHERE party_id = $1`, [
    x.partyId,
    active,
  ]);
const heldNow = (x: PostedInvoiceFixture) =>
  inApp(x, (trx) => invoiceEmailHeld(trx, x.f.companyId, x.invoiceId));

/**
 * A review as its page offered it, sending no email (its page said none would be sent): the PDF is
 * issued again only when no email was held (`reissue_only`); a held email without a Billing To
 * contact is taken over with the digest of no recipients (security re-review 3, DL-1850: a failed
 * email is held whatever the reason).
 */
async function reviewWithoutEmail(
  x: PostedInvoiceFixture,
  reviewer: string,
  purpose: 'reissue_only' | 'invoice_email' = 'reissue_only',
) {
  const v = await view(x);
  expect(v.email.sends).toBe(false);
  const outbox = recordingOutbox();
  await decide(x, outbox, {
    ...reissueDecision(reviewer, v.digest),
    emailPromised: v.email.sends,
    emailRecipientsDigest: v.email.recipientsDigest,
  });
  const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
  expect(request?.payload['purpose']).toBe(purpose);
  if (purpose === 'invoice_email') {
    expect(request?.payload['recipientsSha256']).toBe(NO_RECIPIENTS_DIGEST);
  }
  outbox.events.length = 0;
  await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
  const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
  return { v, stored };
}

/** The panel's confirmation sends the email once; anything retried later sends nothing more. */
async function confirmAndSend(
  x: PostedInvoiceFixture,
  reviewer: string,
  sender: CapturingSender,
  expected: string[],
) {
  const shown = await heldChange(x);
  expect(shown?.to).toEqual(expected);
  const outbox = recordingOutbox();
  await confirm(x, outbox, reviewer, shown?.recipientsDigest ?? '');
  const confirmed = outbox.events.filter((e) => e.topic === INVOICE_PDF_STORED);
  expect(confirmed).toHaveLength(1);
  await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), confirmed[0]?.id ?? '');
  expect(sender.sent.map((m) => m.to)).toEqual([expected]);
  expect(await heldNow(x)).toBe(false);
  expect(await heldChange(x)).toBeNull();
}

describe('SS-PLAT-571 a review never blocks the first email: without approved recipients it waits on the PDF page [T-0508 security review 2 M-2, L-a to L-d, DL-1843]', () => {
  it('SS-PLAT-571 (M-2, N3) the first email failed for want of a contact before a review, which takes it over with no recipients (DL-1850); the contact is added: the PDF page offers the email at once (L-c), a retry waits as not yet approved, the confirmation sends it once', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await contactRoles(x, false);
    const first = await event(x, INVOICE_PDF_STORED);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox() });
    const firstFailure = await failAsWorker(x, email, first);
    expect(firstFailure.error).toMatchObject({ code: 'NO_RECIPIENT', errorCode: 'NO_RECIPIENT' });
    const { stored } = await reviewWithoutEmail(x, reviewer, 'invoice_email');
    // The review's email still finds no contact: a newer issue, shown on the page.
    const { error, issueId } = await failAsWorker(x, email, stored?.id ?? '');
    expect(error).toMatchObject({ errorCode: 'NO_RECIPIENT' });
    expect(sender.sent).toEqual([]);
    // Still no contact: the page shows the held email and says to add one; it counts as held.
    expect(await heldChange(x)).toMatchObject({ issueId, to: [], recipientsDigest: null });
    expect(await heldNow(x)).toBe(true);
    await contactRoles(x, true);
    // L-c: the contact added, the page asks without a retry of the issue.
    expect(await heldChange(x)).toMatchObject({ issueId, to: ['ap@acme.example'] });
    await setIssueStatus(firstFailure.issueId, 'retried', reviewer);
    const retried = await failAgainAsWorker(x, email, first, firstFailure.issueId);
    expect(retried).toMatchObject({ errorCode: 'RECIPIENT_CHANGED', retryable: false });
    expect((retried as Error).message).toMatch(/^check [0-9a-f]{16}: /);
    expect((retried as Error).message).toContain('not yet approved');
    expect((retried as Error).message).not.toContain('ap@acme.example');
    expect(sender.sent).toEqual([]);
    expect(await heldNow(x)).toBe(true);
    await confirmAndSend(x, reviewer, sender, ['ap@acme.example']);
    await setIssueStatus(firstFailure.issueId, 'retried', reviewer);
    await run(x, email, first);
    await setIssueStatus(issueId, 'retried', reviewer);
    await run(x, email, stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-571 (M-2, N4) the first email was still queued during the review: it waits as not yet approved, counts as held, and the confirmation sends it once', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const first = await event(x, INVOICE_PDF_STORED);
    await reviewWithoutEmail(x, reviewer);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox() });
    const { error } = await failAsWorker(x, email, first);
    expect(error).toMatchObject({ errorCode: 'RECIPIENT_CHANGED' });
    expect((error as Error).message).toContain('a•••@acme.example');
    expect(sender.sent).toEqual([]);
    expect(await heldNow(x)).toBe(true);
    await confirmAndSend(x, reviewer, sender, ['ap@acme.example']);
  }, 60_000);

  it('SS-PLAT-571 (L-a, N5) retrying the older held issue after a recipient change keeps the confirmation on the page; it sends once to the confirmed recipient', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const held = await holdEmail(x, sender);
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: true,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await changeBillingTo(x, 'new.accounts@acme.example');
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await failAsWorker(x, email, stored?.id ?? '');
    expect(await heldChange(x)).not.toBeNull();
    await setIssueStatus(held.issueId, 'retried', reviewer);
    const old = await failAgainAsWorker(x, email, held.storedEvent, held.issueId);
    expect(old).toMatchObject({ errorCode: 'RECIPIENT_CHANGED' });
    expect(await heldChange(x)).toMatchObject({
      issueId: held.issueId,
      to: ['new.accounts@acme.example'],
    });
    expect(sender.sent).toEqual([]);
    await confirmAndSend(x, reviewer, sender, ['new.accounts@acme.example']);
  }, 60_000);

  it('SS-PLAT-571 (L-b, N6) a review’s PDF request queued by T-0487 code without approved recipients stores the PDF and its email waits for confirmation', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: true,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    const { recipientsSha256: _dropped, ...older } = request?.payload ?? {};
    const olderRequest = await event(x, INVOICE_PDF_REQUESTED, older);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), olderRequest);
    expect((await current(x))?.version).toBe(2);
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(stored?.payload['recipientsSha256']).toBeUndefined();
    await changeBillingTo(x, 'mallory@other.example');
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const { error } = await failAsWorker(x, email, stored?.id ?? '');
    expect(error).toMatchObject({ errorCode: 'RECIPIENT_CHANGED' });
    expect(sender.sent).toEqual([]);
    expect(await heldNow(x)).toBe(true);
    await confirmAndSend(x, reviewer, sender, ['mallory@other.example']);
  }, 60_000);

  it('SS-PLAT-571 (L-b) a stored email event queued by T-0487 code (review, no recipients) waits for confirmation instead of being refused for good', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    const v = await view(x);
    const outbox = recordingOutbox();
    const r = await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: true,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    // The PDF job stored version 2; the email event it published was the T-0487 shape.
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    outbox.events.length = 0;
    const older = await event(x, INVOICE_PDF_STORED, {
      purpose: 'invoice_email',
      reviewId: r.review.id,
    });
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const { error } = await failAsWorker(x, email, older);
    expect(error).toMatchObject({ errorCode: 'RECIPIENT_CHANGED' });
    expect(sender.sent).toEqual([]);
    expect(await heldNow(x)).toBe(true);
    await confirmAndSend(x, reviewer, sender, ['ap@acme.example']);
  }, 60_000);

  it('SS-PLAT-571 (L-c, N2) no contact at the decision: the email waits, and once a contact is added the page offers it without a retry', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    await holdEmail(x, sender);
    await contactRoles(x, false);
    const v = await view(x);
    const outbox = recordingOutbox();
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: v.email.sends,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const { error, issueId } = await failAsWorker(x, email, stored?.id ?? '');
    expect(error).toMatchObject({ errorCode: 'NO_RECIPIENT' });
    expect(await heldChange(x)).toMatchObject({ issueId, to: [], recipientsDigest: null });
    await contactRoles(x, true);
    expect(await heldChange(x)).toMatchObject({ issueId, to: ['ap@acme.example'] });
    await confirmAndSend(x, reviewer, sender, ['ap@acme.example']);
  }, 60_000);

  it('SS-PLAT-571 (L-d) the confirmation rules: one at a time under the per-invoice lock, never after the email was delivered, only this company’s failures, and a key used for another invoice is refused', async () => {
    const { x, reviewer } = await legacyScenario();
    const other = await x.f.addUser('owner');
    const sender = new CapturingSender();
    await contactRoles(x, false);
    const first = await event(x, INVOICE_PDF_STORED);
    const email = storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox() });
    const { issueId } = await failAsWorker(x, email, first);
    // Another company of the tenant with a held recipient change on an event naming this invoice.
    const foreign = await inApp(x, (trx) =>
      enqueue(trx, publisher, {
        companyId: x.f.otherCompanyId,
        topic: INVOICE_PDF_STORED,
        aggregateType: 'sales_invoice',
        aggregateId: x.invoiceId,
        payload: { partyId: x.partyId },
      }),
    );
    await openIssue(x, {
      companyId: x.f.otherCompanyId,
      eventId: foreign,
      handler: 'email.invoice_posted',
      code: 'RECIPIENT_CHANGED',
    });
    // Before any review this company's failure is a plain missing contact: nothing to confirm.
    expect(await heldChange(x)).toBeNull();
    await reviewWithoutEmail(x, reviewer, 'invoice_email');
    await contactRoles(x, true);
    const shown = await heldChange(x);
    expect(shown).toMatchObject({ issueId });
    // One at a time: B waits on the per-invoice lock while A's confirmation is open, then is refused.
    const outbox = recordingOutbox();
    const holdA = latch();
    const aConfirmed = latch();
    const aDone = inApp(x, async (trx) => {
      const r = await confirmHeldEmailRecipients(trx, outbox, {
        companyId: x.f.companyId,
        invoiceId: x.invoiceId,
        confirmedBy: reviewer,
        recipientsDigest: shown?.recipientsDigest ?? '',
        idempotencyKey: randomUUID(),
      });
      aConfirmed.open();
      await holdA.promise;
      return r;
    });
    await aConfirmed.promise;
    let waiting = 0;
    const bDone = (async () => {
      while ((await advisoryWaiters()) === 0 && waiting < 2000) waiting += 1;
    })();
    const b = confirm(x, outbox, other, shown?.recipientsDigest ?? '').then(
      () => null,
      (e: unknown) => e,
    );
    await bDone;
    expect(await advisoryWaiters()).toBe(1);
    holdA.open();
    expect(await aDone).toMatchObject({ created: true });
    expect(await b).toMatchObject({ reason: 'NOT_HELD' });
    const confirmed = outbox.events.filter((e) => e.topic === INVOICE_PDF_STORED);
    expect(confirmed).toHaveLength(1);
    // A key used for this invoice is refused for another one.
    const key = String(confirmed[0]?.payload['confirmationKey']);
    await expect(
      inApp(x, (trx) =>
        confirmHeldEmailRecipients(trx, outbox, {
          companyId: x.f.companyId,
          invoiceId: randomUUID(),
          confirmedBy: reviewer,
          recipientsDigest: shown?.recipientsDigest ?? '',
          idempotencyKey: key,
        }),
      ),
    ).rejects.toMatchObject({ reason: 'KEY_REUSED' });
    // Delivered: a later failure left ignored offers nothing, and a confirmation is refused.
    await run(x, email, confirmed[0]?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    // Its NO_RECIPIENT issue after the review, ignored: without the delivery rule it would show.
    await setIssueStatus(issueId, 'ignored', reviewer);
    expect(await heldChange(x)).toBeNull();
    await expect(confirm(x, outbox, reviewer, shown?.recipientsDigest ?? '')).rejects.toMatchObject(
      { reason: 'NOT_HELD' },
    );
    expect(outbox.events.filter((e) => e.topic === INVOICE_PDF_STORED)).toHaveLength(1);
  }, 60_000);
});

/** The invoice page's entry for an invoice email that was not delivered (security re-review 3). */
const undelivered = (x: PostedInvoiceFixture) =>
  inApp(x, (trx) => undeliveredInvoiceEmail(trx, x.f.companyId, x.invoiceId));

/** A sender whose next `failures` sends fail as an unreachable mail server does (retryable). */
class FlakySender extends CapturingSender {
  failures = 0;
  override async send(m: EmailMessage): Promise<string> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('mail server unreachable');
    }
    return super.send(m);
  }
}

/** A renderer whose next `failures` renders fail. */
function flakyRenderer(): PdfRenderPort & { failures: number } {
  const r = {
    failures: 0,
    render: async (html: string) => {
      if (r.failures > 0) {
        r.failures -= 1;
        throw new Error('renderer unavailable');
      }
      return renderer.render(html);
    },
  };
  return r;
}

/**
 * An invoice whose PDF is in force (no review needed): the PDF job stored version 1, printing the
 * designated remittance account when `accounts` is set.
 */
async function freshScenario(opts: { accounts?: boolean } = {}) {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005113${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  const accounts = opts.accounts ? await addRemittanceAccounts(x, kms) : null;
  await run(
    x,
    invoicePdfHandler({ renderer, outbox: recordingOutbox(), kms }),
    await event(x, INVOICE_PDF_REQUESTED),
  );
  return { x, reviewer: await x.f.addUser('approver'), accounts };
}

/** R5's order up to the confirmed email: review, first email waits, a person confirms. */
async function confirmedBeforeNewPdf() {
  const { x, reviewer } = await legacyScenario();
  const sender = new CapturingSender();
  const outbox = recordingOutbox();
  const first = await event(x, INVOICE_PDF_STORED);
  const v = await view(x);
  await decide(x, outbox, {
    ...reissueDecision(reviewer, v.digest),
    emailPromised: v.email.sends,
    emailRecipientsDigest: v.email.recipientsDigest,
  });
  const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
  outbox.events.length = 0;
  const email = storedInvoiceEmailHandler({ sender, kms, outbox });
  await failAsWorker(x, email, first);
  const shown = await heldChange(x);
  expect(shown?.recipientsDigest).toBeTruthy();
  await confirm(x, outbox, reviewer, shown?.recipientsDigest ?? '');
  const confirmed = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
  outbox.events.length = 0;
  return { x, reviewer, sender, outbox, email, request, confirmed, to: shown?.to ?? [] };
}

describe('SS-PLAT-571 security review 3: a confirmed email waits for the new PDF, and the invoice page always shows an undelivered invoice email [T-0508, DL-1850]', () => {
  it('SS-PLAT-571 (M-3) confirmed before the new PDF exists: a retryable "new PDF not ready yet", never "needs review"; once the PDF is stored the outbox’s retry sends it without a person', async () => {
    const s = await confirmedBeforeNewPdf();
    const error = await run(s.x, s.email, s.confirmed?.id ?? '').then(
      () => null,
      (e: unknown) => e,
    );
    const failure = describeFailure(error);
    expect(failure).toMatchObject({ errorCode: 'NEW_PDF_PENDING', retryable: true });
    expect(failure.message).toContain('not ready yet');
    expect(failure.message).not.toContain('by hand');
    expect(s.sender.sent).toEqual([]);
    // While the outbox retries (a failure recorded, no Sync issue yet) the page says so.
    await inApp(s.x, (trx) =>
      recordDeliveryFailure(trx, {
        eventId: s.confirmed?.id ?? '',
        handler: s.email.name,
        attempt: 1,
        failure,
      }),
    );
    expect(await undelivered(s.x)).toMatchObject({ reason: 'new_pdf_not_ready', action: 'none' });
    expect(await heldNow(s.x)).toBe(true);
    await run(s.x, invoicePdfHandler({ renderer, outbox: s.outbox, kms }), s.request?.id ?? '');
    expect((await current(s.x))?.version).toBe(2);
    await run(s.x, s.email, s.confirmed?.id ?? '');
    expect(s.sender.sent.map((m) => m.to)).toEqual([s.to]);
    expect(await undelivered(s.x)).toBeNull();
    expect(await heldNow(s.x)).toBe(false);
  }, 60_000);

  it('SS-PLAT-571 (M-3) the attempts ran out before the PDF was stored: the issue and the page name the retry, and the retry sends it once', async () => {
    const s = await confirmedBeforeNewPdf();
    const { error, issueId } = await failAsWorker(s.x, s.email, s.confirmed?.id ?? '');
    expect(describeFailure(error).message).toMatch(/retry this issue/i);
    expect(await undelivered(s.x)).toMatchObject({
      reason: 'new_pdf_not_ready',
      action: 'retry_issue',
      issueId,
      issueStatus: 'open',
    });
    await run(s.x, invoicePdfHandler({ renderer, outbox: s.outbox, kms }), s.request?.id ?? '');
    await setIssueStatus(issueId, 'retried', s.reviewer);
    await run(s.x, s.email, s.confirmed?.id ?? '');
    expect(s.sender.sent.map((m) => m.to)).toEqual([s.to]);
    expect(await undelivered(s.x)).toBeNull();
  }, 60_000);

  it('SS-PLAT-571 (M-3) the review’s new PDF failed too: the page offers the retry of the PDF first, since the email cannot go before it; then the email’s retry sends it once', async () => {
    const s = await confirmedBeforeNewPdf();
    const render = flakyRenderer();
    render.failures = 1;
    const pdfJob = invoicePdfHandler({ renderer: render, outbox: s.outbox, kms });
    const pdf = await failAsWorker(s.x, pdfJob, s.request?.id ?? '');
    const mail = await failAsWorker(s.x, s.email, s.confirmed?.id ?? '');
    expect(describeFailure(mail.error).errorCode).toBe('NEW_PDF_PENDING');
    expect(await undelivered(s.x)).toMatchObject({
      reason: 'pdf_failed',
      action: 'retry_issue',
      issueId: pdf.issueId,
    });
    await setIssueStatus(pdf.issueId, 'retried', s.reviewer);
    await run(s.x, pdfJob, s.request?.id ?? '');
    expect(await undelivered(s.x)).toMatchObject({
      reason: 'new_pdf_not_ready',
      action: 'retry_issue',
      issueId: mail.issueId,
    });
    await setIssueStatus(mail.issueId, 'retried', s.reviewer);
    await run(s.x, s.email, s.confirmed?.id ?? '');
    expect(s.sender.sent.map((m) => m.to)).toEqual([s.to]);
    expect(await undelivered(s.x)).toBeNull();
  }, 60_000);

  it('SS-PLAT-571 (L-f a) a reviewed email failed at the mail server and its issue was ignored: still held, the page offers the retry, which sends it once', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new FlakySender();
    await holdEmail(x, sender);
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: v.email.sends,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    outbox.events.length = 0;
    sender.failures = 1;
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    const { issueId } = await failAsWorker(x, email, stored?.id ?? '');
    await setIssueStatus(issueId, 'ignored', reviewer);
    expect(await heldNow(x)).toBe(true);
    expect(await undelivered(x)).toMatchObject({
      reason: 'send_failed',
      action: 'retry_issue',
      issueId,
      issueStatus: 'ignored',
    });
    await setIssueStatus(issueId, 'retried', reviewer);
    await run(x, email, stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(x)).toBeNull();
    expect(await heldNow(x)).toBe(false);
  }, 60_000);

  it('SS-PLAT-571 (L-f b) the bank account changed, the new PDF request failed and its issue was ignored: still held, the page offers the retry of the PDF, after which the email goes out', async () => {
    const { x, reviewer, accounts } = await freshScenario({ accounts: true });
    const sender = new CapturingSender();
    const outbox = recordingOutbox();
    const render = flakyRenderer();
    // The PDF printed the account then designated; another one designated since outdates it.
    await designateRemittanceAccount(x, accounts?.aud2 ?? '');
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    await run(x, email, await event(x, INVOICE_PDF_STORED));
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    expect(request?.payload['purpose']).toBe('invoice_email');
    outbox.events.length = 0;
    render.failures = 1;
    const pdfJob = invoicePdfHandler({ renderer: render, outbox, kms });
    const { issueId } = await failAsWorker(x, pdfJob, request?.id ?? '');
    await setIssueStatus(issueId, 'ignored', reviewer);
    expect(await heldNow(x)).toBe(true);
    expect(await undelivered(x)).toMatchObject({
      reason: 'pdf_failed',
      action: 'retry_issue',
      issueId,
      issueStatus: 'ignored',
    });
    await setIssueStatus(issueId, 'retried', reviewer);
    await run(x, pdfJob, request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await run(x, email, stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(x)).toBeNull();
  }, 60_000);

  it('SS-PLAT-571 (L-f) every reason has one action: no contact (add one), the PDF needs review (review it), recipients not approved (confirm them); a delivered or never-failed email is not listed', async () => {
    const fresh = await freshScenario();
    expect(await undelivered(fresh.x)).toBeNull();
    await contactRoles(fresh.x, false);
    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox: recordingOutbox() });
    const first = await event(fresh.x, INVOICE_PDF_STORED);
    const { issueId } = await failAsWorker(fresh.x, email, first);
    expect(await undelivered(fresh.x)).toMatchObject({
      reason: 'no_contact',
      action: 'add_contact',
      issueId,
    });
    // Held by the event's state, though no review was made (L-g's rule).
    expect(await heldNow(fresh.x)).toBe(true);
    await contactRoles(fresh.x, true);
    expect(await undelivered(fresh.x)).toMatchObject({
      reason: 'no_contact',
      action: 'retry_issue',
    });
    await setIssueStatus(issueId, 'retried', fresh.reviewer);
    await run(fresh.x, email, first);
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(fresh.x)).toBeNull();

    const legacy = await legacyScenario();
    const held = await holdEmail(legacy.x, new CapturingSender());
    expect(await undelivered(legacy.x)).toMatchObject({
      reason: 'pdf_needs_review',
      action: 'review_pdf',
      issueId: held.issueId,
    });

    // The first email was still queued during the review: it waits for a confirmation.
    const other = await legacyScenario();
    const o = recordingOutbox();
    const queued = await event(other.x, INVOICE_PDF_STORED);
    const ov = await view(other.x);
    await decide(other.x, o, {
      ...reissueDecision(other.reviewer, ov.digest),
      emailPromised: ov.email.sends,
      emailRecipientsDigest: ov.email.recipientsDigest,
    });
    await failAsWorker(other.x, storedInvoiceEmailHandler({ sender, kms, outbox: o }), queued);
    expect(await undelivered(other.x)).toMatchObject({
      reason: 'recipients_not_approved',
      action: 'confirm_recipients',
    });
  }, 90_000);

  it('SS-PLAT-571 (L-g) a failure recorded before failures carried an error code counts as held by its event’s state and is listed with its retry', async () => {
    const { x } = await freshScenario();
    const e = await event(x, INVOICE_PDF_STORED);
    await inApp(x, (trx) =>
      recordDeliveryFailure(trx, {
        eventId: e,
        handler: 'email.invoice_posted',
        attempt: 1,
        failure: {
          errorName: 'EmailError',
          errorKind: null,
          errorCode: null,
          httpStatus: null,
          retryable: false,
          message: `invoice ${x.invoiceId}: the customer has no Billing To contact`,
        },
      }),
    );
    const issueId = await openIssue(x, {
      companyId: x.f.companyId,
      eventId: e,
      handler: 'email.invoice_posted',
      code: null,
      message: `invoice ${x.invoiceId}: the customer has no Billing To contact`,
    });
    expect(await heldNow(x)).toBe(true);
    expect(await undelivered(x)).toMatchObject({ action: 'retry_issue', issueId });
  }, 60_000);

  it('SS-PLAT-571 (L-h) never after delivery: once the invoice email was delivered, a changed-recipient issue without a confirmation is neither shown nor confirmable', async () => {
    const { x, reviewer } = await legacyScenario();
    const outbox = recordingOutbox();
    const first = await event(x, INVOICE_PDF_STORED);
    const v = await view(x);
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: v.email.sends,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    await failAsWorker(
      x,
      storedInvoiceEmailHandler({ sender: new CapturingSender(), kms, outbox }),
      first,
    );
    const shown = await heldChange(x);
    expect(shown).not.toBeNull();
    // Delivered by another way (no confirmation event exists to hide the failure).
    await base.f.admin.query(
      `INSERT INTO app.email_delivery (tenant_id, company_id, purpose, dedupe_key, to_addrs, subject)
       VALUES ($1, $2, 'invoice', $3, ARRAY['ap@acme.example'], 'Invoice')`,
      [x.f.tenantId, x.f.companyId, `invoice:${x.invoiceId}`],
    );
    expect(await heldChange(x)).toBeNull();
    expect(await undelivered(x)).toBeNull();
    expect(await heldNow(x)).toBe(false);
    await expect(
      confirm(x, recordingOutbox(), reviewer, shown?.recipientsDigest ?? ''),
    ).rejects.toMatchObject({ reason: 'NOT_HELD' });
  }, 60_000);
});

/** A posted invoice whose first PDF (the posting's request, no purpose) is not stored yet. */
async function unprintedScenario() {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005114${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return { x, reviewer: await x.f.addUser('approver') };
}

/** A payment-link job that fails every time (Stripe could not be reached). */
const deadLinkJob = (outbox: InvoiceEventOutbox): OutboxHandler => {
  const real = stripePaymentLinkPrepareHandler({ client: null, outbox });
  return {
    name: real.name,
    topics: real.topics,
    handle: async () => {
      throw new Error('payment provider unreachable');
    },
  };
};

describe('SS-PLAT-571 security review 4: one rule over the invoice email’s own chain — any step that failed and was not handled since holds the email and is listed with the action that works [T-0508, DL-1850]', () => {
  it('SS-PLAT-571 (L-m) the posting’s first PDF request failed: the invoice was never sent, so it is held (no reminder) and listed — retrying by itself, then its Sync issue to retry; the retry sends it once', async () => {
    const { x, reviewer } = await unprintedScenario();
    const first = await event(x, INVOICE_PDF_REQUESTED);
    // Never rendered and never failed (no renderer configured): not held, as before.
    expect(await heldNow(x)).toBe(false);
    expect(await undelivered(x)).toBeNull();
    const outbox = recordingOutbox();
    const render = flakyRenderer();
    render.failures = 2;
    const pdfJob = invoicePdfHandler({ renderer: render, outbox, kms });
    const error = await run(x, pdfJob, first).then(
      () => null,
      (e: unknown) => e,
    );
    await inApp(x, (trx) =>
      recordDeliveryFailure(trx, {
        eventId: first,
        handler: pdfJob.name,
        attempt: 1,
        failure: describeFailure(error),
      }),
    );
    expect(await heldNow(x)).toBe(true);
    expect(await undelivered(x)).toMatchObject({ reason: 'waiting_for_pdf', action: 'none' });
    const { issueId } = await failAsWorker(x, pdfJob, first);
    expect(await heldNow(x)).toBe(true);
    expect(await undelivered(x)).toMatchObject({
      reason: 'pdf_failed',
      action: 'retry_issue',
      issueId,
    });
    await setIssueStatus(issueId, 'retried', reviewer);
    await run(x, pdfJob, first);
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    const sender = new CapturingSender();
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(x)).toBeNull();
    expect(await heldNow(x)).toBe(false);
  }, 60_000);

  it('SS-PLAT-571 (L-m) a PDF request only to open the PDF (reissue_only) that fails does not hold the email', async () => {
    const { x } = await unprintedScenario();
    const render = flakyRenderer();
    render.failures = 1;
    const pdfJob = invoicePdfHandler({ renderer: render, outbox: recordingOutbox(), kms });
    await failAsWorker(
      x,
      pdfJob,
      await event(x, INVOICE_PDF_REQUESTED, { purpose: 'reissue_only' }),
    );
    expect(await heldNow(x)).toBe(false);
    expect(await undelivered(x)).toBeNull();
  }, 60_000);

  it('SS-PLAT-571 (L-l) the payment-link job died: never "trying again by itself" — held and listed with its Sync issue to retry, which sends the email once', async () => {
    const { x, reviewer } = await freshScenario();
    await base.f.admin.query(
      `UPDATE app.ar_settings SET accepted_payment_methods = ARRAY['bank_transfer', 'stripe']
        WHERE company_id = $1`,
      [x.f.companyId],
    );
    const sender = new CapturingSender();
    const outbox = recordingOutbox();
    const email = storedInvoiceEmailHandler({
      sender,
      kms,
      outbox,
      paymentLinkStore: { lookup: async () => ({ kind: 'missing' as const }) },
    });
    await run(x, email, await event(x, INVOICE_PDF_STORED));
    const link = outbox.events.find((e) => e.topic === INVOICE_PAYMENT_LINK_REQUESTED);
    expect(link).toBeDefined();
    outbox.events.length = 0;
    const { issueId } = await failAsWorker(x, deadLinkJob(outbox), link?.id ?? '');
    expect(await heldNow(x)).toBe(true);
    expect(await undelivered(x)).toMatchObject({
      reason: 'payment_link_failed',
      action: 'retry_issue',
      issueId,
    });
    await setIssueStatus(issueId, 'ignored', reviewer);
    expect(await undelivered(x)).toMatchObject({ action: 'retry_issue', issueStatus: 'ignored' });
    await setIssueStatus(issueId, 'retried', reviewer);
    await run(x, stripePaymentLinkPrepareHandler({ client: null, outbox }), link?.id ?? '');
    const after = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await run(x, email, after?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(x)).toBeNull();
    expect(await heldNow(x)).toBe(false);
  }, 60_000);

  it('SS-PLAT-571 (L-j) the details changed after the review and the new PDF failed REVIEW_OUTDATED: the page lists "review the PDF", not a retry that fails the same way; a new review sends it once', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const held = await holdEmail(x, sender);
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: v.email.sends,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [x.partyId],
    );
    const pdfJob = invoicePdfHandler({ renderer, outbox, kms });
    const pdf = await failAsWorker(x, pdfJob, request?.id ?? '');
    expect(describeFailure(pdf.error).errorCode).toBe('REVIEW_OUTDATED');
    expect(await undelivered(x)).toMatchObject({
      reason: 'pdf_needs_review',
      action: 'review_pdf',
      issueId: pdf.issueId,
    });
    expect(await heldNow(x)).toBe(true);
    const again = await view(x);
    const second = await x.f.addUser('approver');
    await decide(x, outbox, {
      ...reissueDecision(second, again.digest),
      emailPromised: again.email.sends,
      emailRecipientsDigest: again.email.recipientsDigest,
    });
    const request2 = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    await run(x, pdfJob, request2?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(x)).toBeNull();
    expect(held.issueId).not.toBe(pdf.issueId);
  }, 90_000);

  it('SS-PLAT-571 (L-j) the same after a confirmation: the email waits for the new PDF (NEW_PDF_PENDING) and the PDF failed REVIEW_OUTDATED — "review the PDF"', async () => {
    const s = await confirmedBeforeNewPdf();
    await base.f.admin.query(
      `UPDATE app.party SET legal_name = 'Other Buyer Pty Ltd' WHERE id = $1`,
      [s.x.partyId],
    );
    const pdf = await failAsWorker(
      s.x,
      invoicePdfHandler({ renderer, outbox: s.outbox, kms }),
      s.request?.id ?? '',
    );
    const mail = await failAsWorker(s.x, s.email, s.confirmed?.id ?? '');
    expect(describeFailure(mail.error).errorCode).toBe('NEW_PDF_PENDING');
    expect(await undelivered(s.x)).toMatchObject({
      reason: 'pdf_needs_review',
      action: 'review_pdf',
      issueId: pdf.issueId,
    });
  }, 90_000);

  it('SS-PLAT-571 (L-k) after a review of the held email the page describes the approved email, not the replaced issue: waiting for the PDF, then retrying, never the old issue', async () => {
    const { x, reviewer } = await legacyScenario();
    const sender = new CapturingSender();
    const held = await holdEmail(x, sender);
    const outbox = recordingOutbox();
    const v = await view(x);
    await decide(x, outbox, {
      ...reissueDecision(reviewer, v.digest),
      emailPromised: v.email.sends,
      emailRecipientsDigest: v.email.recipientsDigest,
    });
    expect((await issueOf(held.issueId))?.status).toBe('ignored');
    const request = outbox.events.find((e) => e.topic === INVOICE_PDF_REQUESTED);
    outbox.events.length = 0;
    expect(await undelivered(x)).toEqual({
      reason: 'waiting_for_pdf',
      action: 'none',
      issueId: null,
      issueStatus: null,
    });
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request?.id ?? '');
    const stored = outbox.events.find((e) => e.topic === INVOICE_PDF_STORED);
    expect(await undelivered(x)).toEqual({
      reason: 'retrying',
      action: 'none',
      issueId: null,
      issueStatus: null,
    });
    expect(await heldNow(x)).toBe(true);
    await run(x, storedInvoiceEmailHandler({ sender, kms, outbox }), stored?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    expect(await undelivered(x)).toBeNull();
  }, 90_000);

  it('SS-PLAT-571 (I-1) the handled mark ends the hold: a failed invoice email event later handled without a delivery is not held', async () => {
    const { x } = await freshScenario();
    const e = await event(x, INVOICE_PDF_STORED);
    await inApp(x, (trx) =>
      recordDeliveryFailure(trx, {
        eventId: e,
        handler: 'email.invoice_posted',
        attempt: 1,
        failure: {
          errorName: 'Error',
          errorKind: null,
          errorCode: null,
          httpStatus: null,
          retryable: true,
          message: 'mail server unreachable',
        },
      }),
    );
    expect(await heldNow(x)).toBe(true);
    await base.f.admin.query(
      `INSERT INTO app.outbox_inbox (tenant_id, event_id, handler) VALUES ($1, $2, 'email.invoice_posted')`,
      [x.f.tenantId, e],
    );
    expect(await heldNow(x)).toBe(false);
    expect(await undelivered(x)).toBeNull();
  }, 60_000);
});

/**
 * T-0508 security review 2 (DL-1843), stated over the invoice page's list in security review 3
 * (DL-1850): one invariant for any order of review, contact change, retry, ignore, new PDF, payment
 * link, confirmation, and mail server and renderer failures. An invoice email that was never
 * delivered is on the invoice page (`undeliveredInvoiceEmail`) with its reason and the one action that
 * sends it, and the invoice is held exactly then; after a review it is never sent to recipients nobody
 * approved, and it is never sent twice. The worker is played by hand: every queued event is
 * delivered when the step says so; a retryable failure is tried again up to three times (other
 * events may run in between) and then becomes a Sync issue, as a permanent one does at once; a
 * retried issue queues its event again.
 */
describe('SS-PLAT-571 property: a held invoice email is never lost, never sent unapproved after a review, never sent twice [T-0508 security review 2, DL-1843]', () => {
  type Step =
    | { k: 'deliver'; i: number }
    | { k: 'review' }
    | { k: 'contact'; email: string }
    | { k: 'roles'; on: boolean }
    | { k: 'retry'; i: number }
    | { k: 'ignore'; i: number }
    | { k: 'newPdf' }
    | { k: 'confirm' }
    | { k: 'mailFail' }
    | { k: 'renderFail' }
    | { k: 'linkFail' }
    | { k: 'rename' };
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ k: fc.constant('deliver' as const), i: fc.nat(5) }),
    fc.record({ k: fc.constant('deliver' as const), i: fc.nat(5) }),
    fc.constant({ k: 'review' as const }),
    fc.record({
      k: fc.constant('contact' as const),
      email: fc.constantFrom(
        'ap@acme.example',
        'new.accounts@acme.example',
        'mallory@other.example',
      ),
    }),
    fc.record({ k: fc.constant('roles' as const), on: fc.boolean() }),
    fc.record({ k: fc.constant('retry' as const), i: fc.nat(5) }),
    fc.record({ k: fc.constant('ignore' as const), i: fc.nat(5) }),
    fc.constant({ k: 'newPdf' as const }),
    fc.constant({ k: 'confirm' as const }),
    // The mail server or the renderer fails for every attempt of the next delivery that needs it.
    fc.constant({ k: 'mailFail' as const }),
    fc.constant({ k: 'renderFail' as const }),
    fc.constant({ k: 'linkFail' as const }),
    // The customer's legal name changes (and back): a review's snapshot no longer matches (L-j).
    fc.constant({ k: 'rename' as const }),
  );
  /** Attempts the harness's outbox makes for a retryable failure before it becomes a Sync issue. */
  const ATTEMPTS = 3;
  const noLink = { lookup: async () => ({ kind: 'missing' as const }) };

  it('SS-PLAT-571 property over random orders of the steps (fast-check)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async (steps, stripe) => {
          const { x, reviewer, aud, aud2 } = await legacyScenario();
          let designated = aud;
          if (stripe) {
            await base.f.admin.query(
              `UPDATE app.ar_settings
                  SET accepted_payment_methods = ARRAY['bank_transfer', 'stripe']
                WHERE company_id = $1`,
              [x.f.companyId],
            );
          }
          const sender = new FlakySender();
          const render = flakyRenderer();
          const outbox = recordingOutbox();
          const realLink = stripePaymentLinkPrepareHandler({ client: null, outbox });
          const link = {
            failures: 0,
            name: realLink.name,
            topics: realLink.topics,
            handle: async (trx: Transaction<Database>, e: OutboxEvent) => {
              if (link.failures > 0) {
                link.failures -= 1;
                throw new Error('payment provider unreachable');
              }
              return realLink.handle(trx, e);
            },
          };
          let renamed = false;
          const tries = new Map<string, number>();
          const pending: string[] = [await event(x, INVOICE_PDF_STORED)];
          const topics = new Map<string, string>([[pending[0] ?? '', INVOICE_PDF_STORED]]);
          const issues: { eventId: string; issueId: string; status: string }[] = [];
          const approved = new Set<string>();
          let reviewed = false;
          const handlerFor = (topic: string): OutboxHandler | null =>
            topic === INVOICE_PDF_STORED
              ? storedInvoiceEmailHandler({ sender, kms, outbox, paymentLinkStore: noLink })
              : topic === INVOICE_PDF_REQUESTED
                ? invoicePdfHandler({ renderer: render, outbox, kms })
                : topic === INVOICE_PAYMENT_LINK_REQUESTED
                  ? link
                  : null;
          /** Events a committed step published join the queue. */
          const take = (from: number) => {
            for (const e of outbox.events.slice(from)) {
              topics.set(e.id, e.topic);
              pending.push(e.id);
            }
          };
          const deliverOne = async (eventId: string) => {
            const handler = handlerFor(topics.get(eventId) ?? '');
            if (!handler) return;
            const before = outbox.events.length;
            const sentBefore = sender.sent.length;
            const error = await run(x, handler, eventId).then(
              () => null,
              (e: unknown) => e,
            );
            if (error === null) {
              take(before);
            } else {
              // Rolled back: what it published never existed.
              outbox.events.length = before;
              const failure = describeFailure(error);
              const attempt = (tries.get(eventId) ?? 0) + 1;
              tries.set(eventId, attempt);
              await inApp(x, (trx) =>
                recordDeliveryFailure(trx, {
                  eventId,
                  handler: handler.name,
                  attempt,
                  failure,
                }),
              );
              const known = issues.find((i) => i.eventId === eventId && i.status !== 'resolved');
              if (failure.retryable && attempt < ATTEMPTS) {
                // The outbox tries again later; other events may run first.
                pending.push(eventId);
              } else if (known) {
                await base.f.admin.query(
                  `UPDATE app.sync_issue
                      SET status = 'open', attempts = attempts + 1,
                          dead_letter_job_id = gen_random_uuid(), error_name = $2, error_code = $3,
                          retryable = $4, error_message = $5, last_failed_at = clock_timestamp()
                    WHERE id = $1`,
                  [
                    known.issueId,
                    failure.errorName,
                    failure.errorCode,
                    failure.retryable,
                    failure.message,
                  ],
                );
                known.status = 'open';
              } else {
                const { rows } = await base.f.admin.query<{ id: string }>(
                  `INSERT INTO app.sync_issue
                     (tenant_id, company_id, event_id, handler, connector, status, attempts,
                      error_name, error_code, retryable, error_message, dead_letter_job_id,
                      first_failed_at, last_failed_at)
                   VALUES ($1, $2, $3, $4, $5, 'open', 1, $6, $7, $8, $9, gen_random_uuid(),
                           clock_timestamp(), clock_timestamp())
                   RETURNING id`,
                  [
                    x.f.tenantId,
                    x.f.companyId,
                    eventId,
                    handler.name,
                    handler.name.split('.')[0],
                    failure.errorName,
                    failure.errorCode,
                    failure.retryable,
                    failure.message,
                  ],
                );
                issues.push({ eventId, issueId: rows[0]?.id ?? '', status: 'open' });
              }
            }
            // Never twice; after a review, only to recipients a person approved.
            expect(sender.sent.length).toBeLessThanOrEqual(1);
            if (sender.sent.length > sentBefore && reviewed) {
              const m = sender.sent[sender.sent.length - 1];
              const digest = invoiceRecipientsDigest({ to: m?.to ?? [], cc: m?.cc ?? [] });
              expect(approved.has(digest), `sent to ${JSON.stringify(m?.to)}`).toBe(true);
            }
          };
          /** A person's reissue decision on the PDF page as shown now; false when refused. */
          const review = async (who: string): Promise<boolean> => {
            const v = await view(x).catch(() => null);
            if (!v || v.pending) return false;
            const before = outbox.events.length;
            const ok = await decide(x, outbox, {
              ...reissueDecision(who, v.digest),
              emailPromised: v.email.sends,
              emailRecipientsDigest: v.email.recipientsDigest,
            }).then(
              () => true,
              () => false,
            );
            if (!ok) {
              outbox.events.length = before;
              return false;
            }
            reviewed = true;
            if (v.email.sends && v.email.recipientsDigest) approved.add(v.email.recipientsDigest);
            // The review resolves the issues it names (ignored with a note).
            for (const i of issues) {
              const row = await issueOf(i.issueId);
              if (row) i.status = row.status;
            }
            take(before);
            return true;
          };
          /** A person confirms whom the held email goes to, as the PDF page shows; false if not. */
          const confirmShown = async (): Promise<boolean> => {
            const shown = await heldChange(x);
            if (!shown?.recipientsDigest) return false;
            const before = outbox.events.length;
            const ok = await confirm(x, outbox, reviewer, shown.recipientsDigest).then(
              () => true,
              () => false,
            );
            if (!ok) {
              outbox.events.length = before;
              return false;
            }
            approved.add(shown.recipientsDigest);
            take(before);
            return true;
          };
          const retryIssue = async (issueId: string) => {
            const it = issues.find((i) => i.issueId === issueId);
            if (!it) return false;
            await setIssueStatus(it.issueId, 'retried', reviewer);
            it.status = 'retried';
            tries.delete(it.eventId);
            pending.push(it.eventId);
            return true;
          };
          const drain = async () => {
            for (let n = 0; pending.length > 0 && n < 80; n += 1) {
              await deliverOne(pending.shift() ?? '');
            }
            expect(pending).toEqual([]);
          };
          const actionable = () =>
            issues.filter((i) => i.status === 'open' || i.status === 'ignored');
          for (const st of steps) {
            if (st.k === 'deliver') {
              if (pending.length === 0) continue;
              const [id] = pending.splice(st.i % pending.length, 1);
              await deliverOne(id ?? '');
            } else if (st.k === 'review') {
              await review(reviewer);
            } else if (st.k === 'contact') {
              await changeBillingTo(x, st.email);
            } else if (st.k === 'roles') {
              await contactRoles(x, st.on);
            } else if (st.k === 'retry' || st.k === 'ignore') {
              const list = actionable().filter((i) => st.k === 'retry' || i.status === 'open');
              const it = list[st.i % Math.max(list.length, 1)];
              if (!it) continue;
              if (st.k === 'retry') {
                await retryIssue(it.issueId);
              } else {
                await setIssueStatus(it.issueId, 'ignored', reviewer);
                it.status = 'ignored';
              }
            } else if (st.k === 'mailFail') {
              sender.failures = ATTEMPTS;
            } else if (st.k === 'renderFail') {
              render.failures = ATTEMPTS;
            } else if (st.k === 'newPdf') {
              // The other remittance account each time: the stored PDF becomes outdated.
              designated = designated === aud ? aud2 : aud;
              await designateRemittanceAccount(x, designated);
            } else if (st.k === 'linkFail') {
              link.failures = ATTEMPTS;
            } else if (st.k === 'rename') {
              renamed = !renamed;
              await base.f.admin.query(`UPDATE app.party SET legal_name = $2 WHERE id = $1`, [
                x.partyId,
                renamed ? 'Other Buyer Pty Ltd' : 'Acme Pty Ltd',
              ]);
            } else {
              await confirmShown();
            }
          }
          // The worker drains its queue (bounded: each event is delivered at most a few times).
          await drain();
          // Never lost: an invoice email that was not delivered is on the invoice page, with its
          // reason and the one action that sends it; and only then is the invoice held.
          const listed = await undelivered(x);
          const why = async () =>
            `reviewed=${String(reviewed)} listed=${JSON.stringify(listed)} issues=${JSON.stringify(
              await Promise.all(issues.map((i) => issueOf(i.issueId))),
            )}`;
          if (sender.sent.length === 0) {
            expect(listed, await why()).not.toBeNull();
            expect(listed?.action, await why()).not.toBe('none');
          } else {
            expect(listed, await why()).toBeNull();
          }
          expect(await heldNow(x), await why()).toBe(listed !== null);
          // The listed action works (security re-review 4): with the mail server, the renderer
          // and the payment provider back, a person follows what the page lists until nothing is
          // listed; then the email went out exactly once and the invoice is no longer held.
          sender.failures = 0;
          render.failures = 0;
          link.failures = 0;
          const followed: string[] = [];
          for (let n = 0; n < 8; n += 1) {
            const now = await undelivered(x);
            if (!now) break;
            followed.push(`${now.reason}:${now.action}`);
            const trail = async () => `followed=${JSON.stringify(followed)} ${await why()}`;
            if (now.action === 'retry_issue') {
              expect(await retryIssue(now.issueId ?? ''), await trail()).toBe(true);
            } else if (now.action === 'confirm_recipients') {
              expect(await confirmShown(), await trail()).toBe(true);
            } else if (now.action === 'add_contact') {
              await changeBillingTo(x, 'ap@acme.example');
              await contactRoles(x, true);
            } else if (now.action === 'review_pdf') {
              expect(await review(await x.f.addUser('approver')), await trail()).toBe(true);
            } else {
              // "Still trying by itself" is only true while something is queued.
              expect(pending.length, await trail()).toBeGreaterThan(0);
            }
            await drain();
          }
          const end = async () => `followed=${JSON.stringify(followed)} ${await why()}`;
          expect(await undelivered(x), await end()).toBeNull();
          expect(sender.sent, await end()).toHaveLength(1);
          expect(await heldNow(x), await end()).toBe(false);
        },
      ),
      {
        numRuns: 100,
        endOnFailure: true,
        // A random seed each run; LF_FC_SEED replays one (for evidence and failing seeds only).
        ...(process.env['LF_FC_SEED'] ? { seed: Number(process.env['LF_FC_SEED']) } : {}),
      },
    );
  }, 600_000);
});
