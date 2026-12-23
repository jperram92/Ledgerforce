/**
 * Earlier PDF versions and the review of a legacy PDF on the invoice page (T-0487, RQ-0258,
 * DL-1711..DL-1714, ADR-0143 amendment 4).
 *
 * - "PDF versions": every stored version with when, why, what bank details it printed (as a
 *   status) and whether it is in force. An earlier version can be downloaded only by those allowed
 *   to (ar.invoice.pdf_history.read), and the link and the file name say it is replaced and must not
 *   be sent.
 * - "Check this PDF": for a PDF stored before LedgerForce recorded what it prints, a person
 *   allowed to (ar.invoice.pdf_review) compares the old PDF with today's seller, buyer and lines and
 *   either issues it again with today's details or records that they do not match. A mismatch
 *   prints nothing under the old number: the page offers a credit note and a new invoice instead.
 * Nothing is decided in the browser: the API checks the comparison is still current (digest).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Money } from '@ledgerforce/ui';
import { useId, useState } from 'react';
import { AdminApiError } from '../admin/client.ts';
import { Failure, Loading, useFailureRouting } from '../admin/common.tsx';
import { timeLabel } from '../admin/dates.ts';
import { useServices } from '../env.tsx';
import { isStepUp, StepUpPrompt, useMutationFailureRouting } from '../purchases/StepUpPrompt.tsx';
import type { PdfReview, PdfReviewDecision, PdfVersion } from './client.ts';

/** Why a version exists, in plain words. */
export function versionReasonText(v: Pick<PdfVersion, 'reason' | 'version'>): string {
  if (v.reason === 'remittance_changed') return 'Issued again: the bank account changed';
  if (v.reason === 'remittance_unknown') return 'Issued again after a person checked it';
  return 'First issued';
}

/** What bank details a version printed, as a status. */
export function printedText(p: PdfVersion['printed']): string {
  switch (p) {
    case 'none':
      return 'No bank details';
    case 'in_force':
      return 'The bank account in use now';
    case 'replaced':
      return 'A bank account no longer in use';
    case 'not_recorded':
      return 'Not recorded (stored before this was kept)';
  }
}

export function stateText(s: PdfVersion['state']): string {
  switch (s) {
    case 'current':
      return 'In use — sent to the customer';
    case 'replaced':
      return 'Replaced — do not send to the customer';
    case 'needs_review':
      return 'Needs checking — not sent';
    case 'outdated':
      return 'Being issued again — not sent';
  }
}

const reviewRefusalText = (e: unknown): string | null => {
  if (!(e instanceof AdminApiError)) return null;
  if (e.status === 409 && e.code === 'review_details_changed')
    return 'The invoice details changed since this page was loaded. Compare them again below.';
  if (
    (e.status === 409 || e.status === 422 || e.status === 404) &&
    typeof e.body['message'] === 'string'
  )
    return e.body['message'];
  return null;
};

function VersionsTable({
  versions,
  hrefOf,
  canDownload,
}: {
  versions: PdfVersion[];
  hrefOf: (v: number) => string;
  canDownload: boolean;
}) {
  return (
    <table className="admin-table" aria-label="PDF versions">
      <thead>
        <tr>
          <th scope="col">Version</th>
          <th scope="col">Stored</th>
          <th scope="col">Why</th>
          <th scope="col">Bank details printed</th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {versions.map((v) => (
          <tr key={v.version}>
            <td data-label="Version">{v.version}</td>
            <td data-label="Stored">{timeLabel(v.stored_at)}</td>
            <td data-label="Why">{versionReasonText(v)}</td>
            <td data-label="Bank details printed">{printedText(v.printed)}</td>
            <td data-label="Status">
              {stateText(v.state)}
              {v.state !== 'current' && v.state !== 'outdated' && canDownload ? (
                <>
                  {' '}
                  <a href={hrefOf(v.version)} download>
                    Download version {v.version}
                    {v.state === 'replaced'
                      ? ' (replaced, do not send)'
                      : ' (not checked, do not send)'}
                  </a>
                </>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ReviewForm({
  review,
  invoiceId,
  companyId,
  oldHref,
  canCredit,
}: {
  review: PdfReview;
  invoiceId: string;
  companyId: string;
  oldHref: string;
  canCredit: boolean;
}) {
  const { sales } = useServices();
  const queryClient = useQueryClient();
  const [key, setKey] = useState(() => `pdf-review-${crypto.randomUUID()}`);
  const [seller, setSeller] = useState(false);
  const [buyer, setBuyer] = useState(false);
  const [lines, setLines] = useState(false);
  const [reason, setReason] = useState('');
  const reasonId = useId();
  const hintId = useId();
  const decide = useMutation({
    mutationFn: (outcome: PdfReviewDecision['outcome']) =>
      sales.decidePdfReview(
        companyId,
        invoiceId,
        {
          outcome,
          digest: review.digest,
          reason: reason.trim(),
          seller_matches: seller,
          buyer_matches: buyer,
          lines_match: lines,
        },
        key,
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['ar', 'invoice', invoiceId, 'pdf'] });
    },
    onError: async (e) => {
      if (e instanceof AdminApiError && e.code === 'review_details_changed') {
        setKey(`pdf-review-${crypto.randomUUID()}`);
        await queryClient.invalidateQueries({ queryKey: ['ar', 'invoice', invoiceId, 'pdf'] });
      }
    },
  });
  useMutationFailureRouting(decide.error);
  const d = review.document;
  const all = seller && buyer && lines;
  const reasonOk = reason.trim().length >= 10;
  const refused = reviewRefusalText(decide.error);

  if (decide.isSuccess) {
    return decide.data.review.outcome === 'reissue' ? (
      <p className="admin-state" role="status">
        Recorded. LedgerForce is preparing the PDF again with today’s details and the bank account
        in use now
        {decide.data.requested === 'invoice_email'
          ? ', and will then send the held invoice email to the customer once.'
          : '. No email is sent: this invoice’s email was not waiting for it.'}
      </p>
    ) : (
      <div role="status">
        <p className="admin-state">
          Recorded that the PDF does not match today’s details. Nothing was printed or sent, and the
          old PDF stays blocked.
        </p>
        <p className="admin-note">
          To correct it, credit this invoice in full and raise a new invoice with today’s details.
          {canCredit ? ' ' : ' Someone who issues credit notes can do this.'}
          {canCredit ? (
            <Link to="/sales/credit-notes" search={{ invoice: invoiceId }}>
              Issue a credit note
            </Link>
          ) : null}
        </p>
      </div>
    );
  }
  return (
    <>
      <p className="admin-note">
        This PDF was stored before LedgerForce recorded which bank details a PDF shows, and the
        company has changed bank accounts since. It is not sent or handed out until someone checks
        it.{' '}
        <a href={oldHref} download>
          Download the stored PDF (not checked, do not send)
        </a>{' '}
        and compare it with today’s details below. If they match, LedgerForce issues it again with
        today’s details and the bank account in use now. If they do not, nothing is printed under
        this invoice number.
      </p>
      <dl className="pdf-facts" aria-label="Today’s details">
        <dt>Seller</dt>
        <dd>
          {d.seller.legal_name}
          {d.seller.abn ? `, ABN ${d.seller.abn}` : ''}
        </dd>
        <dt>Customer</dt>
        <dd>
          {d.buyer.name}
          {d.buyer.abn ? `, ABN ${d.buyer.abn}` : ''}
        </dd>
        <dt>Invoice</dt>
        <dd>
          {d.invoice_no}, issued {d.issue_date}, due {d.due_date}
        </dd>
        <dt>Total</dt>
        <dd>
          <Money value={d.gross} /> {d.currency} (GST <Money value={d.tax} />)
        </dd>
        <dt>Bank account the new PDF shows</dt>
        <dd>
          {review.remittance
            ? `${review.remittance.account_name}, BSB ${review.remittance.bsb}, account ending ${review.remittance.last3}`
            : 'No bank details'}
        </dd>
      </dl>
      <table className="admin-table" aria-label="Today’s lines">
        <thead>
          <tr>
            <th scope="col">Description</th>
            <th scope="col" className="num">
              Quantity
            </th>
            <th scope="col" className="num">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {d.lines.map((l, i) => (
            <tr key={i}>
              <td data-label="Description">{l.description}</td>
              <td data-label="Quantity" className="num">
                {l.quantity}
              </td>
              <td data-label="Amount" className="num">
                <Money value={l.gross} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {review.latest_review ? (
        <p className="admin-note">
          Last checked {timeLabel(review.latest_review.reviewed_at)}:{' '}
          {review.latest_review.outcome === 'reissue'
            ? 'issued again, but the details changed before the PDF was made. Check again.'
            : 'did not match.'}{' '}
          “{review.latest_review.reason}”
        </p>
      ) : null}
      <div className="admin-form">
        <fieldset>
          <legend>What you compared with the stored PDF</legend>
          <label className="check">
            <input type="checkbox" checked={seller} onChange={(e) => setSeller(e.target.checked)} />
            The seller’s name and ABN are the same
          </label>
          <label className="check">
            <input type="checkbox" checked={buyer} onChange={(e) => setBuyer(e.target.checked)} />
            The customer is the same
          </label>
          <label className="check">
            <input type="checkbox" checked={lines} onChange={(e) => setLines(e.target.checked)} />
            The dates, lines and amounts are the same
          </label>
        </fieldset>
        <label htmlFor={reasonId}>What you checked and found</label>
        <textarea
          id={reasonId}
          rows={2}
          maxLength={500}
          aria-describedby={hintId}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <p id={hintId} className="admin-note">
          At least 10 characters. Kept with the decision in the audit log.
        </p>
      </div>
      {decide.error && isStepUp(decide.error) ? (
        <StepUpPrompt
          error={decide.error}
          why="Issuing an invoice PDF again decides which bank account the customer is told to pay."
          onCancel={() => decide.reset()}
        />
      ) : null}
      <div className="gl-actions">
        <button
          type="button"
          className="primary"
          disabled={!all || !reasonOk || decide.isPending}
          onClick={() => decide.mutate('reissue')}
        >
          They match — issue it again
        </button>
        <button
          type="button"
          className="secondary"
          disabled={!reasonOk || decide.isPending}
          onClick={() => decide.mutate('mismatch')}
        >
          They do not match
        </button>
      </div>
      {refused ? (
        <p className="refusal" role="alert">
          {refused}
        </p>
      ) : null}
    </>
  );
}

export function InvoicePdfVersions({
  invoiceId,
  companyId,
  apiBase,
  canDownloadEarlier,
  canReview,
  canCredit,
}: {
  invoiceId: string;
  companyId: string;
  apiBase: string;
  canDownloadEarlier: boolean;
  canReview: boolean;
  canCredit: boolean;
}) {
  const { sales } = useServices();
  const versions = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, 'pdf', 'versions', companyId],
    queryFn: async () => {
      try {
        return (await sales.pdfVersions(companyId, invoiceId)).versions;
      } catch (e) {
        if (e instanceof AdminApiError && e.status === 404) return [];
        throw e;
      }
    },
    enabled: !!companyId,
  });
  const needsReview = versions.data?.[0]?.state === 'needs_review';
  const review = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, 'pdf', 'review', companyId],
    queryFn: () => sales.pdfReview(companyId, invoiceId),
    enabled: needsReview && canReview,
    retry: false,
  });
  useFailureRouting(versions.error ?? review.error);
  const headingId = useId();
  const reviewHeadingId = useId();
  const hrefOf = (v: number) =>
    `${apiBase}/ar/invoices/${encodeURIComponent(invoiceId)}/pdf/versions/${String(v)}?company_id=${encodeURIComponent(companyId)}`;

  return (
    <>
      <section className="admin-block" aria-labelledby={headingId}>
        <h2 id={headingId}>PDF versions</h2>
        {versions.isPending ? (
          <Loading what="the PDF versions" />
        ) : versions.isError ? (
          <Failure
            heading="We could not load the PDF versions"
            error={versions.error}
            onRetry={() => void versions.refetch()}
          />
        ) : versions.data.length === 0 ? (
          <p className="admin-note">No PDF of this invoice has been stored yet.</p>
        ) : (
          <>
            <VersionsTable
              versions={versions.data}
              hrefOf={hrefOf}
              canDownload={canDownloadEarlier}
            />
            {versions.data.length > 1 || needsReview ? (
              <p className="admin-note">
                {canDownloadEarlier
                  ? 'Earlier versions are kept as records of what was sent. They may show a bank account that is no longer in use: never send them to the customer.'
                  : 'Earlier versions are kept as records. An Owner, Finance Admin, Approver or Auditor can download them.'}
              </p>
            ) : null}
          </>
        )}
      </section>
      {needsReview ? (
        <section className="admin-block" aria-labelledby={reviewHeadingId}>
          <h2 id={reviewHeadingId}>Check this PDF</h2>
          {!canReview ? (
            <p className="admin-note">
              This PDF was stored before LedgerForce recorded which bank details it shows, so it is
              not sent. An Owner, Finance Admin or Approver must compare it with today’s details and
              issue it again.
            </p>
          ) : review.isPending ? (
            <Loading what="the details to compare" />
          ) : review.isError ? (
            <Failure
              heading="We could not load the details to compare"
              error={review.error}
              onRetry={() => void review.refetch()}
            />
          ) : (
            <ReviewForm
              key={review.data.digest}
              review={review.data}
              invoiceId={invoiceId}
              companyId={companyId}
              oldHref={hrefOf(review.data.version)}
              canCredit={canCredit}
            />
          )}
        </section>
      ) : null}
    </>
  );
}
