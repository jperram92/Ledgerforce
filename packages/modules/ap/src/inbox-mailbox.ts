/**
 * Bills inbox IMAP transport (T-0127, UC-05, ADR-0095, RQ-0177, DL-0812, DL-0813).
 *
 * saveBillsMailbox stores a company's bills mailbox (server, user, folder) with the password
 * envelope-encrypted (ADR-0018), AAD-bound to tenant, company, table, row and field; a change is a
 * new row and the active one becomes superseded. listBillsMailboxes never returns a secret.
 *
 * pollBillsMailbox reads new mail read-only (EXAMINE + BODY.PEEK[]) and feeds each message to
 * ingestBillEmail (T-0051). Exactly once: every message is ingested in its own tenant transaction
 * that locks the mailbox row, skips UIDs the cursor has passed, ingests (idempotent on Message-ID)
 * and advances the cursor (uidvalidity, last_uid). A changed UIDVALIDITY restarts at UID 0.
 * Messages over the size ceiling (from RFC822.SIZE, before download) and messages ingest refuses
 * (InboxError) are counted as refused and the cursor moves on; any other error stops the poll with
 * the cursor where it is. Connection and login failures are recorded on the row as a fixed error
 * class and returned, not thrown. No network I/O runs inside a database transaction.
 *
 * OAuth mailboxes (T-0216, ADR-0105, DL-0933): saveOAuthBillsMailbox stores the provider's refresh
 * token in the same sealed columns with AAD field `refresh_token`, at the provider's fixed IMAP
 * host. Each poll refreshes an access token (outside any transaction), re-seals a rotated refresh
 * token in place, and logs in with AUTHENTICATE XOAUTH2. A refused grant is `auth_failed`, a
 * token-endpoint failure `connect_failed` (DL-0935).
 *
 * Hardening (T-0243, ADR-0108, RQ-0190): a rotated refresh token whose re-seal fails (KMS or
 * database) is retried; if it still fails the poll stops before the access token is used, the row
 * gets secret_rotation_failed_at and the result is `token_rotation_failed` (cleared by the next
 * good rotation). Each tenant poll also clears the PKCE verifiers of consumed or expired OAuth
 * connect requests.
 *
 * T-0256 (review r13 L3/L5, RQ-0196): the tenant poll job backs off a flagged mailbox for
 * ROTATION_FAILURE_BACKOFF_MS after its last failure instead of presenting the old refresh token
 * every 5 minutes (a direct poll or Test connection is not backed off); the flagging poll clears
 * last_error so the view shows the rotation failure; the verifier sweep skips rows another
 * transaction holds (it never waits, so concurrent starts cannot deadlock on it).
 *
 * T-0251 (ADR-0117, migration 0091): a poll the destination guard refuses (a stored non-public IP
 * literal, localhost, or a port other than 993) is `host_not_allowed`, stored in host_refused_at
 * because the last_error CHECK cannot carry it; a name resolving to a non-public address stays
 * `connect_failed`, like a name that does not resolve (r13 F4).
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { withTenant, type Database } from '@ledgerforce/db';
import { openField, sealField, type Kms } from '@ledgerforce/shared/crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  ImapClient,
  ImapConnectRefusal,
  ImapError,
  type ImapConnector,
  type ImapErrorKind,
} from './imap-client.ts';
import { InboxError, ingestBillEmail } from './inbox.ts';
import {
  isMailboxOAuthProvider,
  MAILBOX_OAUTH_PROVIDERS,
  MailboxOAuthError,
  refreshAccessToken,
  type MailboxOAuthConfig,
  type MailboxOAuthProvider,
} from './mailbox-oauth.ts';
import { guardedImapConnector } from './mailbox-destination.ts';

type Trx = Transaction<Database>;

export class BillsMailboxError extends Error {
  readonly code = 'INVALID_MAILBOX';
  constructor(message: string) {
    super(message);
    this.name = 'BillsMailboxError';
  }
}

export interface BillsMailboxInput {
  readonly host: string;
  /** Implicit-TLS IMAP port; default 993 (RFC 8314). */
  readonly port?: number;
  readonly username: string;
  readonly password: string;
  /** Printable-ASCII folder name; default INBOX. */
  readonly folder?: string;
  readonly createdBy?: string;
}

export interface BillsMailboxView {
  readonly id: string;
  readonly companyId: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly folder: string;
  readonly status: 'active' | 'superseded' | 'disabled';
  readonly uidValidity: number | null;
  readonly lastUid: number;
  readonly refusedCount: number;
  readonly lastPolledAt: Date | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  /**
   * `login`: IMAP LOGIN with a stored password; `oauth2`: signed in with Microsoft or Google
   * (T-0216). Never carries a secret.
   */
  readonly authMethod: 'login' | 'oauth2';
  readonly oauthProvider: MailboxOAuthProvider | null;
  /**
   * When a rotated refresh token could not be stored (T-0243): the operator must check the key
   * service; null when the last rotation (if any) was stored.
   */
  readonly secretRotationFailedAt: Date | null;
}

export interface OAuthBillsMailboxInput {
  readonly provider: MailboxOAuthProvider;
  /** The mailbox address the grant is for (XOAUTH2 `user=`). */
  readonly username: string;
  readonly refreshToken: string;
  readonly folder?: string;
  readonly createdBy?: string;
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const FOLDER = /^[ -~]{1,255}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

type SecretField = 'password' | 'refresh_token';

const aadFor = (tenantId: string, companyId: string, id: string, field: SecretField = 'password') =>
  `lf-field-v1|${tenantId}|${companyId}|app.bill_inbox_mailbox|${id}|${field}`;

const fieldOf = (authMethod: string): SecretField =>
  authMethod === 'oauth2' ? 'refresh_token' : 'password';

async function currentTenant(trx: Trx): Promise<string> {
  const t = await sql<{ tenant_id: string | null }>`
    SELECT nullif(current_setting('app.tenant_id', true), '') AS tenant_id`.execute(trx);
  const tenantId = t.rows[0]?.tenant_id;
  if (!tenantId) throw new Error('bills mailbox writes must run inside a tenant transaction');
  return tenantId;
}

const sealedColumns = (sealed: Awaited<ReturnType<typeof sealField>>) => ({
  password_ct: sealed.ciphertext,
  password_iv: sealed.iv,
  password_tag: sealed.tag,
  password_dek_wrapped: sealed.wrappedDek,
  password_kek_id: sealed.keyId,
  password_enc_version: sealed.version,
});

function checkUsername(username: string): void {
  if (username.length === 0 || username.length > 320 || CONTROL.test(username)) {
    throw new BillsMailboxError('username must be 1-320 characters without control characters');
  }
}

/** Store the company's bills mailbox; the active one (if any) becomes superseded. Returns its id. */
export async function saveBillsMailbox(
  trx: Trx,
  kms: Kms,
  companyId: string,
  input: BillsMailboxInput,
): Promise<string> {
  const company = companyId.toLowerCase();
  const host = input.host.trim();
  const username = input.username.trim();
  const folder = input.folder ?? 'INBOX';
  const port = input.port ?? 993;
  if (!HOST.test(host)) throw new BillsMailboxError('host must be a host name or IP address');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BillsMailboxError('port must be 1-65535');
  }
  checkUsername(username);
  if (
    input.password.length === 0 ||
    input.password.length > 1024 ||
    /[\r\n\0]/.test(input.password)
  ) {
    throw new BillsMailboxError('password must be 1-1024 characters without CR, LF or NUL');
  }
  if (!FOLDER.test(folder)) throw new BillsMailboxError('folder must be printable ASCII');
  const tenantId = await currentTenant(trx);
  const id = randomUUID();
  const sealed = await sealField(kms, input.password, aadFor(tenantId, company, id));
  await trx
    .updateTable('app.bill_inbox_mailbox')
    .set({ status: 'superseded' })
    .where('company_id', '=', company)
    .where('status', '=', 'active')
    .execute();
  await trx
    .insertInto('app.bill_inbox_mailbox')
    .values({
      id,
      company_id: company,
      host,
      port,
      username,
      folder,
      ...sealedColumns(sealed),
      created_by: input.createdBy ?? null,
    })
    .execute();
  return id;
}

/**
 * Store a mailbox connected with OAuth (T-0216, ADR-0105 rule 5): the provider's fixed IMAP host,
 * the refresh token sealed with AAD field `refresh_token`. The active mailbox becomes superseded.
 */
export async function saveOAuthBillsMailbox(
  trx: Trx,
  kms: Kms,
  companyId: string,
  input: OAuthBillsMailboxInput,
): Promise<string> {
  const company = companyId.toLowerCase();
  if (!isMailboxOAuthProvider(input.provider)) throw new BillsMailboxError('unknown provider');
  const username = input.username.trim();
  const folder = input.folder ?? 'INBOX';
  checkUsername(username);
  if (!FOLDER.test(folder)) throw new BillsMailboxError('folder must be printable ASCII');
  if (!/^[\x21-\x7e]{1,4000}$/.test(input.refreshToken)) {
    throw new BillsMailboxError('refresh token must be 1-4000 printable characters');
  }
  const spec = MAILBOX_OAUTH_PROVIDERS[input.provider];
  const tenantId = await currentTenant(trx);
  const id = randomUUID();
  const sealed = await sealField(
    kms,
    input.refreshToken,
    aadFor(tenantId, company, id, 'refresh_token'),
  );
  await trx
    .updateTable('app.bill_inbox_mailbox')
    .set({ status: 'superseded' })
    .where('company_id', '=', company)
    .where('status', '=', 'active')
    .execute();
  await trx
    .insertInto('app.bill_inbox_mailbox')
    .values({
      id,
      company_id: company,
      host: spec.imapHost,
      port: spec.imapPort,
      username,
      folder,
      ...sealedColumns(sealed),
      auth_method: 'oauth2',
      oauth_provider: input.provider,
      created_by: input.createdBy ?? null,
    })
    .execute();
  return id;
}

const VIEW = [
  'id',
  'company_id',
  'host',
  'port',
  'username',
  'folder',
  'status',
  'uidvalidity',
  'last_uid',
  'refused_count',
  'last_polled_at',
  'last_error',
  'created_at',
  'auth_method',
  'oauth_provider',
  'secret_rotation_failed_at',
  'host_refused_at',
] as const;

/** The company's mailboxes, newest first, without secrets. */
export async function listBillsMailboxes(trx: Trx, companyId: string): Promise<BillsMailboxView[]> {
  const rows = await trx
    .selectFrom('app.bill_inbox_mailbox')
    .select(VIEW)
    .where('company_id', '=', companyId.toLowerCase())
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    companyId: r.company_id,
    host: r.host,
    port: r.port,
    username: r.username,
    folder: r.folder,
    status: r.status,
    uidValidity: r.uidvalidity === null ? null : Number.parseInt(r.uidvalidity, 10),
    lastUid: Number.parseInt(r.last_uid, 10),
    refusedCount: r.refused_count,
    lastPolledAt: r.last_polled_at,
    // A guard refusal has its own column (migration 0091; the last_error CHECK cannot carry it).
    lastError: r.last_error ?? (r.host_refused_at ? 'host_not_allowed' : null),
    createdAt: r.created_at,
    authMethod: r.auth_method === 'oauth2' ? 'oauth2' : 'login',
    oauthProvider: r.oauth_provider,
    secretRotationFailedAt: r.secret_rotation_failed_at,
  }));
}

export interface PollDeps {
  readonly kms: Kms;
  /**
   * How to reach a mailbox; default the destination guard (ADR-0111 rule 2, r13 F2): port 993,
   * public addresses only, pinned, implicit TLS with certificate verification.
   */
  readonly connector?: (m: { host: string; port: number }) => ImapConnector;
  /** Install switch LF_MAILBOX_ALLOW_PRIVATE_HOSTS for the default connector. Default false. */
  readonly allowPrivateHosts?: boolean;
  /** Message ceiling (RFC822.SIZE); default 25 MiB (RQ-0177 F5). */
  readonly maxMessageBytes?: number;
  /** Most messages handled per poll; default 50. The rest wait for the next poll. */
  readonly maxPerPoll?: number;
  readonly commandTimeoutMs?: number;
  readonly now?: () => Date;
  /** OAuth client configuration (ADR-0105 rule 2); without it OAuth mailboxes fail connect_failed. */
  readonly oauth?: MailboxOAuthConfig | null;
}

export interface PollResult {
  readonly mailboxId: string;
  readonly status: 'ok' | 'failed' | 'skipped';
  readonly error?:
    ImapErrorKind | 'host_not_allowed' | 'credentials_unreadable' | 'token_rotation_failed';
  readonly ingested: number;
  /** Messages already in the inbox (same Message-ID), e.g. after a UIDVALIDITY reset. */
  readonly replayed: number;
  readonly refused: readonly { uid: number; reason: 'too_large' | 'invalid_email' }[];
  /** More new messages than maxPerPoll were waiting. */
  readonly remaining: boolean;
}

interface MailboxRow {
  id: string;
  company_id: string;
  host: string;
  port: number;
  username: string;
  folder: string;
  status: string;
  uidvalidity: string | null;
  last_uid: string;
  auth_method: 'password' | 'oauth2';
  oauth_provider: MailboxOAuthProvider | null;
}

/**
 * Advance the cursor to `uid` under `uidValidity`, after `work` ran in the same transaction.
 * Returns false (and runs nothing) when the cursor has already passed `uid` — another poller did it.
 */
async function step(
  db: Kysely<Database>,
  tenantId: string,
  mailboxId: string,
  uidValidity: number,
  uid: number,
  work: (trx: Trx, companyId: string) => Promise<{ refused: boolean; replayed?: boolean }>,
): Promise<{ done: boolean; refused: boolean; replayed: boolean }> {
  return withTenant(db, tenantId, async (trx) => {
    const row = (
      await sql<{ company_id: string; uidvalidity: string | null; last_uid: string }>`
        SELECT company_id::text, uidvalidity::text, last_uid::text FROM app.bill_inbox_mailbox
         WHERE id = ${mailboxId}::uuid FOR UPDATE`.execute(trx)
    ).rows[0];
    if (!row) return { done: false, refused: false, replayed: false };
    const sameValidity =
      row.uidvalidity !== null && Number.parseInt(row.uidvalidity, 10) === uidValidity;
    const cursor = sameValidity ? Number.parseInt(row.last_uid, 10) : 0;
    if (uid <= cursor) return { done: false, refused: false, replayed: false };
    const out = await work(trx, row.company_id);
    const replayed = out.replayed === true;
    await trx
      .updateTable('app.bill_inbox_mailbox')
      .set((eb) => ({
        uidvalidity: String(uidValidity),
        last_uid: String(uid),
        refused_count: out.refused ? eb('refused_count', '+', 1) : eb.ref('refused_count'),
      }))
      .where('id', '=', mailboxId)
      .execute();
    return { done: true, refused: out.refused, replayed };
  });
}

/** Re-seal attempts for a rotated refresh token, and the pause before each retry (RQ-0190 F2). */
const ROTATION_RETRY_DELAYS_MS = [100, 400] as const;

/**
 * One re-seal of a rotated refresh token into the same (active, oauth2) row on `trx`; same AAD
 * (ADR-0105 rule 6). False when the row is no longer an active OAuth mailbox. A previous rotation
 * failure is cleared in the same transaction.
 */
async function resealInTx(
  trx: Trx,
  kms: Kms,
  tenantId: string,
  row: MailboxRow,
  refreshToken: string,
): Promise<boolean> {
  const sealed = await sealField(
    kms,
    refreshToken,
    aadFor(tenantId.toLowerCase(), row.company_id, row.id, 'refresh_token'),
  );
  // lf_app has no UPDATE on the secret columns; the narrow SECURITY DEFINER function does it for
  // an active oauth2 row of this tenant only (migration 0083). A superseded row is left alone.
  const r = await sql<{ ok: boolean }>`SELECT app.rotate_bill_inbox_refresh_token(
        ${row.id}::uuid, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag},
        ${sealed.wrappedDek}, ${sealed.keyId}, ${sealed.version}::smallint) AS ok`.execute(trx);
  const ok = r.rows[0]?.ok === true;
  if (ok) {
    await trx
      .updateTable('app.bill_inbox_mailbox')
      .set({ secret_rotation_failed_at: null })
      .where('id', '=', row.id)
      .where('secret_rotation_failed_at', 'is not', null)
      .execute();
  }
  return ok;
}

/**
 * The poller's re-seal in its own transaction. Returns false when the row is gone. A KMS or
 * database failure is retried (T-0243); the last one is thrown.
 */
async function rotateRefreshToken(
  db: Kysely<Database>,
  kms: Kms,
  tenantId: string,
  row: MailboxRow,
  refreshToken: string,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withTenant(db, tenantId, (trx) =>
        resealInTx(trx, kms, tenantId, row, refreshToken),
      );
    } catch (e) {
      const delay = ROTATION_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw e;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** One outcome per poll: a guard refusal goes to host_refused_at (migration 0091), any other class to last_error. */
async function record(
  db: Kysely<Database>,
  tenantId: string,
  mailboxId: string,
  now: Date,
  error: string | null,
): Promise<void> {
  const refused = error === 'host_not_allowed';
  await withTenant(db, tenantId, (trx) =>
    trx
      .updateTable('app.bill_inbox_mailbox')
      .set({
        last_polled_at: now,
        last_error: refused ? null : error,
        host_refused_at: refused ? now : null,
      })
      .where('id', '=', mailboxId)
      .execute(),
  );
}

/** The active mailbox row and its opened secret (null when it cannot be opened), or null. */
async function loadMailboxIn(
  trx: Trx,
  kms: Kms,
  tenantId: string,
  mailboxId: string,
): Promise<{ row: MailboxRow; secret: string | null } | null> {
  const row = await trx
    .selectFrom('app.bill_inbox_mailbox')
    .select([
      'id',
      'company_id',
      'host',
      'port',
      'username',
      'folder',
      'status',
      'uidvalidity',
      'last_uid',
      'password_ct',
      'password_iv',
      'password_tag',
      'password_dek_wrapped',
      'password_kek_id',
      'password_enc_version',
      'auth_method',
      'oauth_provider',
    ])
    .where('id', '=', mailboxId)
    .executeTakeFirst();
  if (!row || row.status !== 'active') return null;
  try {
    const secret = await openField(
      kms,
      {
        ciphertext: row.password_ct,
        iv: row.password_iv,
        tag: row.password_tag,
        wrappedDek: row.password_dek_wrapped,
        keyId: row.password_kek_id,
        version: row.password_enc_version,
      },
      aadFor(tenantId.toLowerCase(), row.company_id, row.id, fieldOf(row.auth_method)),
    );
    return { row: row as MailboxRow, secret };
  } catch {
    // DecryptionError or an unknown KMS key: the stored secret cannot be opened (fail closed).
    return { row: row as MailboxRow, secret: null };
  }
}

const loadMailbox = (db: Kysely<Database>, kms: Kms, tenantId: string, mailboxId: string) =>
  withTenant(db, tenantId, (trx) => loadMailboxIn(trx, kms, tenantId, mailboxId));

/** Keeps a rotated refresh token: kept, the row is gone, or keeping it failed (and was flagged). */
type KeepRotated = (refreshToken: string) => Promise<'kept' | 'gone' | 'failed'>;

/**
 * Where and how to sign in: the stored host with the password, or (OAuth) the provider's fixed
 * host with a fresh access token (ADR-0105 rules 1, 6-7). A rotated refresh token is kept before
 * the access token is used (T-0243, RQ-0190 F2): when keeping it fails the answer is
 * token_rotation_failed; when the row is no longer an active OAuth mailbox it is `gone`.
 */
async function accessFor(
  deps: { readonly oauth?: MailboxOAuthConfig | null | undefined },
  row: MailboxRow,
  secret: string,
  keep: KeepRotated,
): Promise<
  | { accessToken: string | null; endpoint: { host: string; port: number } }
  | { error: 'auth_failed' | 'connect_failed' | 'token_rotation_failed' }
  | { gone: true }
> {
  if (row.auth_method !== 'oauth2') {
    return { accessToken: null, endpoint: { host: row.host, port: row.port } };
  }
  const provider = row.oauth_provider;
  if (!provider || !deps.oauth) return { error: 'connect_failed' };
  const spec = MAILBOX_OAUTH_PROVIDERS[provider];
  let t: Awaited<ReturnType<typeof refreshAccessToken>>;
  try {
    t = await refreshAccessToken(deps.oauth, provider, secret);
  } catch (e) {
    if (!(e instanceof MailboxOAuthError)) throw e;
    return { error: e.kind === 'auth_failed' ? 'auth_failed' : 'connect_failed' };
  }
  if (t.refreshToken !== null && t.refreshToken !== secret) {
    const kept = await keep(t.refreshToken);
    if (kept === 'failed') return { error: 'token_rotation_failed' };
    if (kept === 'gone') return { gone: true };
  }
  return { accessToken: t.accessToken, endpoint: { host: spec.imapHost, port: spec.imapPort } };
}

/** What Test connection answers (ADR-0111 rule 1): `ok` or a fixed class, never server text. */
export type MailboxTestResult =
  'ok' | ImapErrorKind | 'host_not_allowed' | 'credentials_unreadable' | 'token_rotation_failed';

export interface MailboxTestDeps {
  readonly kms: Kms;
  readonly oauth?: MailboxOAuthConfig | null;
  /** How to reach the mailbox; the API passes the destination guard (ADR-0111 rule 2). */
  readonly connector: (m: { host: string; port: number }) => ImapConnector;
  readonly commandTimeoutMs?: number;
  /**
   * Makes the request's work so far durable before any IMAP connection (the API passes its
   * commit point, ADR-0119): called once, right after a rotated refresh token was re-sealed.
   */
  readonly commit?: () => Promise<void>;
}

/**
 * Test the active mailbox (T-0237, ADR-0111, DL-0991): sign in, EXAMINE the folder read-only,
 * log out. Ingests nothing and leaves the cursor and status alone; the only write is a rotated
 * OAuth refresh token (ADR-0105 rule 6). Returns null when the mailbox is not active.
 *
 * Everything runs on the caller's transaction `trx` (security review r13 F1, ADR-0111 addendum):
 * one database connection per Test, never a second one from the pool while the first waits, so
 * parallel Tests cannot exhaust the pool. The caller bounds how many run at once. A failed
 * re-seal is rolled back to a savepoint and flagged (secret_rotation_failed_at), so the request
 * transaction can still commit; a good one is committed through `deps.commit` before the IMAP
 * part starts (T-0265), so a later failure of the request keeps the new token.
 */
export async function testBillsMailbox(
  trx: Trx,
  deps: MailboxTestDeps,
  mailboxId: string,
): Promise<MailboxTestResult | null> {
  const tenantId = await currentTenant(trx);
  const loaded = await loadMailboxIn(trx, deps.kms, tenantId, mailboxId);
  if (!loaded) return null;
  if (loaded.secret === null) return 'credentials_unreadable';
  const { row, secret } = loaded;
  const access = await accessFor(deps, row, secret, async (token) => {
    await sql`SAVEPOINT bill_inbox_reseal`.execute(trx);
    let ok: boolean;
    try {
      ok = await resealInTx(trx, deps.kms, tenantId, row, token);
      await sql`RELEASE SAVEPOINT bill_inbox_reseal`.execute(trx);
    } catch {
      await sql`ROLLBACK TO SAVEPOINT bill_inbox_reseal`.execute(trx);
      await trx
        .updateTable('app.bill_inbox_mailbox')
        .set({ secret_rotation_failed_at: new Date() })
        .where('id', '=', row.id)
        .execute();
      return 'failed';
    }
    if (!ok) return 'gone';
    // Durable before the IMAP part: a later failure of the request must not lose it (T-0265).
    await deps.commit?.();
    return 'kept';
  });
  if ('gone' in access) return null;
  if ('error' in access) return access.error;
  let client: ImapClient | null = null;
  try {
    client = await ImapClient.connect(deps.connector(access.endpoint), {
      maxLiteralBytes: 64 * 1024,
      commandTimeoutMs: deps.commandTimeoutMs ?? 10_000,
    });
    if (access.accessToken !== null) {
      await client.authenticateXOAuth2(row.username, access.accessToken);
    } else {
      await client.login(row.username, secret);
    }
    await client.examine(row.folder);
    await client.logout();
    return 'ok';
  } catch (e) {
    client?.close();
    if (e instanceof ImapError) return e.kind;
    if (e instanceof ImapConnectRefusal) return 'host_not_allowed';
    throw e;
  }
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/**
 * The active mailbox's id when it is a password mailbox with exactly these settings and this
 * password (replay by state, DL-0993), else null. The passwords are compared in constant time
 * over their SHA-256 digests (r13 F8).
 */
export async function sameBillsMailbox(
  trx: Trx,
  kms: Kms,
  companyId: string,
  input: { host: string; username: string; password: string; folder?: string },
): Promise<string | null> {
  const company = companyId.toLowerCase();
  const row = await trx
    .selectFrom('app.bill_inbox_mailbox')
    .selectAll()
    .where('company_id', '=', company)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (
    !row ||
    row.auth_method !== 'password' ||
    row.host !== input.host.trim() ||
    row.port !== 993 ||
    row.username !== input.username.trim() ||
    row.folder !== (input.folder ?? 'INBOX')
  ) {
    return null;
  }
  const tenantId = await currentTenant(trx);
  try {
    const stored = await openField(
      kms,
      {
        ciphertext: row.password_ct,
        iv: row.password_iv,
        tag: row.password_tag,
        wrappedDek: row.password_dek_wrapped,
        keyId: row.password_kek_id,
        version: row.password_enc_version,
      },
      aadFor(tenantId, company, row.id),
    );
    return timingSafeEqual(sha256(stored), sha256(input.password)) ? row.id : null;
  } catch {
    return null;
  }
}

/** Poll one active mailbox of a tenant. Never throws for mail-server problems (see PollResult). */
export async function pollBillsMailbox(
  db: Kysely<Database>,
  deps: PollDeps,
  c: { tenantId: string; mailboxId: string },
): Promise<PollResult> {
  const now = deps.now ?? (() => new Date());
  const maxBytes = deps.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const maxPerPoll = deps.maxPerPoll ?? 50;
  const base = { mailboxId: c.mailboxId, ingested: 0, replayed: 0, refused: [], remaining: false };

  // 1. Read the configuration and open the secret (short transaction, no network).
  const loaded = await loadMailbox(db, deps.kms, c.tenantId, c.mailboxId);
  if (!loaded) return { ...base, status: 'skipped' };
  if (loaded.secret === null) {
    await record(db, c.tenantId, c.mailboxId, now(), 'credentials_unreadable');
    return { ...base, status: 'failed', error: 'credentials_unreadable' };
  }
  const { row, secret: password } = loaded;

  // 1b. OAuth: a fresh access token (network, outside any transaction); keep a rotated refresh
  // token (ADR-0105 rules 6-7, T-0243). The IMAP host is the provider's, never the stored one.
  const access = await accessFor(deps, row, password, async (token) => {
    try {
      return (await rotateRefreshToken(db, deps.kms, c.tenantId, row, token)) ? 'kept' : 'gone';
    } catch {
      await withTenant(db, c.tenantId, (trx) =>
        trx
          .updateTable('app.bill_inbox_mailbox')
          // This poll's outcome is the rotation failure, not an older error class (T-0256).
          .set({
            secret_rotation_failed_at: now(),
            last_polled_at: now(),
            last_error: null,
            host_refused_at: null,
          })
          .where('id', '=', row.id)
          .execute(),
      );
      return 'failed';
    }
  });
  if ('gone' in access) return { ...base, status: 'skipped' };
  if ('error' in access) {
    if (access.error !== 'token_rotation_failed') {
      await record(db, c.tenantId, row.id, now(), access.error);
    }
    return { ...base, status: 'failed', error: access.error };
  }
  const { accessToken, endpoint } = access;
  const connector = (
    deps.connector ??
    ((m) => guardedImapConnector(m.host, m.port, { allowPrivate: deps.allowPrivateHosts === true }))
  )(endpoint);

  // 2. Talk to the server; each message is committed on its own.
  let client: ImapClient | null = null;
  let ingested = 0;
  let replayed = 0;
  const refused: { uid: number; reason: 'too_large' | 'invalid_email' }[] = [];
  let remaining = false;
  try {
    client = await ImapClient.connect(connector, {
      maxLiteralBytes: maxBytes,
      ...(deps.commandTimeoutMs ? { commandTimeoutMs: deps.commandTimeoutMs } : {}),
    });
    if (accessToken !== null) await client.authenticateXOAuth2(row.username, accessToken);
    else await client.login(row.username, password);
    const box = await client.examine(row.folder);
    const sameValidity =
      row.uidvalidity !== null && Number.parseInt(row.uidvalidity, 10) === box.uidValidity;
    const cursor = sameValidity ? Number.parseInt(row.last_uid, 10) : 0;
    const all = await client.searchUidsAfter(cursor);
    const uids = all.slice(0, maxPerPoll);
    remaining = all.length > uids.length;
    const sizes = await client.fetchSizes(uids);
    for (const uid of uids) {
      const size = sizes.get(uid);
      if (size === undefined) continue; // expunged meanwhile
      if (size > maxBytes) {
        const r = await step(db, c.tenantId, row.id, box.uidValidity, uid, () =>
          Promise.resolve({ refused: true }),
        );
        if (r.done) refused.push({ uid, reason: 'too_large' });
        continue;
      }
      const raw = await client.fetchMessage(uid);
      const r = await step(db, c.tenantId, row.id, box.uidValidity, uid, async (trx, companyId) => {
        await sql`SAVEPOINT bill_inbox_ingest`.execute(trx);
        try {
          const item = await ingestBillEmail(trx, { companyId, raw });
          await sql`RELEASE SAVEPOINT bill_inbox_ingest`.execute(trx);
          return { refused: false, replayed: item.replayed };
        } catch (e) {
          if (!(e instanceof InboxError)) throw e;
          await sql`ROLLBACK TO SAVEPOINT bill_inbox_ingest`.execute(trx);
          return { refused: true };
        }
      });
      if (!r.done) continue;
      if (r.refused) refused.push({ uid, reason: 'invalid_email' });
      else if (r.replayed) replayed += 1;
      else ingested += 1;
    }
    await client.logout();
  } catch (e) {
    client?.close();
    // A guard refusal (stored non-public IP literal, localhost, port not 993) is host_not_allowed
    // (T-0251, migration 0091). A name resolving to a non-public address already arrives as
    // ImapError connect_failed, like a name that does not resolve (r13 F4, DL-1015).
    const kind =
      e instanceof ImapError ? e.kind : e instanceof ImapConnectRefusal ? 'host_not_allowed' : null;
    if (kind === null) throw e;
    await record(db, c.tenantId, row.id, now(), kind);
    return {
      mailboxId: row.id,
      status: 'failed',
      error: kind,
      ingested,
      replayed,
      refused,
      remaining,
    };
  }
  await record(db, c.tenantId, row.id, now(), null);
  return { mailboxId: row.id, status: 'ok', ingested, replayed, refused, remaining };
}

/**
 * How long the tenant poll job leaves a mailbox flagged secret_rotation_failed_at alone after its
 * last failure (T-0256, RQ-0196 F4): one attempt an hour instead of every 5 minutes, so the old
 * refresh token is presented again rarely; it recovers by itself once the key service is healthy.
 */
export const ROTATION_FAILURE_BACKOFF_MS = 60 * 60_000;

/**
 * Poll every active mailbox of one tenant (the `ap.inbox.poll` job). A mailbox whose rotated
 * refresh token could not be kept less than ROTATION_FAILURE_BACKOFF_MS ago is not polled; it is
 * reported `skipped` with `token_rotation_failed`.
 */
export async function pollTenantMailboxes(
  db: Kysely<Database>,
  deps: PollDeps,
  tenantId: string,
): Promise<PollResult[]> {
  const ids = await withTenant(db, tenantId, async (trx) => {
    await clearStaleMailboxOAuthVerifiers(trx);
    return trx
      .selectFrom('app.bill_inbox_mailbox')
      .select(['id', 'secret_rotation_failed_at'])
      .where('status', '=', 'active')
      .orderBy('id')
      .execute();
  });
  const now = (deps.now ?? (() => new Date()))().getTime();
  const out: PollResult[] = [];
  for (const { id, secret_rotation_failed_at: failedAt } of ids) {
    if (failedAt !== null && now - failedAt.getTime() < ROTATION_FAILURE_BACKOFF_MS) {
      out.push({
        mailboxId: id,
        status: 'skipped',
        error: 'token_rotation_failed',
        ingested: 0,
        replayed: 0,
        refused: [],
        remaining: false,
      });
      continue;
    }
    out.push(await pollBillsMailbox(db, deps, { tenantId, mailboxId: id }));
  }
  return out;
}

/**
 * Clear the PKCE verifier of every request of the current tenant that is consumed or expired
 * (by the database clock, as the guard trigger checks) and still holds one (T-0243, RQ-0190 F3).
 * Run by each start and by the tenant's inbox poll. Returns how many were cleared. Rows another
 * transaction has locked are skipped (in id order, SKIP LOCKED): the sweep never waits, so it
 * cannot deadlock with a concurrent start or callback; the next sweep clears them (T-0256).
 */
export async function clearStaleMailboxOAuthVerifiers(trx: Trx): Promise<number> {
  const r = await sql`
    WITH stale AS (
      SELECT id FROM app.bill_inbox_oauth_request
       WHERE code_verifier IS NOT NULL
         AND (consumed_at IS NOT NULL OR expires_at <= clock_timestamp())
       ORDER BY id
         FOR UPDATE SKIP LOCKED
    )
    UPDATE app.bill_inbox_oauth_request r
       SET code_verifier = NULL, verifier_cleared_at = clock_timestamp()
      FROM stale
     WHERE r.id = stale.id`.execute(trx);
  return Number.parseInt(String(r.numAffectedRows ?? 0n), 10);
}
