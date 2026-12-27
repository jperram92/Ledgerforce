/**
 * A Stripe payout failure posted after the payout's GP-027 entry was matched to a statement line
 * dated after the failure → one Sync issue per payout (T-0466, T-0454 security review F3, DL-1658,
 * DL-1716).
 *
 * RQ-0251 Q4 / DL-1591: once a payout has failed, a deposit dated after the failure cannot come from
 * it. The 0112 guard refuses such a match once the failure is posted, but a match made before the
 * failure was ingested (a delayed webhook, the nightly sweep) stands: the guard governs new matches
 * only, and nothing is unmatched automatically (the person decides; the match may be under a
 * completed reconciliation, DL-1658). A line dated ON the failure date and matched before the failure
 * was received is not flagged: the money may have arrived and returned (DL-1640). One matched on that
 * date after the failure was received is flagged (T-0500, DL-1803): the guard refuses it, so it can
 * only exist because it was made under another statement zone. The rule is the database's
 * `app.payout_match_late`, shared with the zone change's preview and the release query.
 *
 * Where: a read-only handler on the `ledger.entry.posted` event that the posting engine writes in
 * the GP-061 posting's own transaction (the webhook and the nightly sweep both post with the outbox,
 * DL-1716). It runs after that transaction commits and reads committed state:
 * - match then failure: the failure took the payout's advisory lock (lockPayout) after the match
 *   committed, or waited for it (the 0112 guard takes the same lock), so the match is visible;
 * - failure then match: the 0112 guard refuses the match, so there is nothing to flag.
 * While the payout's GP-027 has an active match on a line dated after the failure date the handler
 * fails permanently (`retryable: false`): the outbox dead-letters the event at once and it becomes
 * one Sync issue naming the payout, its entry number, the line's bank account and date, and the
 * failure date. The failure date is the bank's date (T-0496, RQ-0263): app.payout_failure_bank_date,
 * the failure instant in the line's bank account statement zone, never before arrival. The 0112
 * guard (redefined in the T-0496 migration) calls the same function, so handler and guard agree.
 * A failure recorded before the instant was stored keeps its UTC date, and only then does the
 * message say the dates may differ by a day (T-0466 review L2). Once the person unmatches, a retry
 * succeeds and the issue resolves (T-0071). One GP-061 per payout (idempotency key) means one event
 * and so one issue per payout, however often Stripe redelivers the failure.
 *
 * Every other posting returns at once (source type check). No ledger write; no money in the message.
 *
 * T-0500 (ADR-0148, DL-1782): a change of a bank account's statement time zone hides nothing. The
 * change writes one `bank.account.statement_timezone_changed` event per payout whose outcome it
 * alters, which this handler also reads:
 * - `became_late`: the same check as above, under the zone now stored; the issue's message starts
 *   with a note naming the change;
 * - `no_longer_late`: while an earlier late-match issue of the payout is still open, a note
 *   (PAYOUT_ZONE_CHANGED) says the new zone no longer calls the match late and the earlier issue
 *   stays open; once that issue is dealt with (resolved or ignored), a retry closes the note.
 * Before it reads a zone, the handler takes `app.bank_account_zone_lock_key` SHARE for each bank
 * account involved, the lock a zone change takes EXCLUSIVE (migration 0121): a check in flight
 * delays a change, and a check that starts during a change reads the zone it commits.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export const STRIPE_PAYOUT_LATE_MATCH_HANDLER = 'stripe.payout.late_match';
/** Must equal LEDGER_ENTRY_POSTED of @ledgerforce/outbox (structural, no dependency). */
const LEDGER_ENTRY_POSTED = 'ledger.entry.posted';
/** The GP-061 entry's source type (payout-webhook.ts postPayoutFailure). */
const FAILURE_SOURCE_TYPE = 'payments_stripe_payout_failure';
/** Must equal BANK_STATEMENT_TIMEZONE_CHANGED of @ledgerforce/bank (structural, no dependency). */
export const BANK_STATEMENT_TIMEZONE_CHANGED = 'bank.account.statement_timezone_changed';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LateMatchedLine {
  /** The bank account's name, as the bank screens show it. */
  readonly bankAccount: string;
  readonly postedOn: string;
}

/** What the Sync issue and the error keep (app.sync_issue.error_message, 1,000 characters). */
const MESSAGE_MAX = 1000;

/** Permanent (retryable false): the outbox dead-letters it into the Sync issues inbox at once. */
export class StripePayoutLateMatchError extends Error {
  readonly retryable = false;
  readonly errorCode = 'PAYOUT_LATE_MATCH';
  readonly stripePayoutId: string;
  constructor(message: string, stripePayoutId: string) {
    super(message.slice(0, MESSAGE_MAX));
    this.name = 'StripePayoutLateMatch';
    this.stripePayoutId = stripePayoutId;
  }
}

/**
 * What a person does next (T-0500 bank re-review 2 R2, DL-1816), in the order they decide: is the
 * line this payout? Then keep the match. If not: under a completed reconciliation the line cannot be
 * unmatched, and GP-061 already cancelled the payout's entry, so only a deposit entry that is missing
 * from the books is recorded; in a locked period the period is reopened first; then unmatch, which
 * cannot be undone (the 0112 guard then refuses the line for this payout).
 */
export const PAYOUT_LATE_MATCH_ADVICE =
  'Check the bank statement: is this line this payout? If so, keep the match and ignore this issue with a note. If not, and a completed bank reconciliation covers the line, it cannot be unmatched: the failure entry already cancelled the payout, so only record the deposit’s own entry, in an open period, if it is missing, and ignore this issue with a note. Otherwise unmatch it on the bank reconciliation screen (have a locked period reopened first; this cannot be undone), match the right entry and retry.';

/**
 * The Sync issue's message (T-0466 review L2, L3; DL-1729; T-0496; T-0500 DL-1816): an optional
 * note (a zone change), which payout, its payout entry by the number the journal screens show, the
 * matched line by bank account and date (the bank screens show no line ids), then the advice. The
 * failure date is the bank's date in `bankZone`; for a failure recorded before its instant was
 * stored (`bankZone` null) it is Stripe's UTC date, and the message says the dates may differ by a
 * day. No amounts, descriptions or internal ids. One entry has at most one active match
 * (`bank_match_entry_active_uq`), so there is one line. The whole fits MESSAGE_MAX and the advice is
 * never cut: when the names are long, the facts before it are shortened (security re-review 2 N3).
 */
export function payoutLateMatchMessage(c: {
  note?: string | undefined;
  stripePayoutId: string;
  failedOn: string;
  bankZone: string | null;
  entryNo: string;
  line: LateMatchedLine;
}): string {
  const when =
    c.bankZone === null ? `${c.failedOn} (UTC)` : `${c.failedOn} (the bank's date, ${c.bankZone})`;
  const hedge =
    c.bankZone === null
      ? ', but the bank dates its lines in its own time zone, so the dates may differ by a day.'
      : '.';
  // T-0500 (DL-1803): a line on the failure's own bank date is flagged only when it was matched
  // after the failure was recorded, a match the guard refuses and that another zone allowed.
  const why =
    c.line.postedOn === c.failedOn
      ? ', the failure date, after the failure was recorded: LedgerForce now refuses that, so another statement time zone allowed it.'
      : `. A deposit after the failure is unlikely to come from this payout${hedge}`;
  const facts = `${c.note ? `${c.note} ` : ''}Stripe payout ${c.stripePayoutId} failed on ${when}, but its payout entry ${c.entryNo} is matched to the statement line dated ${c.line.postedOn} on bank account ${c.line.bankAccount}${why}`;
  const room = MESSAGE_MAX - PAYOUT_LATE_MATCH_ADVICE.length - 1;
  const head = facts.length <= room ? facts : `${facts.slice(0, room - 1)}…`;
  return `${head} ${PAYOUT_LATE_MATCH_ADVICE}`;
}

/** A zone change's note on a flagged match it no longer calls late (T-0500): permanent. */
export class StripePayoutZoneChangedError extends Error {
  readonly retryable = false;
  readonly errorCode = 'PAYOUT_ZONE_CHANGED';
  readonly stripePayoutId: string;
  constructor(message: string, stripePayoutId: string) {
    super(message.slice(0, 1000));
    this.name = 'StripePayoutZoneChanged';
    this.stripePayoutId = stripePayoutId;
  }
}

interface ZoneChange {
  kind: 'became_late' | 'no_longer_late';
  bankAccountId: string;
  bankAccount: string;
  from: string;
  to: string;
}

const zoneNote = (z: ZoneChange) =>
  `The statement time zone of bank account ${z.bankAccount} was changed from ${z.from} to ${z.to}.`;

function zoneChangeOf(payload: Record<string, unknown> | undefined): ZoneChange | null {
  const p = payload ?? {};
  const kind = p['kind'];
  const text = (k: string) => (typeof p[k] === 'string' ? p[k] : '');
  if (kind !== 'became_late' && kind !== 'no_longer_late') return null;
  if (!UUID.test(text('bankAccountId'))) return null;
  return {
    kind,
    bankAccountId: text('bankAccountId'),
    bankAccount: text('bankAccount').slice(0, 100),
    from: text('from').slice(0, 64),
    to: text('to').slice(0, 64),
  };
}

export function stripePayoutLateMatchHandler(): {
  readonly name: string;
  readonly topics: readonly string[];
  handle(
    trx: Trx,
    event: {
      companyId: string | null;
      aggregateId: string;
      topic?: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<void>;
} {
  return {
    name: STRIPE_PAYOUT_LATE_MATCH_HANDLER,
    topics: [
      LEDGER_ENTRY_POSTED,
      BANK_STATEMENT_TIMEZONE_CHANGED,
      STRIPE_PAYOUT_LATE_MATCH_RECHECK,
    ],
    async handle(trx, event) {
      if (event.payload?.['sourceType'] !== FAILURE_SOURCE_TYPE) return;
      if (!event.companyId || !UUID.test(event.aggregateId)) return;
      const zone =
        event.topic === BANK_STATEMENT_TIMEZONE_CHANGED ? zoneChangeOf(event.payload) : null;
      if (event.topic === BANK_STATEMENT_TIMEZONE_CHANGED && !zone) return;
      // T-0500: the zone lock (SHARE) of every bank account involved, in id order, before any
      // zone is read; a zone change holds it EXCLUSIVE (migration 0121).
      const accounts = await sql<{ id: string }>`
        SELECT DISTINCT l.bank_account_id::text AS id
          FROM app.stripe_payout_failure x
          JOIN app.stripe_payout p
            ON p.tenant_id = x.tenant_id AND p.company_id = x.company_id
           AND p.stripe_payout_id = x.stripe_payout_id
          JOIN app.bank_match m
            ON m.tenant_id = p.tenant_id AND m.journal_entry_id = p.entry_id AND m.status = 'matched'
          JOIN app.bank_statement_line l
            ON l.tenant_id = m.tenant_id AND l.id = m.statement_line_id
         WHERE x.company_id = ${event.companyId}::uuid AND x.entry_id = ${event.aggregateId}::uuid`.execute(
        trx,
      );
      const ids = [
        ...new Set([...accounts.rows.map((r) => r.id), ...(zone ? [zone.bankAccountId] : [])]),
      ].sort();
      for (const id of ids) {
        await sql`SELECT pg_advisory_xact_lock_shared(app.bank_account_zone_lock_key(
                    nullif(current_setting('app.tenant_id', true), '')::uuid, ${id}::uuid))`.execute(
          trx,
        );
      }
      const { rows } = await sql<{
        stripe_payout_id: string;
        failed_on: string;
        bank_zone: string | null;
        posted_on: string;
        bank_account: string;
        entry_no: string | null;
      }>`
        SELECT x.stripe_payout_id,
               to_char(app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                                    l.bank_account_id), 'YYYY-MM-DD') AS failed_on,
               CASE WHEN x.failed_at IS NULL THEN NULL ELSE a.statement_timezone END AS bank_zone,
               to_char(l.posted_on, 'YYYY-MM-DD') AS posted_on, a.name AS bank_account,
               e.entry_no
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
          JOIN app.bank_account a
            ON a.tenant_id = l.tenant_id AND a.id = l.bank_account_id
         WHERE x.company_id = ${event.companyId}::uuid AND x.entry_id = ${event.aggregateId}::uuid
           -- 0121 (DL-1803): the one lateness rule, shared with the zone change and the release
           -- query: after the bank date, or on it and matched after the failure was received.
           AND app.payout_match_late(l.posted_on,
                                     app.payout_failure_bank_date(x.failed_on, x.failed_at,
                                                                  p.arrival_date, l.bank_account_id),
                                     m.matched_at, x.received_at)
         ORDER BY l.posted_on, l.id`.execute(trx);
      const first = rows[0];
      if (zone?.kind === 'no_longer_late') {
        if (first) return; // late again: the earlier issue says so
        const open = await sql<{ stripe_payout_id: string }>`
          SELECT x.stripe_payout_id
            FROM app.stripe_payout_failure x
           WHERE x.company_id = ${event.companyId}::uuid AND x.entry_id = ${event.aggregateId}::uuid
             AND EXISTS (SELECT 1 FROM app.sync_issue s
                           JOIN app.outbox_event ev ON ev.tenant_id = s.tenant_id AND ev.id = s.event_id
                          WHERE s.tenant_id = x.tenant_id AND s.handler = ${STRIPE_PAYOUT_LATE_MATCH_HANDLER}
                            AND s.status IN ('open', 'retried') AND ev.aggregate_id = x.entry_id
                            AND coalesce(ev.payload->>'kind', '') <> 'no_longer_late')`.execute(
          trx,
        );
        const payout = open.rows[0]?.stripe_payout_id;
        if (!payout) return;
        throw new StripePayoutZoneChangedError(
          `${zoneNote(zone)} Under ${zone.to}, Stripe payout ${payout} no longer failed before the statement line it is matched to, so that match no longer looks late. The earlier issue stays open: check the bank statement, then retry or ignore the earlier issue, and retry this note to close it.`,
          payout,
        );
      }
      if (!first) return;
      const message = payoutLateMatchMessage({
        note: zone ? zoneNote(zone) : undefined,
        stripePayoutId: first.stripe_payout_id,
        failedOn: first.failed_on,
        bankZone: first.bank_zone,
        entryNo: first.entry_no ?? '(no number)',
        line: { bankAccount: first.bank_account, postedOn: first.posted_on },
      });
      throw new StripePayoutLateMatchError(message, first.stripe_payout_id);
    },
  };
}

/**
 * T-0500 (security review F3, DL-1806): the topic of the nightly recheck's events. The outbox counts
 * an event without a handler as delivered, so a worker older than a topic completes its events
 * without raising anything (a zone change's events during a rolling deploy). The recheck makes that
 * recoverable: the late-match handler reads it like the failure's own posting event.
 */
export const STRIPE_PAYOUT_LATE_MATCH_RECHECK = 'stripe.payout.late_match_recheck';
/** At most one recheck event per payout failure in this window (one a night, retries included). */
const RECHECK_EVERY_HOURS = 20;

/**
 * The nightly late-match recheck (T-0500, DL-1806), run by the payout sweep in the payout owner's
 * transaction: for each failed payout of the company whose GP-027 entry has a late match by the one
 * rule (`app.payout_match_late`, DL-1803) and for which the late-match handler raised no issue
 * since that match was made and the account's zone was last confirmed (in any status: an issue a
 * person ignored is not raised again; security re-review 2 L1, DL-1816), it publishes one
 * STRIPE_PAYOUT_LATE_MATCH_RECHECK event, unless one was published in the last 20 hours. The handler
 * then raises the issue as usual. Read-only apart from the outbox; returns the failure entry ids.
 */
export async function recheckPayoutLateMatches(
  trx: Trx,
  c: {
    companyId: string;
    now: Date;
    outbox: {
      publish(
        trx: Trx,
        event: {
          companyId: string;
          topic: string;
          aggregateType: string;
          aggregateId: string;
          payload: Record<string, unknown>;
        },
      ): Promise<void>;
    };
  },
): Promise<string[]> {
  const { rows } = await sql<{ entry_id: string }>`
    SELECT DISTINCT x.entry_id::text AS entry_id
      FROM app.stripe_payout_failure x
      JOIN app.stripe_payout p
        ON p.tenant_id = x.tenant_id AND p.company_id = x.company_id
       AND p.stripe_payout_id = x.stripe_payout_id
      JOIN app.bank_match m
        ON m.tenant_id = p.tenant_id AND m.journal_entry_id = p.entry_id AND m.status = 'matched'
      JOIN app.bank_statement_line l
        ON l.tenant_id = m.tenant_id AND l.id = m.statement_line_id
      JOIN app.bank_account a
        ON a.tenant_id = l.tenant_id AND a.id = l.bank_account_id
     WHERE x.company_id = ${c.companyId}::uuid
       AND app.payout_match_late(l.posted_on,
                                 app.payout_failure_bank_date(x.failed_on, x.failed_at,
                                                              p.arrival_date, l.bank_account_id),
                                 m.matched_at, x.received_at)
       AND NOT EXISTS (
             SELECT 1 FROM app.sync_issue s
               JOIN app.outbox_event ev ON ev.tenant_id = s.tenant_id AND ev.id = s.event_id
              WHERE s.tenant_id = x.tenant_id AND s.handler = ${STRIPE_PAYOUT_LATE_MATCH_HANDLER}
                AND ev.aggregate_id = x.entry_id
                AND coalesce(ev.payload->>'kind', '') <> 'no_longer_late'
                -- security re-review 2 L1 (DL-1816): only an issue about this match under the zone
                -- confirmed now; an older one (another line, or before a later confirmation) does
                -- not silence it.
                AND s.created_at > greatest(m.matched_at,
                                            coalesce(a.statement_timezone_confirmed_at, '-infinity')))
       AND NOT EXISTS (
             SELECT 1 FROM app.outbox_event r
              WHERE r.tenant_id = x.tenant_id AND r.company_id = x.company_id
                AND r.topic = ${STRIPE_PAYOUT_LATE_MATCH_RECHECK} AND r.aggregate_id = x.entry_id
                AND r.created_at > ${c.now.toISOString()}::timestamptz
                                   - make_interval(hours => ${RECHECK_EVERY_HOURS}))
     ORDER BY 1`.execute(trx);
  for (const r of rows) {
    await c.outbox.publish(trx, {
      companyId: c.companyId,
      topic: STRIPE_PAYOUT_LATE_MATCH_RECHECK,
      aggregateType: 'journal_entry',
      aggregateId: r.entry_id,
      payload: { sourceType: FAILURE_SOURCE_TYPE, entryId: r.entry_id, companyId: c.companyId },
    });
  }
  return rows.map((r) => r.entry_id);
}
