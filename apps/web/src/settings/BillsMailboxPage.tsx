/**
 * Settings → Bills mailbox (T-0237, SS-PLAT-209, UC-05, ADR-0111, ADR-0105, ADR-0099, DL-0996).
 * How supplier bills reach the company by email:
 * - the inbound address (`bills-…@domain`) others forward bills to: copy it, create or replace it
 *   after a fresh sign-in (whoever knows it can put bills in the inbox); read-only users see it
 *   masked;
 * - the mailbox LedgerForce reads: its status in plain words (the API sends fixed classes, never
 *   server text), Test connection, and Reconnect when Microsoft or Google refused the sign-in;
 * - connect a mailbox: sign in with Microsoft 365 / Google (only providers this install set up),
 *   or an IMAP server with a password (after a fresh sign-in; the password is never shown again).
 * The OAuth callback comes back here with `?mailbox=connected` / `?mailbox_error=<code>`: said
 * once, then removed from the address bar. The browser only follows an https sign-in URL of the
 * two providers. The API decides every rule; this screen only says what it answers.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  Failure,
  Forbidden,
  Loading,
  PageHead,
  Refusal,
  useAccess,
  useFailureRouting,
} from '../admin/common.tsx';
import { AdminApiError } from '../admin/client.ts';
import { useServices } from '../env.tsx';
import { isStepUp, StepUpPrompt, useMutationFailureRouting } from '../purchases/StepUpPrompt.tsx';
import { useCompany } from '../sales/InvoicesPage.tsx';
import {
  createSettingsClient,
  type BillsMailbox,
  type BillsMailboxView,
  type MailboxProvider,
} from './client.ts';
import {
  callbackNotice,
  isProviderAuthorizationUrl,
  mailboxRefusalText,
  mailboxTitle,
  needsReconnect,
  providerName,
  statusText,
  testResultText,
} from './mailbox-logic.ts';

const TITLE = 'Bills mailbox';
const GLOSS =
  'How supplier bills reach LedgerForce by email: an address to forward them to, and a mailbox LedgerForce reads. Bills arrive in the Bills inbox.';
const ADDRESS_WHY =
  'Anyone who knows this address can send bills into your inbox, so LedgerForce asks you to confirm your sign-in before it creates or replaces it.';
const MAILBOX_WHY =
  'LedgerForce will read your company’s mail with these details, so it asks you to confirm your sign-in before you change the mailbox.';
const MANAGERS = 'Only the Owner or a Finance Admin can change this.';
const newKey = () => `bills-mailbox-${crypto.randomUUID()}`;
const queryKey = (companyId: string) => ['setup', 'bills-mailbox', companyId];

/** A refusal in this screen's words where it has them, else the shared wording. */
function Said({ error }: { error: unknown }) {
  const text =
    error instanceof AdminApiError ? mailboxRefusalText(error.code, error.body['message']) : null;
  if (!text) return <Refusal error={error} />;
  return (
    <p className="refusal" role="alert">
      {text}
    </p>
  );
}

function useClient() {
  const { env } = useServices();
  return useMemo(() => createSettingsClient(env), [env]);
}

function AddressSection({
  v,
  companyId,
  canManage,
}: {
  v: BillsMailboxView;
  companyId: string;
  canManage: boolean;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const ids = { h: useId(), note: useId() };
  const [confirming, setConfirming] = useState(false);
  const [prompting, setPrompting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const a = v.inbound_address;
  const rotate = useMutation({
    // A new key per attempt: a refused or step-up attempt changed nothing.
    mutationFn: () => client.rotateInboundAddress(companyId, a?.id ?? null, newKey()),
    onSuccess: async (r) => {
      setConfirming(false);
      setNotice(
        a
          ? `New address in use: ${r.inbound_address.address}. The old one no longer accepts bills; change any forwarding rule that used it.`
          : `Address created: ${r.inbound_address.address}.`,
      );
      await queryClient.invalidateQueries({ queryKey: queryKey(companyId) });
    },
    onError: (e) => setPrompting(isStepUp(e)),
  });
  useMutationFailureRouting(rotate.error);

  const copy = () => {
    if (!a) return;
    navigator.clipboard
      .writeText(a.address)
      .then(() => setNotice('Address copied.'))
      .catch(() => setNotice('Copying did not work here: select the address and copy it.'));
  };

  let body;
  if (prompting && isStepUp(rotate.error))
    body = (
      <StepUpPrompt
        error={rotate.error}
        why={ADDRESS_WHY}
        onCancel={() => {
          setPrompting(false);
          rotate.reset();
        }}
      />
    );
  else if (!v.inbound_configured)
    body = (
      <p className="admin-note">
        Receiving bills by email forwarding is not set up on this LedgerForce server. Ask whoever
        runs it, or connect a mailbox below.
      </p>
    );
  else
    body = (
      <>
        {a ? (
          <p className="admin-note" id={ids.note}>
            Forward bills to <strong className="mailbox-address">{a.address}</strong>. Bills sent
            there appear in the Bills inbox.
          </p>
        ) : (
          <p className="admin-note" id={ids.note}>
            No address yet. Create one, then forward bills to it from your own mailbox.
          </p>
        )}
        {notice ? (
          <p className="done mailbox-address" role="status">
            {notice}
          </p>
        ) : null}
        {!canManage ? (
          <p className="admin-note">
            {a?.masked ? 'Part of the address is hidden. ' : ''}
            {MANAGERS}
          </p>
        ) : confirming ? (
          <div className="admin-form">
            <p className="admin-note">
              The current address stops working at once: bills sent to it are refused. Change any
              forwarding rule that uses it.
            </p>
            <div className="gl-actions">
              <button
                type="button"
                className="secondary"
                disabled={rotate.isPending}
                onClick={() => rotate.mutate()}
              >
                Yes, replace it
              </button>
              <button type="button" className="secondary" onClick={() => setConfirming(false)}>
                Keep the current address
              </button>
            </div>
          </div>
        ) : (
          <div className="gl-actions">
            {a ? (
              <>
                <button type="button" className="secondary" onClick={copy}>
                  Copy the address
                </button>
                <button type="button" className="secondary" onClick={() => setConfirming(true)}>
                  Replace the address
                </button>
              </>
            ) : (
              <button
                type="button"
                className="secondary"
                aria-describedby={ids.note}
                disabled={rotate.isPending}
                onClick={() => rotate.mutate()}
              >
                Create the address
              </button>
            )}
          </div>
        )}
        {rotate.isError && !isStepUp(rotate.error) ? <Said error={rotate.error} /> : null}
      </>
    );
  return (
    <section className="admin-block" aria-labelledby={ids.h}>
      <h2 id={ids.h}>Address for forwarded bills</h2>
      {body}
    </section>
  );
}

/** Starts the provider sign-in (ADR-0105 rule 3) and leaves for it; step-up stays on the page. */
function useOAuthStart(companyId: string) {
  const client = useClient();
  const { env } = useServices();
  const [prompting, setPrompting] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const start = useMutation({
    mutationFn: (input: { provider: MailboxProvider; username: string; folder: string }) =>
      client.startMailboxOAuth(companyId, input, newKey()),
    onSuccess: (r) => {
      if (isProviderAuthorizationUrl(r.authorization_url)) env.goExternal(r.authorization_url);
      else setRefused('LedgerForce received an unexpected sign-in address and did not follow it.');
    },
    onError: (e) => setPrompting(isStepUp(e)),
  });
  useMutationFailureRouting(start.error);
  return { start, prompting, setPrompting, refused };
}

function ReadingSection({
  active,
  earlier,
  companyId,
  canManage,
}: {
  active: BillsMailbox | null;
  earlier: number;
  companyId: string;
  canManage: boolean;
}) {
  const client = useClient();
  const ids = { h: useId() };
  const [result, setResult] = useState<string | null>(null);
  const test = useMutation({
    mutationFn: () => client.testMailbox(companyId, newKey()),
    onMutate: () => setResult(null),
    onSuccess: (r) => setResult(testResultText(r.result)),
  });
  useFailureRouting(test.error);
  const oauth = useOAuthStart(companyId);

  let body;
  if (oauth.prompting && isStepUp(oauth.start.error))
    body = (
      <StepUpPrompt
        error={oauth.start.error}
        why={MAILBOX_WHY}
        onCancel={() => {
          oauth.setPrompting(false);
          oauth.start.reset();
        }}
      />
    );
  else if (!active)
    body = (
      <p className="admin-note">
        No mailbox yet. Bills reach LedgerForce only through the address above until you connect
        one.
      </p>
    );
  else
    body = (
      <>
        <p className="admin-note">
          <strong>{mailboxTitle(active)}</strong>, folder {active.folder}.
        </p>
        <p className="admin-note">{statusText(active)}</p>
        {earlier > 0 ? (
          <p className="admin-note">
            {`It replaced ${earlier === 1 ? 'an earlier mailbox' : `${String(earlier)} earlier mailboxes`}, which LedgerForce no longer reads.`}
          </p>
        ) : null}
        {canManage ? (
          <div className="gl-actions">
            {needsReconnect(active) && active.provider ? (
              <button
                type="button"
                className="secondary"
                disabled={oauth.start.isPending}
                onClick={() => {
                  if (active.provider)
                    oauth.start.mutate({
                      provider: active.provider,
                      username: active.username,
                      folder: active.folder,
                    });
                }}
              >
                Reconnect with {providerName(active.provider)}
              </button>
            ) : null}
            <button
              type="button"
              className="secondary"
              disabled={test.isPending}
              onClick={() => test.mutate()}
            >
              Test connection
            </button>
          </div>
        ) : null}
        {test.isPending ? <p className="admin-note">Testing…</p> : null}
        {result ? (
          <p className="admin-note" role="status">
            {result}
          </p>
        ) : null}
        {test.isError ? <Said error={test.error} /> : null}
        {oauth.start.isError && !isStepUp(oauth.start.error) ? (
          <Said error={oauth.start.error} />
        ) : null}
        {oauth.refused ? (
          <p className="refusal" role="alert">
            {oauth.refused}
          </p>
        ) : null}
      </>
    );
  return (
    <section className="admin-block" aria-labelledby={ids.h}>
      <h2 id={ids.h}>Mailbox LedgerForce reads</h2>
      {body}
    </section>
  );
}

function ConnectSection({ v, companyId }: { v: BillsMailboxView; companyId: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const ids = {
    h: useId(),
    email: useId(),
    folder: useId(),
    host: useId(),
    user: useId(),
    pass: useId(),
    pwh: useId(),
    note: useId(),
  };
  const [email, setEmail] = useState('');
  const [folder, setFolder] = useState('INBOX');
  const [host, setHost] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [missing, setMissing] = useState<string | null>(null);
  const [prompting, setPrompting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const oauth = useOAuthStart(companyId);
  const save = useMutation({
    mutationFn: () =>
      client.savePasswordMailbox(
        companyId,
        {
          host: host.trim(),
          username: (user.trim() || email).trim(),
          password,
          folder: folder.trim() || 'INBOX',
        },
        newKey(),
      ),
    onSuccess: async (r) => {
      setPassword('');
      setNotice(
        r.replayed
          ? 'Mailbox saved already: nothing changed.'
          : 'Mailbox saved. LedgerForce checks it within a few minutes; use Test connection to check now.',
      );
      await queryClient.invalidateQueries({ queryKey: queryKey(companyId) });
    },
    onError: (e) => setPrompting(isStepUp(e)),
  });
  useMutationFailureRouting(save.error);

  if (prompting && isStepUp(save.error))
    return (
      <StepUpPrompt
        error={save.error}
        why={MAILBOX_WHY}
        onCancel={() => {
          setPrompting(false);
          save.reset();
        }}
      />
    );
  if (oauth.prompting && isStepUp(oauth.start.error))
    return (
      <StepUpPrompt
        error={oauth.start.error}
        why={MAILBOX_WHY}
        onCancel={() => {
          oauth.setPrompting(false);
          oauth.start.reset();
        }}
      />
    );

  const needEmail = () => {
    if (email.trim() !== '') return true;
    setMissing('Enter the mailbox email address.');
    return false;
  };
  return (
    <section className="admin-block" aria-labelledby={ids.h}>
      <h2 id={ids.h}>Connect a mailbox</h2>
      <p className="admin-note" id={ids.note}>
        Connecting a mailbox replaces the one LedgerForce reads now. LedgerForce only reads: it
        never deletes, moves or marks mail.
      </p>
      {!v.kms_configured ? (
        <p className="refusal" role="alert">
          This LedgerForce server has no key service set up, so it cannot store a mailbox password
          or sign-in. Ask whoever runs it.
        </p>
      ) : null}
      <div className="admin-form">
        <label htmlFor={ids.email}>Mailbox email address</label>
        <input
          id={ids.email}
          type="email"
          autoComplete="off"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setMissing(null);
          }}
        />
        <label htmlFor={ids.folder}>Folder</label>
        <input id={ids.folder} value={folder} onChange={(e) => setFolder(e.target.value)} />
        {missing ? <p className="refusal">{missing}</p> : null}
        {v.oauth_providers.length > 0 ? (
          <div className="gl-actions">
            {v.oauth_providers.map((p) => (
              <button
                key={p}
                type="button"
                className="secondary"
                aria-describedby={ids.note}
                disabled={!v.kms_configured || oauth.start.isPending}
                onClick={() => {
                  if (needEmail())
                    oauth.start.mutate({
                      provider: p,
                      username: email.trim(),
                      folder: folder.trim() || 'INBOX',
                    });
                }}
              >
                Sign in with {providerName(p)}
              </button>
            ))}
          </div>
        ) : null}
        {oauth.start.isError && !isStepUp(oauth.start.error) ? (
          <Said error={oauth.start.error} />
        ) : null}
        {oauth.refused ? (
          <p className="refusal" role="alert">
            {oauth.refused}
          </p>
        ) : null}
      </div>
      <form
        className="admin-form"
        noValidate
        aria-labelledby={ids.pwh}
        onSubmit={(e) => {
          e.preventDefault();
          if (needEmail()) save.mutate();
        }}
      >
        <h3 id={ids.pwh}>Or use a mail server with a password (IMAP)</h3>
        <p className="admin-note">
          LedgerForce connects securely on port 993 to the server’s public name. Microsoft 365 no
          longer accepts passwords: sign in with Microsoft 365 instead.
        </p>
        <label htmlFor={ids.host}>Mail server (IMAP)</label>
        <input
          id={ids.host}
          autoComplete="off"
          placeholder="imap.example.com"
          value={host}
          onChange={(e) => setHost(e.target.value)}
        />
        <label htmlFor={ids.user}>User name, if not the email address</label>
        <input
          id={ids.user}
          autoComplete="off"
          value={user}
          onChange={(e) => setUser(e.target.value)}
        />
        <label htmlFor={ids.pass}>Password</label>
        <input
          id={ids.pass}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button
          type="submit"
          className="primary"
          disabled={!v.kms_configured || save.isPending || host.trim() === '' || password === ''}
        >
          Save with password
        </button>
        {notice ? (
          <p className="done" role="status">
            {notice}
          </p>
        ) : null}
        {save.isError && !isStepUp(save.error) ? <Said error={save.error} /> : null}
      </form>
    </section>
  );
}

export function BillsMailboxPage({
  search,
}: {
  search: { mailbox?: string | undefined; mailbox_error?: string | undefined };
}) {
  const access = useAccess();
  const client = useClient();
  const navigate = useNavigate();
  const canRead = access.can('settings.read');
  const canManage = access.can('settings.setup.manage');
  const company = useCompany();
  const companyId = company.company?.id ?? '';
  // The callback outcome is said once; the address bar loses it so a reload does not repeat it.
  const [outcome] = useState(() => callbackNotice(search));
  const hasOutcome = search.mailbox !== undefined || search.mailbox_error !== undefined;
  useEffect(() => {
    if (hasOutcome) void navigate({ to: '/settings/bills-mailbox', search: {}, replace: true });
  }, [hasOutcome, navigate]);
  const view = useQuery({
    queryKey: queryKey(companyId),
    queryFn: () => client.billsMailbox(companyId),
    enabled: canRead && !!companyId,
  });
  useFailureRouting(view.error ?? company.error);

  let body;
  if (access.isPending || (canRead && (company.isPending || (!!companyId && view.isPending))))
    body = <Loading what="the bills mailbox" />;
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
      <Forbidden heading="You can't see the bills mailbox">
        You do not have access to the company settings. The Owner, Finance Admin and Accountant can
        see them; ask your Owner if you need to.
      </Forbidden>
    );
  else if (company.isError || view.isError || !view.data)
    body = (
      <Failure
        heading="We could not load the bills mailbox"
        error={view.error ?? company.error}
        onRetry={() => void (view.isError ? view.refetch() : company.refetch())}
      />
    );
  else {
    const v = view.data;
    const active = v.mailboxes.find((m) => m.status === 'active') ?? null;
    const earlier = v.mailboxes.filter((m) => m.status === 'superseded').length;
    body = (
      <>
        <AddressSection v={v} companyId={companyId} canManage={canManage} />
        <ReadingSection
          active={active}
          earlier={earlier}
          companyId={companyId}
          canManage={canManage}
        />
        {canManage ? <ConnectSection v={v} companyId={companyId} /> : null}
      </>
    );
  }

  return (
    <>
      <PageHead title={TITLE} gloss={GLOSS} />
      <p className="admin-note">
        <Link to="/purchases/inbox">Go to the Bills inbox</Link>
      </p>
      {outcome ? (
        <p className={outcome.ok ? 'done' : 'refusal'} role={outcome.ok ? 'status' : 'alert'}>
          {outcome.text}
        </p>
      ) : null}
      {body}
    </>
  );
}
