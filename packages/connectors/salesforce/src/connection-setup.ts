/**
 * Connecting Salesforce from the product (T-0518, ADR-0151 Proposed, RQ-0271, DL-1828 to DL-1830).
 *
 * - prepareKeyPair: LedgerForce makes the key pair and the certificate. The private key is sealed
 *   (ADR-0018) and only the certificate is returned. A pending key pair is never a connection.
 * - connectSalesforce: one token exchange with the pending key, outside any transaction. Then, in
 *   one transaction under T-0519's inbound lock: the org rule (one org per company once data has
 *   moved, decision 5a), the reset of the org-keyed state on an allowed org change (5b), the active
 *   connection, the setup rows and the event (decision 7) and the audit entry.
 * - obtainAccessToken: the token helper (decision 8). It claims the refresh in a short
 *   transaction, exchanges outside any transaction, and stores only while the row is active and
 *   still holds its claim, so a disconnect or a replaced key in between wins.
 * - disableConnection: the disconnect.
 * - assertActiveOrg: every apply transaction checks, under the inbound lock, that the company is
 *   still connected to the org its token came from.
 */
import type { Database } from '@ledgerforce/db';
import { openField, sealField, type Kms, type SealedField } from '@ledgerforce/shared/crypto';
import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { generateConnectionKeyPair } from './certificate-writer.ts';
import { inspectCredentials } from './certificate.ts';
import {
  aadFor,
  DEFAULT_TOKEN_MAX_AGE_SECONDS,
  SalesforceConnectionNotFound,
} from './connection-store.ts';
import { lockInbound } from './inbound/apply.ts';
import {
  refusedHostOf,
  trustedInstanceOrigin,
  type TrustedInstanceOrigin,
} from './instance-host.ts';
import { assertLoginUrl, buildJwtAssertion, SalesforceConfigError } from './jwt.ts';
import { ORG_KEYED_STATE } from './org-state.ts';
import {
  exchangeJwtAssertion,
  SalesforceAuthError,
  TOKEN_EXCHANGE_TIMEOUT_MS,
  type HttpPost,
  type TokenGrant,
} from './token-client.ts';

export { ORG_KEYED_STATE } from './org-state.ts';
export type { OrgKeyedClass } from './org-state.ts';

type Trx = Transaction<Database>;

/**
 * Runs `fn` in a fresh tenant transaction and commits it (the API's `TenantTx.run`, which repeats
 * the session and permission checks; the worker's `withTenant(db, tenantId, …)`).
 */
export type TenantRun = <R>(fn: (trx: Trx) => Promise<R>) => Promise<R>;

/** The objects T-0519 reads, one sync_object row each (ADR-0151 decision 7; polling only). */
export const INBOUND_SETUP_ENTITIES = [
  'Account',
  'Contact',
  'Product2',
  'Opportunity',
  'Order',
  'OpportunityLineItem',
  'OrderItem',
] as const;
const POLL_INTERVAL_SECONDS = 900;
const POLL_OVERLAP_SECONDS = 300;
const RECONCILIATION_INTERVAL_SECONDS = 86_400;
/** A claim older than this is taken over: its worker crashed or hung (decision 8). */
export const DEFAULT_REFRESH_CLAIM_MS = 30_000;
if (DEFAULT_REFRESH_CLAIM_MS < 2 * TOKEN_EXCHANGE_TIMEOUT_MS) {
  throw new Error('the refresh claim must outlast two token exchange timeouts');
}
const CLAIM_POLL_MS = 100;

export const CONNECTION_TOPICS = {
  activated: 'salesforce.connection.activated',
  replaced: 'salesforce.connection.replaced',
  disconnected: 'salesforce.connection.disconnected',
} as const;

export type SalesforceSetupErrorCode =
  'KEY_PAIR_NOT_PENDING' | 'ORG_CHANGE_REFUSED' | 'ORG_UNKNOWN' | 'INVALID_INPUT';

/** A refusal the setup screen shows as it is (plain words, no secret). */
export class SalesforceSetupError extends Error {
  readonly code: SalesforceSetupErrorCode;
  constructor(code: SalesforceSetupErrorCode, message: string) {
    super(message);
    this.name = 'SalesforceSetupError';
    this.code = code;
  }
}

/** The company is no longer connected to the org this work's token came from: roll back. */
export class SalesforceOrgChanged extends Error {
  constructor() {
    super('the company is now connected to another Salesforce org; this work is discarded');
    this.name = 'SalesforceOrgChanged';
  }
}

export interface ConnectionEvent {
  topic: (typeof CONNECTION_TOPICS)[keyof typeof CONNECTION_TOPICS];
  companyId: string;
  aggregateType: 'salesforce_connection';
  aggregateId: string;
  payload: {
    companyId: string;
    connectionId: string;
    orgId: string | null;
    isSandbox: boolean | null;
    previousConnectionId: string | null;
    orgChanged: boolean;
  };
}

/** Writes the event in the caller's transaction (the API wires the outbox `enqueue`). */
export interface ConnectionEvents {
  publish(trx: Trx, event: ConnectionEvent): Promise<void>;
}

const keyPairAad = (tenantId: string, companyId: string, id: string) =>
  `lf-field-v1|${tenantId}|${companyId}|app.salesforce_key_pair|${id}|private_key`;

async function tenantOf(trx: Trx): Promise<string> {
  const { rows } = await sql<{ t: string | null }>`
    SELECT nullif(current_setting('app.tenant_id', true), '') AS t`.execute(trx);
  const t = rows[0]?.t;
  if (!t) throw new Error('connection setup must run inside a tenant transaction');
  return t;
}

async function audit(
  trx: Trx,
  action: string,
  entityId: string,
  actor: string | null,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Promise<void> {
  await trx
    .insertInto('audit.audit_log')
    .values({
      actor_type: actor ? 'user' : 'system',
      actor_user_id: actor,
      action,
      entity_type: 'salesforce_connection',
      entity_id: entityId,
      before: before === null ? null : JSON.stringify(before),
      after: after === null ? null : JSON.stringify(after),
    })
    .execute();
}

// ---------------------------------------------------------------------------------------------
// Prepare

export interface PreparedKeyPair {
  keyPairId: string;
  certificatePem: string;
  sha256Fingerprint: string;
  notBefore: Date;
  notAfter: Date;
}

/**
 * Make a key pair for the company and keep it pending. An earlier pending one is discarded (a
 * newer prepare wins). Returns only public parts.
 */
export async function prepareKeyPair(
  trx: Trx,
  kms: Kms,
  companyId: string,
  opts: { createdBy?: string | null; now?: Date },
): Promise<PreparedKeyPair> {
  const tenantId = await tenantOf(trx);
  const keys = generateConnectionKeyPair({
    commonName: 'LedgerForce connection',
    ...(opts.now ? { now: opts.now } : {}),
  });
  const id = randomUUID();
  const sealed = await sealField(kms, keys.privateKeyPem, keyPairAad(tenantId, companyId, id));
  await trx
    .updateTable('app.salesforce_key_pair')
    .set({ status: 'discarded' })
    .where('company_id', '=', companyId)
    .where('status', '=', 'pending')
    .execute();
  await trx
    .insertInto('app.salesforce_key_pair')
    .values({
      id,
      company_id: companyId,
      private_key_ct: sealed.ciphertext,
      private_key_iv: sealed.iv,
      private_key_tag: sealed.tag,
      private_key_dek_wrapped: sealed.wrappedDek,
      private_key_kek_id: sealed.keyId,
      private_key_enc_version: sealed.version,
      certificate_pem: keys.certificatePem,
      cert_sha256: keys.sha256Fingerprint,
      cert_not_before: keys.notBefore,
      cert_not_after: keys.notAfter,
      created_by: opts.createdBy ?? null,
    })
    .execute();
  return {
    keyPairId: id,
    certificatePem: keys.certificatePem,
    sha256Fingerprint: keys.sha256Fingerprint,
    notBefore: keys.notBefore,
    notAfter: keys.notAfter,
  };
}

// ---------------------------------------------------------------------------------------------
// "Nothing has moved yet" (decision 5a)

/**
 * The first evidence that data has moved between the company and Salesforce, in plain words, or
 * null. The one definition (ADR-0151 5a); call it under `lockInbound`.
 */
export async function salesforceDataMoved(trx: Trx, companyId: string): Promise<string | null> {
  const { rows } = await sql<{ evidence: string }>`
    SELECT evidence FROM (
      SELECT 1 AS o, 'an import from Salesforce has started (' || s.entity_name || ')' AS evidence
        FROM app.salesforce_sync_object s
       WHERE s.company_id = ${companyId}
         AND (s.watermark IS NOT NULL OR s.last_polled_at IS NOT NULL
              OR s.deletes_checked_until IS NOT NULL)
      UNION ALL
      SELECT 2, 'a change from Salesforce was received'
        FROM app.salesforce_inbound_change WHERE company_id = ${companyId}
      UNION ALL
      SELECT 3, 'a Salesforce event was handled'
        FROM app.salesforce_event_inbox WHERE company_id = ${companyId}
      UNION ALL
      SELECT 4, 'a deal was imported for billing'
        FROM app.salesforce_billing_source WHERE company_id = ${companyId}
      UNION ALL
      SELECT 5, 'a change was written back to Salesforce'
        FROM app.outbox_event e
        JOIN app.outbox_inbox i ON i.tenant_id = e.tenant_id AND i.event_id = e.id
       WHERE e.company_id = ${companyId} AND i.handler LIKE 'salesforce.%'
      UNION ALL
      SELECT 6, 'a write-back was settled by the nightly check'
        FROM app.outbox_event e
        JOIN app.salesforce_writeback_reconciled w ON w.tenant_id = e.tenant_id AND w.event_id = e.id
       WHERE e.company_id = ${companyId}
      UNION ALL
      SELECT 7, 'a customer is linked to a Salesforce Account'
        FROM app.party WHERE company_id = ${companyId} AND salesforce_account_id IS NOT NULL
      UNION ALL
      SELECT 8, 'a contact is linked to a Salesforce Contact'
        FROM app.party_contact WHERE company_id = ${companyId} AND salesforce_contact_id IS NOT NULL
      UNION ALL
      SELECT 9, 'an invoice is linked to a Salesforce Opportunity'
        FROM app.sales_invoice WHERE company_id = ${companyId} AND salesforce_opportunity_id IS NOT NULL
      UNION ALL
      SELECT 10, 'a product is linked to a Salesforce Product'
        FROM app.product WHERE company_id = ${companyId} AND salesforce_product2_id IS NOT NULL
    ) x
    ORDER BY o
    LIMIT 1`.execute(trx);
  return rows[0]?.evidence ?? null;
}

/** Reset what is keyed to the old org (decision 5b); only reached while nothing has moved. */
async function resetOrgKeyedState(trx: Trx, companyId: string): Promise<void> {
  // The registry is the contract; a reset class without a statement here is a bug.
  const resets = Object.entries(ORG_KEYED_STATE)
    .filter(([, c]) => c === 'reset')
    .map(([t]) => t)
    .sort();
  const handled = [
    'salesforce_reconciliation',
    'salesforce_replay_cursor',
    'salesforce_resync_request',
    'salesforce_sync_object',
  ];
  if (resets.join() !== handled.join()) {
    throw new Error(`resetOrgKeyedState does not cover: ${resets.join(', ')}`);
  }
  await sql`
    UPDATE app.salesforce_replay_cursor SET replay_id = NULL, committed_at = NULL
     WHERE company_id = ${companyId}`.execute(trx);
  await sql`
    UPDATE app.salesforce_resync_request SET resolved_at = clock_timestamp()
     WHERE company_id = ${companyId} AND resolved_at IS NULL`.execute(trx);
  await sql`
    UPDATE app.salesforce_sync_object
       SET watermark = NULL, next_poll_at = NULL, last_polled_at = NULL, last_poll_source = NULL,
           last_poll_records = NULL, last_poll_error = NULL, deletes_checked_until = NULL,
           updated_at = clock_timestamp()
     WHERE company_id = ${companyId}`.execute(trx);
  await sql`
    UPDATE app.salesforce_reconciliation
       SET next_run_at = NULL, writeback_checked_until = NULL, last_started_at = NULL,
           updated_at = clock_timestamp()
     WHERE company_id = ${companyId}`.execute(trx);
}

/**
 * Inside an apply transaction, after `lockInbound`: the company must still be connected to the
 * org the work's token came from. A connection without a recorded org (made before T-0518) is
 * accepted; the token helper records the org at its next exchange.
 */
export async function assertActiveOrg(trx: Trx, companyId: string, orgId: string): Promise<void> {
  const r = await trx
    .selectFrom('app.salesforce_connection')
    .select('org_id')
    .where('company_id', '=', companyId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!r) throw new SalesforceConnectionNotFound();
  if (r.org_id !== null && r.org_id !== orgId) throw new SalesforceOrgChanged();
}

// ---------------------------------------------------------------------------------------------
// Check and connect

export interface ConnectInput {
  keyPairId: string;
  consumerKey: string;
  username: string;
  environment: 'production' | 'sandbox';
  http: HttpPost;
  events: ConnectionEvents;
  createdBy?: string | null;
  now?: Date;
}

export interface ConnectResult {
  connectionId: string;
  orgId: string;
  isSandbox: boolean;
  event: 'activated' | 'replaced';
  orgChanged: boolean;
  previousConnectionId: string | null;
}

const LOGIN = {
  production: 'https://login.salesforce.com',
  sandbox: 'https://test.salesforce.com',
} as const;

function orgChangeRefused(current: string, next: string, evidence: string): SalesforceSetupError {
  return new SalesforceSetupError(
    'ORG_CHANGE_REFUSED',
    `This company stays connected to the org it started with (${current}), because data has ` +
      `already moved: ${evidence}. The details you checked sign in to another org (${next}). ` +
      'To connect that org, set it up in a new company. The current connection is unchanged.',
  );
}

/**
 * Check the pending key pair with one token exchange and, if Salesforce accepts it, make it the
 * company's active connection. Nothing is written when the exchange is refused.
 */
export async function connectSalesforce(
  run: TenantRun,
  kms: Kms,
  companyId: string,
  input: ConnectInput,
): Promise<ConnectResult> {
  const now = input.now ?? new Date();
  const username = input.username.trim();
  const consumerKey = input.consumerKey.trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(username) || username.length > 80) {
    throw new SalesforceSetupError(
      'INVALID_INPUT',
      'The integration username must look like user@domain.',
    );
  }
  if (!/^\S{1,255}$/.test(consumerKey)) {
    throw new SalesforceSetupError('INVALID_INPUT', 'The consumer key is not valid.');
  }
  const audience = LOGIN[input.environment];

  // 1. Read and open the pending key (short transaction; nothing written).
  const pending = await run(async (trx) => {
    const tenantId = await tenantOf(trx);
    const kp = await trx
      .selectFrom('app.salesforce_key_pair')
      .selectAll()
      .where('id', '=', input.keyPairId)
      .where('company_id', '=', companyId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (!kp) return null;
    const pem = await openField(
      kms,
      {
        ciphertext: kp.private_key_ct,
        iv: kp.private_key_iv,
        tag: kp.private_key_tag,
        wrappedDek: kp.private_key_dek_wrapped,
        keyId: kp.private_key_kek_id,
        version: kp.private_key_enc_version,
      },
      keyPairAad(tenantId, companyId, kp.id),
    );
    return { kp, pem, tenantId };
  });
  if (!pending) {
    throw new SalesforceSetupError(
      'KEY_PAIR_NOT_PENDING',
      'This certificate is no longer waiting to be checked. Prepare a new one and upload it to the External Client App.',
    );
  }
  const cert = inspectCredentials(pending.pem, pending.kp.certificate_pem, now);

  // 2. One exchange, outside any transaction. A refusal throws and nothing is written.
  const grant = await exchangeJwtAssertion(
    input.http,
    audience,
    buildJwtAssertion({ consumerKey, username, audience, privateKeyPem: pending.pem, now }),
  );
  if (grant.orgId === null) {
    throw new SalesforceSetupError(
      'ORG_UNKNOWN',
      'Salesforce accepted the details but did not say which org they belong to. Nothing was saved.',
    );
  }
  const orgId = grant.orgId;

  // 3. Write everything in one transaction, under the inbound lock.
  const tenantId = pending.tenantId;
  return run(async (trx) => {
    if ((await tenantOf(trx)) !== tenantId) throw new Error('connection setup: tenant changed');
    await lockInbound(trx, companyId);
    const kp = await trx
      .selectFrom('app.salesforce_key_pair')
      .select('id')
      .where('id', '=', input.keyPairId)
      .where('company_id', '=', companyId)
      .where('status', '=', 'pending')
      .forUpdate()
      .executeTakeFirst();
    if (!kp) {
      throw new SalesforceSetupError(
        'KEY_PAIR_NOT_PENDING',
        'This certificate was replaced while it was being checked. Prepare a new one.',
      );
    }
    const active = await trx
      .selectFrom('app.salesforce_connection')
      .select(['id', 'org_id'])
      .where('company_id', '=', companyId)
      .where('status', '=', 'active')
      .forUpdate()
      .executeTakeFirst();
    const previousOrg =
      active?.org_id ??
      (
        await trx
          .selectFrom('app.salesforce_connection')
          .select('org_id')
          .where('company_id', '=', companyId)
          .where('org_id', 'is not', null)
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()
      )?.org_id ??
      null;
    const orgChanged = previousOrg !== null && previousOrg !== orgId;
    if (orgChanged) {
      const evidence = await salesforceDataMoved(trx, companyId);
      if (evidence !== null) throw orgChangeRefused(previousOrg, orgId, evidence);
      await resetOrgKeyedState(trx, companyId);
    }

    const connectionId = randomUUID();
    const key = await sealField(
      kms,
      pending.pem,
      aadFor(tenantId, companyId, connectionId, 'private_key'),
    );
    const token = await sealField(
      kms,
      grant.accessToken,
      aadFor(tenantId, companyId, connectionId, 'access_token'),
    );
    if (active) {
      await trx
        .updateTable('app.salesforce_connection')
        .set({ status: 'superseded', refresh_claim_id: null, refresh_claimed_at: null })
        .where('id', '=', active.id)
        .execute();
    }
    const isSandbox = input.environment === 'sandbox';
    await trx
      .insertInto('app.salesforce_connection')
      .values({
        id: connectionId,
        company_id: companyId,
        auth_flow: 'jwt_bearer',
        login_url: audience,
        username,
        consumer_key: consumerKey,
        private_key_ct: key.ciphertext,
        private_key_iv: key.iv,
        private_key_tag: key.tag,
        private_key_dek_wrapped: key.wrappedDek,
        private_key_kek_id: key.keyId,
        private_key_enc_version: key.version,
        cert_not_after: cert.notAfter,
        cert_sha256: cert.sha256Fingerprint,
        instance_url: grant.instanceUrl,
        access_token_ct: token.ciphertext,
        access_token_iv: token.iv,
        access_token_tag: token.tag,
        access_token_dek_wrapped: token.wrappedDek,
        access_token_kek_id: token.keyId,
        access_token_enc_version: token.version,
        access_token_obtained_at: now,
        org_id: orgId,
        is_sandbox: isSandbox,
        key_pair_id: kp.id,
        last_checked_at: now,
        last_check_result: 'ok',
        created_by: input.createdBy ?? null,
      })
      .execute();
    await trx
      .updateTable('app.salesforce_key_pair')
      .set({ status: 'used', connection_id: connectionId, used_at: now })
      .where('id', '=', kp.id)
      .execute();

    for (const entity of INBOUND_SETUP_ENTITIES) {
      await sql`
        INSERT INTO app.salesforce_sync_object
               (company_id, entity_name, mode, poll_interval_seconds, overlap_seconds)
        VALUES (${companyId}, ${entity}, 'polling', ${POLL_INTERVAL_SECONDS}, ${POLL_OVERLAP_SECONDS})
        ON CONFLICT DO NOTHING`.execute(trx);
    }
    await sql`
      INSERT INTO app.salesforce_reconciliation (company_id, interval_seconds, next_run_at)
      VALUES (${companyId}, ${RECONCILIATION_INTERVAL_SECONDS}, NULL)
      ON CONFLICT DO NOTHING`.execute(trx);

    const event: 'activated' | 'replaced' = active ? 'replaced' : 'activated';
    const previousConnectionId = active?.id ?? null;
    await input.events.publish(trx, {
      topic: CONNECTION_TOPICS[event],
      companyId,
      aggregateType: 'salesforce_connection',
      aggregateId: connectionId,
      payload: { companyId, connectionId, orgId, isSandbox, previousConnectionId, orgChanged },
    });
    await audit(
      trx,
      `salesforce.connection.${event}`,
      connectionId,
      input.createdBy ?? null,
      active ? { connectionId: active.id, orgId: active.org_id } : null,
      { connectionId, orgId, isSandbox, certSha256: cert.sha256Fingerprint, orgChanged },
    );
    return { connectionId, orgId, isSandbox, event, orgChanged, previousConnectionId };
  });
}

// ---------------------------------------------------------------------------------------------
// Token helper (decision 8)

export interface ObtainTokenOptions {
  http: HttpPost;
  now?: Date;
  maxAgeSeconds?: number;
  /** A claim older than this is taken over (default 30 s). */
  claimMs?: number;
  /** The exchange's time limit (default TOKEN_EXCHANGE_TIMEOUT_MS, 15 s); tests shorten it. */
  exchangeTimeoutMs?: number;
}

export interface ObtainedToken {
  accessToken: string;
  instanceUrl: TrustedInstanceOrigin;
  /** The org the token belongs to; pass it to `assertActiveOrg` in the apply transaction. */
  orgId: string | null;
}

const sealedOf = (
  ct: Buffer | null,
  iv: Buffer | null,
  tag: Buffer | null,
  wrapped: Buffer | null,
  keyId: string | null,
  version: number | null,
): SealedField | null =>
  ct && iv && tag && wrapped && keyId && version !== null
    ? { ciphertext: ct, iv, tag, wrappedDek: wrapped, keyId, version }
    : null;

type ClaimStep =
  | { kind: 'cached'; token: ObtainedToken }
  | { kind: 'wait' }
  | {
      kind: 'claimed';
      claimId: string;
      companyId: string;
      loginUrl: string;
      username: string;
      consumerKey: string;
      privateKeyPem: string;
      orgId: string | null;
    };

/**
 * An access token for the connection, with no transaction open during the token exchange: claim
 * (short transaction), exchange, store (short transaction, only while the row is active and still
 * holds the claim). Two workers make one exchange; a crashed claim is taken over after `claimMs`;
 * a disconnect or a replaced key between the claim and the store wins
 * (SalesforceConnectionNotFound).
 */
export async function obtainAccessToken(
  run: TenantRun,
  kms: Kms,
  connectionId: string,
  opts: ObtainTokenOptions,
): Promise<ObtainedToken> {
  const maxAgeMs = (opts.maxAgeSeconds ?? DEFAULT_TOKEN_MAX_AGE_SECONDS) * 1000;
  const claimMs = opts.claimMs ?? DEFAULT_REFRESH_CLAIM_MS;
  const deadline = Date.now() + claimMs * 2 + 5_000;
  for (;;) {
    const now = opts.now ?? new Date();
    const step = await run(async (trx): Promise<ClaimStep> => {
      const r = await trx
        .selectFrom('app.salesforce_connection')
        .selectAll()
        .where('id', '=', connectionId)
        .where('status', '=', 'active')
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw new SalesforceConnectionNotFound();
      const storedOrigin = r.instance_url === null ? null : trustedInstanceOrigin(r.instance_url);
      if (r.instance_url !== null && storedOrigin === null) {
        throw new SalesforceAuthError(
          'untrusted_instance_url',
          null,
          refusedHostOf(r.instance_url),
        );
      }
      const cached = sealedOf(
        r.access_token_ct,
        r.access_token_iv,
        r.access_token_tag,
        r.access_token_dek_wrapped,
        r.access_token_kek_id,
        r.access_token_enc_version,
      );
      const obtained = r.access_token_obtained_at?.getTime();
      if (
        cached &&
        storedOrigin &&
        obtained !== undefined &&
        now.getTime() - obtained < maxAgeMs &&
        obtained <= now.getTime()
      ) {
        const accessToken = await openField(
          kms,
          cached,
          aadFor(r.tenant_id, r.company_id, r.id, 'access_token'),
        );
        return {
          kind: 'cached',
          token: { accessToken, instanceUrl: storedOrigin, orgId: r.org_id },
        };
      }
      const claimedAt = r.refresh_claimed_at?.getTime();
      if (
        r.refresh_claim_id !== null &&
        claimedAt !== undefined &&
        Date.now() - claimedAt < claimMs
      ) {
        return { kind: 'wait' };
      }
      const key = sealedOf(
        r.private_key_ct,
        r.private_key_iv,
        r.private_key_tag,
        r.private_key_dek_wrapped,
        r.private_key_kek_id,
        r.private_key_enc_version,
      );
      if (r.auth_flow !== 'jwt_bearer' || !key) {
        throw new SalesforceConfigError('connection has no JWT bearer key');
      }
      const privateKeyPem = await openField(
        kms,
        key,
        aadFor(r.tenant_id, r.company_id, r.id, 'private_key'),
      );
      const claimId = randomUUID();
      await trx
        .updateTable('app.salesforce_connection')
        .set({ refresh_claim_id: claimId, refresh_claimed_at: new Date() })
        .where('id', '=', r.id)
        .execute();
      return {
        kind: 'claimed',
        claimId,
        companyId: r.company_id,
        loginUrl: r.login_url,
        username: r.username,
        consumerKey: r.consumer_key,
        privateKeyPem,
        orgId: r.org_id,
      };
    });
    if (step.kind === 'cached') return step.token;
    if (step.kind === 'wait') {
      if (Date.now() > deadline) {
        throw new SalesforceAuthError('token_endpoint_unavailable', null, null);
      }
      await new Promise((r) => setTimeout(r, CLAIM_POLL_MS));
      continue;
    }
    const stored = await exchangeAndStore(run, kms, connectionId, step, opts, now);
    // null: the claim was taken over while this exchange ran late; its token is dropped and the
    // helper reads (or waits for) the newer claim's token.
    if (stored) return stored;
  }
}

async function exchangeAndStore(
  run: TenantRun,
  kms: Kms,
  connectionId: string,
  claim: Extract<ClaimStep, { kind: 'claimed' }>,
  opts: ObtainTokenOptions,
  now: Date,
): Promise<ObtainedToken | null> {
  let grant: TokenGrant;
  try {
    assertLoginUrl(claim.loginUrl);
    grant = await exchangeJwtAssertion(
      opts.http,
      claim.loginUrl,
      buildJwtAssertion({
        consumerKey: claim.consumerKey,
        username: claim.username,
        audience: claim.loginUrl,
        privateKeyPem: claim.privateKeyPem,
        now,
      }),
      { timeoutMs: opts.exchangeTimeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS },
    );
  } catch (e) {
    await releaseClaim(run, connectionId, claim.claimId);
    throw e;
  }
  return run(async (trx) => {
    const tenantId = await tenantOf(trx);
    const r = await trx
      .selectFrom('app.salesforce_connection')
      .select(['status', 'refresh_claim_id', 'org_id'])
      .where('id', '=', connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!r || r.status !== 'active') {
      // A disconnect or a replaced key won: the token is discarded, never stored.
      throw new SalesforceConnectionNotFound();
    }
    if (r.refresh_claim_id !== claim.claimId) return null;
    if (r.org_id !== null && grant.orgId !== null && grant.orgId !== r.org_id) {
      await trx
        .updateTable('app.salesforce_connection')
        .set({ refresh_claim_id: null, refresh_claimed_at: null })
        .where('id', '=', connectionId)
        .execute();
      throw new SalesforceOrgChanged();
    }
    const sealed = await sealField(
      kms,
      grant.accessToken,
      aadFor(tenantId, claim.companyId, connectionId, 'access_token'),
    );
    await trx
      .updateTable('app.salesforce_connection')
      .set({
        instance_url: grant.instanceUrl,
        access_token_ct: sealed.ciphertext,
        access_token_iv: sealed.iv,
        access_token_tag: sealed.tag,
        access_token_dek_wrapped: sealed.wrappedDek,
        access_token_kek_id: sealed.keyId,
        access_token_enc_version: sealed.version,
        access_token_obtained_at: now,
        ...(r.org_id === null && grant.orgId !== null ? { org_id: grant.orgId } : {}),
        refresh_claim_id: null,
        refresh_claimed_at: null,
      })
      .where('id', '=', connectionId)
      .execute();
    return {
      accessToken: grant.accessToken,
      instanceUrl: grant.instanceUrl,
      orgId: r.org_id ?? grant.orgId,
    };
  });
}

async function releaseClaim(run: TenantRun, connectionId: string, claimId: string): Promise<void> {
  await run((trx) =>
    trx
      .updateTable('app.salesforce_connection')
      .set({ refresh_claim_id: null, refresh_claimed_at: null })
      .where('id', '=', connectionId)
      .where('refresh_claim_id', '=', claimId)
      .execute(),
  );
}

// ---------------------------------------------------------------------------------------------
// Disconnect

/**
 * Disconnect the company's active connection: disabled, the cached token and any claim cleared,
 * the event and the audit entry, in the caller's transaction. Imported records and cursors are
 * kept. A token helper between its claim and its store then discards its token.
 */
export async function disableConnection(
  trx: Trx,
  companyId: string,
  opts: { events: ConnectionEvents; disabledBy?: string | null; now?: Date },
): Promise<{ connectionId: string }> {
  const r = await trx
    .selectFrom('app.salesforce_connection')
    .select(['id', 'org_id', 'is_sandbox'])
    .where('company_id', '=', companyId)
    .where('status', '=', 'active')
    .forUpdate()
    .executeTakeFirst();
  if (!r) throw new SalesforceConnectionNotFound();
  await trx
    .updateTable('app.salesforce_connection')
    .set({
      status: 'disabled',
      disabled_at: opts.now ?? new Date(),
      disabled_by: opts.disabledBy ?? null,
      access_token_ct: null,
      access_token_iv: null,
      access_token_tag: null,
      access_token_dek_wrapped: null,
      access_token_kek_id: null,
      access_token_enc_version: null,
      access_token_obtained_at: null,
      refresh_claim_id: null,
      refresh_claimed_at: null,
    })
    .where('id', '=', r.id)
    .execute();
  await opts.events.publish(trx, {
    topic: CONNECTION_TOPICS.disconnected,
    companyId,
    aggregateType: 'salesforce_connection',
    aggregateId: r.id,
    payload: {
      companyId,
      connectionId: r.id,
      orgId: r.org_id,
      isSandbox: r.is_sandbox,
      previousConnectionId: null,
      orgChanged: false,
    },
  });
  await audit(
    trx,
    'salesforce.connection.disconnected',
    r.id,
    opts.disabledBy ?? null,
    {
      connectionId: r.id,
      orgId: r.org_id,
    },
    null,
  );
  return { connectionId: r.id };
}
