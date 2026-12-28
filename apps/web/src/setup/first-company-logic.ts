/**
 * "Set up your company" (T-0516, SS-PLAT-576, ADR-0150 decision 8): the words and checks of the
 * first-company screen, kept apart from React so they are tested on their own. The API decides;
 * the screen asks in plain words and says what is missing before it sends.
 */
export type GstBasis = 'accrual' | 'cash';
export type BasFrequency = 'monthly' | 'quarterly' | 'annual';

export interface Period {
  from: string;
  to: string;
}

export interface SetupOptions {
  today: string;
  has_company: boolean;
  can_create: boolean;
  base_currency: string;
  chart_template: string;
  fiscal_year: { start: string; end: string };
  first_bas_periods: Period[];
}

export interface Answers {
  legalName: string;
  tradingName: string;
  abn: string;
  fiscalYearStartMonth: number;
  gstRegistered: boolean;
  gstBasis: GstBasis | null;
  basFrequency: BasFrequency;
  firstBasPeriodFrom: string;
}

export const blankAnswers = (): Answers => ({
  legalName: '',
  tradingName: '',
  abn: '',
  fiscalYearStartMonth: 7,
  gstRegistered: true,
  gstBasis: null,
  basFrequency: 'quarterly',
  firstBasPeriodFrom: '',
});

/** Only a list that came back empty means "no company yet"; anything else leaves pages as they are. */
export const isNoCompany = (data: unknown): boolean => Array.isArray(data) && data.length === 0;

export const BASIS_CHOICES: { value: GstBasis; name: string; gloss: string }[] = [
  // Accounting review 1 m1: sales and purchases, and "or first paid" on accruals (ATO, Identify
  // your accounting basis).
  {
    value: 'accrual',
    name: 'Accrual',
    gloss:
      'A sale counts when you invoice it or are first paid, whichever comes first. A purchase counts when you are billed or first pay.',
  },
  {
    value: 'cash',
    name: 'Cash',
    gloss: 'A sale counts when you are paid. A purchase counts when you pay.',
  },
];

/** DL-1809: one basis per company; correctable until the first record that depends on it. */
export const BASIS_NOTE =
  'Use the basis registered with the ATO. You can correct it in Tax settings until you record your first BAS, single-supply contract or GST adjustment in LedgerForce, and not after that.';

export const FREQUENCY_CHOICES: { value: BasFrequency; name: string }[] = [
  { value: 'monthly', name: 'Monthly' },
  { value: 'quarterly', name: 'Quarterly' },
  { value: 'annual', name: 'Annually' },
];

/** Accounting review 1 M1 (DL-1844): the question, as the screen's group label. */
export const FIRST_PERIOD_QUESTION =
  'Choose the first BAS period that will be complete in LedgerForce: every sale and purchase from its first day is entered here.';

const UNIT: Record<BasFrequency, string> = {
  monthly: 'month',
  quarterly: 'quarter',
  annual: 'year',
};

/** What to do otherwise (M1), and that earlier periods are lodged outside LedgerForce (m3). */
export function firstPeriodNote(frequency: BasFrequency): string {
  const u = UNIT[frequency];
  return `If sales or purchases of this ${u} are only in your old system, choose the next ${u} and lodge this one from the old system. LedgerForce does not prepare or list earlier periods: lodge any that are still due outside LedgerForce. When you lodge those from the old system, include any sale or purchase dated before the first period that you entered in LedgerForce.`;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export const monthName = (m: number): string => MONTHS[m - 1] ?? '';

const parts = (d: string) => ({
  y: d.slice(0, 4),
  m: monthName(Number.parseInt(d.slice(5, 7), 10)),
});

/** "October to December 2026 (this quarter)", "January 2027 (next month)": the period in progress
 * (`current`) or the next one. */
export function periodLabel(p: Period, frequency: BasFrequency, current: boolean): string {
  const a = parts(p.from);
  const b = parts(p.to);
  const words =
    frequency === 'monthly'
      ? `${a.m} ${a.y}`
      : a.y === b.y
        ? `${a.m} to ${b.m} ${b.y}`
        : `${a.m} ${a.y} to ${b.m} ${b.y}`;
  return `${words} (${current ? 'this' : 'next'} ${UNIT[frequency]})`;
}

/** What is missing, in the order the screen asks; [] when it can be sent. */
export function problemsOf(a: Answers): string[] {
  if (!a.gstRegistered) return ['LedgerForce currently needs a business registered for GST.'];
  const out: string[] = [];
  if (a.legalName.trim() === '') out.push('Enter the legal name.');
  if (!/^\d{11}$/.test(a.abn.replace(/\s+/g, ''))) out.push('Enter the 11-digit ABN.');
  if (a.gstBasis === null) out.push('Choose how you report GST.');
  if (a.firstBasPeriodFrom === '') out.push('Choose the first BAS period.');
  return out;
}

/** The POST /companies body. */
export function requestOf(a: Answers): Record<string, unknown> {
  const trading = a.tradingName.trim();
  return {
    legal_name: a.legalName.trim(),
    ...(trading === '' ? {} : { trading_name: trading }),
    abn: a.abn.replace(/\s+/g, ''),
    fiscal_year_start_month: a.fiscalYearStartMonth,
    gst_registered: a.gstRegistered,
    gst_basis: a.gstBasis,
    bas_frequency: a.basFrequency,
    first_bas_period_from: a.firstBasPeriodFrom,
  };
}
