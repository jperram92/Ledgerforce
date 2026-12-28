/**
 * The first company of a tenant, created in one transaction (T-0516, ADR-0150, DL-1820, DL-1821,
 * RQ-0270). Runs as lf_app under the tenant's RLS; every step goes through its module's public
 * function, and no ledger table is written:
 *   1. app.company (legal name, trading name, ABN checked against the ABR checksum, AUD);
 *   2. every fiscal year from the one holding the day before the first BAS period (the opening
 *      balance date) to the later of the one holding today and the one holding that period's last
 *      day, from the chosen start month (accounting review 1 M2, DL-1844);
 *   3. the AU services chart with its system roles (gl loadChartTemplate);
 *   4. the standard tax codes, then ONE tax-settings row from the first BAS period LedgerForce
 *      prepares, with the chosen GST basis and BAS frequency (DL-1809: the company's one basis);
 *   5. the template's party and product posting profiles;
 *   6. an entry number series for every source type the engine knows (ledger
 *      ensureEntryNumberSeries) and the document series the modules number with;
 *   7. wizard steps 1 to 3, through completeWizardStep so the validators decide.
 * One company per tenant: the tenant's company-limit lock is taken first and a second active
 * company is refused (COMPANY_LIMIT); the database trigger of migration platform_company_limit is
 * the backstop. The idempotency key and a SHA-256 of the answers are kept in app.company_creation:
 * the same key with the same answers replays, with other answers it is refused.
 */
import { nameTextProblem } from '@ledgerforce/shared/guards';
import { createHash } from 'node:crypto';
import { BILL_NUMBER_SERIES, PAYMENT_BATCH_NUMBER_SERIES } from '@ledgerforce/ap';
import {
  CREDIT_NOTE_NUMBER_SERIES,
  INVOICE_NUMBER_SERIES,
  RECEIPT_NUMBER_SERIES,
  REFUND_NUMBER_SERIES,
} from '@ledgerforce/ar';
import type { Database } from '@ledgerforce/db';
import { auServicesSmb, loadChartTemplate } from '@ledgerforce/gl';
import {
  defineNumberSeries,
  ensureEntryNumberSeries,
  fiscalYearPlan,
  generateFiscalYear,
} from '@ledgerforce/ledger';
import { seedPostingProfiles } from '@ledgerforce/products';
import { DomainError } from '@ledgerforce/shared';
import {
  basPeriodContaining,
  seedTaxCodes,
  setTaxSettings,
  type BasFrequency,
  type GstBasis,
} from '@ledgerforce/tax';
import { sql, type Transaction } from 'kysely';
import { completeWizardStep } from './wizard.ts';

type Trx = Transaction<Database>;

export type FirstCompanyErrorCode =
  | 'INVALID_COMPANY'
  | 'INVALID_ABN'
  | 'NOT_GST_REGISTERED'
  | 'INVALID_FIRST_BAS_PERIOD'
  | 'COMPANY_LIMIT'
  | 'COMPANY_LIMIT_ISOLATION'
  | 'IDEMPOTENCY_KEY_REUSED';

/** The first company was refused; nothing was written. */
export class FirstCompanyError extends DomainError {
  declare readonly code: FirstCompanyErrorCode;
}

const fail = (code: FirstCompanyErrorCode, message: string): never => {
  throw new FirstCompanyError(code, message);
};

/** The document series the modules number with, and the prefix each starts with. */
export const DOCUMENT_NUMBER_SERIES: readonly { code: string; prefix: string }[] = Object.freeze([
  { code: INVOICE_NUMBER_SERIES, prefix: 'INV-' },
  { code: CREDIT_NOTE_NUMBER_SERIES, prefix: 'CN-' },
  { code: RECEIPT_NUMBER_SERIES, prefix: 'RCT-' },
  { code: REFUND_NUMBER_SERIES, prefix: 'RF-' },
  { code: BILL_NUMBER_SERIES, prefix: 'BILL-' },
  { code: PAYMENT_BATCH_NUMBER_SERIES, prefix: 'PB-' },
]);

export interface CreateFirstCompany {
  legalName: string;
  /** The name customers see; the legal name when omitted. */
  tradingName?: string | undefined;
  abn: string;
  /** Month the financial year starts (1–12); 7 = July. */
  fiscalYearStartMonth: number;
  /** Must be true: LedgerForce needs a GST-registered business for now (T-0521). */
  gstRegistered: boolean;
  gstBasis: GstBasis;
  basFrequency: BasFrequency;
  /** First day (YYYY-MM-DD) of the first BAS period LedgerForce prepares; see firstBasPeriodChoices. */
  firstBasPeriodFrom: string;
  createdBy: string;
  idempotencyKey: string;
  /** Tests only: today's date in the report time zone; read from the database when omitted. */
  today?: string;
}

export interface FirstCompanyView {
  companyId: string;
  name: string;
  legalName: string;
  abn: string;
  baseCurrency: string;
  fiscalYear: { start: string; end: string };
  /** Every financial year created, oldest first (accounting review 1 M2). */
  fiscalYears: { start: string; end: string }[];
  gstBasis: GstBasis;
  basFrequency: BasFrequency;
  firstBasPeriod: { from: string; to: string };
  wizardStepsComplete: number[];
}

export interface BasPeriodChoice {
  from: string;
  to: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASES: readonly string[] = ['cash', 'accrual'];
const FREQUENCIES: readonly string[] = ['monthly', 'quarterly', 'annual'];

const dayBefore = (d: string): string => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
};

const dayAfter = (d: string): string => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};

/** The fiscal year (start, end, start year) containing `today` for a start month. */
export function fiscalYearContaining(today: string, startMonth: number) {
  const y = Number.parseInt(today.slice(0, 4), 10);
  const m = Number.parseInt(today.slice(5, 7), 10);
  const startYear = m >= startMonth ? y : y - 1;
  const plan = fiscalYearPlan({ startMonth }, startYear);
  return { start: plan.start, end: plan.end, startYear };
}

/**
 * The BAS periods the owner may name as the first one LedgerForce prepares: the period in progress
 * and the next one, in that order. Neither is a default: the owner chooses the first period that
 * will be complete in LedgerForce, every sale and purchase from its first day entered here
 * (accounting review 1 M1, DL-1844; supersedes the earlier-periods rule of RQ-0270 Finding 5).
 */
export function firstBasPeriodChoices(today: string, frequency: BasFrequency): BasPeriodChoice[] {
  const current = basPeriodContaining(frequency, today);
  const next = basPeriodContaining(frequency, dayAfter(current.to));
  return [
    { from: current.from, to: current.to },
    { from: next.from, to: next.to },
  ];
}

/**
 * The start years of the financial years a new company gets (accounting review 1 M2, DL-1844):
 * every year holding a day from the day before the first BAS period (the opening balance date) to
 * the later of the period's last day and the end of the year containing today, oldest first.
 */
export function fiscalYearsToCreate(
  today: string,
  startMonth: number,
  firstPeriod: BasPeriodChoice,
): number[] {
  const from = fiscalYearContaining(dayBefore(firstPeriod.from), startMonth).startYear;
  const current = fiscalYearContaining(today, startMonth);
  const to = Math.max(
    current.startYear,
    fiscalYearContaining(firstPeriod.to, startMonth).startYear,
  );
  const out: number[] = [];
  for (let y = Math.min(from, current.startYear); y <= to; y++) out.push(y);
  return out;
}

/** Today's date in the report time zone (the one BAS dates are read in). */
export async function reportToday(trx: Trx): Promise<string> {
  const r = await sql<{ today: string }>`
    SELECT to_char(now() AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD') AS today`.execute(
    trx,
  );
  const today = r.rows[0]?.today;
  if (!today) throw new Error('report time zone not readable');
  return today;
}

interface Normalised {
  legalName: string;
  name: string;
  abn: string;
  fiscalYearStartMonth: number;
  gstBasis: GstBasis;
  basFrequency: BasFrequency;
  firstBasPeriodFrom: string;
}

function normalise(c: CreateFirstCompany): Normalised {
  const legalName = typeof c.legalName === 'string' ? c.legalName.trim() : '';
  if (legalName.length < 1 || legalName.length > 200)
    fail('INVALID_COMPANY', 'the legal name must be 1 to 200 characters');
  const trading = typeof c.tradingName === 'string' ? c.tradingName.trim() : '';
  if (trading.length > 200)
    fail('INVALID_COMPANY', 'the trading name must be up to 200 characters');
  // Security review I-1: one check for every place a company name is entered.
  const legalProblem = nameTextProblem(legalName);
  if (legalProblem) fail('INVALID_COMPANY', `the legal name ${legalProblem}`);
  const tradingProblem = nameTextProblem(trading);
  if (tradingProblem) fail('INVALID_COMPANY', `the trading name ${tradingProblem}`);
  const abn = typeof c.abn === 'string' ? c.abn.replace(/\s+/g, '') : '';
  if (!/^\d{11}$/.test(abn)) fail('INVALID_ABN', 'the ABN must be 11 digits');
  if (
    !Number.isInteger(c.fiscalYearStartMonth) ||
    c.fiscalYearStartMonth < 1 ||
    c.fiscalYearStartMonth > 12
  )
    fail('INVALID_COMPANY', 'the financial year must start on the 1st of a month (1 to 12)');
  if (c.gstRegistered !== true)
    fail(
      'NOT_GST_REGISTERED',
      'LedgerForce currently needs a business registered for GST. A business that is not registered cannot be set up yet.',
    );
  if (!BASES.includes(c.gstBasis))
    fail('INVALID_COMPANY', 'choose how you report GST: accrual or cash');
  if (!FREQUENCIES.includes(c.basFrequency))
    fail('INVALID_COMPANY', 'choose how often you lodge a BAS: monthly, quarterly or annually');
  if (typeof c.firstBasPeriodFrom !== 'string' || !DATE.test(c.firstBasPeriodFrom))
    fail('INVALID_FIRST_BAS_PERIOD', 'the first BAS period must be given by its first day');
  if (!UUID.test(c.createdBy)) fail('INVALID_COMPANY', 'createdBy must be a user id');
  if (
    typeof c.idempotencyKey !== 'string' ||
    c.idempotencyKey.length < 1 ||
    c.idempotencyKey.length > 200
  )
    fail('INVALID_COMPANY', 'an idempotency key of 1 to 200 characters is required');
  return {
    legalName,
    name: trading || legalName,
    abn,
    fiscalYearStartMonth: c.fiscalYearStartMonth,
    gstBasis: c.gstBasis,
    basFrequency: c.basFrequency,
    firstBasPeriodFrom: c.firstBasPeriodFrom,
  };
}

/** SHA-256 of the answers that decide what is created (replay check). */
const hashOf = (n: Normalised): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        n.legalName,
        n.name,
        n.abn,
        n.fiscalYearStartMonth,
        n.gstBasis,
        n.basFrequency,
        n.firstBasPeriodFrom,
      ]),
    )
    .digest('hex');

/** What the company was created with, as stored. */
export async function firstCompanyView(trx: Trx, companyId: string): Promise<FirstCompanyView> {
  const c = await trx
    .selectFrom('app.company')
    .select(['id', 'name', 'legal_name', 'abn', 'base_currency'])
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();
  const fy = await sql<{ start: string; end: string }>`
    SELECT to_char(start_date, 'YYYY-MM-DD') AS start, to_char(end_date, 'YYYY-MM-DD') AS end
      FROM app.fiscal_year WHERE company_id = ${companyId} ORDER BY start_date`.execute(trx);
  const tax = await sql<{ from: string; gst_basis: GstBasis; bas_frequency: BasFrequency }>`
    SELECT to_char(effective_from, 'YYYY-MM-DD') AS from, gst_basis, bas_frequency
      FROM app.tax_settings WHERE company_id = ${companyId}
     ORDER BY effective_from LIMIT 1`.execute(trx);
  const steps = await trx
    .selectFrom('app.setup_wizard_step')
    .select('step')
    .where('company_id', '=', companyId)
    .orderBy('step')
    .execute();
  const first = tax.rows[0];
  // The year that holds the first BAS period's first day; the others are listed in fiscalYears.
  const year =
    fy.rows.find((y) => first && y.start <= first.from && first.from <= y.end) ?? fy.rows[0];
  if (!year || !first) throw new Error(`company ${companyId} has no fiscal year or tax settings`);
  return {
    companyId: c.id,
    name: c.name,
    legalName: c.legal_name ?? c.name,
    abn: c.abn ?? '',
    baseCurrency: c.base_currency,
    fiscalYear: { start: year.start, end: year.end },
    fiscalYears: fy.rows.map((y) => ({ start: y.start, end: y.end })),
    gstBasis: first.gst_basis,
    basFrequency: first.bas_frequency,
    firstBasPeriod: basPeriodContaining(first.bas_frequency, first.from),
    wizardStepsComplete: steps.map((s) => s.step),
  };
}

/** Create the tenant's first company with everything it needs to post (see the file header). */
export async function createFirstCompany(
  trx: Trx,
  input: CreateFirstCompany,
): Promise<{ replayed: boolean; company: FirstCompanyView }> {
  const n = normalise(input);
  const hash = hashOf(n);
  // The same lock the database trigger takes: two requests are ordered here, before any check.
  await sql`SELECT pg_advisory_xact_lock(app.company_limit_lock_key(
              nullif(current_setting('app.tenant_id', true), '')::uuid))`.execute(trx);
  // The count below sees a company another request committed while this one waited only under
  // READ COMMITTED; under REPEATABLE READ or SERIALIZABLE its snapshot predates the lock. Refuse
  // instead of passing a second company (fail closed, security review L-1; the trigger does too).
  const iso = await sql<{ level: string }>`
    SELECT current_setting('transaction_isolation') AS level`.execute(trx);
  if (iso.rows[0]?.level !== 'read committed')
    fail(
      'COMPANY_LIMIT_ISOLATION',
      'a company can be created only in a READ COMMITTED transaction (check the database setting default_transaction_isolation)',
    );

  const prior = await trx
    .selectFrom('app.company_creation')
    .select(['company_id', 'request_hash'])
    .where('idempotency_key', '=', input.idempotencyKey)
    .executeTakeFirst();
  if (prior) {
    if (prior.request_hash !== hash)
      fail(
        'IDEMPOTENCY_KEY_REUSED',
        'this idempotency key was used to create a company with other answers',
      );
    return { replayed: true, company: await firstCompanyView(trx, prior.company_id) };
  }

  const active = await trx
    .selectFrom('app.company')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('status', '=', 'active')
    .executeTakeFirstOrThrow();
  const limit = await trx
    .selectFrom('app.tenant_company_limit')
    .select('max_companies')
    .executeTakeFirst();
  if (active.n >= (limit?.max_companies ?? 1))
    fail(
      'COMPANY_LIMIT',
      'This LedgerForce already has its company. More than one company comes in a later release.',
    );

  const valid = await sql<{ ok: boolean }>`SELECT app.abn_is_valid(${n.abn}) AS ok`.execute(trx);
  if (!valid.rows[0]?.ok)
    fail('INVALID_ABN', 'the ABN does not pass the ABR checksum: check the 11 digits');

  const today = input.today ?? (await reportToday(trx));
  if (!DATE.test(today)) fail('INVALID_COMPANY', 'today must be YYYY-MM-DD');
  const choices = firstBasPeriodChoices(today, n.basFrequency);
  const firstPeriod = choices.find((p) => p.from === n.firstBasPeriodFrom);
  if (!firstPeriod)
    fail(
      'INVALID_FIRST_BAS_PERIOD',
      `the first BAS period must be one of: ${choices.map((p) => `${p.from} to ${p.to}`).join('; ')}`,
    );

  const company = await trx
    .insertInto('app.company')
    .values({ name: n.name, legal_name: n.legalName, abn: n.abn, base_currency: 'AUD' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const companyId = company.id;

  // Every year the first BAS period touches, from its opening balance date (M2, DL-1844).
  for (const startYear of fiscalYearsToCreate(today, n.fiscalYearStartMonth, firstPeriod))
    await generateFiscalYear(trx, {
      companyId,
      convention: { startMonth: n.fiscalYearStartMonth },
      startYear,
      createdBy: input.createdBy,
    });
  const chart = await loadChartTemplate(trx, companyId, auServicesSmb);
  await seedTaxCodes(trx, companyId);
  await setTaxSettings(trx, {
    companyId,
    effectiveFrom: n.firstBasPeriodFrom,
    gstBasis: n.gstBasis,
    basFrequency: n.basFrequency,
    setBy: input.createdBy,
  });
  await seedPostingProfiles(trx, companyId, auServicesSmb, chart.accounts);
  await ensureEntryNumberSeries(trx, companyId);
  for (const s of DOCUMENT_NUMBER_SERIES)
    await defineNumberSeries(trx, { companyId, code: s.code, prefix: s.prefix, padWidth: 6 });
  for (const step of [1, 2, 3])
    await completeWizardStep(trx, { companyId, step, asOf: today, completedBy: input.createdBy });

  await trx
    .insertInto('app.company_creation')
    .values({
      company_id: companyId,
      idempotency_key: input.idempotencyKey,
      request_hash: hash,
      created_by: input.createdBy,
    })
    .execute();
  return { replayed: false, company: await firstCompanyView(trx, companyId) };
}
