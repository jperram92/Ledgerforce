/**
 * Stripe payout events → GP-027 (T-0130, RQ-0241, ADR-0138, DL-1485, DL-1486).
 *
 * `payout.paid` and `payout.reconciliation_completed` reach here only after the signature check
 * (webhook.ts). A payout posts only when the signed object says `paid`, reconciliation
 * `completed` and `automatic` (only then does Stripe list its balance transactions completely,
 * RQ-0241 Q1/Q2); anything else is answered `ignored` so Stripe stops retrying — the other event
 * posts it. The owning tenant and company are deployment configuration (a payout carries no
 * LedgerForce metadata); without it the event is ignored and logged (a 503 would get the endpoint
 * disabled, stopping card receipts too). The balance transactions are fetched outside any
 * database transaction; the post runs in the tenant under an advisory lock on the payout id and is
 * idempotent on it (T-0075), so a redelivery or the second event posts nothing.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import type { PostOptions } from '@ledgerforce/ledger';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { StripeClient } from './client.ts';
import { processStripePayout, type StripePayoutFacts } from './payout.ts';
import type { StripeEvent } from './webhook-signature.ts';

export const PAYOUT_EVENT_TYPES = ['payout.paid', 'payout.reconciliation_completed'] as const;
export type PayoutEventType = (typeof PAYOUT_EVENT_TYPES)[number];

export const isPayoutEventType = (t: string): t is PayoutEventType =>
  (PAYOUT_EVENT_TYPES as readonly string[]).includes(t);

/** The company that owns the deployment's Stripe payouts (DL-1486) and the client to fetch with. */
export interface StripePayoutWebhookConfig {
  readonly tenantId: string;
  readonly companyId: string;
  readonly client: Pick<StripeClient, 'listPayoutBalanceTransactions'>;
}

export type PayoutIgnoredReason =
  | 'malformed_payout'
  | 'manual_payout'
  | 'payout_not_paid'
  | 'payout_reconciliation_pending'
  | 'payout_owner_not_configured'
  | 'livemode_mismatch';

export type PayoutOutcome =
  | {
      readonly kind: 'payout_posted';
      readonly eventId: string;
      readonly stripePayoutId: string;
      readonly entryId: string;
    }
  | {
      readonly kind: 'payout_duplicate';
      readonly eventId: string;
      readonly stripePayoutId: string;
      readonly entryId: string;
    }
  | { readonly kind: 'ignored'; readonly eventId: string; readonly reason: PayoutIgnoredReason };

const PO = /^po_[A-Za-z0-9]{8,64}$/;

/** The payout facts of a signed payout event, or why it does not post (yet). */
export function payoutEventFactsOf(
  event: StripeEvent,
): (StripePayoutFacts & { readonly livemode: boolean }) | PayoutIgnoredReason {
  const o = event.data.object;
  const { id, amount, currency, livemode } = o;
  const arrival = o['arrival_date'];
  const trace = o['trace_id'];
  const descriptor = o['statement_descriptor'];
  if (
    o['object'] !== 'payout' ||
    typeof id !== 'string' ||
    !PO.test(id) ||
    typeof amount !== 'number' ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    typeof currency !== 'string' ||
    !/^[a-z]{3}$/i.test(currency) ||
    typeof arrival !== 'number' ||
    !Number.isSafeInteger(arrival) ||
    arrival <= 0 ||
    typeof livemode !== 'boolean' ||
    typeof o['automatic'] !== 'boolean' ||
    (descriptor !== null && descriptor !== undefined && typeof descriptor !== 'string')
  ) {
    return 'malformed_payout';
  }
  if (o['status'] !== 'paid') return 'payout_not_paid';
  if (!o['automatic']) return 'manual_payout';
  if (o['reconciliation_status'] !== 'completed') return 'payout_reconciliation_pending';
  const traceValue =
    typeof trace === 'object' && trace !== null
      ? (trace as Record<string, unknown>)['value']
      : undefined;
  return {
    id,
    amountCents: amount,
    currency,
    // arrival_date is the arrival day at 00:00 UTC (RQ-0241 Q4).
    arrivalDate: new Date(arrival * 1000).toISOString().slice(0, 10),
    statementDescriptor: typeof descriptor === 'string' ? descriptor : null,
    traceId: typeof traceValue === 'string' ? traceValue : null,
    livemode,
  };
}

async function postedEntry(
  trx: Transaction<Database>,
  companyId: string,
  payoutId: string,
): Promise<string | undefined> {
  return (
    await trx
      .selectFrom('app.stripe_payout')
      .select('entry_id')
      .where('company_id', '=', companyId)
      .where('stripe_payout_id', '=', payoutId)
      .executeTakeFirst()
  )?.entry_id;
}

/** Process one verified payout event (StripePayoutError propagates: Stripe retries). */
export async function processPayoutEvent(
  db: Kysely<Database>,
  event: StripeEvent,
  cfg: {
    readonly mode: 'test' | 'live';
    readonly payouts?: StripePayoutWebhookConfig | undefined;
    readonly posting?: PostOptions | undefined;
    readonly request?:
      { readonly ip: string | null; readonly requestId: string | null } | undefined;
    readonly log: (line: Record<string, unknown>) => void;
  },
): Promise<PayoutOutcome> {
  const ignored = (reason: PayoutIgnoredReason): PayoutOutcome => ({
    kind: 'ignored',
    eventId: event.id,
    reason,
  });
  const p = payoutEventFactsOf(event);
  if (typeof p === 'string') return ignored(p);
  if (event.livemode !== (cfg.mode === 'live') || p.livemode !== event.livemode) {
    return ignored('livemode_mismatch');
  }
  const owner = cfg.payouts;
  if (!owner) {
    cfg.log({
      level: 'warn',
      event: 'stripe.payout_owner_not_configured',
      stripeEventId: event.id,
      stripePayoutId: p.id,
    });
    return ignored('payout_owner_not_configured');
  }
  const companyId = owner.companyId.toLowerCase();
  const payout: StripePayoutFacts = {
    id: p.id,
    amountCents: p.amountCents,
    currency: p.currency,
    arrivalDate: p.arrivalDate,
    statementDescriptor: p.statementDescriptor ?? null,
    traceId: p.traceId ?? null,
  };
  const seen = await withTenant(db, owner.tenantId, (trx) => postedEntry(trx, companyId, p.id));
  if (seen) {
    return { kind: 'payout_duplicate', eventId: event.id, stripePayoutId: p.id, entryId: seen };
  }
  // Outside any transaction: no lock or connection is held while Stripe answers.
  const balanceTransactions = await owner.client.listPayoutBalanceTransactions(p.id);
  return withTenant(db, owner.tenantId, async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payout:${p.id}`}, 0))`.execute(
      trx,
    );
    const out = await processStripePayout(
      trx,
      { companyId, payout, balanceTransactions },
      cfg.posting,
    );
    if (out.replayed) {
      return {
        kind: 'payout_duplicate',
        eventId: event.id,
        stripePayoutId: p.id,
        entryId: out.entryId,
      };
    }
    await trx
      .insertInto('audit.audit_log')
      .values({
        actor_type: 'integration',
        actor_user_id: null,
        action: 'stripe.payout_posted',
        entity_type: 'journal_entry',
        entity_id: out.entryId,
        before: null,
        after: JSON.stringify({
          stripeEventId: event.id,
          stripePayoutId: p.id,
          amountCents: p.amountCents,
          currency: p.currency.toUpperCase(),
          arrivalDate: p.arrivalDate,
          balanceTransactions: balanceTransactions.length,
        }),
        ip: cfg.request?.ip ?? null,
        user_agent: null,
        request_id: cfg.request?.requestId ?? null,
      })
      .execute();
    return { kind: 'payout_posted', eventId: event.id, stripePayoutId: p.id, entryId: out.entryId };
  });
}
