/**
 * Setup settings API client (T-0176): the ADR-0081 routes under /setup/company and /setup/tax,
 * (T-0185) the ADR-0084 routes under /setup/bank-accounts, and (T-0186) the ADR-0085 routes
 * under /setup/billing and the approval amounts (/sod/settings); (T-0183) the ADR-0080 remittance
 * account routes under /setup/remittance-account.
 * Same origin, session cookie; failures are AdminApiError (status + error code + body). Every
 * write carries the Idempotency-Key the screen passes.
 */
import type { AppEnv } from '../env.tsx';
import { AdminApiError } from '../admin/client.ts';

export interface FiscalYear {
  label: string;
  start_date: string;
  end_date: string;
}

export interface CompanySettings {
  company_id: string;
  name: string;
  legal_name: string | null;
  abn: string | null;
  base_currency: string;
  /** True once the company has a journal entry (DL-0641). */
  base_currency_locked: boolean;
  fiscal_years: FiscalYear[];
}

export interface CompanyInput {
  legal_name: string;
  abn: string;
  base_currency: string;
}

export type GstBasis = 'accrual' | 'cash';
export type BasFrequency = 'monthly' | 'quarterly' | 'annual';

/** BAS presentation of credit notes (ADR-0124, GP-029); `ato_adjustment` is accruals-only. */
export type CreditNoteBas = 'net' | 'ato_adjustment';

export interface TaxSettingsValue {
  effective_from: string;
  gst_basis: GstBasis;
  bas_frequency: BasFrequency;
  /** T-0298 (ADR-0131): always in the view; the screen always sends it. */
  credit_note_bas: CreditNoteBas;
}

export interface TaxCode {
  code: string;
  name: string;
  kind: string;
  /** Decimal string, e.g. "0.10000000". */
  rate: string;
  effective_from: string;
  effective_to: string | null;
  status: string;
}

export interface TaxSettingsView {
  company_id: string;
  as_of: string;
  settings: TaxSettingsValue | null;
  /** T-0516 accounting re-review 2 M3: none in force today but this row starts later. */
  starts_later?: TaxSettingsValue | null;
  /** The first settings date; a save before it must be confirmed. */
  first_from?: string | null;
  codes: TaxCode[];
}

/** A company bank account as the API lists it: the number is `***` + the last 3 characters. */
export interface BankAccount {
  id: string;
  name: string;
  gl_account_id: string;
  gl_account_code: string | null;
  gl_account_name: string | null;
  currency: string;
  bsb: string;
  account_name: string;
  account_number: string;
  apca_user_id: string | null;
  aba_user_name: string | null;
  aba_fi_mnemonic: string | null;
  status: string;
  /** T-0500 (ADR-0148): the zone the bank dates its statement lines in. */
  statement_timezone: string;
  /** False while nobody has confirmed it (a suggestion, or an account from before T-0500). */
  statement_timezone_confirmed: boolean;
  /** The zone suggested for this account's BSB, and why. */
  statement_timezone_suggestion: { zone: string; reason: string };
}

/** A match whose late-match outcome a zone change alters (T-0500). */
export interface ZoneChangeMatch {
  stripe_payout_id: string;
  entry_no: string | null;
  posted_on: string;
  bank_date_before: string;
  bank_date_after: string;
}

export interface ZoneChangePreview {
  statement_timezone: string;
  statement_timezone_confirmed: boolean;
  zone: string;
  become_late: ZoneChangeMatch[];
  no_longer_late: ZoneChangeMatch[];
}

export interface ZoneChangeResult {
  account: BankAccount;
  changed: boolean;
  became_late: ZoneChangeMatch[];
  no_longer_late: ZoneChangeMatch[];
}

export interface BankGlAccount {
  id: string;
  code: string;
  name: string;
  currency: string | null;
  /** Already has an active bank account (one per GL account). */
  in_use: boolean;
}

export interface BankAccountsView {
  company_id: string;
  base_currency: string;
  /** False when the server has no key service to seal account numbers (ADR-0030). */
  kms_configured: boolean;
  accounts: BankAccount[];
  gl_accounts: BankGlAccount[];
}

export interface BankAccountInput {
  gl_account_id: string;
  name: string;
  bsb: string;
  account_number: string;
  account_name: string;
  currency: string;
  apca_user_id?: string;
  aba_user_name?: string;
  aba_fi_mnemonic?: string;
  /** T-0500: the statement time zone the person confirmed. */
  statement_timezone?: string;
}

/** The ABA header of a bank account (ADR-0094): all three are set together. */
export interface BankAccountAba {
  apca_user_id: string;
  aba_user_name: string;
  aba_fi_mnemonic: string;
}

export type PaymentMethod = 'bank_transfer' | 'stripe';
export const INVOICE_SERIES = 'ar_invoice_document';
export const CREDIT_NOTE_SERIES = 'ar_credit_note_document';

export interface NumberSeries {
  code: string;
  prefix: string;
  pad_width: number;
  /** The number the next document gets, e.g. "INV-000001". */
  next_number: string;
  /** Prefix and digits are fixed once true. */
  issued: boolean;
  status: string;
}

export interface InvoiceSettingsValue {
  brand_colour: string | null;
  brand_accent_colour: string | null;
  default_payment_terms_days: number | null;
  accepted_payment_methods: PaymentMethod[] | null;
  has_logo: boolean;
}

export interface BillingSettings {
  company_id: string;
  series: NumberSeries[];
  formats: { code: string; name: string; posted: boolean; status: string }[];
  invoice: InvoiceSettingsValue;
  stripe: StripeSettingsValue | null;
  clearing_accounts: { id: string; code: string; name: string }[];
  /** T-0195 (ADR-0100): the accounts and parties the Stripe payout fields may name. */
  fee_accounts: { id: string; code: string; name: string }[];
  payout_accounts: { id: string; code: string; name: string; bank_account_name: string }[];
  stripe_parties: { id: string; name: string }[];
}

export interface StripeSettingsValue {
  clearing_account_id: string;
  fee_account_id: string | null;
  payout_account_id: string | null;
  stripe_party_id: string | null;
}

/** A payout field is sent only when chosen; a saved one is never cleared (ADR-0100 item 3). */
export interface StripeInput {
  clearing_account_id: string;
  fee_account_id?: string;
  payout_account_id?: string;
  stripe_party_id?: string;
}

export interface InvoiceInput {
  brand_colour: string;
  default_payment_terms_days: number;
  accepted_payment_methods: PaymentMethod[];
  /** Sent only when typed, or null to remove a saved one (T-0195). */
  brand_accent_colour?: string | null;
}

/** A logo to upload (base64 of a PNG or JPEG file), or null to remove the saved one. */
export type LogoInput = { content_type: 'image/png' | 'image/jpeg'; content_base64: string } | null;

export type ThresholdName =
  'bill_self_approval' | 'credit_note_self_approval' | 'journal_approval' | 'batch_two_releasers';

export interface ApprovalSettings {
  small_team_mode: boolean;
  /** Decimal strings with 4 places, e.g. "1000.0000". */
  thresholds: Record<ThresholdName, string>;
  report_timezone: string;
  set_at: string | null;
  /** True until the Owner saves them: the values are the design's placeholders. */
  placeholder_defaults: boolean;
}

export interface ApprovalInput {
  small_team_mode: boolean;
  thresholds: Record<ThresholdName, string>;
  report_timezone: string;
  reason: string;
}

/** A company bank account as the remittance routes show it: masked to `***` + the last 3. */
export interface RemittanceAccount {
  id: string;
  name: string;
  bsb: string;
  account_name: string;
  account_number: string;
  currency: string;
  status: string;
}

/** A remittance account change (ADR-0080): requested, then approved or rejected by another person. */
export interface RemittanceChange {
  id: string;
  company_id: string;
  status: 'requested' | 'approved' | 'rejected';
  replayed: boolean;
  /** The account asked for; null asks to remove the remittance account. */
  bank_account: RemittanceAccount | null;
  /** The account in force when the change was asked for. */
  previous_bank_account: RemittanceAccount | null;
  requested_by: string;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  reason: string | null;
}

export interface RemittanceView {
  account: RemittanceAccount | null;
  pending: RemittanceChange | null;
}

export type MailboxProvider = 'microsoft' | 'google';

/** A bills mailbox as GET /setup/bills-mailbox lists it (ADR-0111): never a secret. */
export interface BillsMailbox {
  id: string;
  auth_method: 'password' | 'oauth2';
  provider: MailboxProvider | null;
  host: string;
  port: number;
  username: string;
  folder: string;
  status: 'active' | 'superseded' | 'disabled';
  last_polled_at: string | null;
  /** A fixed class (ADR-0095), never server text. */
  last_error: string | null;
  created_at: string;
}

/** The inbound address: in full for settings.setup.manage, otherwise masked (DL-0992). */
export interface InboundAddress {
  id: string;
  address: string;
  masked: boolean;
  created_at: string;
}

export interface BillsMailboxView {
  company_id: string;
  mailboxes: BillsMailbox[];
  inbound_address: InboundAddress | null;
  inbound_configured: boolean;
  oauth_providers: MailboxProvider[];
  kms_configured: boolean;
  allow_private_hosts: boolean;
}

export interface PasswordMailboxInput {
  host: string;
  username: string;
  password: string;
  folder: string;
}

export interface SettingsClient {
  company(companyId: string): Promise<CompanySettings>;
  saveCompany(
    companyId: string,
    input: CompanyInput,
    key: string,
  ): Promise<CompanySettings & { changed: boolean }>;
  addFiscalYear(
    companyId: string,
    start: string,
    key: string,
  ): Promise<FiscalYear & { periods: number; replayed: boolean }>;
  tax(companyId: string): Promise<TaxSettingsView>;
  saveTax(
    companyId: string,
    value: TaxSettingsValue & { confirm_earlier_start?: string },
    key: string,
  ): Promise<{ settings: TaxSettingsValue; changed: boolean }>;
  addStandardTaxCodes(companyId: string, key: string): Promise<{ inserted: number }>;
  bankAccounts(companyId: string): Promise<BankAccountsView>;
  addBankAccount(
    companyId: string,
    input: BankAccountInput,
    key: string,
  ): Promise<{ account: BankAccount; replayed: boolean }>;
  setBankAccountAba(
    companyId: string,
    bankAccountId: string,
    input: BankAccountAba,
    key: string,
  ): Promise<{ account: BankAccount; changed: boolean }>;
  archiveBankAccount(
    companyId: string,
    bankAccountId: string,
    key: string,
  ): Promise<{ account: BankAccount; changed: boolean; remittance_released: boolean }>;
  bankAccountZonePreview(
    companyId: string,
    bankAccountId: string,
    zone: string,
  ): Promise<ZoneChangePreview>;
  /** `previewed`: the zone the person's preview was made from (409 ZONE_CHANGED if no longer). */
  setBankAccountZone(
    companyId: string,
    bankAccountId: string,
    zone: string,
    previewed: string,
    idempotencyKey: string,
  ): Promise<ZoneChangeResult>;
  billing(companyId: string): Promise<BillingSettings>;
  saveSeries(
    companyId: string,
    input: { code: string; prefix: string; pad_width: number },
    key: string,
  ): Promise<{ series: NumberSeries; changed: boolean }>;
  addStandardFormats(companyId: string, key: string): Promise<{ inserted: number }>;
  saveInvoice(
    companyId: string,
    input: InvoiceInput,
    key: string,
  ): Promise<{ invoice: InvoiceSettingsValue; changed: boolean }>;
  saveStripe(
    companyId: string,
    input: StripeInput,
    key: string,
  ): Promise<{ stripe: StripeSettingsValue; changed: boolean }>;
  saveLogo(
    companyId: string,
    logo: LogoInput,
    key: string,
  ): Promise<{ invoice: InvoiceSettingsValue; changed: boolean }>;
  /** Where the saved logo is read from (same origin, settings.read; ADR-0100 item 2). */
  logoUrl(companyId: string, version: number): string;
  approvals(): Promise<ApprovalSettings>;
  /** 201 when a new settings row was saved, 200 when the values were already in force. */
  saveApprovals(
    input: ApprovalInput,
    key: string,
  ): Promise<{ settings: ApprovalSettings; changed: boolean }>;
  remittance(companyId: string): Promise<RemittanceView>;
  /** The change id is the client's (ADR-0080): a new one for each new request. */
  requestRemittance(
    companyId: string,
    changeId: string,
    bankAccountId: string | null,
    key: string,
  ): Promise<RemittanceChange>;
  /** `sodException` only for a small-team self-approval (ADR-0026). */
  approveRemittance(
    companyId: string,
    changeId: string,
    key: string,
    sodException?: { reason: string },
  ): Promise<RemittanceChange>;
  rejectRemittance(
    companyId: string,
    changeId: string,
    reason: string,
    key: string,
  ): Promise<RemittanceChange>;
  /** T-0237, ADR-0111: the bills mailbox settings. */
  billsMailbox(companyId: string): Promise<BillsMailboxView>;
  savePasswordMailbox(
    companyId: string,
    input: PasswordMailboxInput,
    key: string,
  ): Promise<{ mailbox: BillsMailbox; replayed: boolean }>;
  testMailbox(companyId: string, key: string): Promise<{ mailbox_id: string; result: string }>;
  /** `addressId` is the address being replaced (null for the first one). */
  rotateInboundAddress(
    companyId: string,
    addressId: string | null,
    key: string,
  ): Promise<{ inbound_address: InboundAddress; replayed: boolean }>;
  /** ADR-0105 rule 3: answers the provider's sign-in URL the browser goes to. */
  startMailboxOAuth(
    companyId: string,
    input: { provider: MailboxProvider; username: string; folder: string },
    key: string,
  ): Promise<{
    request_id: string;
    provider: string;
    authorization_url: string;
    expires_at: string;
  }>;
}

export function createSettingsClient(env: Pick<AppEnv, 'apiBase' | 'fetch'>): SettingsClient {
  async function sendWithStatus<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (key !== undefined) headers['idempotency-key'] = key;
    const res = await env.fetch(`${env.apiBase}${path}`, {
      method,
      credentials: 'same-origin',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new AdminApiError(res.status, data);
    return { status: res.status, data: data as T };
  }
  const send = async <T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<T> => (await sendWithStatus<T>(method, path, body, key)).data;
  const q = (companyId: string) => `?company_id=${encodeURIComponent(companyId)}`;
  return {
    company: (c) => send('GET', `/setup/company${q(c)}`),
    saveCompany: (c, input, key) => send('PUT', '/setup/company', { company_id: c, ...input }, key),
    addFiscalYear: (c, start, key) =>
      send('POST', '/setup/company/fiscal-years', { company_id: c, start }, key),
    tax: (c) => send('GET', `/setup/tax${q(c)}`),
    saveTax: (c, value, key) => send('PUT', '/setup/tax', { company_id: c, ...value }, key),
    addStandardTaxCodes: (c, key) =>
      send('POST', '/setup/tax/codes/standard', { company_id: c }, key),
    bankAccounts: (c) => send('GET', `/setup/bank-accounts${q(c)}`),
    addBankAccount: (c, input, key) =>
      send('POST', '/setup/bank-accounts', { company_id: c, ...input }, key),
    setBankAccountAba: (c, id, input, key) =>
      send(
        'PUT',
        `/setup/bank-accounts/${encodeURIComponent(id)}/aba`,
        { company_id: c, ...input },
        key,
      ),
    archiveBankAccount: (c, id, key) =>
      send(
        'POST',
        `/setup/bank-accounts/${encodeURIComponent(id)}/archive`,
        { company_id: c },
        key,
      ),
    bankAccountZonePreview: (c, id, zone) =>
      send(
        'GET',
        `/setup/bank-accounts/${encodeURIComponent(id)}/statement-timezone/preview${q(c)}&zone=${encodeURIComponent(zone)}`,
      ),
    setBankAccountZone: (c, id, zone, previewed, key) =>
      send(
        'PUT',
        `/setup/bank-accounts/${encodeURIComponent(id)}/statement-timezone`,
        { company_id: c, statement_timezone: zone, previewed_statement_timezone: previewed },
        key,
      ),
    billing: (c) => send('GET', `/setup/billing${q(c)}`),
    saveSeries: (c, input, key) =>
      send('PUT', '/setup/billing/series', { company_id: c, ...input }, key),
    addStandardFormats: (c, key) =>
      send('POST', '/setup/billing/formats/standard', { company_id: c }, key),
    saveInvoice: (c, input, key) =>
      send('PUT', '/setup/billing/invoice', { company_id: c, ...input }, key),
    saveStripe: (c, input, key) =>
      send('PUT', '/setup/billing/stripe', { company_id: c, ...input }, key),
    saveLogo: (c, logo, key) => send('PUT', '/setup/billing/logo', { company_id: c, logo }, key),
    logoUrl: (c, version) => `${env.apiBase}/setup/billing/logo${q(c)}&v=${String(version)}`,
    approvals: () => send('GET', '/sod/settings'),
    saveApprovals: async (input, key) => {
      const r = await sendWithStatus<ApprovalSettings>('POST', '/sod/settings', input, key);
      return { settings: r.data, changed: r.status === 201 };
    },
    remittance: (c) => send('GET', `/setup/remittance-account${q(c)}`),
    requestRemittance: (c, changeId, bankAccountId, key) =>
      send(
        'PUT',
        `/setup/remittance-account/changes/${encodeURIComponent(changeId)}`,
        { company_id: c, bank_account_id: bankAccountId },
        key,
      ),
    approveRemittance: (c, changeId, key, sodException) =>
      send(
        'POST',
        `/setup/remittance-account/changes/${encodeURIComponent(changeId)}/approve`,
        sodException ? { company_id: c, sod_exception: sodException } : { company_id: c },
        key,
      ),
    rejectRemittance: (c, changeId, reason, key) =>
      send(
        'POST',
        `/setup/remittance-account/changes/${encodeURIComponent(changeId)}/reject`,
        { company_id: c, reason },
        key,
      ),
    billsMailbox: (c) => send('GET', `/setup/bills-mailbox${q(c)}`),
    savePasswordMailbox: (c, input, key) =>
      send('PUT', '/setup/bills-mailbox', { company_id: c, ...input }, key),
    testMailbox: (c, key) => send('POST', '/setup/bills-mailbox/test', { company_id: c }, key),
    rotateInboundAddress: (c, addressId, key) =>
      send(
        'POST',
        '/setup/bills-mailbox/inbound-address/rotate',
        { company_id: c, address_id: addressId },
        key,
      ),
    startMailboxOAuth: (c, input, key) =>
      send('POST', '/setup/bills-mailbox/oauth/start', { company_id: c, ...input }, key),
  };
}
