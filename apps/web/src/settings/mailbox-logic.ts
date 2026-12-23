/**
 * Plain words for the Bills mailbox screen (T-0237, ADR-0111, ADR-0095, ADR-0105, DL-0996). The
 * API sends fixed classes (never server text); this file only says what they mean.
 */
import { timeLabel } from '../admin/dates.ts';
import type { BillsMailbox, MailboxProvider } from './client.ts';

const PROVIDERS: Record<MailboxProvider, string> = {
  microsoft: 'Microsoft 365',
  google: 'Google',
};

export const providerName = (p: MailboxProvider): string => PROVIDERS[p];

export function mailboxTitle(m: BillsMailbox): string {
  if (m.auth_method === 'oauth2' && m.provider) {
    return `${m.username}, signed in with ${providerName(m.provider)}`;
  }
  return `${m.username} on ${m.host}`;
}

/** What a failure class means and what to do; shared by the poll status and Test connection. */
const CLASS_TEXT: Record<string, string> = {
  connect_failed:
    'LedgerForce could not reach the mail server. Check the server name: it must be the server’s public name.',
  tls_failed:
    'The mail server’s security certificate could not be verified, so LedgerForce did not send the password.',
  auth_failed: 'The mail server refused the user name or password.',
  folder_missing: 'The folder does not exist in this mailbox. Check its name.',
  protocol_error: 'The mail server answered in a way LedgerForce does not understand.',
  timeout: 'The mail server did not answer in time.',
  too_large: 'The mail server sent more than LedgerForce accepts in one go.',
  credentials_unreadable:
    'The saved password can no longer be read on this server. Enter it again or reconnect.',
  token_rotation_failed:
    'The provider issued a new sign-in, but LedgerForce could not store it. Test the connection again; if it keeps failing, reconnect.',
  // A typed localhost, non-public IP address or other port; a name that resolves into a private
  // network is reported as connect_failed instead (r13 F4, T-0251).
  host_not_allowed:
    'LedgerForce connects only to a mail server’s public address on port 993, not to localhost or a private or internal network address. Save the mail server’s public name.',
};

/** `table[key]` only for the table's own keys: `__proto__` or `constructor` is no text (T-0462). */
function own(table: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export const needsReconnect = (m: BillsMailbox): boolean =>
  m.auth_method === 'oauth2' && m.provider !== null && m.last_error === 'auth_failed';

export function statusText(m: BillsMailbox): string {
  if (needsReconnect(m) && m.provider) {
    return `${providerName(m.provider)} no longer accepts LedgerForce’s sign-in for this mailbox (it may have been revoked or expired). Reconnect to keep reading bills.`;
  }
  if (m.last_polled_at === null) {
    return 'Not checked yet. LedgerForce checks the mailbox every few minutes.';
  }
  const when = timeLabel(m.last_polled_at);
  if (m.last_error === null) return `Working. Last checked ${when}.`;
  const what = own(CLASS_TEXT, m.last_error) ?? 'The last check did not work.';
  return `Not working since the check on ${when}. ${what}`;
}

export function testResultText(result: string): string {
  if (result === 'ok') {
    return 'Connected: LedgerForce signed in and found the folder. Nothing in the mailbox was changed.';
  }
  return `The test did not work. ${own(CLASS_TEXT, result) ?? 'Try again later.'}`;
}

const CALLBACK_ERRORS: Record<string, string> = {
  access_denied:
    'The mailbox was not connected: permission was declined at the sign-in page. Try again and accept.',
  auth_failed: 'The mailbox was not connected: the provider refused the sign-in. Try again.',
  connect_failed: 'The mailbox was not connected: the provider could not be reached. Try again.',
  invalid_request:
    'The mailbox was not connected: the connection request had expired or was started in another session. Start again from this page.',
  not_configured:
    'The mailbox was not connected: signing in with this provider is not set up on this LedgerForce server. Ask whoever runs it.',
};

/** The outcome of the OAuth callback redirect (`?mailbox=connected` / `?mailbox_error=`). */
export function callbackNotice(search: {
  mailbox?: unknown;
  mailbox_error?: unknown;
}): { ok: boolean; text: string } | null {
  if (search.mailbox === 'connected') {
    return {
      ok: true,
      text: 'Mailbox connected. LedgerForce will start reading bills from it within a few minutes.',
    };
  }
  if (typeof search.mailbox_error === 'string') {
    return {
      ok: false,
      text:
        own(CALLBACK_ERRORS, search.mailbox_error) ??
        'The mailbox was not connected. Start again from this page.',
    };
  }
  return null;
}

const AUTHORIZE_HOSTS = new Set(['login.microsoftonline.com', 'accounts.google.com']);

/** The browser leaves only for an https sign-in page of the two providers (DL-0996). */
export function isProviderAuthorizationUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && AUTHORIZE_HOSTS.has(u.hostname) && u.port === '';
}

/**
 * A refusal of the mailbox routes in words, or null for the shared wording: the API's own
 * validation message for 400 (fixed text from LedgerForce, never server text), and the 503s.
 */
export function mailboxRefusalText(code: string, message: unknown): string | null {
  if (code === 'invalid_request' && typeof message === 'string' && message.length <= 300) {
    return `LedgerForce did not accept this: ${message}.`;
  }
  if (code === 'NO_MAILBOX') return 'There is no mailbox to test yet.';
  if (code === 'kms_not_configured')
    return 'This LedgerForce server has no key service set up, so it cannot store a mailbox password or sign-in. Ask whoever runs it.';
  if (code === 'oauth_not_configured')
    return 'Signing in with this provider is not set up on this LedgerForce server. Ask whoever runs it.';
  if (code === 'inbound_not_configured')
    return 'Receiving bills by email forwarding is not set up on this LedgerForce server.';
  return null;
}
