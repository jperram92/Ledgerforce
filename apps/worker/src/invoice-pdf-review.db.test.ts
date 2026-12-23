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
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  CUSTOMER_INVOICE,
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
import { storedInvoiceEmailHandler, type EmailMessage, type EmailSender } from '@ledgerforce/email';
import {
  deliver,
  describeFailure,
  enqueue,
  HandlerRegistry,
  recordDeliveryFailure,
  type OutboxHandler,
} from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import type { Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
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
  async send(m: EmailMessage): Promise<string> {
    this.sent.push(m);
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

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

const view = (x: PostedInvoiceFixture) =>
  inApp(x, (trx) => invoiceReviewView(trx, { companyId: x.f.companyId, invoiceId: x.invoiceId }));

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

  it('SS-PLAT-511 a mismatch prints and sends nothing, keeps the PDF blocked and closes the Sync issues with a note', async () => {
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
    for (const id of [issueId, pdfIssue]) {
      expect(await issueOf(id)).toEqual({
        status: 'ignored',
        note: `Resolved by PDF review ${r.review.id} (mismatch)`,
        status_changed_by: reviewer,
      });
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
