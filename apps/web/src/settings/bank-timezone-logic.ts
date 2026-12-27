/**
 * The words of the bank account statement time zone (T-0500, ADR-0148, DL-1781, DL-1782). The API
 * decides and stores; this file only names zones and says what the API answered. `suggestZone`
 * mirrors the API's suggestion (`suggestedStatementTimezone` in @ledgerforce/bank) so the add form
 * can show it while the BSB is typed; the account's own view carries the API's suggestion.
 */
import type { BankAccount, ZoneChangeMatch, ZoneChangeResult } from './client.ts';

export const STATEMENT_ZONES = [
  'Australia/Sydney',
  'Australia/Melbourne',
  'Australia/Brisbane',
  'Australia/Adelaide',
  'Australia/Darwin',
  'Australia/Hobart',
  'Australia/Perth',
] as const;

const LABELS: Record<string, string> = {
  'Australia/Sydney': 'Sydney time (New South Wales)',
  'Australia/Melbourne': 'Melbourne time (Victoria)',
  'Australia/Brisbane': 'Brisbane time (Queensland)',
  'Australia/Adelaide': 'Adelaide time (South Australia)',
  'Australia/Darwin': 'Darwin time (Northern Territory)',
  'Australia/Hobart': 'Hobart time (Tasmania)',
  'Australia/Perth': 'Perth time (Western Australia)',
};

export const zoneLabel = (zone: string): string => LABELS[zone] ?? zone;

/** Why the zone matters, shown next to the choice. */
export const ZONE_WHY =
  'The time zone your bank dates its statement lines in. LedgerForce uses it to tell whether a failed Stripe payout failed before or after the deposit it is matched to.';

/** The suggestion for a BSB being typed, or null until its bank code (2 digits) is there. */
export function suggestZone(bsb: string): { zone: string; reason: string } | null {
  const digits = bsb.replace(/[\s-]/g, '');
  if (!/^[0-9]{2}/.test(digits)) return null;
  if (digits.startsWith('30'))
    return {
      zone: 'Australia/Perth',
      reason:
        'Bankwest states its statement cut-off in Perth time, so Perth is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
    };
  return {
    zone: 'Australia/Sydney',
    reason:
      'Most Australian banks date their statements in Sydney or Melbourne time (our assumption from the banks we checked), so Sydney is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
  };
}

type ZoneView = Pick<
  BankAccount,
  'name' | 'statement_timezone' | 'statement_timezone_confirmed' | 'statement_timezone_suggestion'
> & { status?: string };

export const zoneStatus = (a: ZoneView): string =>
  a.statement_timezone_confirmed
    ? zoneLabel(a.statement_timezone)
    : `${zoneLabel(a.statement_timezone)}, not confirmed`;

const needsConfirming = (a: ZoneView): boolean =>
  !a.statement_timezone_confirmed && a.statement_timezone_suggestion.zone !== a.statement_timezone;

/**
 * A notice for an active account nobody confirmed whose bank is suggested another zone. The reason
 * for the suggestion is said once, next to the zone choice (bank review F7).
 */
export function zoneNotice(a: ZoneView): string | null {
  if (a.status !== undefined && a.status !== 'active') return null;
  if (!needsConfirming(a)) return null;
  return `${a.name} uses ${zoneLabel(a.statement_timezone)}, which nobody has confirmed, but ${zoneLabel(a.statement_timezone_suggestion.zone)} is suggested for its bank. Confirm the time zone under Statement time zone below: until then a failed Stripe payout matched to a deposit on this account may be compared on the wrong date.`;
}

/**
 * The same notice where people match and reconcile the account (bank review F4): once per page,
 * only when the stored zone is unconfirmed and differs from the suggestion.
 */
export function zoneNoticeElsewhere(a: ZoneView | undefined): string | null {
  if (!a || !needsConfirming(a)) return null;
  return `The statement time zone of ${a.name} is not confirmed: it uses ${zoneLabel(a.statement_timezone)}, but ${zoneLabel(a.statement_timezone_suggestion.zone)} is suggested for its bank. Until someone confirms it on Settings > Bank accounts, a failed Stripe payout matched on this account may be compared on the wrong date.`;
}

const n = (list: readonly unknown[]) => list.length;

/** What the change would do, before saving (ADR-0148 point 3). */
export function zoneChangePreviewText(p: {
  become_late: readonly ZoneChangeMatch[];
  no_longer_late: readonly ZoneChangeMatch[];
}): string[] {
  const late = n(p.become_late);
  const notLate = n(p.no_longer_late);
  if (late === 0 && notLate === 0)
    return ['No match would become late, and no flagged match would stop being late.'];
  return [
    late === 0
      ? 'No match would become late.'
      : late === 1
        ? '1 matched Stripe payout would become a late match: it gets a Sync issue to check.'
        : `${String(late)} matched Stripe payouts would become late matches: each gets a Sync issue to check.`,
    notLate === 0
      ? 'No flagged match would stop being late.'
      : notLate === 1
        ? '1 flagged match would no longer be late: its Sync issue stays open, with a note that the time zone changed.'
        : `${String(notLate)} flagged matches would no longer be late: their Sync issues stay open, with a note that the time zone changed.`,
  ];
}

/** What the change did, after saving. */
export function zoneChangeDone(
  r: ZoneChangeResult | (Omit<ZoneChangeResult, 'account'> & { account: ZoneView }),
): string {
  const zone = zoneLabel(r.account.statement_timezone);
  if (!r.changed) return `${r.account.name} already used ${zone}, confirmed. Nothing changed.`;
  const parts = [`${r.account.name} now uses ${zone}, confirmed by you.`];
  const late = n(r.became_late);
  const notLate = n(r.no_longer_late);
  // The worker raises them after the save (bank review F6): "will appear", not "was raised".
  if (late === 1) parts.push('1 late match will appear in Sync issues.');
  if (late > 1) parts.push(`${String(late)} late matches will appear in Sync issues.`);
  if (notLate === 1)
    parts.push(
      '1 note about a flagged match that is no longer late will appear in Sync issues; the earlier issue stays open.',
    );
  if (notLate > 1)
    parts.push(
      `${String(notLate)} notes about flagged matches that are no longer late will appear in Sync issues; the earlier issues stay open.`,
    );
  return parts.join(' ');
}
