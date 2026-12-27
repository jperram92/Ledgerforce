/**
 * GST accounting basis and BAS reporting frequency per company (T-0158, design §3.6, §4.1 step 3,
 * RQ-0153, ADR-0071). Effective-dated from the 1st of a month; the setting in force on a date is
 * the row with the latest effective_from on or before it. Saving the same date again corrects
 * that row; a new date adds a row, so earlier periods keep theirs.
 *
 * ATO guidance the UI shows, not enforced here (LedgerForce holds no turnover, registration or ATO
 * direction, RQ-0153): the cash basis is for small business entities (aggregated turnover under
 * $10 million) or with ATO permission; monthly reporting is required at GST turnover of $20 million
 * or more; annual reporting is for voluntary registrants under $75,000 ($150,000 not-for-profit).
 */
import { closeBasRecordingFence, type Database } from '@ledgerforce/db';
import { DomainError } from '@ledgerforce/shared';
import { sql, type Transaction } from 'kysely';
import type { GstBasis } from './bas.ts';

type Trx = Transaction<Database>;

export const GST_BASES: readonly GstBasis[] = ['cash', 'accrual'];
export const BAS_FREQUENCIES = ['monthly', 'quarterly', 'annual'] as const;
export type BasFrequency = (typeof BAS_FREQUENCIES)[number];

/**
 * BAS presentation of sales adjustments (GP-029, ADR-0124): `net` (default) nets them into G1/1A;
 * `ato_adjustment` codes later-period adjustments GST-ADJ (1B/1A, GP-058; credit-note-bas.ts).
 */
export const CREDIT_NOTE_BAS = ['net', 'ato_adjustment'] as const;
export type CreditNoteBas = (typeof CREDIT_NOTE_BAS)[number];

export type TaxSettingsErrorCode =
  | 'INVALID_TAX_SETTINGS'
  | 'UNKNOWN_COMPANY'
  | 'ADJUSTMENT_CODE_NOT_IN_FORCE'
  // T-0298 (DL-1226, RQ-0223): the interface rules of credit_note_bas (creditNoteBasRefusal).
  | 'CREDIT_NOTE_BAS_NEEDS_ACCRUALS'
  | 'CREDIT_NOTE_BAS_NOT_PERIOD_START'
  // T-0499 (DL-1809, superseding DL-1786): a save that would leave two GST bases, or a correction
  // or undo over a recorded BAS, a contract or a GST-ADJ line made on the basis being replaced.
  | 'BASIS_CHANGE_REFUSED';

/** A tax-settings request refused; nothing was written. */
export class TaxSettingsError extends DomainError {
  declare readonly code: TaxSettingsErrorCode;
}

export interface SetTaxSettings {
  readonly companyId: string;
  /** YYYY-MM-DD, the 1st of a month. */
  readonly effectiveFrom: string;
  readonly gstBasis: GstBasis;
  readonly basFrequency: BasFrequency;
  /** Omitted: the value in force on effectiveFrom is kept (`net` when none, ADR-0124 R1). */
  readonly creditNoteBas?: CreditNoteBas;
  readonly setBy?: string | null;
}

export interface TaxSettings {
  readonly companyId: string;
  readonly effectiveFrom: string;
  readonly gstBasis: GstBasis;
  readonly basFrequency: BasFrequency;
  readonly creditNoteBas: CreditNoteBas;
  readonly setBy: string | null;
  readonly setAt: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH_START = /^\d{4}-(0[1-9]|1[0-2])-01$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const invalid = (message: string) => new TaxSettingsError('INVALID_TAX_SETTINGS', message);

const columns = [
  'company_id',
  sql<string>`to_char(effective_from, 'YYYY-MM-DD')`.as('effective_from'),
  'gst_basis',
  'bas_frequency',
  'credit_note_bas',
  'set_by',
  'set_at',
] as const;

const toView = (r: {
  company_id: string;
  effective_from: string;
  gst_basis: GstBasis;
  bas_frequency: BasFrequency;
  credit_note_bas: CreditNoteBas;
  set_by: string | null;
  set_at: Date;
}): TaxSettings => ({
  companyId: r.company_id,
  effectiveFrom: r.effective_from,
  gstBasis: r.gst_basis,
  basFrequency: r.bas_frequency,
  creditNoteBas: r.credit_note_bas,
  setBy: r.set_by,
  setAt: r.set_at,
});

/** The shape checks of a tax-settings request (INVALID_TAX_SETTINGS); reads nothing. */
export function assertTaxSettingsShape(s: SetTaxSettings): void {
  if (!UUID.test(s.companyId)) throw invalid('companyId must be a UUID');
  if (!MONTH_START.test(s.effectiveFrom))
    throw invalid('effectiveFrom must be the 1st of a month (YYYY-MM-01)');
  if (!GST_BASES.includes(s.gstBasis)) throw invalid('gstBasis must be cash or accrual');
  if (!(BAS_FREQUENCIES as readonly string[]).includes(s.basFrequency))
    throw invalid('basFrequency must be monthly, quarterly or annual');
  if (s.creditNoteBas !== undefined && !CREDIT_NOTE_BAS.includes(s.creditNoteBas))
    throw invalid('creditNoteBas must be net or ato_adjustment');
}

/**
 * Serialise tax-settings saves of one company until the transaction ends (T-0357, DL-1400,
 * security review F3 of T-0298). The credit_note_bas rules read the rows around a save; under READ
 * COMMITTED two concurrent saves on different dates could each miss the other's row and together
 * store a mid-period change. A transaction-scoped advisory lock (the repo's per-company pattern,
 * e.g. `lf.fiscal_calendar:`, `remittance:`) needs no grant (EXECUTE is PUBLIC) and, unlike
 * `SELECT … FOR UPDATE` on app.company, does not block foreign-key checks of other writes to the
 * company. Re-entrant within one transaction.
 */
export async function lockTaxSettings(trx: Trx, companyId: string): Promise<void> {
  if (!UUID.test(companyId)) throw invalid('companyId must be a UUID');
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lf.tax_settings:${companyId.toLowerCase()}`}, 0))`.execute(
    trx,
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 2026-10-01 → "1 Oct 2026". */
export const longDate = (d: string): string =>
  `${String(Number.parseInt(d.slice(8, 10), 10))} ${MONTHS[Number.parseInt(d.slice(5, 7), 10) - 1] ?? ''} ${d.slice(0, 4)}`;

/** Why a company has one GST basis in LedgerForce, in plain words (T-0499, DL-1809). */
export const BASIS_CHANGE_REASON =
  'LedgerForce cannot yet move documents between the cash and accruals methods, so a BAS after a ' +
  'change of basis would be wrong.';

/**
 * What a company on the wrong basis can do once it cannot be corrected (T-0499 M2, DL-1809). Each
 * step is possible today: not recording a BAS; the agent works from the documents and the general
 * ledger detail report. Setting the company up again is not offered: LedgerForce has no way yet to
 * create a second company.
 */
export const WRONG_BASIS_ADVICE =
  'If the basis is wrong, do not record further BASs in LedgerForce: its BAS figures would be on ' +
  'the wrong basis. Prepare them with a registered tax or BAS agent, who can work from the ' +
  "company's documents and the general ledger detail report.";

/** The refusal of a save that would leave two bases (T-0499 B1). */
export const oneBasisMessage = (firstFrom: string): string =>
  'A company has one GST basis in LedgerForce: this save would give it both the cash and the ' +
  `accruals basis. ${BASIS_CHANGE_REASON} To correct a basis chosen wrongly at set-up, save the ` +
  `other basis from the first settings date, ${longDate(firstFrom)}.`;

/** The refusal of a correction or an undo (T-0499 M1, M2, m1). */
export const basisLockedMessage = (undo: boolean): string =>
  (undo
    ? 'The change of GST basis cannot be undone towards this basis: '
    : 'The GST basis cannot be corrected: ') +
  'the company has a recorded BAS, a single-supply contract or a line coded GST-ADJ (a ' +
  'bad-debt write-off or an ATO adjustment of a credit note) made on the basis it would replace. ' +
  `${BASIS_CHANGE_REASON} ${WRONG_BASIS_ADVICE}`;

/** The refusal to prepare or record a BAS after a change in older settings (T-0499 SS-PLAT-564). */
export const basisChangedMessage = (what: 'prepared' | 'recorded', changedOn: string): string =>
  `This BAS cannot be ${what}: the company's settings change its GST basis on ` +
  `${longDate(changedOn)}, written before LedgerForce allowed one basis only. ${BASIS_CHANGE_REASON} ` +
  'Undo the change in the tax settings if every recorded BAS was made on the remaining basis. ' +
  WRONG_BASIS_ADVICE;

interface Span {
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * Whether anything made on the replaced basis lies on the days whose basis a save changes: a
 * recorded BAS overlapping them, a GST-ADJ line dated in them, or a contract on another basis.
 */
async function lockedByHistory(
  trx: Trx,
  companyId: string,
  basis: GstBasis,
  spans: readonly Span[],
): Promise<boolean> {
  const contract = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM app.single_supply_contract
     WHERE company_id = ${companyId}::uuid AND gst_basis <> ${basis}`.execute(trx);
  if ((contract.rows[0]?.n ?? 0) > 0) return true;
  for (const { from, to } of spans) {
    const r = await sql<{ n: number }>`
      SELECT ((SELECT count(*) FROM app.bas_lodgement b
               WHERE b.company_id = ${companyId}::uuid
                 AND (${from}::date IS NULL OR b.period_to >= ${from}::date)
                 AND (${to}::date IS NULL OR b.period_from < ${to}::date))
           + (SELECT count(*) FROM app.journal_line l
                JOIN app.journal_entry e ON e.id = l.entry_id
                JOIN app.tax_code t ON t.id = l.tax_code_id
               WHERE e.company_id = ${companyId}::uuid AND e.status <> 'draft'
                 AND t.kind = 'adjustment'
                 AND (${from}::date IS NULL OR e.entry_date >= ${from}::date)
                 AND (${to}::date IS NULL OR e.entry_date < ${to}::date)))::int AS n`.execute(trx);
    if ((r.rows[0]?.n ?? 0) > 0) return true;
  }
  return false;
}

/**
 * Save the company's GST basis and BAS frequency from a month start.
 *
 * T-0499 (DL-1809, superseding DL-1786): a company has one GST basis over its whole settings
 * history. A save that would leave two bases among its rows is refused (BASIS_CHANGE_REFUSED),
 * with or without documents. Another basis saved from the first settings date corrects every row
 * (a basis chosen wrongly at set-up); in older settings that hold two bases, a save whose result
 * has one basis undoes the change. Either is refused when a recorded BAS, a GST-ADJ line or a
 * single-supply contract was made on the basis it replaces. That check runs under the BAS recording
 * fence in EXCLUSIVE mode, so it waits for postings in flight; the database repeats the rule at
 * commit (migration tax_basis_change_guard).
 */
export async function setTaxSettings(trx: Trx, s: SetTaxSettings): Promise<TaxSettings> {
  assertTaxSettingsShape(s);
  const company = await trx
    .selectFrom('app.company')
    .select('id')
    .where('id', '=', s.companyId)
    .executeTakeFirst();
  if (!company) throw new TaxSettingsError('UNKNOWN_COMPANY', 'company not found');
  await lockTaxSettings(trx, s.companyId);
  const existing = (
    await sql<{ effective_from: string; gst_basis: GstBasis }>`
      SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis
        FROM app.tax_settings WHERE company_id = ${s.companyId}::uuid
       ORDER BY effective_from`.execute(trx)
  ).rows;
  const first = existing[0];
  const correction = first?.effective_from === s.effectiveFrom && first.gst_basis !== s.gstBasis;
  const after = correction
    ? existing.map(() => s.gstBasis)
    : [
        ...existing.filter((r) => r.effective_from !== s.effectiveFrom),
        { effective_from: s.effectiveFrom, gst_basis: s.gstBasis },
      ].map((r) => r.gst_basis);
  if (new Set(after).size > 1) {
    const from = [s.effectiveFrom, ...existing.map((r) => r.effective_from)].sort()[0] ?? '';
    throw new TaxSettingsError('BASIS_CHANGE_REFUSED', oneBasisMessage(from));
  }
  // The days whose basis this save changes: each existing row on another basis, from its date
  // (from the beginning for the first row) to the next row.
  const spans: Span[] = existing.flatMap((r, i) =>
    r.gst_basis === s.gstBasis
      ? []
      : [{ from: i === 0 ? null : r.effective_from, to: existing[i + 1]?.effective_from ?? null }],
  );
  if (spans.length > 0) {
    await closeBasRecordingFence(trx, s.companyId);
    if (await lockedByHistory(trx, s.companyId, s.gstBasis, spans)) {
      const undo = new Set(existing.map((r) => r.gst_basis)).size > 1;
      throw new TaxSettingsError('BASIS_CHANGE_REFUSED', basisLockedMessage(undo));
    }
  }
  const creditNoteBas =
    s.creditNoteBas ??
    (await taxSettingsOf(trx, s.companyId, s.effectiveFrom))?.creditNoteBas ??
    'net';
  const values = {
    gst_basis: s.gstBasis,
    bas_frequency: s.basFrequency,
    credit_note_bas: creditNoteBas,
    set_by: s.setBy ?? null,
  };
  const row = await trx
    .insertInto('app.tax_settings')
    .values({ company_id: s.companyId, effective_from: s.effectiveFrom, ...values })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'company_id', 'effective_from'])
        .doUpdateSet({ ...values, set_at: sql<Date>`clock_timestamp()` }),
    )
    .returning(columns)
    .executeTakeFirstOrThrow();
  if (correction || spans.length > 0) {
    await trx
      .updateTable('app.tax_settings')
      .set({ gst_basis: s.gstBasis, set_by: s.setBy ?? null, set_at: sql<Date>`clock_timestamp()` })
      .where('company_id', '=', s.companyId)
      .where('gst_basis', '<>', s.gstBasis)
      .execute();
  }
  return toView(row);
}

/** The setting in force on `asOf` (YYYY-MM-DD), or null when none is. */
export async function taxSettingsOf(
  trx: Trx,
  companyId: string,
  asOf: string,
): Promise<TaxSettings | null> {
  if (!UUID.test(companyId)) throw invalid('companyId must be a UUID');
  if (!DATE.test(asOf)) throw invalid('asOf must be a date (YYYY-MM-DD)');
  const row = await trx
    .selectFrom('app.tax_settings')
    .select(columns)
    .where('company_id', '=', companyId)
    .where('effective_from', '<=', sql<Date>`${asOf}::date`)
    .orderBy('effective_from', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? toView(row) : null;
}
