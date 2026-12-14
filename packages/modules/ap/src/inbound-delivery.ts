/**
 * Shared routing and once-only delivery for the bills-inbox transports whose replay identity is a
 * provider fact rather than a single-use token: SendGrid (ADR-0126 rules 4–5), Postmark and SES
 * (ADR-0139 rules 3–5).
 *
 * - `routeRecipients`: every recipient of the form `bills-<token>@<inbound domain>` is resolved
 *   through the SECURITY DEFINER `app.bill_inbox_route()`; other addresses are ignored. None
 *   resolvable is `unknown_recipient`, the same answer for unknown, superseded, foreign-domain or
 *   malformed addresses (no tenant oracle).
 * - `deliverOnce`: per company, in its own tenant transaction, the receipt
 *   `(provider, replay key, company)` is inserted unlinked before the message is parsed (a conflict
 *   is `duplicate` and nothing is parsed or stored), then the message is ingested and the receipt
 *   linked once (migrations 0093, 0097, 0100). A refused message rolls the receipt back.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { sql, type Kysely } from 'kysely';
import { InboundWebhookError, inboundTokenOf, type InboundOutcome } from './inbound-webhook.ts';
import { ingestBillEmail, InboxError } from './inbox.ts';

export interface InboundTarget {
  readonly tenant_id: string;
  readonly company_id: string;
}

/** The distinct companies addressed by `recipients`; throws `unknown_recipient` when none. */
export async function routeRecipients(
  db: Kysely<Database>,
  recipients: readonly string[],
  inboundDomain: string,
): Promise<InboundTarget[]> {
  const tokens = new Set<string>();
  for (const r of recipients) {
    const t = inboundTokenOf(r, inboundDomain);
    if (t !== null) tokens.add(t);
  }
  const targets = new Map<string, InboundTarget>();
  for (const token of tokens) {
    const rows = (
      await sql<InboundTarget>`
        SELECT tenant_id::text, company_id::text FROM app.bill_inbox_route(${token})`.execute(db)
    ).rows;
    const t = rows.length === 1 ? rows[0] : undefined;
    if (t) targets.set(t.company_id, t);
  }
  if (targets.size === 0) throw new InboundWebhookError('unknown_recipient');
  return [...targets.values()];
}

/**
 * True when every target already has a linked receipt `(provider, replayKey, company)`, read in
 * each company's own tenant transaction (T-0416 L-1: a repeat SES notification skips its S3 GET).
 * Only a shortcut: `deliverOnce`'s insert-before-parse stays the authoritative guard.
 */
export async function deliveredBefore(
  db: Kysely<Database>,
  targets: readonly InboundTarget[],
  provider: string,
  replayKey: Buffer,
): Promise<boolean> {
  for (const target of targets) {
    const row = await withTenant(db, target.tenant_id, (trx) =>
      trx
        .selectFrom('app.inbound_delivery_receipt')
        .select('id')
        .where('provider', '=', provider)
        .where('replay_sha256', '=', replayKey)
        .where('company_id', '=', target.company_id)
        .where('inbox_item_id', 'is not', null)
        .executeTakeFirst(),
    );
    if (!row) return false;
  }
  return targets.length > 0;
}

/**
 * Deliver `raw` once to each target. `provider` is the receipt's provider name, `replayKey` its
 * 32-byte key. Each company commits on its own; a failure after one committed is retried by the
 * provider and the committed company answers duplicate from its receipt.
 */
export async function deliverOnce(
  db: Kysely<Database>,
  targets: readonly InboundTarget[],
  provider: string,
  replayKey: Buffer,
  raw: Buffer,
): Promise<InboundOutcome> {
  let created = false;
  for (const target of targets) {
    const outcome = await withTenant(db, target.tenant_id, async (trx) => {
      const receipt = await trx
        .insertInto('app.inbound_delivery_receipt')
        .values({ company_id: target.company_id, provider, replay_sha256: replayKey })
        .onConflict((oc) => oc.columns(['provider', 'replay_sha256', 'company_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      // The same delivery again: nothing is parsed or stored.
      if (!receipt) return 'duplicate' as const;
      let item;
      try {
        item = await ingestBillEmail(trx, { companyId: target.company_id, raw });
      } catch (e) {
        // Throwing rolls the receipt back too: nothing of a refused message is kept.
        if (e instanceof InboxError) throw new InboundWebhookError('message_refused');
        throw e;
      }
      await trx
        .updateTable('app.inbound_delivery_receipt')
        .set({ inbox_item_id: item.id })
        .where('id', '=', receipt.id)
        .execute();
      return item.replayed ? ('duplicate' as const) : ('created' as const);
    });
    if (outcome === 'created') created = true;
  }
  return { outcome: created ? 'created' : 'duplicate' };
}
