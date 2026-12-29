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
 *
 * Re-review 1 (DL-1760, DL-1761): the held email is sent whatever is owed (nothing owed: it says
 * so); no Billing To contact is said; the decision carries the email promise (refused and reloaded
 * when it changed); every earlier check is listed with who decided and why.
 *
 * Security review 1 (DL-1736..DL-1738): the details load only when the person asks (the view needs
 * a fresh sign-in, asked here, never by leaving the page on its own); before deciding, the page says
 * whether the held email goes out, to whom (masked) and what is still owed (nothing owed: no
 * email); after the person's own mismatch, "They match" stays disabled (another person decides);
 * while a decision is carried out, no form is offered.
 *
 * T-0508 security review 1 (DL-1835): the recipients are shown in full to the person who decides
 * (L-2). "Held invoice email": when the email a review decided to send was not sent because the
 * customer's Billing contacts changed, the page says so, also after its Sync issue was ignored, and
 * a person with the review permission sees the new recipients after a fresh sign-in and confirms
 * them here (L-3, L-4). A retry in the Sync issues inbox only checks again. Security review 2
 * (DL-1843): the same panel holds an email that nobody approved recipients for after the review, and
 * one that failed for want of a contact (it says to add one, then asks without a retry).
 *
 * T-0508 security re-review 3 (DL-1850): "Invoice email not sent" — one rule: whenever the posted
 * invoice email was not delivered, whatever the reason (no contact, the PDF, its new PDF not ready,
 * the payment link (re-review 4), the mail server, an ignored Sync issue), the page says why in plain words and names the one
 * action that sends it (usually the Sync issue to retry). It shows even when no PDF is stored. A
 * wait for whom it goes to is the "Held invoice email" panel's, so it is not repeated.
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
import type {
  HeldEmailRecipients,
  PdfReview,
  PdfReviewDecision,
  PdfVersion,
  UndeliveredEmail,
} from './client.ts';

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
      return 'In use — the PDF given out now';
    case 'replaced':
      return 'Replaced — do not send to the customer';
    case 'needs_review':
      return 'Needs checking — not sent';
    case 'outdated':
      return 'Being issued again — not sent';
  }
}

/** What a reissue decision does about the email, in plain words. */
function EmailOutcome({ review }: { review: PdfReview }) {
  const e = review.email;
  return (
    <div role="group" aria-label="What happens to the email" className="admin-note">
      {e.reason === 'held' ? (
        <p>
          If you issue it again, LedgerForce sends the held invoice email once to {e.to.join(', ')}
          {e.cc.length > 0 ? `, with a copy to ${e.cc.join(', ')}` : ''}. The email states the
          amount still owed; if nothing is owed, it says so and gives no way to pay.
        </p>
      ) : e.reason === 'no_recipient' ? (
        <p>
          The customer has no Billing To contact, so no email can be sent. Add one on the customer’s
          page; this page then asks someone allowed to check this PDF to confirm whom the held
          invoice email goes to before it is sent.
        </p>
      ) : (
        <p>No email is sent: this invoice’s email is not waiting for this check.</p>
      )}
    </div>
  );
}

const reviewRefusalText = (e: unknown): string | null => {
  if (!(e instanceof AdminApiError)) return null;
  if (e.status === 409 && e.code === 'review_details_changed')
    return 'The invoice details changed since this page was loaded. Compare them again below.';
  if (e.status === 409 && e.code === 'review_email_changed')
    return 'What happens to the email changed since this page was loaded. Check it again below.';
  // T-0508 R-3 (DL-1801): whoever approves the send must have seen the address it goes to.
  if (e.status === 409 && e.code === 'review_recipient_changed')
    return 'Who the invoice email goes to changed since this page was loaded. Check the new recipient, shown above, before you decide.';
  if (
    (e.status === 409 || e.status === 422 || e.status === 404) &&
    typeof e.body['message'] === 'string'
  )
    return e.body['message'];
  return null;
};

/** Whom the held email would go to now, in words. */
const recipientsText = (to: readonly string[], cc: readonly string[]) =>
  to.join(', ') + (cc.length > 0 ? `, with a copy to ${cc.join(', ')}` : '');

/** The confirmation of a held email's changed recipients, once they are loaded (L-3). */
function ConfirmRecipients({
  view,
  invoiceId,
  companyId,
  onSent,
}: {
  view: Extract<HeldEmailRecipients, { held: true }>;
  invoiceId: string;
  companyId: string;
  onSent: () => void;
}) {
  const { sales } = useServices();
  const queryClient = useQueryClient();
  const [key, setKey] = useState(() => `held-email-${crypto.randomUUID()}`);
  const confirm = useMutation({
    mutationFn: (digest: string) =>
      sales.confirmHeldEmailRecipients(companyId, invoiceId, digest, key),
    onSuccess: onSent,
    onError: async (e) => {
      if (e instanceof AdminApiError && e.code === 'review_recipient_changed') {
        setKey(`held-email-${crypto.randomUUID()}`);
        await queryClient.invalidateQueries({
          queryKey: ['ar', 'invoice', invoiceId, 'pdf', 'held-recipients', companyId],
        });
      }
    },
  });
  useMutationFailureRouting(confirm.error);
  const changed =
    confirm.error instanceof AdminApiError && confirm.error.code === 'review_recipient_changed';
  const otherRefusal =
    confirm.error instanceof AdminApiError &&
    !changed &&
    confirm.error.status === 409 &&
    typeof confirm.error.body['message'] === 'string'
      ? confirm.error.body['message']
      : null;
  if (confirm.isSuccess) {
    return (
      <p className="admin-state" role="status">
        The invoice email is being sent to {recipientsText(view.to, view.cc)}.
      </p>
    );
  }
  return (
    <>
      {view.recipients_digest === null ? (
        <p className="admin-note">
          The customer has no Billing To contact now. Add one on the customer’s page, then come back
          here to confirm whom the email goes to.
        </p>
      ) : (
        <p className="admin-note">
          It would now go to {recipientsText(view.to, view.cc)}
          {view.reference ? ` (check ${view.reference})` : ''}. Check these addresses with the
          customer’s contacts before you send it.
        </p>
      )}
      {view.issue_status === 'ignored' ? (
        <p className="admin-note">Its Sync issue was ignored; you can still send it from here.</p>
      ) : null}
      {confirm.error && isStepUp(confirm.error) ? (
        <StepUpPrompt
          error={confirm.error}
          why="Sending the invoice email decides who receives the customer’s invoice."
          onCancel={() => confirm.reset()}
        />
      ) : null}
      {view.recipients_digest !== null ? (
        <div className="gl-actions">
          <button
            type="button"
            className="primary"
            disabled={confirm.isPending}
            onClick={() => {
              if (view.recipients_digest) confirm.mutate(view.recipients_digest);
            }}
          >
            Send it to these recipients
          </button>
        </div>
      ) : null}
      {changed || otherRefusal ? (
        <p className="refusal" role="alert">
          {changed
            ? 'Who the invoice email goes to changed since this page was loaded. Check the new recipients, shown above, before you send.'
            : otherRefusal}
        </p>
      ) : null}
    </>
  );
}

/** The held invoice email whose recipients changed after the PDF review (L-3, L-4). */
/** The words for each reason and action (see the file comment). */
function undeliveredWords(u: UndeliveredEmail): string {
  switch (u.reason) {
    case 'no_contact':
      return u.action === 'add_contact'
        ? 'The invoice email was not sent: the customer has no Billing To contact. Add one on the customer’s page, then retry the Sync issue.'
        : 'The invoice email was not sent because the customer had no Billing To contact. One has been added since: retry the Sync issue to send it.';
    case 'pdf_needs_review':
      return 'The invoice email was not sent: its PDF must be checked first. Compare it with today’s details below; the email goes out with the new PDF.';
    case 'new_pdf_not_ready':
      return u.action === 'retry_issue'
        ? 'The invoice email was not sent because the new PDF was not ready in time. Once the new PDF shows above, retry the Sync issue to send it.'
        : 'The invoice email waits for the new PDF, which is being prepared. It is sent by itself when the PDF is ready.';
    case 'pdf_failed':
      return 'The invoice email was not sent: preparing its PDF failed. Retry the Sync issue to prepare the PDF again; the email then goes out.';
    case 'payment_link_failed':
      return 'The invoice email was not sent: preparing its online payment link failed. Retry the Sync issue to prepare the link again; the email then goes out.';
    case 'send_failed':
      return 'The invoice email could not be sent: the mail server did not accept it. Retry the Sync issue to send it.';
    case 'waiting_for_pdf':
      return 'The invoice email waits for a new PDF, which is being prepared. It is sent by itself when the PDF is ready.';
    case 'retrying':
      return 'The invoice email has not been sent yet. LedgerForce is trying again by itself.';
    case 'recipients_not_approved':
      return 'The invoice email was not sent: a person must confirm whom it goes to.';
  }
}

function UndeliveredEmailPanel({ invoiceId, companyId }: { invoiceId: string; companyId: string }) {
  const { sales } = useServices();
  const headingId = useId();
  const q = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, 'email', 'undelivered', companyId],
    queryFn: async () => {
      try {
        return (await sales.undeliveredEmail(companyId, invoiceId)).undelivered;
      } catch (e) {
        if (e instanceof AdminApiError && e.status === 404) return null;
        throw e;
      }
    },
    enabled: !!companyId,
  });
  const u = q.data ?? null;
  if (q.isError) {
    return (
      <section className="admin-block" aria-labelledby={headingId}>
        <h2 id={headingId}>Invoice email not sent</h2>
        <Failure
          heading="We could not check whether the invoice email was sent"
          error={q.error}
          onRetry={() => void q.refetch()}
        />
      </section>
    );
  }
  // Waiting for whom it goes to: the "Held invoice email" panel says so.
  if (!u || u.action === 'confirm_recipients') return null;
  return (
    <section className="admin-block" aria-labelledby={headingId}>
      <h2 id={headingId}>Invoice email not sent</h2>
      <div className="admin-state" role="status">
        <p>{undeliveredWords(u)}</p>
        {u.issue_status === 'ignored' ? (
          <p>Its Sync issue was ignored; retrying it still sends it.</p>
        ) : null}
        {u.issue_id && (u.action === 'retry_issue' || u.action === 'add_contact') ? (
          <p>
            <Link to="/settings/sync-issues/$issueId" params={{ issueId: u.issue_id }}>
              Open the Sync issue
            </Link>
          </p>
        ) : null}
      </div>
    </section>
  );
}

function HeldEmail({
  invoiceId,
  companyId,
  canReview,
}: {
  invoiceId: string;
  companyId: string;
  canReview: boolean;
}) {
  const { sales } = useServices();
  const queryClient = useQueryClient();
  const headingId = useId();
  const [started, setStarted] = useState(false);
  const [sent, setSent] = useState(false);
  const queryKey = ['ar', 'invoice', invoiceId, 'pdf', 'held-recipients', companyId];
  const held = useQuery({
    queryKey,
    queryFn: () => sales.heldEmailRecipients(companyId, invoiceId),
    enabled: canReview && started,
    retry: false,
  });
  useFailureRouting(isStepUp(held.error) ? null : held.error);
  return (
    <section className="admin-block" aria-labelledby={headingId}>
      <h2 id={headingId}>Held invoice email</h2>
      <p className="admin-note" hidden={sent}>
        The invoice email was not sent: since the PDF was checked, a person must confirm whom it
        goes to, because the customer’s Billing contacts changed or nobody has approved them yet.
        {canReview
          ? ' Check whom it would go to now and send it from here. This needs a fresh sign-in.'
          : ' An Owner, Finance Admin or Approver must check whom it goes to and send it from this page.'}
      </p>
      {!canReview ? null : !started ? (
        <div className="gl-actions">
          <button type="button" className="primary" onClick={() => setStarted(true)}>
            Check whom it goes to
          </button>
        </div>
      ) : held.isPending ? (
        <Loading what="whom the invoice email goes to" />
      ) : isStepUp(held.error) ? (
        <StepUpPrompt
          error={held.error}
          why="Whom the invoice email goes to is shown after a fresh sign-in."
          onCancel={() => {
            setStarted(false);
            queryClient.removeQueries({ queryKey });
          }}
        />
      ) : held.isError ? (
        <Failure
          heading="We could not load whom the invoice email goes to"
          error={held.error}
          onRetry={() => void held.refetch()}
        />
      ) : !held.data.held ? (
        <p className="admin-state" role="status">
          The invoice email is no longer waiting for its recipients to be confirmed.
        </p>
      ) : (
        // Not keyed by the digest: after a refusal the newer recipients load into the same form,
        // which keeps saying why they changed (and uses a new Idempotency-Key).
        <ConfirmRecipients
          view={held.data}
          invoiceId={invoiceId}
          companyId={companyId}
          onSent={() => setSent(true)}
        />
      )}
    </section>
  );
}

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
          email_sends: review.email.sends,
          email_recipients_digest: review.email.recipients_digest ?? null,
        },
        key,
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['ar', 'invoice', invoiceId, 'pdf'] });
    },
    onError: async (e) => {
      if (
        e instanceof AdminApiError &&
        (e.code === 'review_details_changed' ||
          e.code === 'review_email_changed' ||
          e.code === 'review_recipient_changed')
      ) {
        setKey(`pdf-review-${crypto.randomUUID()}`);
        await queryClient.invalidateQueries({ queryKey: ['ar', 'invoice', invoiceId, 'pdf'] });
      }
    },
  });
  useMutationFailureRouting(decide.error);
  const d = review.document;
  const all = seller && buyer && lines && review.reissue_allowed;
  const reasonOk = reason.trim().length >= 10;
  const refused = reviewRefusalText(decide.error);

  if (decide.isSuccess) {
    return decide.data.review.outcome === 'reissue' ? (
      <p className="admin-state" role="status">
        Recorded. LedgerForce is preparing the PDF again with today’s details and the bank account
        in use now
        {decide.data.requested === 'invoice_email'
          ? review.email.sends
            ? ', and will then send the held invoice email to the customer once.'
            : '. Once the customer has a Billing To contact, this page asks someone allowed to check this PDF to confirm whom the held invoice email goes to.'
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
        <dt>Still owed</dt>
        <dd>
          <Money value={review.amounts.owed} /> {d.currency}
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
              Unit price
            </th>
            <th scope="col">Tax code</th>
            <th scope="col" className="num">
              Net
            </th>
            <th scope="col" className="num">
              GST
            </th>
            <th scope="col" className="num">
              Total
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
              <td data-label="Unit price" className="num">
                <Money value={l.unit_price} />
              </td>
              <td data-label="Tax code">{l.tax_code}</td>
              <td data-label="Net" className="num">
                <Money value={l.net} />
              </td>
              <td data-label="GST" className="num">
                <Money value={l.tax} />
              </td>
              <td data-label="Total" className="num">
                <Money value={l.gross} />
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={4}>
              Totals
            </th>
            <td data-label="Net" className="num">
              <Money value={d.net} />
            </td>
            <td data-label="GST" className="num">
              <Money value={d.tax} />
            </td>
            <td data-label="Total" className="num">
              <Money value={d.gross} />
            </td>
          </tr>
        </tfoot>
      </table>
      <EmailOutcome review={review} />
      {review.mismatch_by_you ? (
        <p className="admin-note" role="note">
          You recorded that this PDF does not match today’s details, so another person who can check
          PDFs must decide to issue it again. To correct the invoice, credit it in full and raise a
          new invoice.
          {canCredit ? ' ' : ' Someone who issues credit notes can do this.'}
          {canCredit ? (
            <Link to="/sales/credit-notes" search={{ invoice: invoiceId }}>
              Issue a credit note
            </Link>
          ) : null}
        </p>
      ) : null}
      {review.reviews.length > 0 ? (
        <section aria-label="Earlier checks of this PDF">
          <h4>Earlier checks</h4>
          <ul>
            {review.reviews.map((r) => (
              <li key={r.id}>
                {timeLabel(r.reviewed_at)}, {r.reviewer_name}:{' '}
                {r.outcome === 'reissue'
                  ? 'issue it again (the details changed before the PDF was made)'
                  : 'did not match'}
                . “{r.reason}”
              </li>
            ))}
          </ul>
        </section>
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
  const queryClient = useQueryClient();
  const versions = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, 'pdf', 'versions', companyId],
    queryFn: async () => {
      try {
        return await sales.pdfVersions(companyId, invoiceId);
      } catch (e) {
        if (e instanceof AdminApiError && e.status === 404)
          return { versions: [] as PdfVersion[], email_recipients_changed: false };
        throw e;
      }
    },
    enabled: !!companyId,
  });
  const needsReview = versions.data?.versions[0]?.state === 'needs_review';
  // Loaded only when the person asks: the view needs a fresh sign-in (step-up).
  const [started, setStarted] = useState(false);
  const review = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, 'pdf', 'review', companyId],
    queryFn: () => sales.pdfReview(companyId, invoiceId),
    enabled: needsReview && canReview && started,
    retry: false,
  });
  useFailureRouting(versions.error ?? (isStepUp(review.error) ? null : review.error));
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
        ) : versions.data.versions.length === 0 ? (
          <p className="admin-note">No PDF of this invoice has been stored yet.</p>
        ) : (
          <>
            <VersionsTable
              versions={versions.data.versions}
              hrefOf={hrefOf}
              canDownload={canDownloadEarlier}
            />
            {versions.data.versions.length > 1 || needsReview ? (
              <p className="admin-note">
                {canDownloadEarlier
                  ? 'Earlier versions are kept as records of what was sent. They may show a bank account that is no longer in use: never send them to the customer.'
                  : 'Earlier versions are kept as records. An Owner, Finance Admin, Approver or Auditor can download them.'}
              </p>
            ) : null}
          </>
        )}
      </section>
      <UndeliveredEmailPanel invoiceId={invoiceId} companyId={companyId} />
      {versions.data?.email_recipients_changed === true ? (
        <HeldEmail invoiceId={invoiceId} companyId={companyId} canReview={canReview} />
      ) : null}
      {needsReview ? (
        <section className="admin-block" aria-labelledby={reviewHeadingId}>
          <h2 id={reviewHeadingId}>Check this PDF</h2>
          {!canReview ? (
            <p className="admin-note">
              This PDF was stored before LedgerForce recorded which bank details it shows, so it is
              not sent. An Owner, Finance Admin or Approver must compare it with today’s details and
              issue it again.
            </p>
          ) : !started ? (
            <>
              <p className="admin-note">
                This PDF was stored before LedgerForce recorded which bank details it shows, so it
                is not sent until someone compares it with today’s details. This needs a fresh
                sign-in.
              </p>
              <div className="gl-actions">
                <button type="button" className="primary" onClick={() => setStarted(true)}>
                  Compare with today’s details
                </button>
              </div>
            </>
          ) : review.isPending ? (
            <Loading what="the details to compare" />
          ) : isStepUp(review.error) ? (
            <StepUpPrompt
              error={review.error}
              why="The details to compare include who the invoice email goes to, so they are shown after a fresh sign-in."
              onCancel={() => {
                setStarted(false);
                queryClient.removeQueries({
                  queryKey: ['ar', 'invoice', invoiceId, 'pdf', 'review', companyId],
                });
              }}
            />
          ) : review.isError ? (
            <Failure
              heading="We could not load the details to compare"
              error={review.error}
              onRetry={() => void review.refetch()}
            />
          ) : review.data.pending && review.data.pending_issue_id ? (
            // T-0508 R-1 (DL-1802): the decision's PDF request failed; name the way out.
            <div className="admin-state" role="status">
              <p>
                A decision to issue this invoice again was recorded, but preparing the PDF again
                failed, so nothing was issued and the email is still held.
              </p>
              <p>
                <Link
                  to="/settings/sync-issues/$issueId"
                  params={{ issueId: review.data.pending_issue_id }}
                >
                  Open the Sync issue
                </Link>
                : retry it there to prepare the PDF again, or ignore it to make a new decision here.
              </p>
            </div>
          ) : review.data.pending ? (
            <p className="admin-state" role="status">
              A decision to issue this invoice again is being carried out: it is being issued again
              with today’s details. The new PDF appears here when it is ready.
            </p>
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
