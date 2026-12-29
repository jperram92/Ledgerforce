/**
 * Helpers of the report screens (T-0089): CSV export of what the API returned, the date defaults,
 * search params, and the plain words (P12) for account kinds, readers and refusals. No money
 * arithmetic: amounts are only rounded for display by `formatMoney` (decimal.js).
 */
import { formatMoney } from '@ledgerforce/ui';
import { ROLE_TEMPLATES } from '@ledgerforce/shared/rbac';
import { AdminApiError } from '../admin/client.ts';
import { messageFor } from '../admin/messages.ts';

// --- CSV (RFC 4180, CRLF; a byte-order mark so spreadsheets read UTF-8) ---------------------

const quote = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

/** A text cell. A leading = + - @ (a spreadsheet formula) is defused with an apostrophe. */
export function csvText(s: string): string {
  return quote(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
}

/** An amount cell: the API's decimal string at two decimals, with a leading minus. */
export function csvAmount(value: string): string {
  return formatMoney(value, { sign: 'minus' }).amount;
}

/** UTF-8 byte-order mark, so spreadsheets read the file as UTF-8. */
const BOM = String.fromCharCode(0xfeff);

/** Cells are already encoded with csvText / csvAmount (header names are plain words). */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return `${BOM}${rows.map((r) => r.join(',')).join('\r\n')}\r\n`;
}

/** Hands the browser a file to save. */
export function download(fileName: string, csv: string): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

// --- Dates ------------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');

/** Today in the browser's time zone, YYYY-MM-DD. */
export function localToday(now: Date = new Date()): string {
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export const monthStart = (day: string) => `${day.slice(0, 8)}01`;

/** A real calendar day written YYYY-MM-DD, else undefined (2026-02-30 is refused). */
export function dayOnly(v: unknown): string | undefined {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : undefined;
}

export interface RangeSearch {
  from?: string;
  to?: string;
}

/**
 * The dates a range report runs for. Neither given: this month to today. Only `to` given: from
 * the start of the books where the report allows it (`openStart`), else the start of that month.
 */
export function dateRange(
  s: RangeSearch,
  today: string,
  openStart: boolean,
): { from: string | null; to: string } {
  if (!s.from && !s.to) return { from: monthStart(today), to: today };
  const to = s.to ?? today;
  return { from: s.from ?? (openStart ? null : monthStart(to)), to };
}

/** The last day of the month that holds `day` (YYYY-MM-DD; calendar dates, no money). */
export function monthEnd(day: string): string {
  const d = new Date(`${monthStart(day)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.toISOString().slice(0, 10);
}

/**
 * The BAS period a preparation runs for (T-0420). Neither date: the last full month before today.
 * Only one: the month that holds it. Both: as given.
 */
export function basPeriod(
  s: RangeSearch,
  today: string,
  /** T-0481: the API's default (`GET /tax/bas/default-period`), used when no from or to is given. */
  dflt?: { readonly from: string; readonly to: string },
): { from: string; to: string } {
  if (s.from && s.to) return { from: s.from, to: s.to };
  if (s.from) return { from: s.from, to: monthEnd(s.from) };
  if (s.to) return { from: monthStart(s.to), to: s.to };
  if (dflt) return { from: dflt.from, to: dflt.to };
  const d = new Date(`${monthStart(today)}T00:00:00Z`);
  d.setUTCDate(0);
  const to = d.toISOString().slice(0, 10);
  return { from: monthStart(to), to };
}

export function rangeSearch(search: Record<string, unknown>): RangeSearch {
  const from = dayOnly(search['from']);
  const to = dayOnly(search['to']);
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GlDetailSearch extends RangeSearch {
  account_id?: string;
  party_id?: string;
}

export function glDetailSearch(search: Record<string, unknown>): GlDetailSearch {
  const out: GlDetailSearch = rangeSearch(search);
  for (const k of ['account_id', 'party_id'] as const) {
    const v = search[k];
    if (typeof v === 'string' && UUID.test(v)) out[k] = v;
  }
  return out;
}

/** A search parser keeping one day-valued parameter, e.g. `as_at`. */
export function dayParam<K extends string>(name: K) {
  return (search: Record<string, unknown>): Partial<Record<K, string>> => {
    const d = dayOnly(search[name]);
    const out: Partial<Record<K, string>> = {};
    if (d) out[name] = d;
    return out;
  };
}

const DAY_FORMAT = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

/** "1 Nov 2026" for a YYYY-MM-DD day. */
export const dayWords = (day: string) => DAY_FORMAT.format(new Date(`${day}T00:00:00Z`));

// --- Words -------------------------------------------------------------------------------------

const SUBTYPES: Readonly<Record<string, string>> = {
  bank: 'Bank accounts',
  current_asset: 'Other current assets',
  receivable: 'Money customers owe you',
  receivable_allowance: 'Allowance for bad debts',
  fixed_asset: 'Equipment and other fixed assets',
  payable: 'Money you owe suppliers',
  current_liability: 'Tax, wages and other amounts due',
  credit_card: 'Credit cards',
  equity: "Owner's capital and drawings",
  retained_earnings: 'Profit kept from earlier years',
  current_year_earnings: 'Profit this financial year',
  operating_revenue: 'Operating income',
  other_revenue: 'Other income',
  direct_cost: 'Direct costs',
  operating_expense: 'Operating expenses',
  employment_expense: 'Wages and super',
  other_expense: 'Other expenses',
};

/** An account kind (subtype) in plain words; unknown kinds read as their name. */
export function subtypeWord(subtype: string): string {
  const known = SUBTYPES[subtype];
  if (known) return known;
  const words = subtype.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "Owners, Finance Admins, Accountants and Auditors": the interactive roles with a permission. */
export function readersOf(permission: string): string {
  const names = Object.values(ROLE_TEMPLATES)
    .filter((t) => t.interactiveLogin && (t.permissions as readonly string[]).includes(permission))
    .map((t) => `${t.name}s`);
  return names.length < 2
    ? (names[0] ?? 'Nobody')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

const REFUSALS: Readonly<Record<string, string>> = {
  NO_FISCAL_YEAR:
    'There is no financial year that holds this date. Choose a date inside a year that has been set up.',
  UNBOUND_ROLE:
    'The balance sheet needs the retained earnings and current year earnings accounts in your chart. Ask your accountant to set them up.',
  UNKNOWN_COMPANY: 'Your company could not be found. Sign in again, or ask the Owner.',
  UNKNOWN_PERIOD: 'That period could not be found. Choose dates instead.',
  INVALID_RANGE: 'Check the dates: they must be real days, with From on or before To.',
  INVALID_FILTER: 'Check the account and other filters: choose them from the lists.',
  NO_TAX_SETTINGS:
    'LedgerForce has no GST settings for the start of this period. If it is before your first BAS period in LedgerForce, lodge it from your old system; otherwise set the GST basis and BAS frequency in Tax settings.',
  // T-0499 (DL-1809, DL-1837): no save makes two bases (only a direct write can); LedgerForce
  // prepares no BAS from the change on; the part before it can still be prepared.
  BASIS_CHANGED_IN_PERIOD:
    'The GST basis changes inside these dates. Prepare the part before the change on its own; from the change on, prepare the BAS with a registered tax or BAS agent.',
  INVALID_PERIOD: 'Check the dates: they must be real days, with From on or before To.',
  INVALID_LODGEMENT:
    'Check the lodgement day: it must be after the end of the period and not later than today.',
  ALREADY_LODGED: 'This BAS period is already recorded as lodged on another day.',
  PERIOD_OVERLAPS_LODGEMENT: 'These dates overlap a BAS period already recorded as lodged.',
  invalid_report_query: 'Check the dates: they must be real days, with From on or before To.',
};

/** T-0464: statement refusals whose server message names the field to fix. */
// T-0464 review 1 M4: ALREADY_CLAIMED (a preparer confirmation) says why and what to do.
const SAY_WHY = new Set(['INVALID_STATEMENT', 'NOT_A_CANDIDATE', 'ALREADY_CLAIMED']);

export function reportMessage(error: unknown): string {
  if (error instanceof AdminApiError) {
    // T-0499 (DL-1809): the API names the day the basis changed; its text is the explanation.
    if (error.code === 'BASIS_CHANGED' && typeof error.body['message'] === 'string')
      return error.body['message'];
    const known = REFUSALS[error.code];
    if (known) return known;
    const why = error.body['message'];
    if (SAY_WHY.has(error.code) && typeof why === 'string' && why.trim() !== '')
      return `LedgerForce did not record this: ${why}. Fix it and try again.`;
  }
  return messageFor(error);
}

const BAS_PERIOD_WORDS = { monthly: 'month', quarterly: 'quarter', annual: 'financial year' };

/** T-0528 (SS-PLAT-584): the API's `books_start` on a BAS preparation. */
export interface BooksStart {
  readonly kind: 'opening_balance' | 'first_entry';
  readonly starts_on: string;
  readonly missing_from: string;
  readonly missing_to: string;
}

/** Where a BAS stands, for the words of its books-start warning. */
export interface BooksStartContext {
  /** gst basis of the period; 'cash' names payments. */
  readonly basis?: string;
  /** The period's last day: an opening balance before it leaves part of the period missing. */
  readonly periodTo: string;
  /** The BAS is recorded as lodged: no step that says to lodge it. */
  readonly lodged: boolean;
}

/** m3 (accounting review 1): on the cash basis a BAS counts payments. */
export const booksStartHeading = (basis?: string): string =>
  basis === 'cash' ? 'Payments missing from this BAS' : 'Sales and purchases missing from this BAS';

/**
 * T-0528 (SS-PLAT-584, DL-1844, DL-1849; accounting review 1, DL-1859): the books start inside this
 * BAS period. The fact (which days are not in this BAS) and the next step only.
 * - With an opening balance the old days' sales and purchases are inside it, so entering them
 *   again would count them twice (M1): the step is one BAS for the whole period with the old
 *   system's figures added (M2), or the old system alone when the whole period is missing.
 * - Without one, the documents may never have existed (a business with no sales yet): enter them
 *   if there were any, or add the old figures.
 * - On the cash basis the missing days are the payments received and made in them. Invoices and
 *   bills open at the books start and paid later are another gap: their GST reaches no BAS until
 *   T-0124 and T-0125 (release conditions); this warning does not cover them.
 * - A BAS recorded as lodged is not told to lodge (m4).
 */
export function booksStartText(b: BooksStart, ctx: BooksStartContext): string {
  const days = `${dayWords(b.missing_from)} to ${dayWords(b.missing_to)}`;
  const cash = ctx.basis === 'cash';
  const what = cash ? 'payments received and made' : 'sales and purchases';
  const fact =
    b.kind === 'opening_balance'
      ? `Your books in LedgerForce start on ${dayWords(b.starts_on)}, so ${what} from ${days} are not in this BAS.`
      : `The first entry in LedgerForce is dated ${dayWords(b.starts_on)}, so any ${what} from ${days} are not in this BAS.`;
  let step: string;
  if (ctx.lodged)
    step =
      'This BAS is recorded as lodged. If the BAS you lodged left out those days, ask your registered tax or BAS agent whether to correct it on a later BAS.';
  else if (b.kind === 'first_entry')
    step = `If you had any, enter them with ${cash ? 'their invoices and bills' : 'their tax codes'} before you lodge, or add their figures from your old system.`;
  else if (b.missing_to < ctx.periodTo)
    step =
      'Lodge one BAS for the whole period: add the figures for those days from your old system to the figures here.';
  else step = 'Lodge this BAS from your old system.';
  return `${fact} ${step}`;
}

const sameWarning = (a: BooksStart, b: BooksStart) =>
  a.kind === b.kind &&
  a.starts_on === b.starts_on &&
  a.missing_from === b.missing_from &&
  a.missing_to === b.missing_to;

/**
 * T-0528 AC-3: the paragraphs for the warning now and the one kept with a recorded BAS. "Kept with
 * the BAS" only when both say the same (M3); otherwise both, the kept one named.
 */
export function booksStartNotes(
  now: BooksStart | null | undefined,
  recorded: BooksStart | null | undefined,
  ctx: BooksStartContext,
): string[] | null {
  const kept = (w: BooksStart) => `When this BAS was recorded: ${booksStartText(w, ctx)}`;
  if (now && recorded)
    return sameWarning(now, recorded)
      ? [
          booksStartText(now, ctx),
          'This warning was kept with the BAS when it was recorded as lodged.',
        ]
      : [booksStartText(now, ctx), kept(recorded)];
  if (now) return [booksStartText(now, ctx)];
  if (recorded) return [kept(recorded)];
  return null;
}
const CHECK_ATO_DATES = 'Check that the ATO gave you a BAS for these dates.';

/** Why a period is cut short (DL-1759): where the settings start, or where they change. */
const cutWhy = (d: {
  readonly from: string;
  readonly settings_change_on: string | null;
  readonly settings_start_on: string | null;
}) =>
  d.settings_start_on
    ? `the BAS settings start on ${dayWords(d.settings_start_on)}`
    : `the BAS settings change on ${dayWords(d.settings_change_on ?? d.from)}`;

/**
 * T-0516 accounting review 1 M1 (DL-1844): no setting is in force today, but the company's first
 * one starts later (the owner chose the next BAS period at set-up). The screen says when preparing
 * starts instead of preparing a period that is not LedgerForce's. Null in every other case.
 */
export function basNotStarted(d: {
  readonly frequency: 'monthly' | 'quarterly' | 'annual' | null;
  readonly settings_first_from?: string | null;
}): string | null {
  if (d.frequency !== null || !d.settings_first_from) return null;
  return `LedgerForce prepares your BAS from ${dayWords(d.settings_first_from)}, the first BAS period chosen when the company was set up. Lodge any earlier BAS that is still due from your old system. Include any sale or purchase dated before that day that you entered in LedgerForce.`;
}

/**
 * T-0481 (DL-1744, corrected by DL-1759 after accounting review 1): the note that says which BAS
 * period the screen opened on. The period in progress says it has not ended; a period cut at a
 * settings change says it is part of a quarter or year and asks the user to check the ATO's dates.
 */
export function basDefaultNote(d: {
  readonly from: string;
  readonly to: string;
  readonly frequency: 'monthly' | 'quarterly' | 'annual' | null;
  readonly ended: boolean;
  readonly part_of_period: boolean;
  readonly settings_change_on: string | null;
  readonly settings_start_on: string | null;
  readonly today: string;
  readonly time_zone: string;
}): string {
  const asAt = `as at ${dayWords(d.today)} (${d.time_zone})`;
  if (d.frequency === null)
    return `No BAS frequency is in force, so this opened on the last full month, ${asAt}.`;
  const dates = `${dayWords(d.from)} to ${dayWords(d.to)}`;
  const kind = BAS_PERIOD_WORDS[d.frequency];
  const why = cutWhy(d);
  const check = CHECK_ATO_DATES;
  if (!d.ended) {
    const first = `Your first BAS period in LedgerForce, ${dates}, has not ended yet. A lodgement can be recorded once it has ended.`;
    return d.part_of_period ? `${first} It is part of a ${kind}, because ${why}. ${check}` : first;
  }
  if (d.part_of_period) return `Opened on ${dates}, part of a ${kind}, because ${why}. ${check}`;
  return `Opened on the last full ${kind} for the BAS frequency in force, ${asAt}.`;
}

/** "A to B", "A to B and C to D", "A to B, C to D and E to F". */
const rangesWords = (rs: readonly { readonly from: string; readonly to: string }[]) => {
  const words = rs.map((r) => `${dayWords(r.from)} to ${dayWords(r.to)}`);
  return words.length < 2
    ? (words[0] ?? '')
    : `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`;
};

/** GET /tax/bas/oldest-unrecorded-period's `period` (T-0503, DL-1826). */
export interface OldestUnrecordedDays {
  readonly from: string;
  readonly to: string;
  readonly frequency: 'monthly' | 'quarterly' | 'annual';
  readonly bas_period: { readonly from: string; readonly to: string };
  readonly recorded_in_period: readonly { readonly from: string; readonly to: string }[];
  readonly part_of_period: boolean;
  readonly settings_change_on: string | null;
  readonly settings_start_on: string | null;
  readonly recorded_before: boolean;
}

/**
 * T-0503 (DL-1767, DL-1768, DL-1826 after accounting review 1): the link to the oldest days, in an
 * ended BAS period, that no recorded lodgement covers (`GET /tax/bas/oldest-unrecorded-period`). It
 * says "not recorded as lodged in LedgerForce", never "not lodged": a BAS lodged with the ATO but
 * not recorded here is not known to LedgerForce.
 * - A partly recorded period (M1) names the uncovered days, the part already recorded, and asks the
 *   preparer to check the dates the lodged BAS covered. LedgerForce cannot change those dates yet,
 *   so it says not to record a BAS that was not lodged (accounting review 2 n3).
 * - A period cut at settings (m1) gets the default period's note (DL-1759), starting "This BAS
 *   period" so it is clear after a sentence about days (n4).
 * - With nothing recorded before and no part of the period recorded (m3, n1), it says what to do
 *   with a BAS lodged before LedgerForce, naming T-0464's "Record what was lodged" form (n2).
 * Nothing when there is none, before the API answers, or when it is the period already shown.
 */
export function basOldestUnrecorded(
  o: { readonly period: OldestUnrecordedDays | null } | undefined,
  shown: { readonly from: string; readonly to: string },
): { text: string; link: string; search: { from: string; to: string } } | null {
  const p = o?.period;
  if (!p || (p.from === shown.from && p.to === shown.to)) return null;
  const dates = `${dayWords(p.from)} to ${dayWords(p.to)}`;
  const recorded = p.recorded_in_period;
  const parts =
    recorded.length === 0
      ? [
          `The oldest BAS period not recorded as lodged in LedgerForce is ${dates}.`,
          'It may have been lodged with the ATO without being recorded here.',
        ]
      : [
          `The oldest days not recorded as lodged in LedgerForce are ${dates}, in the BAS period ${dayWords(p.bas_period.from)} to ${dayWords(p.bas_period.to)}: ${rangesWords(recorded)} of it ${recorded.length === 1 ? 'is' : 'are'} already recorded.`,
          'Check which dates the BAS you lodged covered. If it covered the whole period, LedgerForce cannot change the recorded dates yet; do not record a BAS you did not lodge.',
          'These days may have been lodged with the ATO without being recorded here.',
        ];
  if (p.part_of_period)
    parts.push(
      `This BAS period is part of a ${BAS_PERIOD_WORDS[p.frequency]}, because ${cutWhy({ ...p.bas_period, settings_change_on: p.settings_change_on, settings_start_on: p.settings_start_on })}.`,
      CHECK_ATO_DATES,
    );
  if (!p.recorded_before && recorded.length === 0)
    parts.push(
      'If you lodged it before you started using LedgerForce, open it, record that lodgement here and then use “Record what was lodged” to enter the BAS as you lodged it, so this link moves on to the next days not recorded.',
    );
  return { text: parts.join(' '), link: `Open ${dates}`, search: { from: p.from, to: p.to } };
}
