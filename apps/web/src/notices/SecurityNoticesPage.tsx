/**
 * Failed security notices (SS-PLAT-161, T-0209, ADR-0097, design §6.5 rule 2): the emails about a
 * remittance account or supplier bank-detail change that LedgerForce could not deliver. The
 * dispatcher keeps retrying (every 6 hours at most, never giving up); this list puts them in
 * front of a person with what went wrong and a one-click Retry now, which sends the notice at
 * the next dispatch (within a minute). Reading needs security_notices.read (Owner, Finance Admin,
 * Auditor); retrying needs security_notices.retry (Owner, Finance Admin). Recipients arrive
 * masked; account numbers show the last 3 digits only.
 *
 * SS-PLAT-243 (T-0219, ADR-0127, RQ-0209): below the list, the notices that had nobody to go to
 * ("Not sent: no address on record"), with why and what to do instead. They are never sent to a
 * contact added later; the link goes to the supplier's Account in Salesforce (where contacts are
 * kept) or to People and roles.
 *
 * SS-PLAT-250 (T-0289, ADR-0129, RQ-0211): the Owner or a Finance Admin records how each of those
 * changes was confirmed another way ("Record how you confirmed it", a note, Acknowledge; a fresh
 * Idempotency-Key per press). The row then says who, when and how; it cannot be withdrawn. The
 * person who asked for the change is refused (the API says so). Needs security_notices.acknowledge.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ME_KEY } from '../Shell.tsx';
import { useServices } from '../env.tsx';
import {
  Empty,
  Failure,
  Forbidden,
  Loading,
  PageHead,
  useAccess,
  useFailureRouting,
} from '../admin/common.tsx';
import { AdminApiError } from '../admin/client.ts';
import { timeLabel } from '../admin/dates.ts';
import {
  createNoticesClient,
  type FailedNotice,
  type NoRecipientNotice,
  type NoticesClient,
} from './client.ts';
import {
  acknowledgeMessageFor,
  acknowledgementLine,
  audienceLabel,
  explainFailure,
  NOTICE_READERS,
  NOTE_MAX,
  needsSmallTeamException,
  notePreflight,
  NOTICE_RETRIERS,
  noticeLabel,
  notSentAdvice,
  notSentReason,
  retryMessageFor,
  salesforceLink,
} from './logic.ts';

const TITLE = 'Failed security notices';
const GLOSS =
  'Emails about a changed bank account that LedgerForce could not deliver. It keeps trying every few hours; you can send one again now once the problem is fixed.';
const KEY = ['security-notices', 'failed'] as const;

export function SecurityNoticesPage() {
  const access = useAccess();
  const { env } = useServices();
  const client = useMemo(() => createNoticesClient(env), [env]);
  const queryClient = useQueryClient();
  const canRead = access.can('security_notices.read');
  const canRetry = access.can('security_notices.retry');
  const list = useQuery({ queryKey: KEY, queryFn: () => client.failed(), enabled: canRead });
  const [done, setDone] = useState<string | null>(null);
  const retry = useMutation({
    // A fresh Idempotency-Key per press (ADR-0097); the route is idempotent by state.
    mutationFn: (n: FailedNotice) =>
      client.retry(n.kind, n.id, `security-notice-retry-${crypto.randomUUID()}`),
    onSuccess: (n) => {
      setDone(`The notice to ${n.recipient} will be sent within a minute.`);
      queryClient.setQueryData<{ notices: FailedNotice[] }>(KEY, (old) =>
        old ? { notices: old.notices.map((x) => (x.id === n.id ? n : x)) } : old,
      );
    },
    onMutate: () => setDone(null),
  });
  useFailureRouting(list.error ?? retry.error);

  let body;
  if (access.isPending) body = <Loading what="your access" />;
  else if (access.isError)
    body = (
      <Failure
        heading="We could not check what you may do"
        error={access.error}
        onRetry={() => void access.refetch()}
      />
    );
  else if (!canRead)
    body = (
      <Forbidden heading="You can't see this list">
        {NOTICE_READERS} can see failed security notices. Ask your Owner if you need to.
      </Forbidden>
    );
  else if (list.isPending) body = <Loading what="the failed notices" />;
  else if (list.isError)
    body = (
      <Failure
        heading="We could not load the failed notices"
        error={list.error}
        onRetry={() => void list.refetch()}
      />
    );
  else if (list.data.notices.length === 0)
    body = (
      <Empty heading="No failed security notices">
        No email about a changed bank account is waiting to be tried again.
      </Empty>
    );
  else
    body = (
      <div className="admin-block">
        {canRetry ? null : <p className="admin-note">{NOTICE_RETRIERS} can retry a notice.</p>}
        <p role="status" className="admin-note">
          {done ?? ''}
        </p>
        {retry.error && !(retry.error instanceof AdminApiError && retry.error.status === 401) ? (
          <p className="refusal" role="alert">
            {retryMessageFor(retry.error)}
          </p>
        ) : null}
        <table className="admin-table" aria-label="Failed security notices">
          <thead>
            <tr>
              <th scope="col">Notice</th>
              <th scope="col">Sent to</th>
              <th scope="col">Tries</th>
              <th scope="col">What went wrong</th>
              <th scope="col">Next try</th>
              {canRetry ? <th scope="col">Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {list.data.notices.map((n) => {
              const label = noticeLabel(n);
              return (
                <tr key={`${n.kind}-${n.id}`}>
                  <td data-label="Notice">
                    {label}
                    <div className="muted">Since {timeLabel(n.created_at)}</div>
                  </td>
                  <td data-label="Sent to">
                    {n.recipient}
                    <div className="muted">{audienceLabel(n)}</div>
                  </td>
                  <td data-label="Tries" className="num">
                    {n.attempts}
                  </td>
                  <td data-label="What went wrong">
                    {explainFailure(n)}
                    {n.last_smtp_code !== null || n.last_error_message ? (
                      <div className="muted code">
                        {[n.last_smtp_code, n.last_error_code].filter((x) => x !== null).join(' ')}
                        {n.last_error_message ? `: ${n.last_error_message}` : ''}
                      </div>
                    ) : null}
                    <div className="muted">Last tried {timeLabel(n.last_attempt_at)}</div>
                  </td>
                  <td data-label="Next try">
                    {n.retry_requested ? (
                      <span className="word" data-status="retried">
                        Will be sent within a minute
                      </span>
                    ) : (
                      timeLabel(n.next_attempt_at)
                    )}
                  </td>
                  {canRetry ? (
                    <td data-label="Action">
                      {n.retry_requested ? null : (
                        <button
                          type="button"
                          aria-label={`Retry now: ${label}`}
                          disabled={retry.isPending}
                          onClick={() => retry.mutate(n)}
                        >
                          Retry now
                        </button>
                      )}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );

  return (
    <>
      <PageHead title={TITLE} gloss={GLOSS} />
      {body}
      {canRead && !access.isPending && !access.isError ? (
        <NotSent client={client} canAcknowledge={access.can('security_notices.acknowledge')} />
      ) : null}
    </>
  );
}

const NOT_SENT = 'Not sent: no address on record';
const NOT_SENT_KEY = ['security-notices', 'no-recipient'] as const;
const NOTE_LABEL = 'How did you confirm the change?';

const keyOf = (n: Pick<NoRecipientNotice, 'kind' | 'id'>) => `${n.kind}-${n.id}`;

/** The supplier's Account in Salesforce, linked only on a Salesforce host (T-0300 m-4). */
function SalesforceLink({ url, context }: { url: string | null; context: string }) {
  const link = salesforceLink(url);
  return 'href' in link ? (
    <a href={link.href} target="_blank" rel="noreferrer noopener">
      Open {context || 'the supplier'} in Salesforce
    </a>
  ) : (
    <span className="muted">{link.text}</span>
  );
}

/**
 * Notices with nobody on record to receive them (T-0219), and how each change was confirmed
 * (T-0289). Shown only when there are some.
 */
function NotSent({ client, canAcknowledge }: { client: NoticesClient; canAcknowledge: boolean }) {
  const headingId = useId();
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: NOT_SENT_KEY, queryFn: () => client.noRecipient() });
  const [open, setOpen] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const acknowledge = useMutation({
    // A fresh Idempotency-Key per press (ADR-0129); the route is idempotent by state.
    mutationFn: (v: { n: NoRecipientNotice; note: string; exceptionReason?: string }) =>
      client.acknowledge(
        v.n.kind,
        v.n.id,
        v.note,
        `security-notice-acknowledge-${crypto.randomUUID()}`,
        v.exceptionReason ? { reason: v.exceptionReason } : undefined,
      ),
    onMutate: () => setDone(null),
    onSuccess: (n) => {
      setOpen(null);
      setDone(`Recorded how the change to ${n.context || 'the supplier'} was confirmed.`);
      queryClient.setQueryData<{ notices: NoRecipientNotice[] }>(NOT_SENT_KEY, (old) =>
        old ? { notices: old.notices.map((x) => (keyOf(x) === keyOf(n) ? n : x)) } : old,
      );
      // The shell alert counts unacknowledged notices (/auth/me).
      void queryClient.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  useFailureRouting(list.error ?? acknowledge.error);
  if (list.isPending) return <Loading what="the notices not sent" />;
  if (list.isError)
    return (
      <Failure
        heading="We could not load the notices not sent"
        error={list.error}
        onRetry={() => void list.refetch()}
      />
    );
  if (list.data.notices.length === 0) return null;
  return (
    <section className="admin-block" aria-labelledby={headingId}>
      <h2 id={headingId}>{NOT_SENT}</h2>
      <p className="admin-note">
        Nobody was on record to receive these emails, so nobody was told. LedgerForce never sends
        them to a contact added later: that person did not know the old bank details. Confirm each
        change another way, then record how.
      </p>
      {canAcknowledge ? null : (
        <p className="admin-note">{NOTICE_RETRIERS} can record how a change was confirmed.</p>
      )}
      <p role="status" className="admin-note">
        {done ?? ''}
      </p>
      <table className="admin-table" aria-label={NOT_SENT}>
        <thead>
          <tr>
            <th scope="col">Notice</th>
            <th scope="col">Why not sent</th>
            <th scope="col">What to do</th>
            <th scope="col">Confirmed</th>
          </tr>
        </thead>
        <tbody>
          {list.data.notices.map((n) => (
            <tr key={keyOf(n)}>
              <td data-label="Notice">
                {noticeLabel(n)}
                <div className="muted">{timeLabel(n.created_at)}</div>
              </td>
              <td data-label="Why not sent">{notSentReason(n)}</td>
              <td data-label="What to do">
                {notSentAdvice(n)}
                <div>
                  {n.kind === 'remittance_account_changed' ? (
                    <Link to="/settings/users">People and roles</Link>
                  ) : (
                    <SalesforceLink url={n.salesforce_account_url} context={n.context} />
                  )}
                </div>
              </td>
              <td data-label="Confirmed">
                {n.acknowledgement ? (
                  <>
                    <span className="word" data-status="confirmed">
                      Confirmed
                    </span>
                    <div>{acknowledgementLine(n.acknowledgement)}</div>
                    <div className="muted ack-note">{n.acknowledgement.note}</div>
                  </>
                ) : open === keyOf(n) ? (
                  <AcknowledgeForm
                    pending={acknowledge.isPending}
                    error={acknowledge.error}
                    onCancel={() => {
                      acknowledge.reset();
                      setOpen(null);
                    }}
                    onSubmit={(note, exceptionReason) =>
                      acknowledge.mutate({
                        n,
                        note,
                        ...(exceptionReason ? { exceptionReason } : {}),
                      })
                    }
                  />
                ) : (
                  <>
                    <span className="muted">Not confirmed yet</span>
                    {canAcknowledge ? (
                      <div>
                        <button
                          type="button"
                          aria-label={`Record how you confirmed it: ${noticeLabel(n)}`}
                          onClick={() => {
                            acknowledge.reset();
                            setDone(null);
                            setOpen(keyOf(n));
                          }}
                        >
                          Record how you confirmed it
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** The note and the Acknowledge button; a short note is caught before anything is sent. */
function AcknowledgeForm({
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  pending: boolean;
  error: unknown;
  onCancel: () => void;
  onSubmit: (note: string, exceptionReason?: string) => void;
}) {
  const id = useId();
  const hintId = useId();
  const reasonId = useId();
  const [reason, setReason] = useState('');
  // Small-team mode: the API asks the requester for a recorded exception (T-0289 secfix).
  const exceptionAsked = needsSmallTeamException(error);
  const ref = useRef<HTMLTextAreaElement>(null);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => ref.current?.focus(), []);
  const refusal =
    error && !(error instanceof AdminApiError && error.status === 401)
      ? acknowledgeMessageFor(error)
      : null;
  const message = problem ?? refusal;
  return (
    <form
      className="admin-form inline"
      onSubmit={(e) => {
        e.preventDefault();
        const p =
          notePreflight(note) ??
          (exceptionAsked && reason.trim() === ''
            ? 'Say why you are confirming your own change; it is kept as a recorded exception.'
            : null);
        setProblem(p);
        if (p === null) onSubmit(note.trim(), exceptionAsked ? reason.trim() : undefined);
      }}
    >
      <label htmlFor={id}>{NOTE_LABEL}</label>
      <p id={hintId} className="muted">
        Leave out account and phone numbers. Everyone who can see this list reads the note.
      </p>
      <textarea
        id={id}
        ref={ref}
        aria-describedby={hintId}
        rows={3}
        maxLength={NOTE_MAX}
        value={note}
        placeholder="For example: phoned them on the number we had before the change"
        onChange={(e) => {
          setNote(e.target.value);
          setProblem(null);
        }}
      />
      {message ? (
        <p className="refusal" role="alert">
          {message}
        </p>
      ) : null}
      {exceptionAsked ? (
        <>
          <label htmlFor={reasonId}>Why are you confirming your own change?</label>
          <textarea
            id={reasonId}
            rows={2}
            maxLength={2000}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setProblem(null);
            }}
          />
        </>
      ) : null}
      <div>
        <button type="submit" className="primary" disabled={pending}>
          Acknowledge
        </button>{' '}
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
