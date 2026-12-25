/**
 * A bank account's statement time zone (T-0500, ADR-0148 amending ADR-0145, DL-1781, DL-1782; RQ-0263
 * addendum). The zone decides the day a failed Stripe payout failed "at the bank"
 * (`app.payout_failure_bank_date`), which the bank-match guard and the late-match check compare
 * with statement lines (T-0496).
 *
 * - **Suggestion, then confirmation.** A new account gets a suggested zone: Perth for a Bankwest BSB
 *   (bank code 30), because Bankwest states its statement cut-off in Perth time; Sydney for every
 *   other Australian bank, because most of them state their cut-offs in Sydney or Melbourne time
 *   (our assumption from the banks checked, RQ-0263 addendum; bank review F8). No "check a
 *   late-evening transaction" test: for a bank with a cut-off it gives the wrong answer (bank
 *   review F1, DL-1805); the person keeps the suggestion unless the bank says otherwise. A suggestion nobody
 *   confirmed is stored "not confirmed" (`statement_timezone_set_by` NULL). Nothing changes a zone
 *   by itself; an account added before T-0500 keeps Sydney, not confirmed.
 * - **A change hides nothing.** Before saving, `statementTimezoneImpact` says which existing matches
 *   the new zone would make late, and which flagged ones it would no longer call late. "Late" is the
 *   one rule of migration 0121 (`app.payout_match_late` over `app.payout_failure_bank_date_in`,
 *   DL-1803), shared with the late-match handler and the release query: a line dated after the
 *   failure's bank date, or on it and matched after the failure was received. On saving,
 *   `setStatementTimezone` writes one outbox event per such payout (topic
 *   BANK_STATEMENT_TIMEZONE_CHANGED); the late-match handler raises a Sync issue for each one that
 *   became late, and a note for each flagged one that is no longer late. An open issue is never
 *   closed by a change.
 * - **One lock, one order.** The change locks the account row (FOR NO KEY UPDATE), then takes
 *   `app.bank_account_zone_lock_key(tenant, account)` EXCLUSIVE, before it reads anything else; the
 *   bank-match payout guard and the late-match handler take it SHARE before they read the zone. So a
 *   match or a check in flight is seen by the change, and one that starts during the change reads
 *   the zone it commits. Row lock first, as the matching run does (it locks the row, then the guard
 *   takes the zone lock), so the two cannot deadlock (security review F2, DL-1804).
 * - **No stale change.** The caller passes the zone the person's preview was made from
 *   (`expectedZone`); a change is refused when the zone is no longer that one (security review I3).
 * - **Audit.** The database writes the audit row for every update of the zone (migration 0121),
 *   whatever path made it, with the user named in `statement_timezone_set_by`.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

/** The zones a person may choose: the Australian region zones (bank review I2). Sydney first. */
export const STATEMENT_TIMEZONES = [
  'Australia/Sydney',
  'Australia/Melbourne',
  'Australia/Brisbane',
  'Australia/Adelaide',
  'Australia/Darwin',
  'Australia/Hobart',
  'Australia/Perth',
] as const;
export type StatementTimezone = (typeof STATEMENT_TIMEZONES)[number];

export const isStatementTimezone = (zone: unknown): zone is StatementTimezone =>
  typeof zone === 'string' && (STATEMENT_TIMEZONES as readonly string[]).includes(zone);

/** The outbox topic of a zone change's consequences (read by the Stripe late-match handler). */
export const BANK_STATEMENT_TIMEZONE_CHANGED = 'bank.account.statement_timezone_changed';
/** Must equal STRIPE_PAYOUT_LATE_MATCH_HANDLER of @ledgerforce/connector-stripe (structural). */
const LATE_MATCH_HANDLER = 'stripe.payout.late_match';

/**
 * The zone suggested for a new account, and why (RQ-0263 addendum). The BSB's first two digits are
 * the bank (AusPayNet bank codes; 30 = Bankwest); its third digit is the branch's state, which says
 * nothing about the zone the bank dates its lines in (a Commonwealth Bank branch in Perth still
 * dates in Sydney time), so it is not used.
 */
export function suggestedStatementTimezone(bsb: string): {
  zone: StatementTimezone;
  reason: string;
} {
  const digits = bsb.replace(/[\s-]/g, '');
  if (digits.startsWith('30')) {
    return {
      zone: 'Australia/Perth',
      reason:
        'Bankwest states its statement cut-off in Perth time, so Perth is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
    };
  }
  return {
    zone: 'Australia/Sydney',
    reason:
      'Most Australian banks date their statements in Sydney or Melbourne time (our assumption from the banks we checked), so Sydney is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
  };
}

export class StatementTimezoneError extends Error {
  readonly code: 'UNKNOWN_ZONE' | 'ZONE_CHANGED';
  constructor(code: 'UNKNOWN_ZONE' | 'ZONE_CHANGED', message: string) {
    super(message);
    this.name = 'StatementTimezoneError';
    this.code = code;
  }
}

/** One matched payout whose late-match outcome a zone change alters. */
export interface ZoneChangeImpact {
  stripePayoutId: string;
  /** The payout's GP-061 failure entry: the late-match event's aggregate. */
  failureEntryId: string;
  /** The payout entry's number, as the journal screens show it. */
  entryNo: string | null;
  /** The matched line's date (YYYY-MM-DD). */
  postedOn: string;
  /** The day the payout failed at the bank under the current zone, and under the new one. */
  bankDateBefore: string;
  bankDateAfter: string;
}

export interface ZoneChangePreview {
  zone: { before: string; confirmed: boolean };
  /** Matches the new zone makes late (the late-match check would now flag them). */
  becomeLate: ZoneChangeImpact[];
  /** Flagged matches (an open late-match issue) the new zone no longer calls late. */
  noLongerLate: ZoneChangeImpact[];
}

export interface StatementTimezoneEvent {
  companyId: string;
  topic: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

/** Where the change's events go: production wires @ledgerforce/outbox `enqueue` (same transaction). */
export interface StatementTimezoneOutbox {
  publish(trx: Trx, event: StatementTimezoneEvent): Promise<void>;
}

export interface StatementTimezoneChange {
  before: { zone: string; confirmed: boolean };
  after: { zone: string; confirmed: boolean };
  /** false when the zone was already this one and confirmed: nothing written. */
  changed: boolean;
  becameLate: ZoneChangeImpact[];
  noLongerLate: ZoneChangeImpact[];
}

interface AccountZone {
  name: string;
  status: string;
  zone: string;
  confirmed: boolean;
}

async function accountZone(
  trx: Trx,
  companyId: string,
  bankAccountId: string,
  lock: boolean,
): Promise<AccountZone | undefined> {
  const { rows } = lock
    ? await sql<AccountZone>`
        SELECT name, status, statement_timezone AS zone,
               statement_timezone_set_by IS NOT NULL AS confirmed
          FROM app.bank_account WHERE company_id = ${companyId}::uuid AND id = ${bankAccountId}::uuid
           FOR NO KEY UPDATE`.execute(trx)
    : await sql<AccountZone>`
        SELECT name, status, statement_timezone AS zone,
               statement_timezone_set_by IS NOT NULL AS confirmed
          FROM app.bank_account WHERE company_id = ${companyId}::uuid AND id = ${bankAccountId}::uuid`.execute(
        trx,
      );
  return rows[0];
}

/** The matched payouts of the account whose outcome differs between the two zones. */
async function impact(
  trx: Trx,
  companyId: string,
  bankAccountId: string,
  before: string,
  after: string,
): Promise<{ becomeLate: ZoneChangeImpact[]; noLongerLate: ZoneChangeImpact[] }> {
  const { rows } = await sql<{
    stripe_payout_id: string;
    failure_entry_id: string;
    entry_no: string | null;
    posted_on: string;
    bank_date_before: string;
    bank_date_after: string;
    late_before: boolean;
    late_after: boolean;
    flagged: boolean;
  }>`
    SELECT x.stripe_payout_id, x.entry_id::text AS failure_entry_id, e.entry_no,
           to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on,
           to_char(d.before, 'YYYY-MM-DD') AS bank_date_before,
           to_char(d.after, 'YYYY-MM-DD') AS bank_date_after,
           app.payout_match_late(l.posted_on, d.before, m.matched_at, x.received_at) AS late_before,
           app.payout_match_late(l.posted_on, d.after, m.matched_at, x.received_at) AS late_after,
           EXISTS (SELECT 1 FROM app.sync_issue s
                     JOIN app.outbox_event ev ON ev.tenant_id = s.tenant_id AND ev.id = s.event_id
                    WHERE s.tenant_id = x.tenant_id AND s.handler = ${LATE_MATCH_HANDLER}
                      AND s.status IN ('open', 'retried') AND ev.aggregate_id = x.entry_id
                      AND coalesce(ev.payload->>'kind', '') <> 'no_longer_late') AS flagged
      FROM app.stripe_payout_failure x
      JOIN app.stripe_payout p
        ON p.tenant_id = x.tenant_id AND p.company_id = x.company_id
       AND p.stripe_payout_id = x.stripe_payout_id
      JOIN app.journal_entry e
        ON e.tenant_id = p.tenant_id AND e.company_id = p.company_id AND e.id = p.entry_id
      JOIN app.bank_match m
        ON m.tenant_id = p.tenant_id AND m.journal_entry_id = p.entry_id AND m.status = 'matched'
      JOIN app.bank_statement_line l
        ON l.tenant_id = m.tenant_id AND l.id = m.statement_line_id
       AND l.bank_account_id = ${bankAccountId}::uuid
      CROSS JOIN LATERAL (
        SELECT app.payout_failure_bank_date_in(x.failed_on, x.failed_at, p.arrival_date, ${before}) AS before,
               app.payout_failure_bank_date_in(x.failed_on, x.failed_at, p.arrival_date, ${after}) AS after) d
     WHERE x.company_id = ${companyId}::uuid AND x.failed_at IS NOT NULL
     ORDER BY l.posted_on, x.stripe_payout_id`.execute(trx);
  const view = (r: (typeof rows)[number]): ZoneChangeImpact => ({
    stripePayoutId: r.stripe_payout_id,
    failureEntryId: r.failure_entry_id,
    entryNo: r.entry_no,
    postedOn: r.posted_on,
    bankDateBefore: r.bank_date_before,
    bankDateAfter: r.bank_date_after,
  });
  return {
    becomeLate: rows.filter((r) => r.late_after && !r.late_before).map(view),
    noLongerLate: rows.filter((r) => r.late_before && !r.late_after && r.flagged).map(view),
  };
}

const checkZone = (zone: unknown): StatementTimezone => {
  if (!isStatementTimezone(zone)) {
    throw new StatementTimezoneError(
      'UNKNOWN_ZONE',
      `the statement time zone must be one of ${STATEMENT_TIMEZONES.join(', ')}`,
    );
  }
  return zone;
};

/**
 * What changing the account's zone to `zone` would do, without changing it: the matches it makes
 * late and the flagged ones it no longer calls late. undefined when the company has no such
 * account (another tenant's, under RLS).
 */
export async function statementTimezoneImpact(
  trx: Trx,
  companyId: string,
  bankAccountId: string,
  zone: string,
): Promise<ZoneChangePreview | undefined> {
  const z = checkZone(zone);
  const a = await accountZone(trx, companyId, bankAccountId, false);
  if (!a) return undefined;
  return {
    zone: { before: a.zone, confirmed: a.confirmed },
    ...(await impact(trx, companyId, bankAccountId, a.zone, z)),
  };
}

/**
 * Set (or confirm) the account's statement zone, as `userId`. Locks the account row first, then
 * takes the zone lock (the matching run's order, DL-1804); writes one outbox event per payout whose
 * late-match outcome changes, in this transaction. undefined when the company has no such account.
 * Throws StatementTimezoneError for a zone not in the list (UNKNOWN_ZONE) or when the zone is no
 * longer `expectedZone`, the one the person's preview was made from (ZONE_CHANGED). An archived
 * account may be corrected too: its old matches are still judged by its zone (DL-1805).
 */
export async function setStatementTimezone(
  trx: Trx,
  companyId: string,
  bankAccountId: string,
  c: {
    zone: string;
    userId: string;
    outbox: StatementTimezoneOutbox;
    /** The zone the person's preview was made from; omitted only by callers with no preview. */
    expectedZone?: string;
  },
): Promise<StatementTimezoneChange | undefined> {
  const zone = checkZone(c.zone);
  // Row first (FOR NO KEY UPDATE), then the zone lock: the order the matching run uses.
  if (!(await accountZone(trx, companyId, bankAccountId, true))) return undefined;
  await sql`SELECT pg_advisory_xact_lock(app.bank_account_zone_lock_key(
              nullif(current_setting('app.tenant_id', true), '')::uuid, ${bankAccountId}::uuid))`.execute(
    trx,
  );
  // Read again under the zone lock (a direct SQL update takes no zone lock, but it needs the row).
  const a = await accountZone(trx, companyId, bankAccountId, false);
  if (!a) return undefined;
  const before = { zone: a.zone, confirmed: a.confirmed };
  if (c.expectedZone !== undefined && c.expectedZone !== a.zone) {
    throw new StatementTimezoneError(
      'ZONE_CHANGED',
      `the statement time zone of this bank account is now ${a.zone}, not ${c.expectedZone}: check what changes again`,
    );
  }
  if (a.zone === zone && a.confirmed) {
    return { before, after: before, changed: false, becameLate: [], noLongerLate: [] };
  }
  const { becomeLate, noLongerLate } = await impact(trx, companyId, bankAccountId, a.zone, zone);
  // Migration 0121: the database takes the user from the transaction's app.actor_user_id, writes
  // who and when, and the audit row.
  await sql`SELECT set_config('app.actor_user_id', ${c.userId}, true)`.execute(trx);
  await sql`
    UPDATE app.bank_account SET statement_timezone = ${zone}
     WHERE company_id = ${companyId}::uuid AND id = ${bankAccountId}::uuid`.execute(trx);
  for (const [kind, list] of [
    ['became_late', becomeLate],
    ['no_longer_late', noLongerLate],
  ] as const) {
    for (const x of list) {
      await c.outbox.publish(trx, {
        companyId,
        topic: BANK_STATEMENT_TIMEZONE_CHANGED,
        aggregateType: 'journal_entry',
        aggregateId: x.failureEntryId,
        payload: {
          kind,
          sourceType: 'payments_stripe_payout_failure',
          bankAccountId,
          bankAccount: a.name,
          from: a.zone,
          to: zone,
        },
      });
    }
  }
  return {
    before,
    after: { zone, confirmed: true },
    changed: true,
    becameLate: becomeLate,
    noLongerLate,
  };
}
