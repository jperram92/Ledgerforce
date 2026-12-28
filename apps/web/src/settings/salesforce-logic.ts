/**
 * Words for the Salesforce connection screen (T-0518, ADR-0151). The API decides every rule; this
 * only says what it answered.
 */
import { AdminApiError } from '../admin/client.ts';
import { messageFor } from '../admin/messages.ts';
import type { SalesforceConnection } from './salesforce-client.ts';

/** The API's own plain words when it sent them, else the shared wording for the code. */
export function salesforceRefusal(error: unknown): string {
  if (error instanceof AdminApiError && typeof error.body['message'] === 'string') {
    return error.body['message'];
  }
  return messageFor(error);
}

const CHECK_WORDS: Record<string, string> = {
  ok: 'Salesforce accepted the connection.',
  invalid_assertion:
    'Salesforce refused the signature: the certificate in the External Client App is not the one LedgerForce made for this connection.',
  invalid_client: 'Salesforce does not know this consumer key.',
  invalid_user: 'Salesforce does not know this username, or the user is inactive.',
  not_preauthorized: 'The integration user is not pre-authorised for the External Client App.',
  token_endpoint_unavailable: 'Salesforce did not answer in time. Try again in a few minutes.',
  org_changed:
    'Salesforce answered for another org than the one this company is connected to. Nothing was stored or sent. A refreshed sandbox is the usual cause: a refresh gives it a new org id. To use the new org, connect it again below.',
  org_unknown:
    'Salesforce accepted the sign-in but did not say which org it belongs to. Nothing was stored. Test again; if it says the same, connect again below.',
};

const DAY = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** 2026-07-01 → "1 July 2026" (the API's dates are calendar days, not instants). */
export function dayText(iso: string): string {
  return DAY.format(new Date(`${iso}T00:00:00Z`));
}

/** The sentence after "Connected" or "Saved": what is invoiced from which day, or that nothing is yet. */
export function invoicingText(invoiceFrom: string | null, suggested: string | null): string {
  if (invoiceFrom) return `Deals won from ${dayText(invoiceFrom)} are invoiced.`;
  return (
    'Nothing is imported or drafted yet: choose the day to invoice deals from under What starts an invoice and save it' +
    (suggested
      ? ` (suggested: ${dayText(suggested)}, the day Salesforce was first connected).`
      : '.')
  );
}

export function checkText(result: string | null): string {
  if (result === null) return 'Not checked yet.';
  return CHECK_WORDS[result] ?? `Salesforce refused the connection (${result}).`;
}

export function certificateText(c: SalesforceConnection['certificate']): string {
  if (!c) return 'No certificate on file.';
  const day = c.not_after.slice(0, 10);
  if (c.status === 'expired') return `The certificate expired on ${day}. Prepare a new one now.`;
  if (c.status === 'expiring_soon')
    return `The certificate expires on ${day}, in ${String(c.days_left)} days. Prepare a new one and connect it before then.`;
  return `The certificate is valid until ${day}.`;
}

export const environmentText = (isSandbox: boolean | null): string =>
  isSandbox === null ? 'Unknown' : isSandbox ? 'Sandbox' : 'Production';

/** One stage per line; blank lines dropped. */
export const stagesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

export const fingerprintText = (hex: string | null): string =>
  hex === null ? '' : (hex.match(/.{1,2}/g) ?? []).join(':').toUpperCase();
