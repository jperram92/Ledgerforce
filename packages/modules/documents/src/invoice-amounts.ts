/**
 * What a customer still owes on an invoice, and who its invoice email goes to (T-0487 security
 * review M-1, DL-1736; T-0489 AC-3, RQ-0260 F4).
 *
 * - `invoiceAmountOwed`: the invoice total and the balance owing now, from the invoice's AR open
 *   item (`app.subledger_entry`, control role AR_CONTROL; every receipt and credit note allocated to
 *   it reduces `open_amount`). A void invoice owes nothing. With `lock`, the open item is held with
 *   the ledger's own advisory lock (`lf.open_item:<id>`, packages/ledger subledger.ts) until the
 *   transaction ends, so no allocation changes it while an email that states it is sent. Reading the
 *   open item is not a ledger write.
 * - `invoiceEmailRecipients`: the invoice email's To (Billing To) and Cc (Billing CC) as
 *   `@ledgerforce/email` resolves them (recipients.ts rule `invoice`), masked the same way as
 *   elsewhere (`maskEmailAddress`: first character and domain). This package cannot depend on
 *   `@ledgerforce/email` (it depends on this one), so the rule is repeated here and the review test
 *   checks it against a real email.
 */
import { createHash } from 'node:crypto';
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';

type Trx = Transaction<Database>;

export interface InvoiceAmounts {
  /** The invoice total (NUMERIC(19,4) text). */
  readonly total: string;
  /** What is still owed now (NUMERIC(19,4) text); 0.0000 when paid or credited in full. */
  readonly owed: string;
}

export async function invoiceAmountOwed(
  trx: Trx,
  companyId: string,
  invoiceId: string,
  opts: { lock?: boolean } = {},
): Promise<InvoiceAmounts> {
  const inv = (
    await sql<{ status: string; entry_id: string | null; total: string }>`
      SELECT status, entry_id::text, coalesce(gross_total, 0)::numeric(19,4)::text AS total
        FROM app.sales_invoice
       WHERE company_id = ${companyId} AND id = ${invoiceId}::uuid`.execute(trx)
  ).rows[0];
  if (!inv?.entry_id) return { total: inv?.total ?? '0.0000', owed: '0.0000' };
  if (opts.lock) {
    const items = await sql<{ id: string }>`
      SELECT id::text FROM app.subledger_entry
       WHERE company_id = ${companyId} AND entry_id = ${inv.entry_id}::uuid
         AND control_role = 'AR_CONTROL'
       ORDER BY id`.execute(trx);
    for (const { id } of items.rows) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('lf.open_item:' || ${id}::text, 0))`.execute(
        trx,
      );
    }
  }
  const owed = (
    await sql<{ owed: string }>`
      SELECT coalesce(sum(open_amount), 0)::numeric(19,4)::text AS owed
        FROM app.subledger_entry
       WHERE company_id = ${companyId} AND entry_id = ${inv.entry_id}::uuid
         AND control_role = 'AR_CONTROL'`.execute(trx)
  ).rows[0]?.owed;
  return { total: inv.total, owed: inv.status === 'void' ? '0.0000' : (owed ?? '0.0000') };
}

/** Whether an amount (NUMERIC text) is above zero, without floating point. */
export function amountIsOwed(owed: string): boolean {
  return /^\d*\.?\d*$/.test(owed) && /[1-9]/.test(owed);
}

const MASK = '•••';

/** `oscar.owner@example.com` → `o•••@example.com` (as `maskEmailAddress` in @ledgerforce/email). */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1) return MASK;
  return `${address.slice(0, 1)}${MASK}${address.slice(at)}`;
}

async function emailsFor(
  trx: Trx,
  companyId: string,
  partyId: string,
  role: 'billing_to' | 'billing_cc',
): Promise<string[]> {
  const r = await sql<{ email: string }>`
    SELECT DISTINCT lower(c.email) AS email
      FROM app.party_contact_role r
      JOIN app.party_contact c ON c.tenant_id = r.tenant_id AND c.id = r.contact_id
     WHERE r.company_id = ${companyId} AND r.party_id = ${partyId}::uuid
       AND r.role = ${role} AND r.active
       AND c.status = 'active' AND c.email IS NOT NULL
     ORDER BY 1`.execute(trx);
  return r.rows.map((x) => x.email);
}

/**
 * SHA-256 (hex) of whom an email goes to: the To and Cc addresses as resolved for sending
 * (lower-cased by the query), each list sorted (T-0508 R-3, DL-1801). A person's decision to send a
 * held invoice email carries the digest of the recipients the page showed (masked), and the email
 * handler sends only to recipients with that digest, or asks again. `@ledgerforce/email` computes
 * it with this function from the addresses it sends to.
 */
export function invoiceRecipientsDigest(r: {
  readonly to: readonly string[];
  readonly cc: readonly string[];
}): string {
  const norm = (xs: readonly string[]) => [...xs].map((x) => x.toLowerCase()).sort();
  return createHash('sha256')
    .update(JSON.stringify({ to: norm(r.to), cc: norm(r.cc) }))
    .digest('hex');
}

/**
 * The invoice email's recipients, masked (see the file comment), and the digest of the unmasked
 * addresses (`invoiceRecipientsDigest`); `digest` is null when there is no Billing To contact.
 * `full` gives the addresses unmasked: only for a person who may decide to send there (the PDF
 * review permission, T-0508 security review 1 L-2, DL-1835); never for logs, issues or audit.
 */
export async function invoiceEmailRecipients(
  trx: Trx,
  companyId: string,
  partyId: string,
  opts: { full?: boolean } = {},
): Promise<{ to: string[]; cc: string[]; digest: string | null }> {
  const to = await emailsFor(trx, companyId, partyId, 'billing_to');
  if (to.length === 0) return { to: [], cc: [], digest: null };
  const cc = (await emailsFor(trx, companyId, partyId, 'billing_cc')).filter(
    (e) => !to.includes(e),
  );
  const shown = opts.full === true ? (x: string) => x : maskAddress;
  return {
    to: to.map(shown),
    cc: cc.map(shown),
    digest: invoiceRecipientsDigest({ to, cc }),
  };
}
