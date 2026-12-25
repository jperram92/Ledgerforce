/**
 * Stripe payout events → GP-027 (T-0130, RQ-0241, ADR-0138, DL-1485, DL-1486) and GP-061
 * (T-0402, RQ-0248, ADR-0142, DL-1566..DL-1569).
 *
 * `payout.paid`, `payout.reconciliation_completed` and `payout.failed` reach here only after the
 * signature check (webhook.ts); the nightly sweep (payout-sweep.ts) hands in the payouts it lists.
 * Both go through `processPayoutObject`, so they share the advisory lock on the payout id, the
 * idempotency (app.stripe_payout, app.stripe_payout_failure and the engine keys) and the audit rows:
 * whichever comes second answers duplicate.
 *
 * - `status = paid`: posts GP-027 only when the object says reconciliation `completed` and
 *   `automatic` (only then does Stripe list its balance transactions completely, RQ-0241 Q1/Q2).
 * - `status = failed` (RQ-0248 Q2..Q5): posts GP-061 (Dr Stripe clearing / Cr the bank account of
 *   the GP-027 entry, the payout amount) dated the UTC date of its `payout_failure` balance
 *   transaction, never before the arrival date. If GP-027 was never posted, it is posted first
 *   (reconciliation must be `completed`), so the fees are expensed and the bank nets to zero.
 * - Anything else is answered `ignored` so Stripe stops retrying.
 *
 * The owning tenant and company are deployment configuration (a payout carries no LedgerForce
 * metadata); without it the event is ignored and logged. Stripe is called outside any database
 * transaction; the posts run in the tenant under the lock.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { post, type PostOptions } from '@ledgerforce/ledger';
import { Decimal } from 'decimal.js';
import { sql, type Kysely, type Transaction } from 'kysely';
import {
  StripeConfigError,
  type RetrievedBalanceTransaction,
  type StripeClient,
} from './client.ts';
import {
  processStripePayout,
  StripePayoutError,
  type StripeBalanceTransaction,
  type StripePayoutFacts,
} from './payout.ts';
import type { StripeEvent } from './webhook-signature.ts';

export const PAYOUT_EVENT_TYPES = [
  'payout.paid',
  'payout.reconciliation_completed',
  // T-0402 (ADR-0142): a payout that failed, possibly after it showed `paid`.
  'payout.failed',
] as const;
export type PayoutEventType = (typeof PAYOUT_EVENT_TYPES)[number];

export const isPayoutEventType = (t: string): t is PayoutEventType =>
  (PAYOUT_EVENT_TYPES as readonly string[]).includes(t);

/** The company that owns the deployment's Stripe payouts (DL-1486) and the client to fetch with. */
export interface StripePayoutWebhookConfig {
  readonly tenantId: string;
  readonly companyId: string;
  readonly client: Pick<
    StripeClient,
    'listPayoutBalanceTransactions' | 'retrieveBalanceTransaction'
  >;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * T-0130 (ADR-0138, DL-1486): the tenant and company that own this deployment's Stripe payouts,
 * LF_STRIPE_PAYOUT_TENANT_ID and LF_STRIPE_PAYOUT_COMPANY_ID (UUIDs, both or neither). Read by the
 * API (webhook) and, since T-0402, by the worker (nightly sweep), so both read them identically.
 */
export function stripePayoutOwnerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): { tenantId: string; companyId: string } | undefined {
  const tenantId = env['LF_STRIPE_PAYOUT_TENANT_ID'] ?? '';
  const companyId = env['LF_STRIPE_PAYOUT_COMPANY_ID'] ?? '';
  if (tenantId === '' && companyId === '') return undefined;
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(companyId)) {
    throw new StripeConfigError(
      'LF_STRIPE_PAYOUT_TENANT_ID and LF_STRIPE_PAYOUT_COMPANY_ID must both be UUIDs (or both unset)',
    );
  }
  return { tenantId: tenantId.toLowerCase(), companyId: companyId.toLowerCase() };
}

export type PayoutIgnoredReason =
  | 'malformed_payout'
  | 'manual_payout'
  | 'payout_not_paid'
  | 'payout_reconciliation_pending'
  | 'payout_owner_not_configured'
  | 'livemode_mismatch';

/** What one payout object came to, whoever handed it in (webhook or sweep). */
export type PayoutObjectOutcome =
  | { readonly kind: 'payout_posted'; readonly stripePayoutId: string; readonly entryId: string }
  | { readonly kind: 'payout_duplicate'; readonly stripePayoutId: string; readonly entryId: string }
  | {
      /** T-0402: GP-061 posted (and GP-027 first, when `payoutPostedNow`). */
      readonly kind: 'payout_failure_posted';
      readonly stripePayoutId: string;
      readonly entryId: string;
      readonly failureEntryId: string;
      readonly failedOn: string;
      readonly payoutPostedNow: boolean;
    }
  | {
      readonly kind: 'payout_failure_duplicate';
      readonly stripePayoutId: string;
      readonly entryId: string;
      readonly failureEntryId: string;
    }
  | { readonly kind: 'ignored'; readonly reason: PayoutIgnoredReason };

/** A payout event's outcome: the object's outcome with the event id. */
export type PayoutOutcome = PayoutObjectOutcome & { readonly eventId: string };

const PO = /^po_[A-Za-z0-9]{8,64}$/;
const TXN = /^txn_[A-Za-z0-9]{1,250}$/;
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

type PayoutFacts = StripePayoutFacts & {
  readonly livemode: boolean;
  readonly status: 'paid' | 'failed';
  readonly reconciled: boolean;
  /** Failed payouts only: Stripe's `failure_balance_transaction` and `failure_code`. */
  readonly failureTxn: string | null;
  readonly failureCode: string | null;
};

/** The facts of a payout object (from an event or a list), or why it does not post (yet). */
export function payoutFactsOf(
  o: Readonly<Record<string, unknown>>,
): PayoutFacts | PayoutIgnoredReason {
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
  const status = o['status'];
  if (status !== 'paid' && status !== 'failed') return 'payout_not_paid';
  if (!o['automatic']) return 'manual_payout';
  let failureTxn: string | null = null;
  let failureCode: string | null = null;
  if (status === 'failed') {
    const ft = o['failure_balance_transaction'];
    const ftId = typeof ft === 'object' && ft !== null ? (ft as Record<string, unknown>)['id'] : ft;
    const code = o['failure_code'];
    if (typeof ftId !== 'string' || !TXN.test(ftId)) return 'malformed_payout';
    failureTxn = ftId;
    failureCode = typeof code === 'string' && FAILURE_CODE.test(code) ? code : null;
  }
  const traceValue =
    typeof trace === 'object' && trace !== null
      ? (trace as Record<string, unknown>)['value']
      : undefined;
  return {
    id,
    amountCents: amount,
    currency,
    // arrival_date is the arrival day at 00:00 UTC (RQ-0241 Q4).
    arrivalDate: utcDate(arrival),
    statementDescriptor: typeof descriptor === 'string' ? descriptor : null,
    traceId: typeof traceValue === 'string' ? traceValue : null,
    livemode,
    status,
    reconciled: o['reconciliation_status'] === 'completed',
    failureTxn,
    failureCode,
  };
}

/** The payout facts of a signed payout event, or why it does not post (yet) (T-0130). */
export function payoutEventFactsOf(event: StripeEvent): PayoutFacts | PayoutIgnoredReason {
  const p = payoutFactsOf(event.data.object);
  if (typeof p === 'string') return p;
  if (p.status === 'paid' && !p.reconciled) return 'payout_reconciliation_pending';
  return p;
}

const utcDate = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

interface PayoutState {
  readonly entryId: string | undefined;
  readonly failure: { readonly entryId: string } | undefined;
}

async function payoutState(
  trx: Transaction<Database>,
  companyId: string,
  payoutId: string,
): Promise<PayoutState> {
  const entryId = (
    await trx
      .selectFrom('app.stripe_payout')
      .select('entry_id')
      .where('company_id', '=', companyId)
      .where('stripe_payout_id', '=', payoutId)
      .executeTakeFirst()
  )?.entry_id;
  const failure = await trx
    .selectFrom('app.stripe_payout_failure')
    .select('entry_id')
    .where('company_id', '=', companyId)
    .where('stripe_payout_id', '=', payoutId)
    .executeTakeFirst();
  return { entryId, failure: failure ? { entryId: failure.entry_id } : undefined };
}

/**
 * The payout's transaction advisory lock, taken before its GP-027 or its failure is posted. The key
 * is the SQL function app.stripe_payout_lock_key (migration 0114, T-0454 L1), which the bank_match
 * guard of 0112 takes too, so a failure posted while a deposit match is inserted is serialised.
 */
export const lockPayout = (trx: Transaction<Database>, payoutId: string) =>
  sql`SELECT pg_advisory_xact_lock(app.stripe_payout_lock_key(${payoutId}))`.execute(trx);

/** Where a payout object came from, for the audit rows and the log. */
export interface PayoutOrigin {
  readonly stripeEventId: string | null;
  readonly via: 'webhook' | 'sweep';
}

export interface PayoutProcessConfig {
  readonly mode: 'test' | 'live';
  readonly payouts?: StripePayoutWebhookConfig | undefined;
  readonly posting?: PostOptions | undefined;
  readonly request?: { readonly ip: string | null; readonly requestId: string | null } | undefined;
  readonly log: (line: Record<string, unknown>) => void;
}

/** Process one verified payout event (StripePayoutError propagates: Stripe retries). */
export async function processPayoutEvent(
  db: Kysely<Database>,
  event: StripeEvent,
  cfg: PayoutProcessConfig,
): Promise<PayoutOutcome> {
  const p = payoutFactsOf(event.data.object);
  if (
    typeof p !== 'string' &&
    (event.livemode !== (cfg.mode === 'live') || p.livemode !== event.livemode)
  ) {
    return { kind: 'ignored', eventId: event.id, reason: 'livemode_mismatch' };
  }
  const out = await processPayoutObject(db, event.data.object, cfg, {
    stripeEventId: event.id,
    via: 'webhook',
  });
  return { ...out, eventId: event.id };
}

/**
 * One payout object, from a verified event or from the sweep's List Payouts (T-0402): GP-027 for a
 * paid payout, GP-061 (and GP-027 first if missing) for a failed one, each exactly once.
 * StripePayoutError and StripeApiError propagate (the webhook answers 5xx and Stripe retries; the
 * sweep records the failure and its job is retried).
 */
export async function processPayoutObject(
  db: Kysely<Database>,
  object: Readonly<Record<string, unknown>>,
  cfg: PayoutProcessConfig,
  origin: PayoutOrigin,
): Promise<PayoutObjectOutcome> {
  const ignored = (reason: PayoutIgnoredReason): PayoutObjectOutcome => ({
    kind: 'ignored',
    reason,
  });
  const p = payoutFactsOf(object);
  if (typeof p === 'string') return ignored(p);
  if (p.livemode !== (cfg.mode === 'live')) return ignored('livemode_mismatch');
  const owner = cfg.payouts;
  if (!owner) {
    cfg.log({
      level: 'warn',
      event: 'stripe.payout_owner_not_configured',
      stripeEventId: origin.stripeEventId,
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
  const seen = await withTenant(db, owner.tenantId, (trx) => payoutState(trx, companyId, p.id));
  if (p.status === 'paid') {
    if (seen.entryId)
      return { kind: 'payout_duplicate', stripePayoutId: p.id, entryId: seen.entryId };
    if (!p.reconciled) return ignored('payout_reconciliation_pending');
  } else {
    if (seen.entryId && seen.failure) {
      return {
        kind: 'payout_failure_duplicate',
        stripePayoutId: p.id,
        entryId: seen.entryId,
        failureEntryId: seen.failure.entryId,
      };
    }
    if (!seen.entryId && !p.reconciled) return ignored('payout_reconciliation_pending');
  }
  // Outside any transaction: no lock or connection is held while Stripe answers.
  const balanceTransactions = seen.entryId
    ? null
    : await owner.client.listPayoutBalanceTransactions(p.id);
  const failureTxn =
    p.status === 'failed' && p.failureTxn
      ? checkedFailure(p, await owner.client.retrieveBalanceTransaction(p.failureTxn))
      : null;
  return withTenant(db, owner.tenantId, async (trx) => {
    await lockPayout(trx, p.id);
    const audit = (action: string, entityId: string, after: Record<string, unknown>) =>
      trx
        .insertInto('audit.audit_log')
        .values({
          actor_type: 'integration',
          actor_user_id: null,
          action,
          entity_type: 'journal_entry',
          entity_id: entityId,
          before: null,
          after: JSON.stringify({ stripeEventId: origin.stripeEventId, via: origin.via, ...after }),
          ip: cfg.request?.ip ?? null,
          user_agent: null,
          request_id: cfg.request?.requestId ?? null,
        })
        .execute();
    let entryId: string;
    let postedNow = false;
    const now = await payoutState(trx, companyId, p.id);
    if (now.entryId) {
      entryId = now.entryId;
    } else {
      const txns: readonly StripeBalanceTransaction[] =
        balanceTransactions ?? (await owner.client.listPayoutBalanceTransactions(p.id));
      const out = await processStripePayout(
        trx,
        { companyId, payout, balanceTransactions: txns },
        cfg.posting,
      );
      entryId = out.entryId;
      postedNow = !out.replayed;
      if (postedNow) {
        await audit('stripe.payout_posted', entryId, {
          stripePayoutId: p.id,
          amountCents: p.amountCents,
          currency: p.currency.toUpperCase(),
          arrivalDate: p.arrivalDate,
          balanceTransactions: txns.length,
        });
      }
    }
    if (p.status === 'paid' || !failureTxn) {
      return postedNow
        ? { kind: 'payout_posted', stripePayoutId: p.id, entryId }
        : { kind: 'payout_duplicate', stripePayoutId: p.id, entryId };
    }
    if (now.failure) {
      return {
        kind: 'payout_failure_duplicate',
        stripePayoutId: p.id,
        entryId,
        failureEntryId: now.failure.entryId,
      };
    }
    const failedOn = [utcDate(failureTxn.created), p.arrivalDate].sort().at(-1) ?? p.arrivalDate;
    const failureEntryId = await postPayoutFailure(trx, {
      companyId,
      payout: p,
      entryId,
      failedOn,
      failureTxn,
      posting: cfg.posting,
    });
    await audit('stripe.payout_failed', failureEntryId, {
      stripePayoutId: p.id,
      payoutEntryId: entryId,
      failureBalanceTransaction: failureTxn.id,
      failureCode: p.failureCode,
      amountCents: p.amountCents,
      failedOn,
    });
    return {
      kind: 'payout_failure_posted',
      stripePayoutId: p.id,
      entryId,
      failureEntryId,
      failedOn,
      payoutPostedNow: postedNow,
    };
  });
}

/**
 * The failure balance transaction must return exactly the payout (RQ-0248 Q5): a `payout_failure`
 * in the payout's currency, amount = net = the payout amount, no fee, whose `source` is this payout
 * (a null source is refused, T-0448, RQ-0248 Q7). Anything
 * else (a failure fee, a partial return) has no golden posting and is refused.
 */
function checkedFailure(
  p: PayoutFacts,
  t: RetrievedBalanceTransaction,
): RetrievedBalanceTransaction {
  if (
    t.type !== 'payout_failure' ||
    t.currency.toLowerCase() !== p.currency.toLowerCase() ||
    t.amount !== p.amountCents ||
    t.net !== p.amountCents ||
    t.fee !== 0 ||
    t.fee_details.length !== 0 ||
    // T-0448 (review L1, RQ-0248 Q7): the failure must name this payout; null is refused too.
    t.source !== p.id
  ) {
    throw new StripePayoutError(
      'INVALID_PAYOUT',
      `failure balance transaction ${t.id} of payout ${p.id} is not a payout_failure returning exactly the payout; no golden posting covers it`,
    );
  }
  return t;
}

/**
 * GP-061 (ADR-0142): undo the transfer of the payout's GP-027 entry — Dr the Stripe clearing
 * account it credited, Cr the bank account it debited, the payout amount — and record the failure
 * (app.stripe_payout_failure, guarded by migration 0108). GP-027 itself stays posted.
 */
async function postPayoutFailure(
  trx: Transaction<Database>,
  c: {
    companyId: string;
    payout: PayoutFacts;
    entryId: string;
    failedOn: string;
    failureTxn: RetrievedBalanceTransaction;
    posting: PostOptions | undefined;
  },
): Promise<string> {
  const amount = new Decimal(c.payout.amountCents).div(100);
  const lines = (
    await sql<{ account_id: string; debit: string; credit: string }>`
      SELECT l.account_id::text, l.debit::text, l.credit::text
        FROM app.journal_line l
       WHERE l.entry_id = ${c.entryId}::uuid ORDER BY l.line_no`.execute(trx)
  ).rows;
  // processStripePayout writes the bank debit first and the clearing credit last.
  const bank = lines[0];
  const clearing = lines.at(-1);
  if (
    !bank ||
    !clearing ||
    !new Decimal(bank.debit).eq(amount) ||
    new Decimal(clearing.credit).lte(0)
  ) {
    throw new StripePayoutError(
      'INVALID_PAYOUT',
      `the GP-027 entry of payout ${c.payout.id} does not debit the bank with the payout amount`,
    );
  }
  const posted = await post(
    trx,
    {
      companyId: c.companyId,
      idempotencyKey: `stripe-payout-failure:${c.payout.id}`,
      entryDate: c.failedOn,
      sourceType: 'payments_stripe_payout_failure',
      memo: `Stripe payout ${c.payout.id} failed${c.payout.failureCode ? ` (${c.payout.failureCode})` : ''}`,
      lines: [
        { account: { id: clearing.account_id }, debit: amount.toFixed(2) },
        { account: { id: bank.account_id }, credit: amount.toFixed(2) },
      ],
    },
    c.posting ?? {},
  );
  await trx
    .insertInto('app.stripe_payout_failure')
    .values({
      company_id: c.companyId,
      stripe_payout_id: c.payout.id,
      failure_balance_transaction: c.failureTxn.id,
      failure_code: c.payout.failureCode,
      failed_on: c.failedOn,
      // T-0496 (RQ-0263): the instant, so the failure can be dated at each bank (0120).
      failed_at: new Date(c.failureTxn.created * 1000).toISOString(),
      amount: amount.toFixed(4),
      entry_id: posted.entryId,
    })
    .execute();
  return posted.entryId;
}
