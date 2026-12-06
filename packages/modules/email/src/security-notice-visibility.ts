/**
 * Undeliverable security notices (T-0219, ADR-0127, RQ-0209) and the failing-notices count
 * (T-0220).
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
import { salesforceHref } from '@ledgerforce/shared/guards';
import { sql, type Transaction } from 'kysely';
import type { SecurityNoticeAcknowledgement } from './security-notice-acknowledgement.ts';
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
  /**
   * The supplier's Account in Salesforce, where its contacts are kept (design D1): the active
   * connection's instance URL and the Account id. Null for remittance notices, for suppliers not
   * linked to Salesforce, without an active connection, or when the instance URL is not https on
   * a Salesforce host (T-0300 m-4, RQ-0214: `salesforceHref`).
   */
  readonly salesforceAccountUrl: string | null;
  /** Who confirmed the change another way, when and how (T-0289, ADR-0129); null if nobody yet. */
  readonly acknowledgement: SecurityNoticeAcknowledgement | null;
}

interface Row {
  kind: SecurityNoticeKind;
  id: string;
  context: string | null;
  account_number: string | null;
  created_at: Date;
  change_id: string;
  salesforce_account_url: string | null;
  ack_by: string | null;
  ack_by_name: string | null;
  ack_at: Date | null;
  ack_note: string | null;
}

/** The tenant's no-recipient notices, newest first, with their acknowledgement (T-0289). */
export async function listNoRecipientSecurityNotices(
  trx: Trx,
): Promise<NoRecipientSecurityNotice[]> {
  const { rows } = await sql<Row>`
    WITH n AS (
    SELECT 'remittance_account_changed'::text AS kind, n.tenant_id, n.id, n.created_at, n.change_id,
           coalesce(n.payload->>'company_name', co.legal_name, co.name) AS context,
           n.payload->'account'->>'account_number' AS account_number,
           NULL::text AS salesforce_account_url
      FROM app.remittance_account_notice n
      JOIN app.company co ON co.tenant_id = n.tenant_id AND co.id = n.company_id
     WHERE n.status = 'no_recipient'
    UNION ALL
    SELECT 'bank_details_changed'::text, n.tenant_id, n.id, n.created_at, n.change_id, p.legal_name,
           n.payload->'new_account'->>'account_number',
           sc.instance_url || '/' || p.salesforce_account_id
      FROM app.bank_detail_change_notice n
      JOIN app.bank_detail_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
      JOIN app.party p ON p.tenant_id = c.tenant_id AND p.id = c.party_id
      LEFT JOIN app.salesforce_connection sc
             ON sc.tenant_id = p.tenant_id AND sc.company_id = p.company_id
            AND sc.status = 'active'
     WHERE n.status = 'no_recipient'
    )
    SELECT n.*, a.acknowledged_by AS ack_by, u.display_name AS ack_by_name,
           a.acknowledged_at AS ack_at, a.note AS ack_note
      FROM n
      LEFT JOIN app.security_notice_acknowledgement a
             ON a.tenant_id = n.tenant_id
            AND ((n.kind = 'remittance_account_changed' AND a.remittance_notice_id = n.id)
              OR (n.kind = 'bank_details_changed' AND a.bank_detail_notice_id = n.id))
      LEFT JOIN app.app_user u ON u.tenant_id = a.tenant_id AND u.id = a.acknowledged_by
     ORDER BY n.created_at DESC, n.id DESC`.execute(trx);
  return rows.map((r) => ({
    kind: r.kind,
    id: r.id,
    context: r.context ?? '',
    accountLast3:
      r.account_number === null ? null : (/(\d{3})$/.exec(r.account_number)?.[1] ?? null),
    createdAt: r.created_at,
    changeId: r.change_id,
    salesforceAccountUrl: salesforceHref(r.salesforce_account_url),
    acknowledgement:
      r.ack_by === null || r.ack_at === null
        ? null
        : {
            byUserId: r.ack_by,
            byName: r.ack_by_name ?? '',
            at: new Date(r.ack_at),
            note: r.ack_note ?? '',
          },
  }));
}

/**
 * How many of the tenant's notices are failing (T-0220, ADR-0127): `failed` rows of both notice
 * tables. Cheap enough for every `GET /auth/me`: the partial indexes
 * `*_notice_pending_idx (tenant_id, created_at) WHERE status IN ('pending', 'failed')` hold only
 * undelivered notices. No-recipient notices are not counted: they never resolve (RQ-0209 Q4).
 */
export async function countFailingSecurityNotices(trx: Trx): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    SELECT ((SELECT count(*) FROM app.remittance_account_notice WHERE status = 'failed')
          + (SELECT count(*) FROM app.bank_detail_change_notice WHERE status = 'failed'))::int AS n
  `.execute(trx);
  return rows[0]?.n ?? 0;
}
