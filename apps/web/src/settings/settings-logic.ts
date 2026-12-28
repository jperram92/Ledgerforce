/**
 * Wording and small form helpers of the setup settings screens (T-0176, SS-PLAT-129). P12: plain
 * words first. No setting rule lives here: the API (ADR-0081) and the modules decide; this file
 * formats what they answer and says their refusals in words.
 */
import { AdminApiError } from '../admin/client.ts';
import type { BasFrequency, CreditNoteBas, GstBasis, TaxSettingsValue } from './client.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTH_NAMES = [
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

/** `2026-07-01` → `1 Jul 2026`, read from the string so no time zone can shift the day. */
export function dayText(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const month = MONTHS[Number.parseInt(m[2] ?? '', 10) - 1] ?? '';
  return `${(m[3] ?? '').replace(/^0/, '')} ${month} ${m[1] ?? ''}`;
}

/** `51824753556` → `51 824 753 556` (the ABN register's grouping); anything else as given. */
export const abnText = (abn: string): string =>
  /^\d{11}$/.test(abn) ? abn.replace(/^(\d{2})(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3 $4') : abn;

/** The first day of a fiscal year from the chosen month (1–12) and a four-digit year, or null. */
export function fiscalStart(month: string, year: string): string | null {
  const y = year.trim();
  if (!/^\d{4}$/.test(y) || !/^(?:[1-9]|1[0-2])$/.test(month)) return null;
  return `${y}-${month.padStart(2, '0')}-01`;
}

/**
 * A rate such as `0.10000000` as `10%`: the decimal point moves two places in the string. The
 * rate is never turned into a number (apps/web rules).
 */
export function percentOf(rate: string): string {
  const m = /^(\d+)\.(\d*)$/.exec(rate);
  if (!m) return rate;
  const frac = (m[2] ?? '').padEnd(2, '0');
  const whole = `${m[1] ?? ''}${frac.slice(0, 2)}`.replace(/^0+(?=\d)/, '');
  const rest = frac.slice(2).replace(/0+$/, '');
  return `${whole}${rest ? `.${rest}` : ''}%`;
}

const sentence = (s: string) => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1)}.` : '');
const messageOf = (e: AdminApiError) =>
  typeof e.body['message'] === 'string' ? e.body['message'].replace(/\babn\b/g, 'ABN') : '';

/** A company-details or fiscal-year refusal in plain words; null for anything else. */
export function companyRefusal(error: unknown): string | null {
  if (!(error instanceof AdminApiError)) return null;
  switch (error.code) {
    case 'INVALID_ABN':
      return 'This ABN does not pass the ABN check. Compare the 11 digits with the ABN register (abr.business.gov.au).';
    case 'BASE_CURRENCY_LOCKED':
      return 'The base currency cannot change: the company already has journal entries, and they are kept in this currency.';
    case 'FISCAL_YEAR_OVERLAP':
      return `That year would overlap a financial year the company already has. Financial years cannot be changed or removed; add the year after the last one. (${messageOf(error)})`;
    case 'invalid_request':
      return sentence(messageOf(error));
    default:
      return null;
  }
}

/** The last `YYYY-MM-DD` in an API message, said as a day (`1 Jul 2027`), or empty. */
const lastDayIn = (message: string) => {
  const all = message.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
  const last = all.at(-1);
  return last ? dayText(last) : '';
};

/** Why a company has one GST basis (T-0499, DL-1809); the API says the same. */
const BASIS_CHANGE_WHY =
  'LedgerForce cannot yet move documents between the cash and accruals methods, so a BAS after a change of basis would be wrong.';

/**
 * What a company on the wrong basis can do (T-0499 M2, review 3 m5, m6; DL-1809, DL-1823); each step
 * is possible today. The two cases differ: wrong from the start, and a change of method from a date.
 */
const WRONG_BASIS_ADVICE =
  'If the basis was wrong from the start, do not record further BASs in LedgerForce: prepare them with a registered tax or BAS agent, and ask the agent whether BASs already lodged must be corrected with the ATO. ' +
  'If the company must change method from a date (for example because its turnover has grown), its BASs for periods before that date stay right in LedgerForce; prepare those from the change with the agent.';

/** Said on the settings page before the form (T-0499, DL-1809). No promise of when that changes. */
export const BASIS_CHANGE_NOTE =
  `A company has one GST basis in LedgerForce. Choose it with care: ${BASIS_CHANGE_WHY} ` +
  'The basis is changed only by saving it from the first month, which applies it to every settings row; that is allowed until the company has a recorded BAS, a single-supply contract or a line coded GST-ADJ (a bad-debt write-off or an ATO adjustment of a credit note) made on the other basis. ' +
  'A change to cash sets the credit-note choice to net on every row; after a change back to accruals it stays net until ATO adjustment is chosen again. ' +
  WRONG_BASIS_ADVICE;

/** A tax-settings refusal in plain words; null for anything else. */
const EARLIER_START_RISK =
  'Do this only if every sale and purchase from that day is entered here. It cannot be undone.';

/**
 * T-0516 accounting re-review 2 M3 (DL-1849): said before a save dated before the first settings
 * date, which moves the start of LedgerForce's BAS earlier; rows are never removed.
 */
export function earlierStartNote(day: string): string {
  return `This makes LedgerForce prepare your BAS from ${dayText(day)}. ${EARLIER_START_RISK}`;
}

const BASIS_WORDS: Record<GstBasis, string> = { accrual: 'accrual basis', cash: 'cash basis' };
const FREQUENCY_WORDS: Record<BasFrequency, string> = {
  monthly: 'monthly BAS',
  quarterly: 'quarterly BAS',
  annual: 'annual GST return',
};

/** M3: none in force today, but settings start later (the first BAS period is the next one). */
export function startsLaterText(s: TaxSettingsValue): string {
  return `Set from ${dayText(s.effective_from)}: ${BASIS_WORDS[s.gst_basis]}, ${FREQUENCY_WORDS[s.bas_frequency]}. Nothing is in force today.`;
}

export function taxRefusal(error: unknown): string | null {
  if (!(error instanceof AdminApiError)) return null;
  // Re-review 3 w2 (DL-1849): no financial year covers the earlier day; the API names it.
  if (error.code === 'EARLIER_START_NO_FINANCIAL_YEAR') return messageOf(error) || null;
  // T-0516 accounting re-review 2 M3 (DL-1849): a save before the first settings date.
  if (error.code === 'EARLIER_START_NEEDS_CONFIRMATION') {
    const first = error.body['first_from'];
    const day = typeof first === 'string' ? ` than ${dayText(first)}` : '';
    return `This makes LedgerForce prepare your BAS from an earlier day${day}. ${EARLIER_START_RISK} Tick the box to confirm, then save again.`;
  }
  // T-0499 (DL-1809): the API's text names which rule refused the save.
  if (error.code === 'BASIS_CHANGE_REFUSED') {
    const own = error.body['message'];
    if (typeof own === 'string' && own.trim() !== '') return own;
    return `A company has one GST basis in LedgerForce, and this save was refused. ${BASIS_CHANGE_WHY} ${WRONG_BASIS_ADVICE}`;
  }
  if (error.code === 'CREDIT_NOTE_BAS_NEEDS_ACCRUALS')
    return 'The ATO adjustment for credit notes applies only on the accruals basis. Choose “Net against sales” for the cash basis.';
  if (error.code === 'CREDIT_NOTE_BAS_NOT_PERIOD_START') {
    const next = lastDayIn(messageOf(error));
    return `A change to how credit notes show on the BAS must start at the beginning of a BAS period, so one BAS never mixes both ways.${next ? ` The next BAS period starts ${next}.` : ''}`;
  }
  if (error.code === 'INVALID_TAX_SETTINGS')
    return `Choose the month the settings apply from, how you account for GST and how often you lodge the BAS. (${messageOf(error)})`;
  if (error.code === 'invalid_request') return sentence(messageOf(error));
  return null;
}

/**
 * A bank account number as the screen says it (T-0185, design §6.6): only the last 3 characters
 * of what the API gave (already `***` + last 3), never more.
 */
export function bankNumberText(masked: string): string {
  const tail = masked.replace(/^\*+/, '').slice(-3);
  return tail ? `ending ${tail}` : 'not shown';
}

/** A remittance account as the screen names it (T-0183): name, BSB and the last 3 digits only. */
export function remittanceText(
  a: { name: string; bsb: string; account_number: string } | null,
): string {
  if (!a) return 'no remittance account';
  return `${a.name}: BSB ${a.bsb}, account ${bankNumberText(a.account_number)}`;
}

/** The choice value that asks to remove the remittance account (`bank_account_id: null`). */
export const REMOVE_REMITTANCE = 'remove';

/**
 * What a change may ask for: every active account other than the one in force, and removal when
 * one is in force. The API decides again (ADR-0080: 422 for archived, NO_CHANGE for the same).
 */
export function remittanceChoices(
  accounts: { id: string; name: string; bsb: string; account_number: string; status: string }[],
  currentId: string | null,
): { value: string; label: string }[] {
  const out = accounts
    .filter((a) => a.status === 'active' && a.id !== currentId)
    .map((a) => ({ value: a.id, label: remittanceText(a) }));
  if (currentId !== null)
    out.push({ value: REMOVE_REMITTANCE, label: 'None: remove the remittance account' });
  return out;
}

/** A remittance-account refusal in plain words (ADR-0080); null for anything else. */
export function remittanceRefusal(error: unknown): string | null {
  if (!(error instanceof AdminApiError)) return null;
  switch (error.code) {
    case 'sod_violation':
      return error.body['small_team_exception_required'] === true
        ? 'You asked for this change. In small-team mode you may approve it yourself if you write why; it is recorded for the Owner’s weekly review.'
        : 'You asked for this change, so you can’t approve it as well. Someone else with the Owner or Finance Admin role has to approve it.';
    case 'invalid_sod_exception':
      return 'Write why you are approving your own change, in up to 2,000 characters.';
    case 'CHANGE_PENDING':
      return 'Another change is already waiting for approval. Reload the page to see it, then approve or reject it first.';
    case 'NOT_PENDING':
    case 'CHANGE_NOT_FOUND':
      return 'This change has already been approved or rejected. Reload the page to see where it stands.';
    case 'STALE_REQUEST':
      return 'The remittance account changed after this change was asked for. Reject this one and ask again.';
    case 'BANK_ACCOUNT_ARCHIVED':
      return 'That bank account has been archived, so customers cannot pay into it. Choose an active account.';
    case 'NO_CHANGE':
      return 'That is already the remittance account: nothing to change.';
    case 'BANK_ACCOUNT_NOT_FOUND':
      return 'That bank account is not in this company any more. Reload the page and choose again.';
    case 'CHANGE_ID_CONFLICT':
      return 'LedgerForce could not record this request. Reload the page and try again.';
    case 'invalid_request':
      return sentence(messageOf(error));
    default:
      return null;
  }
}

/** The currency a new bank account starts with: its GL account's, else the base currency. */
export const bankCurrencyFor = (
  gl: { currency: string | null } | undefined,
  baseCurrency: string,
): string => gl?.currency ?? baseCurrency;

/** A bank-account refusal in plain words (ADR-0084, ADR-0094); null for anything else. */
export function bankRefusal(error: unknown): string | null {
  if (!(error instanceof AdminApiError)) return null;
  switch (error.code) {
    case 'GL_ACCOUNT_IN_USE':
      return 'This GL account already has a bank account. Choose another GL account, or add a bank GL account on Chart of accounts first.';
    case 'GL_ACCOUNT_NOT_BANK':
      return 'That GL account cannot take a bank account: choose an active bank account in the chart (an asset of subtype bank) in the same currency.';
    case 'UNKNOWN_GL_ACCOUNT':
      return 'That GL account is no longer in the chart. Reload the page and choose again.';
    case 'BANK_ACCOUNT_ARCHIVED':
      return 'This bank account has been archived, so its ABA details cannot change. Add the account again as a new bank account if you still use it.';
    case 'ZONE_CHANGED': // T-0500 bank re-review 2 R3: changed since the person's preview
      return 'Someone changed this account’s statement time zone after you checked what would change, so nothing was saved. Check the new preview, then save again.';
    case 'UNKNOWN_BANK_ACCOUNT':
      return 'That bank account is no longer one of this company’s accounts. Reload the page and choose again.';
    case 'kms_not_configured':
      return 'LedgerForce cannot store bank account numbers yet: the key service that encrypts them is not set up. Ask whoever runs your LedgerForce.';
    case 'invalid_request':
      return sentence(messageOf(error));
    default:
      return null;
  }
}

/**
 * T-0298 (ADR-0131, ADR-0124, GP-029, DL-1226): the credit-note BAS choices of the Tax settings
 * screen. `ato_adjustment` is offered only on the accruals basis; the API refuses it on cash.
 */
export interface CreditNoteBasChoice {
  value: CreditNoteBas;
  name: string;
  gloss: string;
  disabled: boolean;
  /** Why the choice is disabled; '' when it is not. */
  why: string;
}

export function creditNoteBasChoices(basis: GstBasis | ''): CreditNoteBasChoice[] {
  const cash = basis === 'cash';
  return [
    {
      value: 'net',
      name: 'Net against sales',
      gloss:
        'A credit note lowers G1 and 1A in the BAS period it is issued, as Xero and QuickBooks do. The default.',
      disabled: false,
      why: '',
    },
    {
      value: 'ato_adjustment',
      name: 'ATO adjustment',
      gloss:
        'A credit for a sale reported in an earlier BAS period is reported at 1B (worksheet G18); G1 is not changed.',
      disabled: cash,
      why: cash ? 'Only on the accruals basis: with the cash basis, credit notes are netted.' : '',
    },
  ];
}

/** The value the form sends: `net` on the cash basis, the choice otherwise. */
export const creditNoteBasFor = (basis: GstBasis | '', chosen: CreditNoteBas): CreditNoteBas =>
  basis === 'cash' ? 'net' : chosen;

/** The setting in force in words, for the "in force today" lines. */
export const creditNoteBasText = (v: CreditNoteBas): string =>
  v === 'ato_adjustment'
    ? 'Credit notes for sales of an earlier BAS period: ATO adjustment at 1B (G1 not changed).'
    : 'Credit notes: netted against sales (G1 and 1A) in the BAS period they are issued.';

/** When a change of the credit-note choice may start, for a BAS frequency. */
export function basPeriodStartHint(freq: BasFrequency | ''): string {
  if (freq === 'monthly')
    return 'A change to this choice applies from the first day of any month (each month is a BAS period).';
  if (freq === 'quarterly')
    return 'A change to this choice must start a BAS quarter: 1 July, 1 October, 1 January or 1 April.';
  if (freq === 'annual')
    return 'A change to this choice must start the annual GST period on 1 July.';
  return 'A change to this choice must start at the start of a BAS period.';
}

/** Whether a month (`YYYY-MM`) starts a BAS period of the frequency; true when not yet known. */
export function isBasPeriodStart(month: string, freq: BasFrequency | ''): boolean {
  const m = /^\d{4}-(\d{2})$/.exec(month);
  if (!m || freq === '') return true;
  const mm = m[1] ?? '';
  if (freq === 'quarterly') return ['01', '04', '07', '10'].includes(mm);
  if (freq === 'annual') return mm === '07';
  return true;
}
