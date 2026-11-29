/**
 * Release a supplier payment batch (T-0087, UC-06 step 2, SS-UC06-10, design §6.2, §6.5 rule 1).
 * Shows who is paid, to which account (masked to the last 3 digits, §6.6), how much, and which
 * bills were left out and why (cooling-off after a bank-detail change, or no verified details).
 * The release button is for people with ap.payment_batch.release; before they press it the screen
 * says when a separation-of-duties rule will stop them (they built the batch, or already gave the
 * first of two releases). Pressing it calls the API, which runs the SoD engine and asks for a
 * fresh step-up: a `step_up_required` answer shows the step-up prompt; a `sod_violation` answer is
 * explained in plain words. Nothing here decides; the API does (P6).
 *
 * Once released, a releaser downloads the bank (ABA) file (T-0154, UC-06 step 3): a POST the API
 * audits (T-0056), saved as a file and never shown, since it holds the full account numbers. The
 * action follows the same rules as the release: hidden without ap.payment_batch.release, a
 * step-up answer shows the prompt, and refusals (including separation-of-duties) are explained.
 *
 * Before it is released, a batch can be cancelled with a reason (T-0241, ADR-0116, SS-UC06-15) by
 * holders of ap.payment_batch.cancel (the AP Clerk who builds batches, an Approver, the Owner).
 * The API asks for a fresh step-up and refuses once a bank file exists or money is recorded as
 * gone; the screen shows the step-up prompt (keeping the typed reason) and explains refusals. A
 * cancelled batch shows who cancelled it, when and why.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Money } from '@ledgerforce/ui';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Failure, Loading, PageHead, useAccess, useFailureRouting } from '../admin/common.tsx';
import { dayLabel, timeLabel } from '../admin/dates.ts';
import { useServices } from '../env.tsx';
import { useApCompany } from './BillsPage.tsx';
import { PaymentsForbidden } from './PaymentBatchesPage.tsx';
import type { Batch } from './payments-client.ts';
import {
  accountLabel,
  bankFileRefusalWords,
  BATCH_STATUS_WORD,
  cancelOutlook,
  cancelRefusalWords,
  exclusionText,
  refusalWords,
  releaseOutlook,
  releaseProgress,
  sodWords,
  STEP_UP_WHY_BANK_FILE,
  STEP_UP_WHY_CANCEL,
  STEP_UP_WHY_RELEASE,
} from './payments-logic.ts';
import { isStepUp, StepUpPrompt, useMutationFailureRouting } from './StepUpPrompt.tsx';

function Region({ heading, children }: { heading: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="admin-block" aria-labelledby={id}>
      <h2 id={id}>{heading}</h2>
      {children}
    </section>
  );
}

export function PaymentBatchPage({ batchId }: { batchId: string }) {
  const access = useAccess();
  const { payments } = useServices();
  const canRead = access.can('ap.read');
  const company = useApCompany();
  const companyId = company.company?.id ?? '';
  const doc = useQuery({
    queryKey: ['ap', 'payment-batch', batchId],
    queryFn: () => payments.batch(companyId, batchId),
    enabled: canRead && !!companyId,
  });
  useFailureRouting(doc.error ?? company.error);

  if (access.isPending || (canRead && (company.isPending || doc.isPending)))
    return <Loading what="the payment batch" />;
  if (access.isError)
    return (
      <Failure
        heading="We could not check what you may do"
        error={access.error}
        onRetry={() => void access.refetch()}
      />
    );
  if (!canRead) return <PaymentsForbidden />;
  if (doc.isError || !doc.data)
    return (
      <Failure
        heading="We could not load this payment batch"
        error={doc.error ?? company.error}
        onRetry={() => void doc.refetch()}
      />
    );
  return <BatchView batch={doc.data} companyId={companyId} can={access.can} />;
}

function BatchView({
  batch,
  companyId,
  can,
}: {
  batch: Batch;
  companyId: string;
  can: (p: string) => boolean;
}) {
  // While the cancel's step-up prompt is shown it is the one main action (P3): Release steps back.
  const [cancelPrompting, setCancelPrompting] = useState(false);
  return (
    <>
      <PageHead
        title={`Payment batch ${batch.batch_no}`}
        gloss={`Pays ${String(batch.payment_count)} bill${batch.payment_count === 1 ? '' : 's'} on ${dayLabel(batch.payment_date)}. Amounts in AUD.`}
      />
      <p className="admin-note">
        <span className="word" data-status={batch.status}>
          {BATCH_STATUS_WORD[batch.status]}
        </span>{' '}
        Total <Money value={batch.total} />
      </p>
      <Release batch={batch} companyId={companyId} can={can} quiet={cancelPrompting} />
      <CancelBatch batch={batch} companyId={companyId} can={can} onPrompting={setCancelPrompting} />
      <BankFile batch={batch} companyId={companyId} can={can} />

      <Region heading="Payments in this batch">
        <table className="admin-table" aria-label="Payments in this batch">
          <thead>
            <tr>
              <th scope="col">Supplier</th>
              <th scope="col">Bill</th>
              <th scope="col">Paid to</th>
              <th scope="col" className="num">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {batch.payments.map((p) => (
              <tr key={p.bill_id}>
                <td data-label="Supplier">{p.party_name ?? 'Unnamed supplier'}</td>
                <td data-label="Bill">
                  <Link to="/purchases/bills/$billId" params={{ billId: p.bill_id }}>
                    {p.bill_no ?? 'Bill'}
                  </Link>
                </td>
                <td data-label="Paid to">
                  {p.bank_account ? accountLabel(p.bank_account) : 'Verified account'}
                </td>
                <td data-label="Amount" className="num">
                  <Money value={p.amount} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Region>

      <Region heading="Left out of this batch">
        {batch.excluded.length === 0 ? (
          <p className="admin-note">Every bill that was due is in this batch.</p>
        ) : (
          <>
            <p className="admin-note">
              These bills were due but are not paid in this batch. They stay due and go into a later
              batch once the reason is cleared.
            </p>
            <table className="admin-table" aria-label="Left out of this batch">
              <thead>
                <tr>
                  <th scope="col">Supplier</th>
                  <th scope="col">Bill</th>
                  <th scope="col">Why</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                </tr>
              </thead>
              <tbody>
                {batch.excluded.map((x) => (
                  <tr key={x.bill_id}>
                    <td data-label="Supplier">{x.party_name ?? 'Unnamed supplier'}</td>
                    <td data-label="Bill">{x.bill_no ?? 'Bill'}</td>
                    <td data-label="Why">{exclusionText(x.reason, x.payable_from)}</td>
                    <td data-label="Amount" className="num">
                      <Money value={x.amount} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Region>
      <p className="admin-note">
        <Link to="/purchases/payment-batches">All payment batches</Link>
      </p>
    </>
  );
}

function Release({
  batch,
  companyId,
  can,
  quiet = false,
}: {
  batch: Batch;
  companyId: string;
  can: (p: string) => boolean;
  /** Another region holds the screen's main action; the release button is then secondary. */
  quiet?: boolean;
}) {
  const { payments, api } = useServices();
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ['auth', 'me'], queryFn: () => api.me() });
  const whyId = useId();
  const [prompting, setPrompting] = useState(false);
  const release = useMutation({
    mutationFn: () => payments.release(companyId, batch.id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['ap', 'payment-batch', batch.id] });
      await queryClient.invalidateQueries({ queryKey: ['ap', 'payment-batches'] });
    },
    onError: (e) => setPrompting(isStepUp(e)),
  });
  useMutationFailureRouting(release.error);
  const outlook = releaseOutlook(batch, me.data?.user_id);
  const two = batch.releases_required === 2;
  const releasedByMe = release.isSuccess && !release.isPending;

  let action: ReactNode;
  if (outlook.why === 'done') action = null;
  else if (!can('ap.payment_batch.release'))
    action = (
      <p className="admin-note">
        An Approver or the Owner releases payment batches. You can see this batch but not release
        it.
      </p>
    );
  else if (prompting && isStepUp(release.error))
    action = (
      <StepUpPrompt
        error={release.error}
        why={STEP_UP_WHY_RELEASE}
        onCancel={() => {
          setPrompting(false);
          release.reset();
        }}
      />
    );
  else {
    const blocked = !outlook.allowed;
    action = (
      <div className="gl-actions-col">
        {blocked && outlook.why !== null ? (
          <p id={whyId} className="admin-note">
            {sodWords(outlook.why)}
          </p>
        ) : null}
        <div className="gl-actions">
          <button
            type="button"
            className={quiet ? 'secondary' : 'primary'}
            disabled={blocked || release.isPending || me.isPending}
            {...(blocked ? { 'aria-describedby': whyId } : {})}
            onClick={() => release.mutate()}
          >
            Release payment batch
          </button>
        </div>
        {release.isError && !isStepUp(release.error) ? (
          <p className="refusal" role="alert">
            {refusalWords(release.error)}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <Region heading="Release">
      <ul className="gl-people" aria-label="People involved">
        <li>Built by {batch.created_by_name ?? 'someone no longer listed'}</li>
        {batch.releases.map((r, i) => (
          <li key={`${r.released_at}-${String(i)}`}>
            Released by {r.released_by_name ?? 'someone no longer listed'}
            {me.data && r.released_by === me.data.user_id ? ' (you)' : ''},{' '}
            {timeLabel(r.released_at)}
          </li>
        ))}
      </ul>
      <p className="admin-note">
        {releaseProgress(batch)}.{' '}
        {two
          ? 'This batch is over the two-person limit, so it needs two different people to release it, neither of them the person who built it.'
          : 'One person who did not build it releases it.'}
      </p>
      {releasedByMe ? (
        <p role="status" className="admin-note">
          You released {batch.batch_no}.{' '}
          {batch.status === 'released'
            ? 'It is released: the bank file can now be made and sent to the bank.'
            : 'It now waits for a second person to release it.'}
        </p>
      ) : null}
      {action}
    </Region>
  );
}

const reasonKey = (batchId: string) => `lf:batch-cancel-reason:${batchId}`;

function readReason(batchId: string): string {
  try {
    return sessionStorage.getItem(reasonKey(batchId)) ?? '';
  } catch {
    return '';
  }
}

function keepReason(batchId: string, reason: string | null): void {
  try {
    if (reason === null) sessionStorage.removeItem(reasonKey(batchId));
    else sessionStorage.setItem(reasonKey(batchId), reason);
  } catch {
    // Storage blocked: the reason is typed again after the step-up.
  }
}

function CancelBatch({
  batch,
  companyId,
  can,
  onPrompting,
}: {
  batch: Batch;
  companyId: string;
  can: (p: string) => boolean;
  onPrompting: (showing: boolean) => void;
}) {
  const { payments } = useServices();
  const queryClient = useQueryClient();
  const reasonId = useId();
  const helpId = useId();
  const [reason, setReason] = useState(() => readReason(batch.id));
  const [key] = useState(() => crypto.randomUUID());
  const [prompting, setPrompting] = useState(false);
  const cancel = useMutation({
    mutationFn: () => payments.cancel(companyId, batch.id, reason, key),
    onSuccess: async () => {
      keepReason(batch.id, null);
      await queryClient.invalidateQueries({ queryKey: ['ap', 'payment-batch', batch.id] });
      await queryClient.invalidateQueries({ queryKey: ['ap', 'payment-batches'] });
    },
    onError: (e) => setPrompting(isStepUp(e)),
  });
  useMutationFailureRouting(cancel.error);
  const outlook = cancelOutlook(batch, can);
  const showingPrompt = outlook === 'offer' && prompting && isStepUp(cancel.error);
  useEffect(() => {
    onPrompting(showingPrompt);
  }, [onPrompting, showingPrompt]);

  let body: ReactNode;
  if (outlook === 'cancelled') {
    const c = batch.cancellation;
    body = (
      <>
        {cancel.isSuccess ? (
          <p role="status" className="admin-note">
            You cancelled {batch.batch_no}. Its bills and refunds go into the next payment batch.
          </p>
        ) : null}
        <p className="admin-note">
          {c
            ? `Cancelled by ${c.cancelled_by_name ?? 'someone no longer listed'}, ${timeLabel(c.cancelled_at)}. Reason: ${c.reason}`
            : 'This batch was cancelled.'}
        </p>
        {c && c.release_count > 0 ? (
          <p className="admin-note">
            {c.release_count === 1
              ? 'The release given before it was cancelled no longer counts.'
              : `The ${String(c.release_count)} releases given before it was cancelled no longer count.`}
          </p>
        ) : null}
        <p className="admin-note">
          Nothing was paid from this batch. Its bills and refunds go into the next batch, and a
          refund it held can now be cancelled.
        </p>
      </>
    );
  } else if (outlook === 'too_late')
    body = (
      <p className="admin-note">
        A released batch can no longer be cancelled: its bank file may already be with the bank. If
        a payment has to be stopped, contact your bank.
      </p>
    );
  else if (outlook === 'not_allowed')
    body = (
      <p className="admin-note">
        The AP Clerk, an Approver or the Owner can cancel a batch before it is released. You can see
        this batch but not cancel it.
      </p>
    );
  else if (prompting && isStepUp(cancel.error))
    body = (
      <StepUpPrompt
        error={cancel.error}
        why={STEP_UP_WHY_CANCEL}
        onLeave={() => keepReason(batch.id, reason)}
        onCancel={() => {
          setPrompting(false);
          cancel.reset();
        }}
      />
    );
  else
    body = (
      <form
        className="gl-actions-col"
        onSubmit={(e) => {
          e.preventDefault();
          cancel.mutate();
        }}
      >
        <div className="field">
          <label htmlFor={reasonId}>Why you are cancelling it</label>
          <p id={helpId} className="admin-note">
            Cancelling pays nothing.{' '}
            {batch.releases.length > 0 ? 'The release already given no longer counts, and ' : ''}
            its bills and refunds go into the next batch, which needs its own releases.
          </p>
          <textarea
            id={reasonId}
            aria-describedby={helpId}
            required
            maxLength={500}
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <div className="gl-actions">
          <button
            type="submit"
            className="secondary"
            disabled={cancel.isPending || reason.trim() === ''}
          >
            Cancel payment batch
          </button>
        </div>
        {cancel.isError && !isStepUp(cancel.error) ? (
          <p className="refusal" role="alert">
            {cancelRefusalWords(cancel.error)}
          </p>
        ) : null}
      </form>
    );

  return <Region heading="Cancel this batch">{body}</Region>;
}

/** Hands the browser the file to save; the bytes are never read or shown here. */
function saveFile(fileName: string, content: Blob): void {
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

function BankFile({
  batch,
  companyId,
  can,
}: {
  batch: Batch;
  companyId: string;
  can: (p: string) => boolean;
}) {
  const { payments } = useServices();
  const [prompting, setPrompting] = useState(false);
  const [made, setMade] = useState<{ fileName: string; at: string } | null>(null);
  const file = useMutation({
    mutationFn: () => payments.abaFile(companyId, batch.id, batch.batch_no),
    onMutate: () => setMade(null),
    onSuccess: (f) => {
      saveFile(f.fileName, f.content);
      setMade({ fileName: f.fileName, at: new Date().toISOString() });
    },
    onError: (e) => setPrompting(isStepUp(e)),
  });
  useMutationFailureRouting(file.error);

  let body: ReactNode;
  if (batch.status === 'cancelled')
    body = <p className="admin-note">This batch was cancelled, so it has no bank file.</p>;
  else if (batch.status !== 'released')
    body = (
      <p className="admin-note">
        The bank file can be made once the batch is released. It is the file you upload to your
        bank’s business banking to make the payments.
      </p>
    );
  else if (!can('ap.payment_batch.release'))
    body = (
      <p className="admin-note">
        An Approver or the Owner downloads the bank file. It holds full account numbers, so only the
        people who release payments can have it.
      </p>
    );
  else if (prompting && isStepUp(file.error))
    body = (
      <StepUpPrompt
        error={file.error}
        why={STEP_UP_WHY_BANK_FILE}
        onCancel={() => {
          setPrompting(false);
          file.reset();
        }}
      />
    );
  else
    body = (
      <div className="gl-actions-col">
        <p className="admin-note">
          The bank file (ABA) holds the full account numbers of everyone paid in this batch. Upload
          it to your bank’s business banking; do not email it or keep copies. Each download is
          recorded in the audit log.
        </p>
        <div className="gl-actions">
          <button
            type="button"
            className="primary"
            disabled={file.isPending}
            onClick={() => file.mutate()}
          >
            Download the bank file
          </button>
        </div>
        {made ? (
          <p role="status" className="admin-note">
            Bank file made: {made.fileName}, saved to your downloads at {timeLabel(made.at)}. The
            download is recorded in the audit log.
          </p>
        ) : null}
        {file.isError && !isStepUp(file.error) ? (
          <p className="refusal" role="alert">
            {bankFileRefusalWords(file.error)}
          </p>
        ) : null}
      </div>
    );

  return <Region heading="Bank file">{body}</Region>;
}
