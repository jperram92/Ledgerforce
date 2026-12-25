/**
 * Release check for T-0510 (accounting review 1 M1, DL-1789): BAS periods that LedgerForce
 * prepared, or may have prepared, with a reversed cash allocation counted as more cash moved
 * (`basLabels` took abs() of the base releases until the fix). Read-only. Run once per tenant with
 * the tenant set (RLS); it throws when no tenant is set, so an empty answer always means "this
 * tenant checked, nothing found" and never "nothing visible".
 *
 * For each reversal of an allocation whose other side is a cash settlement, on a day the company
 * was on the cash basis, the document's labels in the BAS period containing the reversal are
 * compared:
 * - `right`: today's preparation (the fixed query);
 * - `lodged`: what the recorded or possibly lodged BAS holds:
 *   - `recorded_with_error`: the reversal was recorded before the lodgement, and the lodgement
 *     before the fix: the reversal counted the wrong way, so twice its share is wrong;
 *   - `reversal_recorded_after_lodgement`: the reversal is dated in a recorded period but was
 *     recorded later, so the lodged figures lack it: once its share (a change to a lodged period,
 *     T-0465);
 *   - `not_recorded_check_if_lodged`: no lodgement of the period is recorded in LedgerForce; it may
 *     have been lodged with the ATO from figures prepared before the fix: check (twice the share).
 *   A BAS recorded after the fix, or a reversal recorded after the fix without a lodgement, is
 *   right and not listed.
 * `payableError` is the lodged net GST minus the right one ((1A − 1B) lodged − right): positive
 * means GST was overpaid, negative underpaid. Corrections are made with the ATO (a later BAS within
 * the ATO's error-correction limits, otherwise a revision): ask a registered tax or BAS agent.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql, type Kysely, type Transaction } from 'kysely';
import { basLabels, CASH_SETTLEMENT_SOURCE_TYPES } from './bas.ts';
import { basPeriodOf } from './credit-note-bas.ts';
import type { BasFrequency } from './tax-settings.ts';

type Trx = Transaction<Database>;

/** The cash document types the check looks for: those of the BAS query (asserted by its test). */
export const RELEASE_CHECK_T0510_CASH_SOURCES: readonly string[] = CASH_SETTLEMENT_SOURCE_TYPES;

export type ReleaseCheckStatus =
  'recorded_with_error' | 'reversal_recorded_after_lodgement' | 'not_recorded_check_if_lodged';

export interface ReleaseCheckPeriod {
  readonly companyId: string;
  readonly from: string;
  readonly to: string;
  readonly lodgementId: string | null;
  readonly lodgedOn: string | null;
  readonly status: ReleaseCheckStatus | 'mixed';
  readonly gst1A: { readonly lodged: string; readonly right: string };
  readonly gst1B: { readonly lodged: string; readonly right: string };
  readonly payableError: string;
  readonly direction: 'overpaid' | 'underpaid';
  readonly documents: readonly {
    readonly entryId: string;
    readonly entryNo: string | null;
    readonly sourceType: string;
    readonly status: ReleaseCheckStatus;
    readonly reversalAllocationIds: readonly string[];
  }[];
}

export interface ReleaseCheckResult {
  readonly tenantId: string;
  /** Companies of the tenant with any cash-basis setting: those the check looked at. */
  readonly cashCompaniesChecked: number;
  readonly reversalsChecked: number;
  readonly periods: readonly ReleaseCheckPeriod[];
}

interface Reversal {
  id: string;
  company_id: string;
  reversed_on: string;
  recorded_before_fix: boolean;
  doc_entry_id: string;
  doc_entry_no: string | null;
  doc_source_type: string;
  doc_entry_date: string;
  doc_original: string;
  base_reversed: string;
  bas_frequency: BasFrequency;
  lodgement_id: string | null;
  lodged_on: string | null;
  lodgement_before_fix: boolean | null;
  reversal_after_lodgement: boolean | null;
}

const cents = (d: Decimal) =>
  Money.of(d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP), 'AUD').toNumericString();

export async function reversedCashAllocationCheck(
  trx: Trx,
  q: { readonly fixedAt: string },
): Promise<ReleaseCheckResult> {
  const tenant = (
    await sql<{ t: string | null }>`
      SELECT nullif(current_setting('app.tenant_id', true), '') AS t`.execute(trx)
  ).rows[0]?.t;
  if (!tenant) {
    throw new Error(
      'reversedCashAllocationCheck: no tenant is set (app.tenant_id); run it once per tenant',
    );
  }
  if (Number.isNaN(Date.parse(q.fixedAt))) {
    throw new RangeError(`fixedAt must be a timestamp: ${q.fixedAt}`);
  }
  const cashSources = [...RELEASE_CHECK_T0510_CASH_SOURCES];
  const companies = (
    await sql<{ n: string }>`
      SELECT count(DISTINCT company_id)::text AS n FROM app.tax_settings
       WHERE tenant_id = ${tenant}::uuid AND gst_basis = 'cash'`.execute(trx)
  ).rows[0]?.n;
  const reversals = (
    await sql<Reversal>`
      WITH r AS (
        SELECT a.id, a.company_id, a.allocation_date, a.created_at,
               CASE WHEN ef.source_type = ANY(${cashSources}::text[]) THEN st.id ELSE sf.id END AS doc_item,
               CASE WHEN ef.source_type = ANY(${cashSources}::text[])
                    THEN a.to_base_amount ELSE a.from_base_amount END AS doc_base
          FROM app.allocation a
          JOIN app.subledger_entry sf ON sf.id = a.from_entry_id
          JOIN app.journal_entry ef ON ef.id = sf.entry_id
          JOIN app.subledger_entry st ON st.id = a.to_entry_id
          JOIN app.journal_entry et ON et.id = st.entry_id
         WHERE a.tenant_id = ${tenant}::uuid AND a.reversal_of_id IS NOT NULL
           AND (ef.source_type = ANY(${cashSources}::text[])) <> (et.source_type = ANY(${cashSources}::text[])))
      SELECT r.id::text, r.company_id::text, to_char(r.allocation_date, 'YYYY-MM-DD') AS reversed_on,
             r.created_at < ${q.fixedAt}::timestamptz AS recorded_before_fix,
             d.entry_id::text AS doc_entry_id, e.entry_no AS doc_entry_no, e.source_type AS doc_source_type,
             to_char(e.entry_date, 'YYYY-MM-DD') AS doc_entry_date,
             abs(d.base_original_amount)::text AS doc_original, abs(r.doc_base)::text AS base_reversed,
             ts.bas_frequency, l.id::text AS lodgement_id, to_char(l.lodged_on, 'YYYY-MM-DD') AS lodged_on,
             l.created_at < ${q.fixedAt}::timestamptz AS lodgement_before_fix,
             r.created_at > l.created_at AS reversal_after_lodgement
        FROM r
        JOIN app.subledger_entry d ON d.id = r.doc_item
        JOIN app.journal_entry e ON e.id = d.entry_id
        JOIN LATERAL (SELECT s.gst_basis, s.bas_frequency FROM app.tax_settings s
                       WHERE s.company_id = r.company_id AND s.effective_from <= r.allocation_date
                       ORDER BY s.effective_from DESC LIMIT 1) ts ON ts.gst_basis = 'cash'
        LEFT JOIN app.bas_lodgement l
               ON l.company_id = r.company_id
              AND r.allocation_date BETWEEN l.period_from AND l.period_to
       ORDER BY r.company_id, r.allocation_date, r.id`.execute(trx)
  ).rows;

  interface Doc {
    companyId: string;
    from: string;
    to: string;
    lodgementId: string | null;
    lodgedOn: string | null;
    entryId: string;
    entryNo: string | null;
    sourceType: string;
    status: ReleaseCheckStatus;
    ids: string[];
    /** The reversals' right contribution (labels × share, negated). */
    rev1A: Decimal;
    rev1B: Decimal;
    /** How many times the share is wrong in the lodged figures (2 or 1). */
    times: number;
  }
  const docs = new Map<string, Doc>();
  for (const r of reversals) {
    let status: ReleaseCheckStatus;
    let times: number;
    if (r.lodgement_id === null) {
      if (!r.recorded_before_fix) continue;
      status = 'not_recorded_check_if_lodged';
      times = 2;
    } else if (r.reversal_after_lodgement === true) {
      status = 'reversal_recorded_after_lodgement';
      times = 1;
    } else if (r.lodgement_before_fix === true) {
      status = 'recorded_with_error';
      times = 2;
    } else continue;
    const period = basPeriodOf(r.reversed_on, r.bas_frequency);
    const whole = await basLabels(trx, {
      companyId: r.company_id,
      basis: 'accrual',
      from: r.doc_entry_date,
      to: r.doc_entry_date,
      entryIds: [r.doc_entry_id],
    });
    const share = new Decimal(r.base_reversed).div(r.doc_original);
    const key = `${r.company_id}|${period.from}|${r.doc_entry_id}|${status}`;
    const d = docs.get(key) ?? {
      companyId: r.company_id,
      from: period.from,
      to: period.to,
      lodgementId: r.lodgement_id,
      lodgedOn: r.lodged_on,
      entryId: r.doc_entry_id,
      entryNo: r.doc_entry_no,
      sourceType: r.doc_source_type,
      status,
      ids: [],
      rev1A: new Decimal(0),
      rev1B: new Decimal(0),
      times,
    };
    d.ids.push(r.id);
    d.rev1A = d.rev1A.minus(new Decimal(whole['1A']).times(share));
    d.rev1B = d.rev1B.minus(new Decimal(whole['1B']).times(share));
    docs.set(key, d);
  }

  const periods = new Map<
    string,
    {
      p: Omit<ReleaseCheckPeriod, 'gst1A' | 'gst1B' | 'payableError' | 'direction' | 'status'>;
      docs: Doc[];
    }
  >();
  for (const d of docs.values()) {
    const key = `${d.companyId}|${d.from}`;
    const e = periods.get(key) ?? {
      p: {
        companyId: d.companyId,
        from: d.from,
        to: d.to,
        lodgementId: d.lodgementId,
        lodgedOn: d.lodgedOn,
        documents: [],
      },
      docs: [],
    };
    e.docs.push(d);
    periods.set(key, e);
  }

  const out: ReleaseCheckPeriod[] = [];
  for (const { p, docs: ds } of periods.values()) {
    let lodged1A = new Decimal(0);
    let lodged1B = new Decimal(0);
    let right1A = new Decimal(0);
    let right1B = new Decimal(0);
    for (const d of ds) {
      const right = await basLabels(trx, {
        companyId: d.companyId,
        basis: 'cash',
        from: d.from,
        to: d.to,
        entryIds: [d.entryId],
      });
      const r1A = new Decimal(right['1A']);
      const r1B = new Decimal(right['1B']);
      right1A = right1A.plus(r1A);
      right1B = right1B.plus(r1B);
      lodged1A = lodged1A.plus(r1A.minus(d.rev1A.times(d.times)));
      lodged1B = lodged1B.plus(r1B.minus(d.rev1B.times(d.times)));
    }
    const payable = lodged1A.minus(lodged1B).minus(right1A.minus(right1B));
    if (payable.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).isZero()) continue;
    const statuses = new Set(ds.map((d) => d.status));
    const [only] = [...statuses];
    out.push({
      ...p,
      status: statuses.size === 1 && only ? only : 'mixed',
      gst1A: { lodged: cents(lodged1A), right: cents(right1A) },
      gst1B: { lodged: cents(lodged1B), right: cents(right1B) },
      payableError: cents(payable),
      direction: payable.isPositive() ? 'overpaid' : 'underpaid',
      documents: ds.map((d) => ({
        entryId: d.entryId,
        entryNo: d.entryNo,
        sourceType: d.sourceType,
        status: d.status,
        reversalAllocationIds: d.ids,
      })),
    });
  }
  return {
    tenantId: tenant,
    cashCompaniesChecked: Number.parseInt(companies ?? '0', 10),
    reversalsChecked: reversals.length,
    periods: out,
  };
}

/**
 * Run the check for every tenant named, each in its own tenant transaction (withTenant). Naming no
 * tenant is refused: the operator lists every tenant of the installation, so that no tenant is
 * silently left out. Used by `release-check-t0510-cli.ts`.
 */
export async function runReleaseCheckT0510(
  db: Kysely<Database>,
  tenantIds: readonly string[],
  fixedAt: string,
): Promise<ReleaseCheckResult[]> {
  if (tenantIds.length === 0) {
    throw new Error('runReleaseCheckT0510: name every tenant of the installation');
  }
  const out: ReleaseCheckResult[] = [];
  for (const t of tenantIds) {
    out.push(await withTenant(db, t, (trx) => reversedCashAllocationCheck(trx, { fixedAt })));
  }
  return out;
}
