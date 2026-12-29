/**
 * One invoice (T-0083, UC-01, SS-UC01-10): header facts, the lines as entered and, on request,
 * "Show me the journal": the posting engine's preview of exactly what approving the draft would
 * post (P4, design §3.9; T-0131). Once the journal has been shown, a holder of ar.invoice.approve
 * can "Approve and post" it (T-0132, ADR-0073); the separation-of-duties rule and every refusal
 * are explained in plain words. No accounting happens in the browser: amounts are the API's
 * decimal strings.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { JournalTable, Money } from '@ledgerforce/ui';
import { useId, useState, type MouseEvent, type ReactNode } from 'react';
import type { AppEnv } from '../env.tsx';
import { AdminApiError } from '../admin/client.ts';
import {
  Failure,
  Forbidden,
  Loading,
  PageHead,
  useAccess,
  useFailureRouting,
} from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import { RecordPaymentForm, type PaymentDone } from './RecordPaymentForm.tsx';
import { typeGloss } from '../gl/gl-logic.ts';
import type { ApprovedInvoice, Invoice } from './client.ts';
import { approvalNote, approveRefusalText } from './invoice-approve.ts';
import { InvoicePdfVersions } from './InvoicePdfVersions.tsx';
import { AR_READERS, STATUS_WORD, useCompany } from './InvoicesPage.tsx';

function Region({ heading, children }: { heading: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="admin-block" aria-labelledby={id}>
      <h2 id={id}>{heading}</h2>
      {children}
    </section>
  );
}

/** The file name of an attachment's Content-Disposition (plain `filename="…"`), or null. */
export function attachmentName(header: string | null): string | null {
  const m = /filename="([^"\\/]+)"/.exec(header ?? '');
  return m?.[1] ?? null;
}

/** What the page says when the API does not hand the PDF out (409, T-0470 review L-4). */
export function pdfRefusalText(status: number, body: unknown): string {
  const msg = (body as { message?: unknown } | null)?.message;
  if (status === 409 && typeof msg === 'string' && msg.length > 0) return msg;
  if (status === 404) return 'The PDF of this invoice has not been prepared yet. Try again soon.';
  return `The PDF could not be downloaded (the server answered ${String(status)}). Try again.`;
}

/**
 * "Download PDF" (T-0441, T-0470 security review L-4, DL-1696): the link stays a same-origin
 * `<a download>` (middle-click, copy link, and the sign-in round trip of DL-1607 still work), but a
 * click fetches it (plain, middle or modified, T-0469), so a refusal is shown with its reason and a
 * "Try again" button instead of being saved as a file. Signed out (401) it follows the link, which
 * the API answers with the sign-in round trip back to this page (DL-1607).
 */
function PdfDownload({
  env,
  href,
  fallbackName,
}: {
  env: Pick<AppEnv, 'fetch' | 'goExternal'>;
  href: string;
  fallbackName: string;
}) {
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const res = await env.fetch(href, {
        credentials: 'same-origin',
        headers: { accept: 'application/pdf, application/json' },
      });
      if (res.status === 401) {
        env.goExternal(href);
        return;
      }
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        setRefusal(pdfRefusalText(res.status, body));
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = attachmentName(res.headers.get('content-disposition')) ?? fallbackName;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setRefusal(null);
    } catch {
      setRefusal('The PDF could not be downloaded (no answer from the server). Try again.');
    } finally {
      setBusy(false);
    }
  };
  // Every click — plain, Enter, middle, Ctrl/Cmd, Shift or Alt — fetches (T-0469, DL-1735).
  // Chromium handles a modified or middle click on an `<a download>` as a download with
  // `Sec-Fetch-Dest: empty`, so signed out it saved the API's 401 JSON as the PDF; through the
  // fetch a 401 becomes the sign-in round trip in this tab. Opening the link in a new tab from the
  // context menu is a navigation: the API answers it with the sign-in redirect (DL-1607).
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    if (!busy) void download();
  };
  return (
    <>
      {/* A same-origin link the user clicks: allowed by the Fetch Metadata policy (DL-1587); the
          landing page of the sign-in round trip (DL-1607). */}
      <p className="admin-note">
        <a
          href={href}
          download
          onClick={onClick}
          onAuxClick={onClick}
          aria-busy={busy || undefined}
        >
          Download PDF
        </a>{' '}
        of the invoice as issued, with the bank details in use now.
      </p>
      {refusal !== null ? (
        <>
          <p className="refusal" role="alert">
            {refusal}
          </p>
          <p>
            <button type="button" disabled={busy} onClick={() => void download()}>
              Try again
            </button>
          </p>
        </>
      ) : null}
    </>
  );
}

/** NUMERIC text without trailing fractional zeros: 10.0000 → 10, 1.2500 → 1.25 (never 10 → 1). */
export const quantityText = (q: string): string =>
  q.includes('.') ? q.replace(/0+$/, '').replace(/\.$/, '') : q;

const refusalText = (e: unknown): string | null =>
  e instanceof AdminApiError && e.status === 422 && typeof e.body['message'] === 'string'
    ? e.body['message']
    : null;

/**
 * "Approve and post" (T-0132), shown under the journal preview. One Idempotency-Key per screen,
 * so a retry after a lost answer is the same request and can never post twice.
 */
function Approve({
  inv,
  companyId,
  canApprove,
  onApproved,
}: {
  inv: Invoice;
  companyId: string;
  canApprove: boolean;
  onApproved: (a: ApprovedInvoice) => void;
}) {
  const { sales } = useServices();
  const queryClient = useQueryClient();
  const [key] = useState(() => `inv-approve-${crypto.randomUUID()}`);
  const [reason, setReason] = useState('');
  const noteId = useId();
  const reasonId = useId();
  const approve = useMutation({
    mutationFn: (sodException?: { reason: string }) =>
      sales.approveInvoice(companyId, inv.id, key, sodException),
    onSuccess: async (a) => {
      onApproved(a);
      await queryClient.invalidateQueries({ queryKey: ['ar', 'invoice', inv.id] });
      await queryClient.invalidateQueries({ queryKey: ['ar', 'invoices'] });
    },
  });
  useFailureRouting(approve.error);
  if (!canApprove)
    return (
      <p className="admin-note">
        An Approver, a Finance Admin or the Owner approves and posts it. The person who created an
        invoice does not approve it.
      </p>
    );
  const note = approvalNote(inv.approval);
  const smallTeam = inv.approval?.small_team_exception_required === true;
  const blocked = inv.approval !== null && !inv.approval.allowed && !smallTeam;
  const needsReason = smallTeam && reason.trim() === '';
  const refused = approveRefusalText(approve.error);
  return (
    <div className="gl-actions-col">
      {note ? (
        <p id={noteId} className="admin-note">
          {note}
        </p>
      ) : null}
      {smallTeam ? (
        <div className="admin-form">
          <label htmlFor={reasonId}>Why you are approving your own invoice</label>
          <textarea
            id={reasonId}
            rows={2}
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      ) : null}
      <div className="gl-actions">
        <button
          type="button"
          className="primary"
          disabled={blocked || needsReason || approve.isPending}
          {...(note ? { 'aria-describedby': noteId } : {})}
          onClick={() => approve.mutate(smallTeam ? { reason: reason.trim() } : undefined)}
        >
          Approve and post
        </button>
      </div>
      {refused ? (
        <p className="refusal" role="alert">
          {refused}
        </p>
      ) : null}
    </div>
  );
}

/**
 * `companyIdHint` (T-0441, DL-1610): the company named in the page URL — the landing page of a
 * signed-out Salesforce PDF link — used when it is one of the user's companies; otherwise the
 * first company, as before. When it is not the first company, which every other page uses, the
 * page says so before Approve and Download PDF, which run in the hinted company (T-0462,
 * DL-1645, T-0441 security review I-3).
 */
export function InvoicePage({
  invoiceId,
  companyIdHint,
}: {
  invoiceId: string;
  companyIdHint?: string | undefined;
}) {
  const access = useAccess();
  const { sales, env } = useServices();
  const canRead = access.can('ar.read');
  const company = useCompany();
  const named = company.data?.find((c) => c.id === companyIdHint);
  const companyId = (named ?? company.company)?.id ?? '';
  const otherCompany = named && company.company && named.id !== company.company.id;
  const [wantJournal, setWantJournal] = useState(false);
  const [approved, setApproved] = useState<ApprovedInvoice | null>(null);
  const doc = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, companyId],
    queryFn: () => sales.invoice(companyId, invoiceId),
    enabled: canRead && !!companyId,
  });
  const journal = useQuery({
    queryKey: ['ar', 'invoice', invoiceId, 'journal'],
    queryFn: () => sales.journal(companyId, invoiceId),
    enabled: wantJournal && !!companyId,
    retry: false,
  });
  useFailureRouting(doc.error ?? company.error);

  if (access.isPending || (canRead && (company.isPending || doc.isPending)))
    return <Loading what="the invoice" />;
  if (access.isError)
    return (
      <Failure
        heading="We could not check what you may do"
        error={access.error}
        onRetry={() => void access.refetch()}
      />
    );
  if (!canRead)
    return (
      <Forbidden heading="You can't see invoices">
        You do not have access to invoices. {AR_READERS} can see them; ask your Owner if you need
        to.
      </Forbidden>
    );
  if (doc.isError || !doc.data)
    return (
      <Failure
        heading="We could not load this invoice"
        error={doc.error}
        onRetry={() => void doc.refetch()}
      />
    );

  const inv = doc.data;
  const title = inv.invoice_no ? `Invoice ${inv.invoice_no}` : `${STATUS_WORD[inv.status]} invoice`;
  const refused = refusalText(journal.error);
  return (
    <>
      <PageHead
        title={title}
        gloss={`To ${inv.party_name}, issued ${inv.issue_date}, due ${inv.due_date}. Prices ${inv.pricing === 'inclusive' ? 'include' : 'exclude'} GST.`}
      />
      {otherCompany ? (
        <p className="admin-note" role="note" aria-label="Company">
          This invoice is in {named.name}, opened from its link. Other pages show{' '}
          {company.company?.name}.
        </p>
      ) : null}

      <Region heading="Lines">
        <table className="admin-table" aria-label="Invoice lines">
          <thead>
            <tr>
              <th scope="col">Description</th>
              <th scope="col" className="num">
                Quantity
              </th>
              <th scope="col" className="num">
                Unit price
              </th>
              <th scope="col" className="num">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {inv.lines.map((l) => (
              <tr key={l.line_no}>
                <td data-label="Description">{l.description}</td>
                <td data-label="Quantity" className="num">
                  {quantityText(l.quantity)}
                </td>
                <td data-label="Unit price" className="num">
                  <Money value={l.unit_price} />
                </td>
                <td data-label="Amount" className="num">
                  {l.gross ? <Money value={l.gross} /> : 'Priced when approved'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Region>

      <Region heading="Journal">
        {inv.status !== 'draft' && approved ? (
          <p className="admin-state" role="status">
            Approved and posted as {approved.invoice_no ?? inv.invoice_no}. Its journal is in the
            general ledger.
          </p>
        ) : inv.status !== 'draft' ? (
          <p className="admin-note">
            This invoice is {STATUS_WORD[inv.status].toLowerCase()}; its journal is in the general
            ledger.
          </p>
        ) : !wantJournal ? (
          <button type="button" className="primary" onClick={() => setWantJournal(true)}>
            Show me the journal
          </button>
        ) : journal.isPending ? (
          <Loading what="the journal LedgerForce would post" />
        ) : journal.isSuccess ? (
          <>
            <p className="admin-note">
              This is the journal LedgerForce would post when the invoice is approved, from the
              posting engine itself. Nothing is posted yet.
              {journal.data.redirected
                ? ` The date ${journal.data.requested_date} is in a closed period, so it would post on ${journal.data.entry_date}.`
                : ''}
            </p>
            <JournalTable
              journal="preview"
              currency={journal.data.base_currency}
              lines={journal.data.lines.map((l) => ({
                code: l.account_code,
                account: l.account_name,
                gloss: typeGloss(l.account_type),
                ...(l.debit !== '0.0000' ? { debit: l.debit } : { credit: l.credit }),
              }))}
            />
            <Approve
              inv={inv}
              companyId={companyId}
              canApprove={access.can('ar.invoice.approve')}
              onApproved={setApproved}
            />
          </>
        ) : refused ? (
          <p className="refusal" role="alert">
            We could not build the journal: {refused}
          </p>
        ) : (
          <Failure
            heading="We could not build the journal"
            error={journal.error}
            onRetry={() => void journal.refetch()}
          />
        )}
      </Region>
      {inv.status !== 'draft' ? (
        <Region heading="Documents">
          <PdfDownload
            env={env}
            href={`${env.apiBase}/ar/invoices/${encodeURIComponent(inv.id)}/pdf?company_id=${encodeURIComponent(companyId)}`}
            fallbackName={`${inv.invoice_no ?? 'invoice'}.pdf`}
          />
        </Region>
      ) : null}
      {inv.status !== 'draft' ? (
        <InvoicePdfVersions
          invoiceId={inv.id}
          companyId={companyId}
          apiBase={env.apiBase}
          canDownloadEarlier={access.can('ar.invoice.pdf_history.read')}
          canReview={access.can('ar.invoice.pdf_review')}
          canCredit={access.can('ar.credit_note.create')}
        />
      ) : null}
      {inv.status === 'posted' && access.can('ar.receipt.record') ? (
        <PaymentRegion companyId={companyId} invoiceId={inv.id} />
      ) : null}
      {inv.status === 'posted' && access.can('ar.credit_note.create') ? (
        <p className="admin-note">
          <Link to="/sales/credit-notes" search={{ invoice: inv.id }}>
            Issue a credit note
          </Link>
        </p>
      ) : null}
      <p className="admin-note">
        <Link to="/sales/invoices">All invoices</Link>
      </p>
    </>
  );
}

/**
 * T-0537 AC-1: record a payment of this invoice (its customer and the invoice ticked, the open
 * amount filled in). Shown while something is still owed on it.
 */
function PaymentRegion({ companyId, invoiceId }: { companyId: string; invoiceId: string }) {
  const { sales } = useServices();
  const [done, setDone] = useState<PaymentDone | null>(null);
  const [n, setN] = useState(0);
  const items = useQuery({
    queryKey: ['ar', 'open-items', companyId, 'invoice', invoiceId],
    queryFn: () => sales.openItems(companyId),
  });
  const item = items.data?.items.find((i) => i.kind === 'invoice' && i.id === invoiceId);
  if (!done && !item) return null;
  return (
    <Region heading="Record a payment">
      {done ? (
        <div role="status">
          <p className="admin-state">Payment {done.receiptNo ?? ''} recorded.</p>
          {done.unallocated ? <p>{done.unallocated}</p> : null}
        </div>
      ) : null}
      {item ? (
        <RecordPaymentForm
          key={n}
          companyId={companyId}
          party={{ id: item.party_id, name: item.party_name }}
          preselect={item}
          onDone={(d) => {
            setDone(d);
            setN((k) => k + 1);
          }}
        />
      ) : null}
    </Region>
  );
}
