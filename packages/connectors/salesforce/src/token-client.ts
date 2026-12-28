/**
 * Token exchange for the JWT bearer flow (RQ-0024 F2–F4, DL-0105). The HTTP client is injected
 * (production: fetch; tests: a local fake endpoint). Errors map to stable codes and never carry
 * the assertion or a token.
 */
import {
  refusedHostOf,
  trustedInstanceOrigin,
  type TrustedInstanceOrigin,
} from './instance-host.ts';
import { assertLoginUrl } from './jwt.ts';

export type HttpPost = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * The whole token exchange (connect, send, read) must answer within this, or it fails as
 * `token_endpoint_unavailable`. Kept at half the token helper's 30 s claim, so a claim is never
 * taken over while its first exchange can still answer (T-0518, ADR-0151 decision 8).
 */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;

/** Production client: global fetch. */
export const fetchHttpPost: HttpPost = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: 'error' });
  return { status: res.status, text: () => res.text() };
};

export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

export const tokenEndpoint = (audience: string): string => {
  assertLoginUrl(audience);
  return `${audience}/services/oauth2/token`;
};

export type SalesforceAuthErrorCode =
  | 'not_preauthorized'
  | 'invalid_audience'
  | 'invalid_assertion'
  | 'invalid_user'
  | 'ip_restricted'
  | 'invalid_grant'
  | 'invalid_client'
  | 'unsupported_grant_type'
  | 'token_endpoint_unavailable'
  | 'malformed_response'
  | 'untrusted_instance_url';

const HINTS: Record<SalesforceAuthErrorCode, string> = {
  not_preauthorized:
    'the External Client App is not pre-authorised for the integration user (admin-approved users + permission set)',
  invalid_audience: 'the login URL does not match the org (production vs sandbox)',
  invalid_assertion:
    'the assertion was refused: key does not match the uploaded certificate, certificate expired, or clock skew',
  invalid_user: 'the integration user is unknown, inactive or frozen',
  ip_restricted: 'the IP policy or login hours refuse this server',
  invalid_grant: 'Salesforce refused the grant',
  invalid_client: 'the consumer key is not known to the org',
  unsupported_grant_type:
    'the app does not accept the JWT bearer grant (OAuth settings / digital signature missing)',
  token_endpoint_unavailable: 'the Salesforce token endpoint could not be reached',
  malformed_response: 'the token endpoint answered without a usable access token',
  untrusted_instance_url:
    'the instance URL is not a Salesforce My Domain (https://<name>.my.salesforce.com); the access token was not used',
};

export class SalesforceAuthError extends Error {
  readonly code: SalesforceAuthErrorCode;
  readonly retryable: boolean;
  readonly status: number | null;
  /** Salesforce's error_description (truncated), or the refused instance host; never a secret. */
  readonly description: string | null;

  constructor(code: SalesforceAuthErrorCode, status: number | null, description: string | null) {
    super(`salesforce auth failed (${code}): ${HINTS[code]}`);
    this.name = 'SalesforceAuthError';
    this.code = code;
    this.retryable = code === 'token_endpoint_unavailable';
    this.status = status;
    this.description = description;
  }
}

/**
 * A token answer that does not belong to the connection's org (security review 1 L1, DL-1855):
 * another org answered (a refreshed sandbox is the usual cause), or the answer named no org.
 * Permanent: a retry gets the same answer, so the delivery becomes a Sync issue at once. Nothing
 * is stored or sent when it is thrown.
 */
export class SalesforceOrgMismatch extends Error {
  readonly retryable = false;
  /** The connection's recorded org, or null when it has none yet. */
  readonly expectedOrgId: string | null;
  /** The org the answer named, or null when it named none. */
  readonly answeredOrgId: string | null;

  constructor(expectedOrgId: string | null, answeredOrgId: string | null) {
    super(
      answeredOrgId === null
        ? `Salesforce accepted the sign-in but did not say which org it belongs to` +
            (expectedOrgId === null ? '' : ` (this company is connected to org ${expectedOrgId})`) +
            '. Nothing was stored or sent. Use Test connection in Settings, Salesforce connection; if ' +
            'it says the same, connect again.'
        : `Salesforce answered for org ${answeredOrgId}, but this company is connected to org ` +
            `${expectedOrgId ?? 'unknown'}. Nothing was stored or sent. A refreshed sandbox is the usual ` +
            'cause: a refresh gives the sandbox a new org id. Check the connection in Settings, ' +
            'Salesforce connection; to use the new org, connect it again (refused once data has moved).',
    );
    this.name = 'SalesforceOrgMismatch';
    this.expectedOrgId = expectedOrgId;
    this.answeredOrgId = answeredOrgId;
  }
}

/**
 * The org rule every token exchange goes through (security review 1 L1, DL-1855): the answer must
 * name an org, and when the connection has one recorded, the same one. Returns the answer's org
 * (a connection without a recorded org learns it from here, L5).
 */
export function orgOfGrant(recordedOrgId: string | null, grant: Pick<TokenGrant, 'orgId'>): string {
  if (grant.orgId === null || (recordedOrgId !== null && grant.orgId !== recordedOrgId)) {
    throw new SalesforceOrgMismatch(recordedOrgId, grant.orgId);
  }
  return grant.orgId;
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Map a non-2xx token-endpoint response to a stable code (RQ-0024 F4). */
export function mapTokenError(status: number, bodyText: string): SalesforceAuthError {
  const body = parseJson(bodyText);
  if (status >= 500 || !body || typeof body.error !== 'string') {
    return new SalesforceAuthError('token_endpoint_unavailable', status, null);
  }
  const error = body.error.toLowerCase();
  const raw = typeof body.error_description === 'string' ? body.error_description : '';
  const desc = raw.toLowerCase();
  const description = raw ? raw.slice(0, 200) : null;
  let code: SalesforceAuthErrorCode;
  if (error === 'invalid_grant') {
    if (desc.includes('approved')) code = 'not_preauthorized';
    else if (desc.includes('audience')) code = 'invalid_audience';
    else if (desc.includes('assertion')) code = 'invalid_assertion';
    else if (desc.includes('ip restricted') || desc.includes('login hours')) code = 'ip_restricted';
    else if (desc.includes('user')) code = 'invalid_user';
    else code = 'invalid_grant';
  } else if (error === 'invalid_client_id' || error === 'invalid_client') {
    code = 'invalid_client';
  } else if (error === 'unsupported_grant_type') {
    code = 'unsupported_grant_type';
  } else {
    code = 'invalid_grant';
  }
  return new SalesforceAuthError(code, status, description);
}

export interface TokenGrant {
  accessToken: string;
  /** The checked My Domain origin (T-0314); branded so only a checked value fits a session. */
  instanceUrl: TrustedInstanceOrigin;
  issuedAt: Date | null;
  scope: string | null;
  /**
   * The org id from the identity URL in `id` (…/id/<org id>/<user id>), or null when it is
   * missing or malformed (T-0518, ADR-0151 decision 5, RQ-0271).
   */
  orgId: string | null;
}

const IDENTITY_URL =
  /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/id\/(00D[0-9A-Za-z]{12}(?:[0-9A-Za-z]{3})?)\/005[0-9A-Za-z]{12}(?:[0-9A-Za-z]{3})?$/;

/** The org id of a token response's identity URL, or null. */
export function orgIdOfIdentityUrl(id: unknown): string | null {
  if (typeof id !== 'string' || id.length > 300) return null;
  return IDENTITY_URL.exec(id)?.[2] ?? null;
}

export async function exchangeJwtAssertion(
  http: HttpPost,
  audience: string,
  assertion: string,
  opts: { timeoutMs?: number } = {},
): Promise<TokenGrant> {
  const url = tokenEndpoint(audience);
  const timeoutMs = opts.timeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The race bounds the wait even for an injected client that ignores the signal.
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('token exchange timed out'));
    }, timeoutMs);
  });
  let status: number;
  let text: string;
  try {
    const answer = (async () => {
      const res = await http(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString(),
        signal: abort.signal,
      });
      return { status: res.status, text: await res.text() };
    })();
    answer.catch(() => undefined);
    ({ status, text } = await Promise.race([answer, timedOut]));
  } catch {
    throw new SalesforceAuthError('token_endpoint_unavailable', null, null);
  } finally {
    clearTimeout(timer);
  }
  if (status < 200 || status >= 300) throw mapTokenError(status, text);
  const body = parseJson(text);
  const accessToken = body?.access_token;
  const instanceUrl = body?.instance_url;
  if (
    typeof accessToken !== 'string' ||
    accessToken.length === 0 ||
    typeof instanceUrl !== 'string' ||
    !/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/?$/.test(instanceUrl)
  ) {
    throw new SalesforceAuthError('malformed_response', status, null);
  }
  // The token goes wherever instance_url points: My Domain only (T-0314, RQ-0215).
  const origin = trustedInstanceOrigin(instanceUrl);
  if (origin === null) {
    throw new SalesforceAuthError('untrusted_instance_url', status, refusedHostOf(instanceUrl));
  }
  const issued = Number(body?.issued_at);
  return {
    accessToken,
    instanceUrl: origin,
    issuedAt: Number.isFinite(issued) && issued > 0 ? new Date(issued) : null,
    scope: typeof body?.scope === 'string' ? body.scope : null,
    orgId: orgIdOfIdentityUrl(body?.id),
  };
}
