/**
 * AR invoice read routes (T-0131, SS-UC01-10, DL-0406):
 *   GET /ar/invoices?company_id=&status=   — list (newest issue date first)
 *   GET /ar/invoices/:id?company_id=       — one invoice with its lines
 *   GET /ar/invoices/:id/journal?company_id= — "Show me the journal": the posting engine's preview of
 *     exactly what approving the draft would post; writes nothing (no number, no hold, no entry).
 * All require ar.read. Money is a decimal string. An invoice outside the caller's tenant or
 * company is 404 (RLS hides it; the module reports it as not in the company).
 *   POST /ar/invoices/:id/approve?company_id= — approve and post one draft (T-0132, ADR-0073):
 *     ar.invoice.approve; SoD SOD_INVOICE_SELF_APPROVAL with the creator read from the invoice;
 *     Idempotency-Key required; the posted invoice is the replay record (same approver → 200
 *     `replayed: true`, anyone else → 409 already_posted); audited; GP-001 via approveInvoice.
 *   GET /ar/invoices/:id/pdf?company_id=  — the stored PDF of a posted invoice (T-0391, ADR-0143,
 *     DL-1578): app.document_rendition read in the session's tenant (RLS; the tenant never comes
 *     from the URL), ar.read; an attachment with an RFC 6266/8187 file name, application/pdf,
 *     nosniff, no-store and a sandbox CSP. Another tenant's or company's invoice, a draft and an
 *     invoice not rendered yet are the same 404. Salesforce's LF_PDF_Link__c points here.
 *     A cross-site (or same-site) request that is not a user-activated top-level navigation gets
 *     that same 404 before any lookup (T-0442, review L-2, ADR-0143 amendment 1, DL-1587).
 *     It serves the current version only while the remittance account it prints is still in force
 *     (or it prints none); otherwise, and for a PDF stored before that was recorded, 409
 *     `pdf_outdated` with no PDF, and a reissue is requested in the request's transaction, which
 *     commits as the handler returns normally (T-0470, RQ-0256 F6, ADR-0143 amendment 3, DL-1686).
 *     The request is reissue-only (`purpose: 'reissue_only'`): it never leads to an email, and at
 *     most one is pending per invoice (T-0470 security review M-2, L-1, DL-1695, DL-1696). The body
 *     says whether the corrected PDF is being prepared, has stalled (waiting 10 minutes or more, or
 *     failed: no renderer, or rendering keeps failing) or, for a PDF stored before 0118 that the
 *     records cannot prove printed no account, needs a person (`pdf_needs_review`). A browser
 *     navigation (the Salesforce link) gets the same as a small HTML page with a retry link.
 *   GET /ar/invoices/:id/pdf/versions?company_id= — every stored PDF version (T-0487, ADR-0143
 *     amendment 4, DL-1711): ar.read; version, date, size, reason, state and what bank details it
 *     printed as a status, never an account id or number.
 *   GET /ar/invoices/:id/pdf/versions/:version?company_id= — an earlier version, or the legacy PDF
 *     that needs review: ar.invoice.pdf_history.read; marked in the file name and
 *     X-LedgerForce-Version-Status; the version in force is served by /pdf only (404 here).
 *   GET|POST /ar/invoices/:id/pdf/review?company_id= — a person's review of a legacy PDF (DL-1712):
 *     ar.invoice.pdf_review (step-up through STEP_UP_PERMISSIONS); the POST needs an
 *     Idempotency-Key, is audited and replays with the same key. T-0508 (DL-1801): the view adds
 *     `email.recipients_digest` and `pending_issue_id`; a reissue that sends the held email carries
 *     `email_recipients_digest` (400 when malformed; 409 review_recipient_changed when missing or
 *     when the recipients changed since the page was shown).
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  StreamableFile,
  UnprocessableEntityException,
  UseFilters,
} from '@nestjs/common';
import {
  approveInvoice,
  getInvoice,
  InvoiceError,
  listInvoices,
  previewInvoiceJournal,
  type DocumentOutbox,
} from '@ledgerforce/ar';
import {
  checkInvoiceRendition,
  confirmHeldEmailRecipients,
  findInvoiceRenditionVersion,
  heldRecipientChange,
  invoiceEmailWaitsForRecipients,
  invoiceReissueState,
  invoiceReviewView,
  listInvoiceRenditionVersions,
  recordRenditionReview,
  RenditionReviewRefused,
  requestInvoiceReissue,
  undeliveredInvoiceEmail,
  type InvoiceReviewView,
  type RenditionReview,
} from '@ledgerforce/documents';
import { PostingError, type PostingOutbox } from '@ledgerforce/ledger';
import type { Request, Response } from 'express';
import { principalOf, tokenPrincipalOf } from '../auth/session-tenant-resolver.ts';
import { Authz } from '../authz/authz.ts';
import { InvoicePdfSignInFilter } from '../auth/sign-in-redirect.filter.ts';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { contentDispositionAttachment } from '../security/content-disposition.ts';
import {
  PDF_REISSUE_STALLED_AFTER_SECONDS,
  PDF_UNAVAILABLE_PAGE_CSP,
  pdfUnavailableBody,
  pdfUnavailablePage,
  type PdfUnavailableBody,
  type PdfUnavailableKind,
} from './pdf-unavailable.ts';
import { isSameOriginOrUserNavigation } from '../security/fetch-metadata.ts';
import { InvalidSodSubject, SoD, type SubjectFrom } from '../sod/sod.decorator.ts';
import { sodOutlook } from '../sod/sod.service.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';
import { DOCUMENT_OUTBOX, POSTING_OUTBOX } from '../tokens.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['draft', 'posted', 'void']);
/** The inbox PDFs' policy (RQ-0148): no script, no framing, an opaque origin if ever rendered. */
const PDF_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

const uuid = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !UUID.test(v)) {
    throw new BadRequestException({ error: 'invalid_request', message: `${field} must be a uuid` });
  }
  return v.toLowerCase();
};
const refusal = (e: unknown): never => {
  if (e instanceof InvoiceError && e.code === 'INVALID_INVOICE') {
    throw new NotFoundException({ error: 'not_found', message: 'invoice not found' });
  }
  if (e instanceof InvoiceError || e instanceof PostingError) {
    throw new UnprocessableEntityException({ error: e.code, message: e.message });
  }
  throw e;
};

const actorOf = (req: Request) => principalOf(req)?.userId ?? tokenPrincipalOf(req)?.userId;

/**
 * The SoD subject of `invoice.approve` (ADR-0073): the invoice id and its creator, read from
 * app.sales_invoice in the request transaction (under RLS). An invoice the caller cannot see
 * reports no creator; the handler then answers 404.
 */
const invoiceWithCreator: SubjectFrom = async (req, trx) => {
  const id = req.params['id'];
  const companyId = req.query['company_id'];
  if (typeof id !== 'string' || !UUID.test(id)) throw new InvalidSodSubject();
  if (typeof companyId !== 'string' || !UUID.test(companyId)) throw new InvalidSodSubject();
  const inv = await getInvoice(trx, { companyId, invoiceId: id.toLowerCase() }).catch(() => null);
  return { id: id.toLowerCase(), createdBy: inv?.createdBy ?? null };
};

interface Approved {
  id: string;
  status: string;
  invoiceNo: string | null;
  entryId: string | null;
  net: string | null;
  tax: string | null;
  gross: string | null;
}
const approvedView = (a: Approved, replayed: boolean) => ({
  id: a.id,
  status: a.status,
  invoice_no: a.invoiceNo,
  entry_id: a.entryId,
  net_total: a.net,
  tax_total: a.tax,
  gross_total: a.gross,
  replayed,
});

/** The file name of a version downloaded from the versions route: it says it must not be sent. */
const markedName = (invoiceFile: string, version: number, state: string): string => {
  const stem = invoiceFile.replace(/\.pdf$/i, '');
  const mark = state === 'needs_review' ? 'NEEDS-REVIEW' : 'REPLACED';
  return `${stem}-version-${String(version)}-${mark}-do-not-send.pdf`;
};

const reviewView = (r: RenditionReview) => ({
  id: r.id,
  outcome: r.outcome,
  seller_matches: r.sellerMatches,
  buyer_matches: r.buyerMatches,
  lines_match: r.linesMatch,
  reason: r.reason,
  reviewed_by: r.reviewedBy,
  reviewer_name: r.reviewerName,
  reviewed_at: r.reviewedAt,
  sync_issues_closed: r.syncIssueIds.length,
});

const reviewPageView = (v: InvoiceReviewView) => ({
  version: v.version,
  file_name: v.fileName,
  stored_at: v.storedAt,
  digest: v.digest,
  document: {
    seller: { legal_name: v.document.supplier.legalName, abn: v.document.supplier.abn },
    buyer: { name: v.document.customer.name, abn: v.document.customer.abn },
    invoice_no: v.document.invoiceNo,
    issue_date: v.document.issueDate,
    due_date: v.document.dueDate,
    currency: v.document.currency,
    pricing: v.document.pricing,
    lines: v.document.lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unit_price: l.unitPrice,
      tax_code: l.taxCode,
      net: l.net,
      tax: l.tax,
      gross: l.gross,
    })),
    net: v.document.net,
    tax: v.document.tax,
    gross: v.document.gross,
  },
  remittance: v.remittance
    ? { account_name: v.remittance.name, bsb: v.remittance.bsb, last3: v.remittance.last3 }
    : null,
  email_held: v.emailHeld,
  // Security review 1 (DL-1736..DL-1738): what a reissue does about the email, what is owed, and
  // whether this person may decide now. Recipients in full since T-0508 security review 1 L-2
  // (DL-1835): only people with ar.invoice.pdf_review and a fresh step-up see this.
  // T-0508 R-3 (DL-1801): `recipients_digest` binds a decision to send to the recipients shown.
  email: {
    sends: v.email.sends,
    reason: v.email.reason,
    to: v.email.to,
    cc: v.email.cc,
    recipients_digest: v.email.recipientsDigest,
  },
  amounts: { total: v.amounts.total, owed: v.amounts.owed },
  pending: v.pending,
  // T-0508 R-1 (DL-1801): the open Sync issue a person retries for a pending decision to run.
  pending_issue_id: v.pendingIssueId,
  mismatch_by_you: v.mismatchByViewer,
  reissue_allowed: v.reissueAllowed,
  latest_review: v.latestReview ? reviewView(v.latestReview) : null,
  // Re-review 1 L-9 (DL-1761): every review of this PDF, newest first.
  reviews: v.reviews.map(reviewView),
});

const REVIEW_REFUSALS: Record<string, { status: 404 | 409 | 422; error: string }> = {
  NOT_FOUND: { status: 404, error: 'not_found' },
  NOT_NEEDED: { status: 409, error: 'review_not_needed' },
  DETAILS_CHANGED: { status: 409, error: 'review_details_changed' },
  NOT_CONFIRMED: { status: 422, error: 'review_not_confirmed' },
  INVALID_REASON: { status: 422, error: 'review_invalid_reason' },
  KEY_REUSED: { status: 422, error: 'idempotency_key_reused' },
  NEEDS_ANOTHER_PERSON: { status: 409, error: 'review_needs_another_person' },
  PENDING: { status: 409, error: 'review_pending' },
  EMAIL_CHANGED: { status: 409, error: 'review_email_changed' },
  RECIPIENT_CHANGED: { status: 409, error: 'review_recipient_changed' },
  NOT_HELD: { status: 409, error: 'recipients_not_held' },
  NO_RECIPIENT: { status: 409, error: 'recipients_none' },
};
const reviewRefusal = (e: unknown): never => {
  if (e instanceof RenditionReviewRefused) {
    const r = REVIEW_REFUSALS[e.reason] ?? { status: 422, error: 'review_refused' };
    const body = { error: r.error, message: e.message };
    if (r.status === 404) throw new NotFoundException(body);
    if (r.status === 409) throw new ConflictException(body);
    throw new UnprocessableEntityException(body);
  }
  throw e;
};

interface ReviewBody {
  outcome: 'reissue' | 'mismatch';
  digest: string;
  reason: string;
  sellerMatches: boolean;
  buyerMatches: boolean;
  linesMatch: boolean;
  emailPromised: boolean;
  emailRecipientsDigest: string | null;
}
/** A digest field: 64 lower-case hex characters. */
const DIGEST_RE = /^[0-9a-f]{64}$/;

const reviewBody = (b: unknown): ReviewBody => {
  const o = (typeof b === 'object' && b !== null ? b : {}) as Record<string, unknown>;
  const bad = (field: string) =>
    new BadRequestException({
      error: 'invalid_request',
      message: `${field} is missing or invalid`,
    });
  if (o.outcome !== 'reissue' && o.outcome !== 'mismatch') throw bad('outcome');
  if (typeof o.digest !== 'string' || !/^[0-9a-f]{64}$/.test(o.digest)) throw bad('digest');
  if (typeof o.reason !== 'string' || o.reason.length > 2000) throw bad('reason');
  // email_sends (re-review 1 L-6, DL-1761): what the page said about the held email.
  for (const f of ['seller_matches', 'buyer_matches', 'lines_match', 'email_sends']) {
    if (typeof o[f] !== 'boolean') throw bad(f);
  }
  // T-0508 R-3 (DL-1801): the recipients digest the page showed; required to send a held email.
  const recipients = o.email_recipients_digest;
  if (
    recipients !== undefined &&
    recipients !== null &&
    (typeof recipients !== 'string' || !DIGEST_RE.test(recipients))
  )
    throw bad('email_recipients_digest');
  // Missing while the held email would be sent: the module refuses it (RECIPIENT_CHANGED), after
  // the EMAIL_CHANGED check, so a page that promised wrongly hears that first.
  return {
    outcome: o.outcome,
    digest: o.digest,
    reason: o.reason,
    sellerMatches: o.seller_matches === true,
    buyerMatches: o.buyer_matches === true,
    linesMatch: o.lines_match === true,
    emailPromised: o.email_sends === true,
    emailRecipientsDigest: typeof recipients === 'string' ? recipients : null,
  };
};

@Controller('ar/invoices')
export class ArInvoicesController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
    @Inject(DOCUMENT_OUTBOX) private readonly documents: DocumentOutbox | null,
    @Inject(POSTING_OUTBOX) private readonly posting: PostingOutbox | null,
  ) {}

  @Get()
  @RequirePermission('ar.read')
  async list(@Query('company_id') companyId: unknown, @Query('status') status: unknown) {
    const company = uuid(companyId, 'company_id');
    if (status !== undefined && (typeof status !== 'string' || !STATUSES.has(status))) {
      throw new BadRequestException({
        error: 'invalid_request',
        message: 'status must be draft, posted or void',
      });
    }
    const rows = await listInvoices(this.tx.get(), {
      companyId: company,
      ...(typeof status === 'string' ? { status: status as 'draft' | 'posted' | 'void' } : {}),
    });
    return {
      invoices: rows.map((r) => ({
        id: r.id,
        invoice_no: r.invoiceNo,
        status: r.status,
        party_id: r.partyId,
        party_name: r.partyName,
        issue_date: r.issueDate,
        due_date: r.dueDate,
        gross_total: r.grossTotal,
      })),
    };
  }

  @Get(':id')
  @RequirePermission('ar.read')
  async detail(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('company_id') companyId: unknown,
  ) {
    const company = uuid(companyId, 'company_id');
    const trx = this.tx.get();
    const inv = await getInvoice(trx, {
      companyId: company,
      invoiceId: uuid(id, 'id'),
    }).catch(refusal);
    // What the SoD rule would decide for this user if they approved now (ADR-0073); the
    // approve route still decides. Only drafts can be approved.
    const me = actorOf(req);
    const outlook =
      inv.status === 'draft' && me
        ? await sodOutlook(trx, {
            step: 'invoice.approve',
            actorId: me,
            permission: 'ar.invoice.approve',
            subject: { id: inv.id, createdBy: inv.createdBy },
          })
        : null;
    const denied = outlook?.decision.outcome === 'deny' ? outlook.decision : null;
    return {
      id: inv.id,
      invoice_no: inv.invoiceNo,
      status: inv.status,
      kind: inv.kind,
      pricing: inv.pricing,
      party_id: inv.partyId,
      party_name: inv.partyName,
      issue_date: inv.issueDate,
      due_date: inv.dueDate,
      entry_id: inv.entryId,
      net_total: inv.netTotal,
      tax_total: inv.taxTotal,
      gross_total: inv.grossTotal,
      warnings: inv.warnings,
      approval: outlook
        ? {
            allowed: denied === null,
            rule: denied?.rule ?? null,
            small_team_exception_required: denied?.smallTeamExceptionRequired ?? false,
          }
        : null,
      lines: inv.lines.map((l) => ({
        line_no: l.lineNo,
        description: l.description,
        quantity: l.quantity,
        unit_price: l.unitPrice,
        tax_code: l.taxCode,
        net: l.net,
        tax: l.tax,
        gross: l.gross,
      })),
    };
  }

  @Get(':id/journal')
  @RequirePermission('ar.read')
  async journal(@Param('id') id: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const p = await previewInvoiceJournal(this.tx.get(), {
      companyId: company,
      invoiceId: uuid(id, 'id'),
    }).catch(refusal);
    return {
      entry_date: p.entryDate,
      requested_date: p.requestedDate,
      redirected: p.redirected,
      needs_override: p.needsOverride,
      base_currency: p.baseCurrency,
      total: p.total,
      lines: p.lines.map((l) => ({
        line_no: l.lineNo,
        account_id: l.accountId,
        account_code: l.accountCode,
        account_name: l.accountName,
        account_type: l.accountType,
        debit: l.debit,
        credit: l.credit,
        party_id: l.partyId,
      })),
    };
  }

  /** The stored PDF (T-0391, ADR-0143); see the file comment. */
  @Get(':id/pdf')
  @RequirePermission('ar.read')
  // Signed out, a browser navigation goes to sign-in and back to the invoice page (T-0441).
  @UseFilters(InvoicePdfSignInFilter)
  async pdf(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Query('company_id') companyId: unknown,
  ): Promise<StreamableFile | PdfUnavailableBody> {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    const notFound = () =>
      new NotFoundException({ error: 'not_found', message: 'invoice PDF not found' });
    // A scripted cross-site popup must not tell a download from a 404 (DL-1587).
    if (!isSameOriginOrUserNavigation(req.headers)) throw notFound();
    const trx = this.tx.get();
    // Holds the remittance designation until this transaction ends (T-0470).
    const check = await checkInvoiceRendition(trx, company, invoiceId, { lock: true });
    if (check.status === 'missing') throw notFound();
    if (check.status === 'outdated') {
      // Not thrown: the request's transaction must commit the reissue request (T-0470, DL-1686).
      let kind: PdfUnavailableKind =
        check.reason === 'remittance_unknown' ? 'needs_review' : 'preparing';
      const target = { companyId: company, invoiceId };
      const asked = this.documents
        ? await requestInvoiceReissue(trx, this.documents, target)
        : null;
      if (kind === 'preparing') {
        const state = await invoiceReissueState(trx, target);
        const stalled =
          asked === null ||
          state.failed ||
          (asked === 'pending' && (state.waitedSeconds ?? 0) >= PDF_REISSUE_STALLED_AFTER_SECONDS);
        if (stalled) kind = 'stalled';
      }
      res.status(409);
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers['sec-fetch-dest'] === 'document') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', PDF_UNAVAILABLE_PAGE_CSP);
        // A query-only reference: the same route, whatever prefix the API is served under.
        const page = pdfUnavailablePage(kind, `?company_id=${encodeURIComponent(company)}`);
        return new StreamableFile(Buffer.from(page, 'utf8'), {
          type: 'text/html; charset=utf-8',
        });
      }
      return pdfUnavailableBody(kind);
    }
    const pdf = check.rendition;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(pdf.sizeBytes));
    res.setHeader('Content-Disposition', contentDispositionAttachment(pdf.fileName));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', PDF_CSP);
    return new StreamableFile(pdf.content);
  }

  /** Every stored PDF version (T-0487, DL-1711); see the file comment. */
  @Get(':id/pdf/versions')
  @RequirePermission('ar.read')
  async pdfVersions(@Param('id') id: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    const versions = await listInvoiceRenditionVersions(this.tx.get(), company, invoiceId);
    if (versions.length === 0) {
      throw new NotFoundException({ error: 'not_found', message: 'invoice PDF not found' });
    }
    return {
      versions: versions.map((v) => ({
        version: v.version,
        file_name: v.fileName,
        size_bytes: v.sizeBytes,
        stored_at: v.createdAt,
        reason: v.reason,
        state: v.state,
        printed: v.printed,
      })),
      // T-0508 security review 1 L-3 (DL-1835): the reviewed email waits for its changed
      // recipients to be confirmed on this page (no addresses here).
      email_recipients_changed: await invoiceEmailWaitsForRecipients(
        this.tx.get(),
        company,
        invoiceId,
      ),
    };
  }

  /**
   * The invoice email that was posted but not delivered, whatever the reason, with the reason and
   * the one action that sends it (T-0508 security re-review 3 L-f, DL-1850): `{ undelivered: null }`
   * when it was delivered or never failed. No addresses: the reason, the action and the Sync issue.
   */
  @Get(':id/email/undelivered')
  @RequirePermission('ar.read')
  async undeliveredEmail(@Param('id') id: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    const u = await undeliveredInvoiceEmail(this.tx.get(), company, invoiceId);
    return {
      undelivered: u
        ? {
            reason: u.reason,
            action: u.action,
            issue_id: u.issueId,
            issue_status: u.issueStatus,
          }
        : null,
    };
  }

  /** An earlier version, marked (T-0487, DL-1711, DL-1714); see the file comment. */
  @Get(':id/pdf/versions/:version')
  @RequirePermission('ar.invoice.pdf_history.read')
  async pdfVersion(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Param('version') rawVersion: string,
    @Query('company_id') companyId: unknown,
  ): Promise<StreamableFile> {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    const notFound = () =>
      new NotFoundException({ error: 'not_found', message: 'invoice PDF version not found' });
    if (!isSameOriginOrUserNavigation(req.headers)) throw notFound();
    if (!/^[1-9][0-9]{0,4}$/.test(rawVersion)) throw notFound();
    const v = await findInvoiceRenditionVersion(
      this.tx.get(),
      company,
      invoiceId,
      Number.parseInt(rawVersion, 10),
    );
    // The version in force is handed out by /pdf only, unmarked; never from here.
    if (!v || v.state === 'current') throw notFound();
    const current = (await listInvoiceRenditionVersions(this.tx.get(), company, invoiceId))[0];
    const status = v.state === 'needs_review' ? 'needs_review' : 'replaced';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(v.sizeBytes));
    res.setHeader(
      'Content-Disposition',
      contentDispositionAttachment(markedName(current?.fileName ?? v.fileName, v.version, status)),
    );
    res.setHeader('X-LedgerForce-Version-Status', status);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', PDF_CSP);
    return new StreamableFile(v.content);
  }

  /**
   * What a person compares before deciding (T-0487, DL-1712); like the decision it needs a fresh
   * step-up (STEP_UP_PERMISSIONS covers ar.invoice.pdf_review), as it shows masked recipients.
   */
  @Get(':id/pdf/review')
  @RequirePermission('ar.invoice.pdf_review')
  async pdfReview(@Param('id') id: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    const v = await invoiceReviewView(this.tx.get(), {
      companyId: company,
      invoiceId,
      viewerId: this.authz.userId(),
    }).catch(reviewRefusal);
    return reviewPageView(v);
  }

  /** Records the decision (T-0487, DL-1712..DL-1714); step-up through STEP_UP_PERMISSIONS. */
  @Post(':id/pdf/review')
  @RequirePermission('ar.invoice.pdf_review')
  async decidePdfReview(
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Query('company_id') companyId: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    if (!key || key.length > 200) {
      throw new BadRequestException({
        error: 'idempotency_key_required',
        message: 'send an Idempotency-Key header of 1 to 200 characters',
      });
    }
    const decision = reviewBody(body);
    if (!this.documents) {
      throw new ServiceUnavailableException({
        error: 'outbox_unavailable',
        message: 'the review needs the document outbox; nothing was recorded',
      });
    }
    const r = await recordRenditionReview(this.tx.get(), this.documents, {
      companyId: company,
      invoiceId,
      ...decision,
      reviewedBy: this.authz.userId(),
      idempotencyKey: key,
    }).catch(reviewRefusal);
    res.status(r.created ? 201 : 200);
    const view = {
      review: reviewView(r.review),
      requested: r.requested,
      replayed: !r.created,
    };
    this.audit.describe({
      entityType: 'document_rendition_review',
      entityId: r.review.id,
      after: {
        invoice_id: invoiceId,
        outcome: r.review.outcome,
        reason: r.review.reason,
        requested: r.requested,
        replayed: !r.created,
        sync_issues_closed: r.review.syncIssueIds,
        // Who approved is the audit actor; to whom only as a digest, never an address (T-0508
        // security review 1, Info).
        ...(r.created ? { email_recipients_sha256: r.recipientsSha256 ?? null } : {}),
      },
    });
    return view;
  }

  /**
   * The held invoice email whose recipients changed after the review, and whom it would go to now,
   * in full (T-0508 security review 1 L-2, L-3, DL-1835). Same permission and step-up as the review.
   */
  @Get(':id/pdf/review/recipients')
  @RequirePermission('ar.invoice.pdf_review')
  async heldEmailRecipients(@Param('id') id: string, @Query('company_id') companyId: unknown) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    const h = await heldRecipientChange(this.tx.get(), company, invoiceId);
    if (!h) return { held: false };
    return {
      held: true,
      issue_id: h.issueId,
      issue_status: h.issueStatus,
      failed_at: h.failedAt,
      to: h.to,
      cc: h.cc,
      recipients_digest: h.recipientsDigest,
      reference: h.reference,
    };
  }

  /**
   * Confirms the recipients the page showed and sends the held email to them (L-3, L-4): the PDF
   * review permission and its step-up, not only sync.issues.manage. Audited with the digest only.
   */
  @Post(':id/pdf/review/recipients')
  @RequirePermission('ar.invoice.pdf_review')
  async confirmHeldEmailRecipients(
    @Res({ passthrough: true }) res: Response,
    @Param('id') id: string,
    @Query('company_id') companyId: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    if (!key || key.length > 200) {
      throw new BadRequestException({
        error: 'idempotency_key_required',
        message: 'send an Idempotency-Key header of 1 to 200 characters',
      });
    }
    const digest = (typeof body === 'object' && body !== null ? body : {}) as Record<
      string,
      unknown
    >;
    const recipients = digest.email_recipients_digest;
    if (typeof recipients !== 'string' || !DIGEST_RE.test(recipients)) {
      throw new BadRequestException({
        error: 'invalid_request',
        message: 'email_recipients_digest is missing or invalid',
      });
    }
    if (!this.documents) {
      throw new ServiceUnavailableException({
        error: 'outbox_unavailable',
        message: 'the confirmation needs the document outbox; nothing was recorded',
      });
    }
    const r = await confirmHeldEmailRecipients(this.tx.get(), this.documents, {
      companyId: company,
      invoiceId,
      confirmedBy: this.authz.userId(),
      recipientsDigest: recipients,
      idempotencyKey: key,
    }).catch(reviewRefusal);
    res.status(r.created ? 201 : 200);
    this.audit.describe({
      entityType: 'sales_invoice',
      entityId: invoiceId,
      after: {
        action: 'confirm_email_recipients',
        email_recipients_sha256: r.recipientsSha256,
        sync_issue_id: r.issueId,
        replayed: !r.created,
      },
    });
    return { confirmed: true, replayed: !r.created };
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('ar.invoice.approve')
  @SoD('invoice.approve', invoiceWithCreator)
  async approve(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('company_id') companyId: unknown,
    @Headers('idempotency-key') key: string | undefined,
  ) {
    const company = uuid(companyId, 'company_id');
    const invoiceId = uuid(id, 'id');
    if (!key || key.length > 200) {
      throw new BadRequestException({
        error: 'idempotency_key_required',
        message: 'send an Idempotency-Key header of 1 to 200 characters',
      });
    }
    const me = actorOf(req);
    if (!me) throw new BadRequestException({ error: 'invalid_request', message: 'no user' });
    const trx = this.tx.get();
    // The SoD check already holds the subject lock, so this read sees any approval that won.
    const current = await getInvoice(trx, { companyId: company, invoiceId }).catch(refusal);
    if (current.status === 'posted') {
      if (current.approvedBy !== me) {
        throw new ConflictException({
          error: 'already_posted',
          message: `invoice ${current.invoiceNo ?? current.id} was already approved and posted by someone else`,
        });
      }
      const view = approvedView(
        {
          id: current.id,
          status: current.status,
          invoiceNo: current.invoiceNo,
          entryId: current.entryId,
          net: current.netTotal,
          tax: current.taxTotal,
          gross: current.grossTotal,
        },
        true,
      );
      this.audit.describe({ entityType: 'sales_invoice', entityId: current.id, after: view });
      return view;
    }
    if (current.status !== 'draft') {
      throw new ConflictException({
        error: 'not_draft',
        message: `invoice ${current.invoiceNo ?? current.id} is ${current.status}`,
      });
    }
    // Approval publishes the invoice event and the ledger event; without the outboxes nothing
    // would reach the customer or the ledger consumers, so refuse rather than post silently.
    if (!this.documents || !this.posting) {
      throw new ServiceUnavailableException({
        error: 'outbox_unavailable',
        message: 'invoice approval needs the outboxes; nothing was posted',
      });
    }
    const posted = await approveInvoice(
      trx,
      { companyId: company, invoiceId, approvedBy: me },
      { outbox: this.documents, posting: { outbox: this.posting } },
    ).catch(refusal);
    const view = approvedView({ ...posted, id: posted.invoiceId }, false);
    this.audit.describe({ entityType: 'sales_invoice', entityId: posted.invoiceId, after: view });
    return view;
  }
}
