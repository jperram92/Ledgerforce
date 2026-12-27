/**
 * Plain words and rules for the Sync issues inbox (T-0092, RQ-0047; P2, P6, P9): the filter in
 * the address, status words, which action each status allows (mirroring `retrySyncIssue` and
 * `ignoreSyncIssue` in packages/outbox), and every connector error kind said as what happened and
 * what to do next. The API stays the authority; this only explains.
 */
import { messageFor } from '../admin/messages.ts';
import type { InboxQuery, StatusFilter, SyncIssueError, SyncIssueStatus } from './client.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STATUS_WORD: Record<SyncIssueStatus, string> = {
  open: 'Needs a person',
  retried: 'Retry sent',
  resolved: 'Fixed',
  ignored: 'Ignored',
};

/** The filter links, in a fixed order (P14). */
export const STATUS_FILTERS: readonly { value: StatusFilter; label: string; empty: string }[] = [
  { value: 'open', label: STATUS_WORD.open, empty: 'Nothing needs a person' },
  { value: 'retried', label: STATUS_WORD.retried, empty: 'No retries on their way' },
  { value: 'ignored', label: STATUS_WORD.ignored, empty: 'No ignored issues' },
  { value: 'resolved', label: STATUS_WORD.resolved, empty: 'No fixed issues yet' },
  { value: 'all', label: 'All', empty: 'No sync issues' },
];

/** The inbox's search params, keeping only what the API accepts (RQ-0047 F2). */
export function inboxSearch(search: Record<string, unknown>): InboxQuery {
  const out: InboxQuery = {};
  const s = search['status'];
  if (typeof s === 'string' && STATUS_FILTERS.some((f) => f.value === s)) {
    out.status = s as StatusFilter;
  }
  const a = search['after'];
  if (typeof a === 'string' && UUID.test(a)) out.after = a;
  return out;
}

/** `invoice` → `Invoice`, `credit_note` → `Credit note`. */
export function recordLabel(aggregateType: string): string {
  const words = aggregateType.replace(/[_.-]+/g, ' ').trim();
  if (words === '') return 'Record';
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

/** `salesforce` → `Salesforce`. */
export function connectorLabel(connector: string): string {
  return connector === 'salesforce' ? 'Salesforce' : recordLabel(connector);
}

const FIXED = 'This was fixed: Salesforce accepted the retry. Nothing is left to do.';

/** `true` when the action is offered; otherwise the sentence that says why not (P6). */
export function actionsFor(status: SyncIssueStatus): {
  retry: true | string;
  ignore: true | string;
} {
  switch (status) {
    case 'open':
      return { retry: true, ignore: true };
    case 'ignored':
      return {
        retry: true,
        ignore: 'It is already ignored. Retry it if it should go out after all.',
      };
    case 'retried':
      return {
        retry:
          'A retry is already on its way. This issue is marked fixed when Salesforce accepts it.',
        ignore: 'There is nothing to ignore while a retry is on its way.',
      };
    case 'resolved':
      return { retry: FIXED, ignore: FIXED };
  }
}

/** Every `kind` a delivery failure can carry (Salesforce connector, RQ-0040 F6; outbox). */
const KINDS = {
  session_expired: {
    heading: 'The Salesforce sign-in had expired',
    next: 'LedgerForce signs in again when it retries. If it keeps failing, check the Salesforce connection in Settings.',
  },
  unavailable: {
    heading: 'Salesforce could not be reached',
    next: 'This is usually Salesforce maintenance or a network fault. Retry once Salesforce is back.',
  },
  rate_limited: {
    heading: 'Salesforce asked LedgerForce to slow down',
    next: 'Too many requests reached Salesforce at once. Retry in a few minutes.',
  },
  request_limit: {
    heading: 'Your Salesforce org reached its API limit',
    next: 'Salesforce refused more API calls for now. Retry later, once the daily allowance has room again.',
  },
  throttled: {
    heading: 'LedgerForce held back to stay within its API share',
    next: 'It stops at its configured share of your daily Salesforce API allowance. Retry later, when usage has dropped.',
  },
  rejected: {
    heading: 'Salesforce refused the change',
    next: 'Read the Salesforce message below; it is often a validation rule, a locked record or a field the integration user cannot edit. Fix it in Salesforce, then retry.',
  },
  malformed_response: {
    heading: 'Salesforce sent an answer LedgerForce could not read',
    next: 'Retry once. If it happens again, report it with the message below.',
  },
  abandoned: {
    heading: 'The delivery stopped before it finished',
    next: 'The worker sending it stopped part-way. Retry it.',
  },
} as const;

export const ERROR_KINDS = Object.keys(KINDS) as (keyof typeof KINDS)[];

const RECORD_REFUSED = {
  heading: 'Salesforce refused one or more records',
  next: 'Salesforce accepted the request but turned some records away. Read the message below, fix the record in Salesforce, then retry.',
};

const UNKNOWN = {
  heading: 'Something went wrong while sending',
  next: 'Read the message below. Retry once the cause is fixed; if it keeps failing, tell whoever looks after your Salesforce connection.',
};

/** Salesforce status codes with a specific next step (RQ-0047 S6, F5). */
const CODES = {
  ENTITY_IS_LOCKED:
    'The record is locked in Salesforce, usually by an approval process. Unlock it there, then retry.',
  UNABLE_TO_LOCK_ROW:
    'Someone else was changing the same record in Salesforce at that moment. Retry: it usually goes through.',
  FIELD_CUSTOM_VALIDATION_EXCEPTION:
    'A validation rule in Salesforce refused the change. Ask your Salesforce admin to let LedgerForce through, or fix the record, then retry.',
  INVALID_FIELD:
    'A LedgerForce field is missing in Salesforce or hidden from the integration user. Check the LedgerForce package is installed and its fields are visible, then retry.',
  INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY:
    'The integration user cannot see or edit a related record in Salesforce. Give it access, then retry.',
  REQUEST_LIMIT_EXCEEDED: KINDS.request_limit.next,
} as const;

export const SYNC_ERROR_CODES = Object.keys(CODES) as (keyof typeof CODES)[];

const ADMIN = 'your Salesforce admin';
const OPERATOR = 'whoever runs your LedgerForce server';

/**
 * Salesforce sign-in failures (`SalesforceAuthError`, T-0320, RQ-0221, DL-1350/1351): what
 * happened, and who fixes it where — the Salesforce admin in Setup, or whoever runs the LedgerForce
 * server (there is no LedgerForce screen for the connection yet).
 */
const SIGN_IN = {
  not_preauthorized: {
    heading: 'Salesforce has not approved LedgerForce for the integration user',
    next: "Your Salesforce admin: in Setup, set the LedgerForce External Client App to admin-approved users and give the integration user the app's permission set. Then retry.",
  },
  invalid_audience: {
    heading: 'The Salesforce login address does not match your org',
    next: `Production and Developer Edition orgs sign in at login.salesforce.com, sandboxes at test.salesforce.com. Ask ${OPERATOR} to correct the Salesforce connection, then retry.`,
  },
  invalid_assertion: {
    heading: "Salesforce did not accept LedgerForce's signed sign-in",
    next: `Usually the certificate in the External Client App does not match LedgerForce's key, has expired, or the server clock is wrong. Ask ${ADMIN} to check the certificate and ${OPERATOR} to check the key and the clock, then retry.`,
  },
  invalid_user: {
    heading: 'Salesforce does not know the integration user, or it is inactive or frozen',
    next: `Ask ${ADMIN} to check in Setup, under Users, that the integration user exists with the username LedgerForce uses, is active and is not frozen. Then retry.`,
  },
  ip_restricted: {
    heading: "Salesforce refused the sign-in from this server's address or at this time",
    next: `Ask ${ADMIN} to allow the LedgerForce server's IP address and login hours for the integration user's profile, or to relax the app's IP restrictions. Then retry.`,
  },
  invalid_grant: {
    heading: 'Salesforce refused the sign-in',
    next: `Read the message below. Ask ${ADMIN} to check the LedgerForce External Client App and the integration user in Setup, then retry.`,
  },
  invalid_client: {
    heading: "Salesforce does not recognise LedgerForce's consumer key",
    next: `The key must be the one of the External Client App in this org (a sandbox has its own). Ask ${ADMIN} to copy it from Setup and ${OPERATOR} to update the Salesforce connection, then retry.`,
  },
  unsupported_grant_type: {
    heading: 'The LedgerForce app in Salesforce does not allow certificate sign-in',
    next: `Ask ${ADMIN} to turn on the JWT bearer flow in the External Client App's OAuth settings and upload LedgerForce's certificate. Then retry.`,
  },
  token_endpoint_unavailable: {
    heading: "Salesforce's sign-in service could not be reached",
    next: 'This is usually Salesforce maintenance or a network fault. Retry once Salesforce is back.',
  },
  malformed_response: {
    heading: "Salesforce's sign-in answer could not be read",
    next: 'Retry once. If it happens again, report it with the message below.',
  },
  untrusted_instance_url: {
    heading: "Salesforce named an address that is not your org's My Domain",
    next: `LedgerForce sent nothing to that address. Whoever runs your LedgerForce server checks that the Salesforce connection is for your org and saves it again; ${ADMIN} checks the org's My Domain in Setup (it ends in .my.salesforce.com). Then retry.`,
  },
} as const;

export const SIGN_IN_CODES = Object.keys(SIGN_IN) as (keyof typeof SIGN_IN)[];

const SIGN_IN_OTHER = {
  heading: "Salesforce refused LedgerForce's sign-in",
  next: 'Read the message below. Your Salesforce admin checks the LedgerForce External Client App and the integration user in Setup. Then retry.',
};

/** The code a stored `SalesforceAuthError` names: its own field, else the message's prefix. */
function signInCode(e: Pick<SyncIssueError, 'code' | 'message'>): string | null {
  if (e.code) return e.code;
  return /^salesforce auth failed \(([a-z_]+)\)/.exec(e.message)?.[1] ?? null;
}

const SETTINGS_FIX = `Ask ${OPERATOR} to correct the Salesforce connection, then retry.`;
const NEW_KEY = `Ask ${OPERATOR} to replace it with an RSA key of at least 2048 bits, and ${ADMIN} to upload the matching certificate to the External Client App. Then retry.`;

/** `SalesforceConfigError` messages are fixed sentences (RQ-0221 S1); first match wins. */
const SETTINGS: readonly { test: RegExp; heading: string; next: string }[] = [
  {
    test: /^connection has no JWT bearer key/,
    heading: 'The Salesforce connection has no signing key',
    next: `Ask ${OPERATOR} to set up the Salesforce connection again with its private key and certificate, then retry.`,
  },
  {
    test: /^audience must be/,
    heading: 'The Salesforce login address is not one LedgerForce accepts',
    next: `It must be login.salesforce.com or test.salesforce.com. ${SETTINGS_FIX}`,
  },
  {
    test: /^(private key is not|private key must be|RSA key must be)/,
    heading: "LedgerForce's Salesforce signing key cannot be used",
    next: NEW_KEY,
  },
  {
    test: /^(consumer key|integration username)/,
    heading: 'The Salesforce connection is missing its details',
    next: `The consumer key and the integration username must both be filled in. ${SETTINGS_FIX}`,
  },
  {
    test: /^(private key does not match the certificate|certificate )/,
    heading: 'The Salesforce certificate cannot be used',
    next: `It has expired, cannot be read, or does not match the key. ${NEW_KEY}`,
  },
];

const SETTINGS_OTHER = {
  heading: "LedgerForce's Salesforce settings are not valid",
  next: `Read the message below. ${SETTINGS_FIX}`,
};

const SWITCHED_OFF = {
  heading: 'The Salesforce connection was switched off',
  next: `It was turned off while this record was being sent. If Salesforce should still be connected, ask ${OPERATOR} to turn it back on, then retry; otherwise ignore this issue.`,
};

/**
 * Codes from connectors other than Salesforce that have their own words (T-0466 review L3,
 * DL-1729). `PAYOUT_LATE_MATCH`: the Stripe connector's `stripe.payout.late_match` handler; its
 * message names the payout, its entry number, the line's bank account and date.
 */
/**
 * The PAYOUT_LATE_MATCH advice when the message gives the bank's date (T-0496). T-0500 bank re-review
 * 2 R2 (DL-1816): in the order a person decides; GP-061 already cancelled the payout, so only a
 * missing deposit entry is recorded; a same-day line fits the heading too.
 */
const PAYOUT_LATE_MATCH_ON_BANK_DATE =
  'Check the bank statement line named below: is it this payout? If so, keep the match and ignore the issue with a note. If not, and a completed bank reconciliation covers the line, it cannot be unmatched: the failure entry already cancelled the payout, so only record the deposit’s own entry, in an open period, if it is missing, and ignore the issue with a note. Otherwise unmatch it on the bank reconciliation screen (have a locked period reopened first; this cannot be undone), match the right entry and retry.';

const OTHER_CODES: Record<string, { heading: string; next: string }> = {
  PAYOUT_LATE_MATCH: {
    heading: 'A failed Stripe payout is matched to a bank deposit on or after its failure date',
    next: 'Check the bank statement line named below (the bank may date it a day later than Stripe): is it this payout? If so, keep the match and ignore the issue with a note. If not, and a completed bank reconciliation covers the line, it cannot be unmatched: the failure entry already cancelled the payout, so only record the deposit’s own entry, in an open period, if it is missing, and ignore the issue with a note. Otherwise unmatch it on the bank reconciliation screen (have a locked period reopened first; this cannot be undone), match the right entry and retry.',
  },
  // T-0500 (DL-1782): a statement time zone change no longer calls a flagged match late.
  PAYOUT_ZONE_CHANGED: {
    heading: 'A time zone change means a flagged bank match no longer looks late',
    next: 'The earlier issue about this payout stays open. Check the bank statement line, then retry or ignore that issue; afterwards retry this note to close it.',
  },
};

function knownCode(e: Pick<SyncIssueError, 'code' | 'message'>): keyof typeof CODES | null {
  if (e.code && e.code in CODES) return e.code as keyof typeof CODES;
  return SYNC_ERROR_CODES.find((c) => new RegExp(`\\b${c}\\b`).test(e.message)) ?? null;
}

export interface Explained {
  heading: string;
  next: string;
  /** The Salesforce code the advice is about, if one was recognised. */
  code: string | null;
}

export function explainError(
  e: Pick<SyncIssueError, 'name' | 'kind' | 'code' | 'message' | 'retryable'> &
    Partial<SyncIssueError>,
): Explained {
  if (e.name === 'SalesforceAuthError') {
    const c = signInCode(e);
    if (c !== null && c in SIGN_IN) return { ...SIGN_IN[c as keyof typeof SIGN_IN], code: c };
    return { ...SIGN_IN_OTHER, code: null };
  }
  if (e.name === 'SalesforceConfigError') {
    const s = SETTINGS.find((x) => x.test.test(e.message)) ?? SETTINGS_OTHER;
    return { heading: s.heading, next: s.next, code: null };
  }
  if (e.name === 'SalesforceConnectionNotFound') return { ...SWITCHED_OFF, code: null };
  const other = e.code && Object.hasOwn(OTHER_CODES, e.code) ? OTHER_CODES[e.code] : undefined;
  if (other && e.code === 'PAYOUT_LATE_MATCH' && !e.message.includes('(UTC)')) {
    // T-0496: the failure is dated on the bank's own date, so the dates no longer differ by a day;
    // only a failure recorded before its instant was stored still says "(UTC)".
    return { ...other, next: PAYOUT_LATE_MATCH_ON_BANK_DATE, code: null };
  }
  if (other) return { ...other, code: null };
  const base =
    e.kind !== null && e.kind in KINDS
      ? KINDS[e.kind as keyof typeof KINDS]
      : e.name === 'WriteBackRecordError'
        ? RECORD_REFUSED
        : UNKNOWN;
  const code = knownCode(e);
  return { heading: base.heading, next: code ? CODES[code] : base.next, code };
}

export const NOT_AFFECTED =
  'Your books are not affected: documents keep posting while Salesforce is behind.';

/**
 * The issue page's title and gloss. A Stripe payout matched to a later deposit (T-0466 review L3,
 * DL-1729) is not a record that failed to send, and the books do hold a match a person must check,
 * so it says that instead; every other issue keeps the sending words.
 */
export function issueHeadline(
  e: Pick<SyncIssueError, 'code'>,
  record: string,
  to: string,
  status: SyncIssueStatus,
): { title: string; gloss: string } {
  const state = `Status: ${STATUS_WORD[status]}.`;
  if (e.code === 'PAYOUT_ZONE_CHANGED') {
    return {
      title:
        status === 'resolved'
          ? `${record}: the note on the time zone change was closed`
          : `${record}: a time zone change affects a flagged bank match`,
      gloss: `${state} Nothing was changed in the books or the bank match; the earlier issue stays open until a person deals with it.`,
    };
  }
  if (e.code === 'PAYOUT_LATE_MATCH') {
    return {
      title:
        status === 'resolved'
          ? `${record}: the bank match was corrected and the retry succeeded`
          : `${record}: a failed Stripe payout is still matched to a bank deposit`,
      gloss: `${state} The payout failure is posted; the bank match stays as it is until a person checks it.`,
    };
  }
  return {
    title:
      status === 'resolved'
        ? `${record} was sent to ${to} after a retry`
        : `${record} was not sent to ${to}`,
    gloss: `${state} ${NOT_AFFECTED}`,
  };
}

const SYNC_MESSAGES: Record<string, string> = {
  sync_issue_not_retryable:
    'This issue changed since you opened it (it may already be fixed), so it cannot be retried. It has been reloaded.',
  sync_issue_not_ignorable:
    'This issue changed since you opened it (a retry may be on its way, or it is fixed), so it cannot be ignored. It has been reloaded.',
  queue_not_configured:
    'LedgerForce cannot send retries right now: its job queue is not running. Ask whoever runs your LedgerForce server, then try again.',
  invalid_note: 'Keep the note under 500 characters.',
};

/** The sync routes' refusals in plain words; everything else as the admin screens say it. */
export function syncMessageFor(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    const m = SYNC_MESSAGES[error.code];
    if (m) return m;
  }
  return messageFor(error);
}

/** 409s mean the issue moved on elsewhere: reload it. */
export const isStale = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'sync_issue_not_retryable' || error.code === 'sync_issue_not_ignorable');
