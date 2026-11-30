/**
 * Undeliverable security notices (T-0219, ADR-0127, RQ-0209).
 *
 * A security notice with nobody on record to receive it is written as `no_recipient` (0025:
 * a supplier without a remittance contact; 0072: no active Owner or Finance Admin) and is never
 * sent. `listNoRecipientSecurityNotices` puts those in front of an administrator: what the notice
 * is about, the new account's last 3 digits (masked payload only) and the change it reports.
 * The notice is never re-sent to a contact added later (RQ-0209 Q1): that contact is not the
 * previous contact and is not an independent channel.
 * Runs as lf_app inside the caller's tenant transaction (RLS).
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import type { SecurityNoticeKind } from './security-notice-email.ts';

type Trx = Transaction<Database>;

export interface NoRecipientSecurityNotice {
  readonly kind: SecurityNoticeKind;
  readonly id: string;
  /** Whose notice: the company (remittance account) or the supplier (bank details). */
  readonly context: string;
  /** Last 3 digits of the new account, from the masked payload. */
  readonly accountLast3: string | null;
  readonly createdAt: Date;
  /** The remittance account change or the supplier bank-detail change the notice reports. */
  readonly changeId: string;
}

interface Row {
  kind: SecurityNoticeKind;
  id: string;
  context: string | null;
  account_number: string | null;
  created_at: Date;
  change_id: string;
}

/** The tenant's no-recipient notices, newest first. */
export async function listNoRecipientSecurityNotices(
  trx: Trx,
): Promise<NoRecipientSecurityNotice[]> {
  const { rows } = await sql<Row>`
    SELECT 'remittance_account_changed'::text AS kind, n.id, n.created_at, n.change_id,
           coalesce(n.payload->>'company_name', co.legal_name, co.name) AS context,
           n.payload->'account'->>'account_number' AS account_number
      FROM app.remittance_account_notice n
      JOIN app.company co ON co.tenant_id = n.tenant_id AND co.id = n.company_id
     WHERE n.status = 'no_recipient'
    UNION ALL
    SELECT 'bank_details_changed'::text, n.id, n.created_at, n.change_id, p.legal_name,
           n.payload->'new_account'->>'account_number'
      FROM app.bank_detail_change_notice n
      JOIN app.bank_detail_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
      JOIN app.party p ON p.tenant_id = c.tenant_id AND p.id = c.party_id
     WHERE n.status = 'no_recipient'
     ORDER BY created_at DESC, id DESC`.execute(trx);
  return rows.map((r) => ({
    kind: r.kind,
    id: r.id,
    context: r.context ?? '',
    accountLast3:
      r.account_number === null ? null : (/(\d{3})$/.exec(r.account_number)?.[1] ?? null),
    createdAt: r.created_at,
    changeId: r.change_id,
  }));
}
