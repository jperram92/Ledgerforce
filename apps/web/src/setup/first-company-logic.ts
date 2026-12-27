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
  { value: 'accrual', name: 'Accrual', gloss: 'GST is due for the period you issue an invoice.' },
  { value: 'cash', name: 'Cash', gloss: 'GST is due for the period you are paid.' },
];

/** DL-1809: one basis per company; correctable until the first record that depends on it. */
export const BASIS_NOTE =
  'Use the basis registered with the ATO. You can correct it in Tax settings until you record your first BAS, single-supply contract or GST adjustment in LedgerForce, and not after that.';

export const FREQUENCY_CHOICES: { value: BasFrequency; name: string }[] = [
  { value: 'monthly', name: 'Monthly' },
  { value: 'quarterly', name: 'Quarterly' },
  { value: 'annual', name: 'Annually' },
];

export const FIRST_PERIOD_NOTE =
  'LedgerForce prepares your BAS from this period on. Earlier periods are the ones you lodged elsewhere; LedgerForce does not list them.';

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

const CURRENT: Record<BasFrequency, string> = {
  monthly: 'this month',
  quarterly: 'this quarter',
  annual: 'this year',
};

/** "October to December 2026 (this quarter)", "December 2026", "July 2026 to June 2027". */
export function periodLabel(p: Period, frequency: BasFrequency, current: boolean): string {
  const a = parts(p.from);
  const b = parts(p.to);
  const words =
    frequency === 'monthly'
      ? `${a.m} ${a.y}`
      : a.y === b.y
        ? `${a.m} to ${b.m} ${b.y}`
        : `${a.m} ${a.y} to ${b.m} ${b.y}`;
  return current ? `${words} (${CURRENT[frequency]})` : words;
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
