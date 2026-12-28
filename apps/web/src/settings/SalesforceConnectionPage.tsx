/**
 * Salesforce connection, setup wizard step 5 (T-0518, SS-PLAT-578, SS-PLAT-579, ADR-0151).
 * LedgerForce makes the key pair: the screen offers the certificate to download and upload to the
 * External Client App, then checks the details with one token exchange before anything becomes the
 * connection. It shows the org, whether it is a sandbox, the certificate's expiry (a warning from
 * 60 days ahead), the last check, and lets the Owner or a Finance Admin test, replace or disconnect
 * it, and choose what triggers invoicing and from which day. Preparing, connecting and
 * disconnecting ask for a fresh sign-in. The private key and tokens never reach the browser; the
 * consumer key is shown masked. The API decides every rule; this screen says what it answered.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useState } from 'react';
import {
  Failure,
  Forbidden,
  Loading,
  PageHead,
  useAccess,
  useFailureRouting,
} from '../admin/common.tsx';
import { timeLabel } from '../admin/dates.ts';
import { useServices } from '../env.tsx';
import { isStepUp, StepUpPrompt, useMutationFailureRouting } from '../purchases/StepUpPrompt.tsx';
import { useCompany } from '../sales/InvoicesPage.tsx';
import {
  createSalesforceClient,
  type BillingSetup,
  type PreparedKeyPair,
  type SalesforceClient,
  type SalesforceView,
} from './salesforce-client.ts';
import {
  certificateText,
  checkText,
  environmentText,
  fingerprintText,
  salesforceRefusal,
  stagesOf,
} from './salesforce-logic.ts';

const TITLE = 'Salesforce connection';
const GLOSS =
  'Connect the Salesforce org your sales team uses. LedgerForce makes the certificate; you upload it to an External Client App in Salesforce. Setup step 5.';
const PREPARE_WHY =
  'A new certificate can replace how LedgerForce signs in to Salesforce, so LedgerForce asks you to confirm your sign-in first.';
const CONNECT_WHY =
  'Connecting decides which Salesforce org feeds your books, so LedgerForce asks you to confirm your sign-in first.';
const DISCONNECT_WHY =
  'Disconnecting stops every import from and write-back to Salesforce, so LedgerForce asks you to confirm your sign-in first.';
const newKey = () => `salesforce-${crypto.randomUUID()}`;
const viewKey = (companyId: string) => ['setup', 'salesforce', companyId];
const billingKey = (companyId: string) => ['setup', 'salesforce', 'billing', companyId];

function Said({ error }: { error: unknown }) {
  return (
    <p className="refusal" role="alert">
      {salesforceRefusal(error)}
    </p>
  );
}

function Connection({
  v,
  client,
  companyId,
  canManage,
  onNotice,
}: {
  v: SalesforceView;
  client: SalesforceClient;
  companyId: string;
  canManage: boolean;
  onNotice: (n: string) => void;
}) {
  const queryClient = useQueryClient();
  const [prompting, setPrompting] = useState(false);
  const ids = { h: useId() };
  const refresh = () => queryClient.invalidateQueries({ queryKey: viewKey(companyId) });
  const check = useMutation({
    mutationFn: () => client.check(companyId, newKey()),
    onSuccess: (r) => onNotice(checkText(r.result)),
    onSettled: refresh,
  });
  const disconnect = useMutation({
    mutationFn: () => client.disconnect(companyId, newKey()),
    onSuccess: () =>
      onNotice(
        'Disconnected. Nothing is read from or written to Salesforce until you connect again. What was imported is kept.',
      ),
    onError: (e) => setPrompting(isStepUp(e)),
    onSettled: refresh,
  });
  useMutationFailureRouting(disconnect.error);
  useFailureRouting(check.error);
  const c = v.connection;

  if (prompting && isStepUp(disconnect.error))
    return (
      <StepUpPrompt
        error={disconnect.error}
        why={DISCONNECT_WHY}
        onCancel={() => {
          setPrompting(false);
          disconnect.reset();
        }}
      />
    );

  return (
    <section className="admin-block" aria-labelledby={ids.h}>
      <h2 id={ids.h}>Connection</h2>
      {!c ? (
        <p className="admin-note">
          Salesforce is not connected. Make a certificate below, upload it to your External Client
          App, then check and connect.
        </p>
      ) : (
        <>
          <dl className="pdf-facts" aria-label="The connection">
            <dt>Org</dt>
            <dd>{c.org_id ?? 'Not known yet'}</dd>
            <dt>Environment</dt>
            <dd>{environmentText(c.is_sandbox)}</dd>
            <dt>Integration user</dt>
            <dd>{c.username}</dd>
            <dt>Consumer key</dt>
            <dd>{c.consumer_key}</dd>
            <dt>Certificate</dt>
            <dd>{certificateText(c.certificate)}</dd>
            <dt>Last check</dt>
            <dd>
              {checkText(c.last_check_result)}
              {c.last_checked_at ? ` (${timeLabel(c.last_checked_at)})` : ''}
            </dd>
          </dl>
          {c.certificate && c.certificate.status !== 'ok' ? (
            <p className="refusal" role="status">
              {certificateText(c.certificate)}
            </p>
          ) : null}
          {canManage ? (
            <div className="gl-actions">
              <button
                type="button"
                className="secondary"
                disabled={check.isPending || disconnect.isPending}
                onClick={() => check.mutate()}
              >
                Test connection
              </button>
              <button
                type="button"
                className="secondary"
                disabled={check.isPending || disconnect.isPending}
                onClick={() => disconnect.mutate()}
              >
                Disconnect
              </button>
            </div>
          ) : null}
          {check.isError ? <Said error={check.error} /> : null}
          {disconnect.isError && !isStepUp(disconnect.error) ? (
            <Said error={disconnect.error} />
          ) : null}
        </>
      )}
    </section>
  );
}

function Connect({
  v,
  client,
  companyId,
  onNotice,
}: {
  v: SalesforceView;
  client: SalesforceClient;
  companyId: string;
  onNotice: (n: string) => void;
}) {
  const queryClient = useQueryClient();
  const [prepared, setPrepared] = useState<PreparedKeyPair | null>(null);
  const [environment, setEnvironment] = useState<'production' | 'sandbox'>('production');
  const [username, setUsername] = useState('');
  const [consumerKey, setConsumerKey] = useState('');
  const [prompt, setPrompt] = useState<'prepare' | 'connect' | null>(null);
  const ids = {
    h: useId(),
    u: useId(),
    k: useId(),
    env: useId(),
    note: useId(),
  };
  const refresh = () => queryClient.invalidateQueries({ queryKey: viewKey(companyId) });
  const prepare = useMutation({
    mutationFn: () => client.prepare(companyId, newKey()),
    onSuccess: (kp) => setPrepared(kp),
    onError: (e) => setPrompt(isStepUp(e) ? 'prepare' : null),
    onSettled: refresh,
  });
  const pendingId = prepared?.key_pair_id ?? v.pending_key_pair?.key_pair_id ?? null;
  const connect = useMutation({
    mutationFn: () =>
      client.connect(
        companyId,
        {
          key_pair_id: pendingId ?? '',
          consumer_key: consumerKey.trim(),
          username: username.trim(),
          environment,
        },
        newKey(),
      ),
    onSuccess: (r) => {
      setPrepared(null);
      setConsumerKey('');
      onNotice(
        `Connected to org ${r.org_id} (${environmentText(r.is_sandbox)}). LedgerForce starts reading from Salesforce within 15 minutes.`,
      );
    },
    onError: (e) => setPrompt(isStepUp(e) ? 'connect' : null),
    onSettled: refresh,
  });
  useMutationFailureRouting(prepare.error ?? connect.error);

  const stepUpError = prompt === 'prepare' ? prepare.error : connect.error;
  if (prompt && isStepUp(stepUpError))
    return (
      <StepUpPrompt
        error={stepUpError}
        why={prompt === 'prepare' ? PREPARE_WHY : CONNECT_WHY}
        onCancel={() => {
          setPrompt(null);
          prepare.reset();
          connect.reset();
        }}
      />
    );

  const fingerprint = prepared?.sha256_fingerprint ?? v.pending_key_pair?.sha256_fingerprint;
  const until = prepared?.not_after ?? v.pending_key_pair?.not_after;
  return (
    <section className="admin-block" aria-labelledby={ids.h}>
      <h2 id={ids.h}>
        {v.connection ? 'Replace the certificate or connect another org' : 'Connect'}
      </h2>
      <ol>
        <li>
          <p className="admin-note">
            Make a certificate. The private key stays in LedgerForce, sealed; only the certificate
            leaves it.
            {v.connection
              ? ' The current connection keeps working until the new one is checked.'
              : ''}
          </p>
          <div className="gl-actions">
            <button
              type="button"
              className="secondary"
              disabled={prepare.isPending}
              onClick={() => prepare.mutate()}
            >
              {pendingId ? 'Make a new certificate' : 'Make a certificate'}
            </button>
          </div>
          {prepare.isError && !isStepUp(prepare.error) ? <Said error={prepare.error} /> : null}
          {pendingId ? (
            <p className="admin-note">
              Certificate ready (fingerprint {fingerprintText(fingerprint ?? null)}, valid until{' '}
              {until?.slice(0, 10)}).{' '}
              <a href={client.certificateUrl(pendingId)} download="ledgerforce-salesforce.crt">
                Download the certificate
              </a>
            </p>
          ) : null}
        </li>
        <li>
          <p className="admin-note">
            In Salesforce Setup, open your External Client App, turn on JWT bearer flow, upload the
            certificate, and pre-authorise the integration user’s profile or permission set.
          </p>
        </li>
        <li>
          <form
            className="admin-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (pendingId && username.trim() && consumerKey.trim()) connect.mutate();
            }}
          >
            <fieldset>
              <legend>Which Salesforce</legend>
              <label>
                <input
                  type="radio"
                  name={ids.env}
                  checked={environment === 'production'}
                  onChange={() => setEnvironment('production')}
                />{' '}
                Production (login.salesforce.com)
              </label>
              <label>
                <input
                  type="radio"
                  name={ids.env}
                  checked={environment === 'sandbox'}
                  onChange={() => setEnvironment('sandbox')}
                />{' '}
                Sandbox (test.salesforce.com)
              </label>
            </fieldset>
            <label htmlFor={ids.u}>Integration username</label>
            <input
              id={ids.u}
              type="email"
              autoComplete="off"
              maxLength={80}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
            <label htmlFor={ids.k}>Consumer key of the External Client App</label>
            <input
              id={ids.k}
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={255}
              value={consumerKey}
              onChange={(e) => setConsumerKey(e.target.value)}
            />
            <p className="admin-note" id={ids.note}>
              LedgerForce signs in once with these details. Only if Salesforce accepts them do they
              become the connection. Once records have moved, this company stays with its org.
            </p>
            <div className="gl-actions">
              <button
                type="submit"
                className="primary"
                aria-describedby={ids.note}
                disabled={
                  connect.isPending || !pendingId || !username.trim() || !consumerKey.trim()
                }
              >
                Check and connect
              </button>
            </div>
            {connect.isError && !isStepUp(connect.error) ? <Said error={connect.error} /> : null}
          </form>
        </li>
      </ol>
    </section>
  );
}

function Billing({
  b,
  client,
  companyId,
  onNotice,
}: {
  b: BillingSetup;
  client: SalesforceClient;
  companyId: string;
  onNotice: (n: string) => void;
}) {
  const queryClient = useQueryClient();
  const [trigger, setTrigger] = useState(b.invoice_trigger);
  const [stages, setStages] = useState(b.won_stages.join('\n'));
  const [from, setFrom] = useState(b.invoice_from ?? b.invoice_from_default ?? '');
  const ids = { h: useId(), t: useId(), s: useId(), f: useId(), fn: useId() };
  const save = useMutation({
    mutationFn: () =>
      client.saveBilling(
        companyId,
        { invoice_trigger: trigger, won_stages: stagesOf(stages), invoice_from: from },
        newKey(),
      ),
    onSuccess: async (r) => {
      // The form remounts with the saved values, so the notice is the page's.
      onNotice(`Saved. Deals won from ${r.invoice_from ?? from} are invoiced.`);
      await queryClient.invalidateQueries({ queryKey: billingKey(companyId) });
    },
  });
  useFailureRouting(save.error);
  return (
    <section className="admin-block" aria-labelledby={ids.h}>
      <h2 id={ids.h}>What starts an invoice</h2>
      <form
        className="admin-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label htmlFor={ids.t}>Invoice when</label>
        <select
          id={ids.t}
          value={trigger}
          onChange={(e) => setTrigger(e.target.value === 'order' ? 'order' : 'opportunity')}
        >
          <option value="opportunity">An opportunity is won</option>
          <option value="order">An order is activated</option>
        </select>
        <label htmlFor={ids.s}>Stages that mean won (one per line)</label>
        <textarea id={ids.s} rows={3} value={stages} onChange={(e) => setStages(e.target.value)} />
        <label htmlFor={ids.f}>Invoice deals won from</label>
        <input
          id={ids.f}
          type="date"
          aria-describedby={ids.fn}
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <p className="admin-note" id={ids.fn}>
          Deals won before this day are not invoiced by LedgerForce: they were invoiced before.
          {b.invoice_from === null && b.invoice_from_default
            ? ' Suggested: the day Salesforce was first connected.'
            : ''}
        </p>
        <div className="gl-actions">
          <button type="submit" className="secondary" disabled={save.isPending || from === ''}>
            Save
          </button>
        </div>
        {save.isError ? <Said error={save.error} /> : null}
      </form>
    </section>
  );
}

export function SalesforceConnectionPage() {
  const access = useAccess();
  const { env } = useServices();
  const client = useMemo(() => createSalesforceClient(env), [env]);
  const canRead = access.can('settings.read');
  const canManage = access.can('settings.setup.manage');
  const company = useCompany();
  const companyId = company.company?.id ?? '';
  const [notice, setNotice] = useState<string | null>(null);
  const view = useQuery({
    queryKey: viewKey(companyId),
    queryFn: () => client.view(companyId),
    enabled: canRead && !!companyId,
  });
  const billing = useQuery({
    queryKey: billingKey(companyId),
    queryFn: () => client.billing(companyId),
    enabled: canRead && !!companyId,
  });
  useFailureRouting(view.error ?? billing.error ?? company.error);

  let body;
  if (
    access.isPending ||
    (canRead && (company.isPending || (!!companyId && (view.isPending || billing.isPending))))
  )
    body = <Loading what="the Salesforce connection" />;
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
      <Forbidden heading="You can't see the Salesforce connection">
        You do not have access to the company settings. The Owner, Finance Admin and Accountant can
        see them; ask your Owner if you need to.
      </Forbidden>
    );
  else if (company.isError || view.isError || billing.isError || !view.data || !billing.data)
    body = (
      <Failure
        heading="We could not load the Salesforce connection"
        error={view.error ?? billing.error ?? company.error}
        onRetry={() => void Promise.all([view.refetch(), billing.refetch()])}
      />
    );
  else
    body = (
      <>
        {notice ? (
          <p className="done" role="status">
            {notice}
          </p>
        ) : null}
        <Connection
          v={view.data}
          client={client}
          companyId={companyId}
          canManage={canManage}
          onNotice={setNotice}
        />
        {canManage ? (
          <>
            <Connect v={view.data} client={client} companyId={companyId} onNotice={setNotice} />
            <Billing
              key={JSON.stringify(billing.data)}
              b={billing.data}
              client={client}
              companyId={companyId}
              onNotice={setNotice}
            />
          </>
        ) : (
          <p className="admin-note">
            Only the Owner or a Finance Admin can connect, test or disconnect Salesforce.
          </p>
        )}
        <p className="admin-note">
          Records that could not be brought across are listed on{' '}
          <Link to="/settings/sync-issues">Salesforce sync issues</Link>.
        </p>
      </>
    );
  return (
    <>
      <PageHead title={TITLE} gloss={GLOSS} />
      {body}
    </>
  );
}
