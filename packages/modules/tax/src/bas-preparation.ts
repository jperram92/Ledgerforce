/**
 * BAS preparation (T-0218, T-0204 AC-4 basis guard and AC-7, RQ-0171, RQ-0206 Q1/Q2, DL-1140,
 * DL-1141): the labels of one period on the GST basis in force (`app.tax_settings`, ADR-0071),
 * presented with no negative figure (`bas-presentation.ts`). Reads only; writes nothing.
 *
 * Refused, nothing prepared: INVALID_PERIOD; NO_TAX_SETTINGS (none in force on the first day);
 * BASIS_CHANGED_IN_PERIOD (a setting with another basis takes effect inside the period);
 * BASIS_CHANGED (T-0499, DL-1809: settings written before one basis per company change the basis on
 * or before the period's end, and the period has no recorded BAS; it must be prepared outside
 * LedgerForce or the basis saved from the first settings date. A recorded BAS always opens, review 3
 * R1, DL-1823);
 * BASIS_MISMATCH (the caller names the other basis — a what-if is `basLabels`, not BAS
 * preparation). A change of frequency only is accepted. Tenant safety: settings and ledger rows
 * are read under RLS, so another tenant's company has no settings in force.
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { basLabels, type BasLabel, type GstBasis } from './bas.ts';
import {
  BasPreparationError,
  presentBas,
  type PresentationMove,
  type PresentedBasLabel,
} from './bas-presentation.ts';
import { basisChangedMessage, type BasFrequency } from './tax-settings.ts';

export interface PrepareBas {
  readonly companyId: string;
  /** Inclusive YYYY-MM-DD. */
  readonly from: string;
  readonly to: string;
  /** Optional: when given it must equal the basis in force. */
  readonly basis?: GstBasis;
}

export interface PreparedBas {
  readonly companyId: string;
  readonly from: string;
  readonly to: string;
  readonly basis: GstBasis;
  readonly basFrequency: BasFrequency;
  /** The code-driven query's labels (may be negative). */
  readonly raw: Record<BasLabel, string>;
  /** The labels to report: never negative. */
  readonly labels: Record<PresentedBasLabel, string>;
  readonly moves: readonly PresentationMove[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Validate a BAS period and the company id; INVALID_PERIOD otherwise. */
export function checkBasPeriod(q: { companyId: string; from: string; to: string }): void {
  if (!UUID.test(q.companyId)) {
    throw new BasPreparationError('INVALID_PERIOD', 'companyId must be a UUID');
  }
  const valid = (d: string) =>
    DATE.test(d) &&
    !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
    new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
  if (!valid(q.from) || !valid(q.to) || q.from > q.to) {
    throw new BasPreparationError('INVALID_PERIOD', `invalid period ${q.from}..${q.to}`);
  }
}

/** Whether a BAS of exactly this period is recorded (T-0499 review 3 R1). */
async function isRecorded(trx: Transaction<Database>, q: PrepareBas): Promise<boolean> {
  const r = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM app.bas_lodgement
     WHERE company_id = ${q.companyId}::uuid
       AND period_from = ${q.from}::date AND period_to = ${q.to}::date`.execute(trx);
  return (r.rows[0]?.n ?? 0) > 0;
}

/** The basis and frequency in force for the whole period, or a refusal. */
export async function basisForPeriod(
  trx: Transaction<Database>,
  q: PrepareBas,
): Promise<{ basis: GstBasis; basFrequency: BasFrequency }> {
  checkBasPeriod(q);
  const rows = (
    await sql<{ effective_from: string; gst_basis: GstBasis; bas_frequency: BasFrequency }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis, bas_frequency
        FROM app.tax_settings
       WHERE company_id = ${q.companyId}::uuid AND effective_from <= ${q.to}::date
       ORDER BY effective_from`.execute(trx)
  ).rows;
  const inForce = rows.filter((r) => r.effective_from <= q.from).at(-1);
  if (!inForce) {
    throw new BasPreparationError(
      'NO_TAX_SETTINGS',
      `no GST basis is in force for company ${q.companyId} on ${q.from}`,
    );
  }
  const change = rows.find((r) => r.effective_from > q.from && r.gst_basis !== inForce.gst_basis);
  if (change) {
    throw new BasPreparationError(
      'BASIS_CHANGED_IN_PERIOD',
      `the GST basis changes from ${inForce.gst_basis} to ${change.gst_basis} on ${change.effective_from}, inside ${q.from}..${q.to}; prepare each basis's period separately`,
    );
  }
  const earlier = rows.find(
    (r, i) => i > 0 && r.effective_from <= q.to && r.gst_basis !== rows[i - 1]?.gst_basis,
  );
  // T-0499 review 3 R1 (DL-1823): a recorded BAS always opens, whatever the settings are; the
  // preparation of its period goes on, on the basis in force for it, and the caller warns.
  if (earlier && !(await isRecorded(trx, q))) {
    throw new BasPreparationError(
      'BASIS_CHANGED',
      basisChangedMessage('prepared', earlier.effective_from, rows[0]?.effective_from ?? q.from),
    );
  }
  if (q.basis !== undefined && q.basis !== inForce.gst_basis) {
    throw new BasPreparationError(
      'BASIS_MISMATCH',
      `the GST basis in force for ${q.from}..${q.to} is ${inForce.gst_basis}, not ${String(q.basis)}`,
    );
  }
  return { basis: inForce.gst_basis, basFrequency: inForce.bas_frequency };
}

/** Prepare the BAS labels of a period on the basis in force, with no negative figure. */
export async function prepareBas(trx: Transaction<Database>, q: PrepareBas): Promise<PreparedBas> {
  const { basis, basFrequency } = await basisForPeriod(trx, q);
  const companyId = q.companyId.toLowerCase();
  const raw = await basLabels(trx, { companyId, basis, from: q.from, to: q.to });
  const { labels, moves } = presentBas(raw);
  return { companyId, from: q.from, to: q.to, basis, basFrequency, raw, labels, moves };
}
