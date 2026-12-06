/**
 * Plain words for the failed security notices screen (T-0209, P6, P12): what each notice is about
 * and what an SMTP failure means, without asking the reader to know SMTP.
 */
import { noteHoldsNumber, salesforceHref } from '@ledgerforce/shared/guards';
import { AdminApiError } from '../admin/client.ts';
import { messageFor } from '../admin/messages.ts';
import { timeLabel } from '../admin/dates.ts';
import type { Acknowledgement, FailedNotice, NoRecipientNotice } from './client.ts';

export const NOTICE_READERS = 'Only the Owner, a Finance Admin or an Auditor';
export const NOTICE_RETRIERS = 'Only the Owner or a Finance Admin';
export const NOTE_MIN = 10;
export const NOTE_MAX = 1000;
const NOTE_NUMBER_TEXT =
  'Leave out account and phone numbers: say how you checked, for example "phoned the number on file".';

/**
 * Where "Open <supplier> in Salesforce" may point (T-0300 m-4, RQ-0214): only an https address on a
 * Salesforce host (the API applies the same check). Anything else is said in words, never linked.
 */
export function salesforceLink(url: string | null): { href: string } | { text: string } {
  if (url === null) return { text: 'This supplier is not linked to a Salesforce account.' };
  const href = salesforceHref(url);
  return href
    ? { href }
    : {
        text: 'The Salesforce address on file is not a Salesforce domain, so there is no link. Open the supplier in Salesforce yourself.',
      };
}

/** One line saying which change the notice reports. Account numbers: last 3 digits only. */
export function noticeLabel(n: Pick<FailedNotice, 'kind' | 'context' | 'account_last3'>): string {
  const ending = n.account_last3 ? `, new account ending in ${n.account_last3}` : '';
  return n.kind === 'remittance_account_changed'
    ? `Remittance account of ${n.context || 'your company'} changed${ending}`
    : `Bank details of ${n.context || 'a supplier'} changed${ending}`;
}

/** Who the notice is for, in words. */
export function audienceLabel(n: Pick<FailedNotice, 'kind'>): string {
  return n.kind === 'remittance_account_changed'
    ? 'An Owner or Finance Admin'
    : "The supplier's remittance contact";
}

/** What went wrong, from the last SMTP reply code and the mailer's error code. */
export function explainFailure(
  n: Pick<FailedNotice, 'last_smtp_code' | 'last_error_code'>,
): string {
  const c = n.last_smtp_code;
  if (c === 530 || c === 535)
    return 'LedgerForce could not sign in to the mail server. Check the email settings.';
  if (c !== null && c >= 500)
    return "The recipient's mail server refused the email. Check that the address is right.";
  if (c !== null && c >= 400) return "The recipient's mail server asked us to try again later.";
  if (n.last_error_code && /^(ECONNECTION|ETIMEDOUT|ESOCKET|EDNS)$/.test(n.last_error_code))
    return 'LedgerForce could not reach the mail server.';
  return 'The email could not be sent.';
}

/** A refusal of the retry in plain words. */
export function retryMessageFor(error: unknown): string {
  if (error instanceof AdminApiError && error.code === 'security_notice_not_failed')
    return 'This notice is no longer failing: it was sent, or it is waiting for its first try. Reload the list.';
  return messageFor(error);
}

/** Why a no-recipient notice was not sent (T-0219, RQ-0209). */
export function notSentReason(n: Pick<NoRecipientNotice, 'kind'>): string {
  return n.kind === 'remittance_account_changed'
    ? 'Nobody was an active Owner or Finance Admin when the change was approved.'
    : 'The supplier had no remittance contact with an email address.';
}

/**
 * What to do instead. The notice is never sent to a contact added later: that person did not know
 * the old details (RQ-0209 Q1), so the check is a phone call on a number held before the change.
 */
export function notSentAdvice(n: Pick<NoRecipientNotice, 'kind' | 'context'>): string {
  return n.kind === 'remittance_account_changed'
    ? 'Check the new account with the person who asked for it, and give someone the Owner or Finance Admin role so the next change is emailed.'
    : `Phone ${n.context || 'the supplier'} on a number you had before the change to confirm it. Add a contact with the Remittance role in Salesforce so the next change is emailed.`;
}

const count = (n: number) => (n === 1 ? '1 security notice' : `${String(n)} security notices`);
const positive = (n: number) => Number.isInteger(n) && n > 0;

/**
 * The shell alert in words (T-0220, T-0289, ADR-0129): one sentence group for the notices that
 * could not be emailed, one for those that had nobody to go to and nobody has confirmed yet.
 */
export function attentionSentences(failing: number, unacknowledged: number): string[] {
  const out: string[] = [];
  if (positive(failing)) {
    const one = failing === 1;
    out.push(
      `${count(failing)} could not be emailed. ${one ? 'It tells' : 'They tell'} people that a bank account changed. LedgerForce keeps trying; you can see why and send ${one ? 'it' : 'them'} again now.`,
    );
  }
  if (positive(unacknowledged)) {
    const one = unacknowledged === 1;
    out.push(
      `${count(unacknowledged)} ${one ? 'was' : 'were'} not sent because nobody was on record to receive ${one ? 'it' : 'them'}. Confirm ${one ? 'the change' : 'each change'} another way and record how.`,
    );
  }
  return out;
}

/** What is wrong with a note before it is sent (the API checks the same, ADR-0129). */
export function notePreflight(note: string): string | null {
  const n = note.trim().length;
  if (n < NOTE_MIN)
    return `Say how you confirmed the change, in at least ${String(NOTE_MIN)} characters.`;
  if (n > NOTE_MAX) return `Keep it to ${String(NOTE_MAX)} characters.`;
  // An account or phone number (6 or more digits, any script, split by spaces, hyphens, dots or
  // slashes; dates excepted): the same check as the API and the database (T-0304, RQ-0214).
  if (noteHoldsNumber(note)) return NOTE_NUMBER_TEXT;
  return null;
}

/** A refused acknowledgement in plain words. */
export function acknowledgeMessageFor(error: unknown): string {
  if (error instanceof AdminApiError) {
    switch (error.code) {
      case 'sod_violation':
        if (error.body['rule'] !== 'SOD_SECURITY_NOTICE_SELF_ACK') break;
        return needsSmallTeamException(error)
          ? 'You asked for this change and nobody else can confirm it. Small-team mode lets you go ahead as a recorded exception: say why below. It will be on the weekly review of control exceptions.'
          : 'You asked for this change, so someone else must confirm it and record how.';
      case 'note_contains_number':
        return NOTE_NUMBER_TEXT;
      case 'security_notice_acknowledger_requested_change':
        return 'You asked for this change, so someone else must confirm it and record how.';
      case 'security_notice_already_acknowledged':
        return 'Someone has already recorded how this change was confirmed. Reload the list to see it.';
      case 'security_notice_not_no_recipient':
        return 'This notice had someone to send it to, so there is nothing to confirm here. Reload the list.';
      case 'invalid_note':
        return `Say how you confirmed the change, in at least ${String(NOTE_MIN)} characters (at most ${String(NOTE_MAX)}).`;
    }
  }
  return messageFor(error);
}

/** Who confirmed the change and when, in words. */
export function acknowledgementLine(a: Acknowledgement): string {
  return `Confirmed by ${a.by} on ${timeLabel(a.at)}`;
}

/** The API refused the requester but small-team mode allows a recorded exception (T-0289). */
export function needsSmallTeamException(error: unknown): boolean {
  return (
    error instanceof AdminApiError &&
    error.code === 'sod_violation' &&
    error.body['small_team_exception_required'] === true
  );
}
