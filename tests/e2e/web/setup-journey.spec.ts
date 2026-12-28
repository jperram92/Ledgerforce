/**
 * Setup end to end through the UI (T-0182, T-0091 AC-1, design §4.1, SS-PLAT-360..363). The Owner
 * of a fresh company on the AU template walks the ten wizard steps by entering every setting on
 * its own screen: Company details (step 1), the Chart of accounts (2), Tax settings including how
 * credit notes show on the BAS (3), Bank accounts with ABA details (4), the Salesforce connection
 * and import, which happen in Salesforce (5, 6), the posting-profile matrix whose gap check shows
 * no gaps (7), Numbering and billing with the remittance account a second person approves (8),
 * Opening balances previewed and posted (9) and the approval amounts (10).
 *
 * Vite serves the app. The API is one stateful fake behind `page.route` (DL-1480): every write the
 * screens send changes the fake company, and GET /setup/wizard derives each step's missing list
 * from that state with the wording of @ledgerforce/setup's validators (wizard-validators.ts), and
 * status and lock the way `wizardOf` does (ADR-0067 rule 6). The chart and the posting profiles
 * are the AU template (packages/modules/gl/templates/au-services-smb.json); the tax codes are the
 * catalogue codes of AU_TAX_CODES. The browser computes nothing: the journal preview is the
 * engine's answer, held by the fake. The real-stack run of this journey is T-0400.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

/** T-0500 (ADR-0148): the statement time zone fields every bank account view now carries. */
const ZONE = {
  statement_timezone: 'Australia/Sydney',
  statement_timezone_confirmed: true,
  statement_timezone_suggestion: {
    zone: 'Australia/Sydney',
    reason:
      'Most Australian banks date their statements in Sydney or Melbourne time (our assumption from the banks we checked), so Sydney is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
  },
};

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const WEB = join(ROOT, 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x182c1);
const TODAY = '2026-12-13';
const VALID_ABN = '51824753556';
const CLEAR_NUMBER = '10002678';

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';

test.use({
  evidenceTaskId: 'T-0182',
  timezoneId: 'Australia/Sydney',
  locale: 'en-AU',
  actionTimeout: 15_000,
});

// The worker's Vite cache is removed after its tests; left behind it fills the disk (DL-0820).
let cacheDir = '';

test.beforeAll(async () => {
  server = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
  });
  await server.listen();
  const addr = server.httpServer?.address();
  if (!addr || typeof addr === 'string') throw new Error('web server has no port');
  origin = `http://127.0.0.1:${String(addr.port)}`;
});

test.afterAll(async () => {
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

const ME = {
  owner: { user_id: id(0x1821), display_name: 'Olive Owner', role: 'owner' as const },
  fa: { user_id: id(0x1822), display_name: 'Fran Admin', role: 'finance_admin' as const },
};
type Who = keyof typeof ME;

/** The step titles of @ledgerforce/setup WIZARD_STEPS. */
const TITLES = [
  'Company details',
  'Chart of accounts',
  'Tax codes',
  'Bank accounts',
  'Connect Salesforce',
  'Import from Salesforce',
  'Posting profiles',
  'Numbering and billing',
  'Opening balances',
  'Users, roles and approvals',
];

// ---- The AU template, as the company is provisioned with it --------------------------------

interface TemplateAccount {
  code: string;
  name: string;
  type: string;
  subtype: string;
  normalBalance: 'debit' | 'credit';
  postable: boolean;
  control: boolean;
  systemRole?: string;
}
interface Template {
  accounts: TemplateAccount[];
  partyProfiles: {
    code: string;
    name: string;
    kind: 'customer' | 'supplier';
    controlAccount: string;
    defaultTaxCode: string;
  }[];
  productProfiles: {
    code: string;
    name: string;
    revenueAccount: string | null;
    expenseAccount: string | null;
    cogsAccount: string | null;
    defaultTaxCode: string;
  }[];
}
const AU = JSON.parse(
  readFileSync(join(ROOT, 'packages/modules/gl/templates/au-services-smb.json'), 'utf8'),
) as Template;
const accountId = (code: string) => id(0x1830000 + Number(code));
const ACCOUNTS = AU.accounts.map((a) => ({
  id: accountId(a.code),
  company_id: CO,
  code: a.code,
  name: a.name,
  type: a.type,
  subtype: a.subtype,
  normal_balance: a.normalBalance,
  currency: null,
  postable: a.postable,
  is_control: a.control,
  status: 'active',
  system_roles: a.systemRole ? [a.systemRole] : [],
}));
const ref = (code: string | null) => {
  const a = code ? ACCOUNTS.find((x) => x.code === code) : undefined;
  return a ? { id: a.id, code: a.code, name: a.name } : null;
};
const PARTIES = AU.partyProfiles.map((p, i) => ({
  id: id(0x18400 + i),
  code: p.code,
  name: p.name,
  kind: p.kind,
  control_account: ref(p.controlAccount),
  default_tax_code: p.defaultTaxCode,
}));
const PRODUCTS = AU.productProfiles.map((p, i) => ({
  id: id(0x18500 + i),
  code: p.code,
  name: p.name,
  revenue_account: ref(p.revenueAccount),
  expense_account: ref(p.expenseAccount),
  cogs_account: ref(p.cogsAccount),
  default_tax_code: p.defaultTaxCode,
}));
const CHOICES = ACCOUNTS.filter((a) => a.postable && (a.type === 'revenue' || a.type === 'expense'))
  .filter((a) => !a.is_control && a.system_roles.length === 0)
  .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type as 'revenue' | 'expense' }));
const BANK_GL = ACCOUNTS.filter((a) => a.subtype === 'bank');

/** The catalogue codes of AU_TAX_CODES (packages/modules/tax), as GET /setup/tax lists them. */
const STANDARD_CODES = [
  ['GST', 'GST 10%', 'taxable', '0.10000000'],
  ['GST-CAP', 'GST on capital purchases', 'capital', '0.10000000'],
  ['GST-FREE', 'GST-free', 'gst_free', '0.00000000'],
  ['GST-FREE-EXPORT', 'GST-free export', 'gst_free', '0.00000000'],
  ['INPUT-TAXED', 'Input taxed', 'input_taxed', '0.00000000'],
  ['BAS-EXCLUDED', 'BAS excluded', 'bas_excluded', '0.00000000'],
  ['GST-IMPORT', 'GST on imports', 'import', '0.10000000'],
  ['GST-ADJ', 'GST adjustment (bad debts, adjustment notes)', 'adjustment', '0.10000000'],
].map(([code, name, kind, rate]) => ({
  code: code ?? '',
  name: name ?? '',
  kind: kind ?? '',
  rate: rate ?? '',
  effective_from: '2000-07-01',
  effective_to: null,
  status: 'active',
}));

const STANDARD_FORMATS = [
  { code: 'BATCH', name: 'Batch billing run', posted: true, status: 'active' },
  { code: 'CREDIT_NOTE', name: 'Credit note', posted: true, status: 'active' },
  { code: 'PROFORMA', name: 'Pro-forma / quote', posted: false, status: 'active' },
  { code: 'STANDARD', name: 'Standard invoice', posted: true, status: 'active' },
];

/** The trial balance at conversion, and the posting engine's preview of it (GP-037 shape). */
const TB = ['account_code,debit,credit', '1010,12400.00,', '1020,5000.00,', '3200,,17400.00'].join(
  '\n',
);
const Z = '0.0000';
const PREVIEW = {
  balance_date: '2026-10-31',
  entry_date: '2026-10-31',
  total: '17400.0000',
  lines: [
    ['1010', '12400.0000', Z, 'Opening balance at conversion 2026-11-01'],
    ['1020', '5000.0000', Z, null],
    ['3200', Z, '17400.0000', null],
  ].map(([account_code, debit, credit, memo], i) => ({
    line_no: i + 1,
    account_code,
    debit,
    credit,
    party_id: null,
    due_date: null,
    memo,
  })),
};
const POSTED = {
  id: id(0x18b0),
  company_id: CO,
  conversion_date: '2026-11-01',
  balance_date: '2026-10-31',
  entry_id: id(0x18b1),
  entry_no: 'OB-000001',
  items: [],
};

// ---- The fake company ------------------------------------------------------------------------

interface BankAccount {
  id: string;
  name: string;
  gl_account_id: string;
  gl_account_code: string;
  gl_account_name: string;
  currency: string;
  bsb: string;
  account_name: string;
  account_number: string;
  apca_user_id: string | null;
  aba_user_name: string | null;
  aba_fi_mnemonic: string | null;
  status: string;
  statement_timezone: string;
  statement_timezone_confirmed: boolean;
  statement_timezone_suggestion: { zone: string; reason: string };
}
interface Series {
  code: string;
  prefix: string;
  pad_width: number;
  next_number: string;
  issued: boolean;
  status: string;
}
interface Change {
  id: string;
  target: string | null;
  previous: string | null;
  status: 'requested' | 'approved' | 'rejected';
  requested_by: string;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  reason: string | null;
}
interface Done {
  outcome: 'validated' | 'no_history';
  reason: string | null;
  at: string;
  by: string;
}

interface Fake {
  who: Who;
  errors: string[];
  /** Every write the screens sent, in order: [method, path]. */
  writes: [string, string][];
  keys: string[];
  completions: number[];
  done: Map<number, Done>;
  company: {
    legal_name: string | null;
    abn: string | null;
    base_currency: string;
    fiscal_years: { label: string; start_date: string; end_date: string }[];
  };
  tax: {
    settings: {
      effective_from: string;
      gst_basis: string;
      bas_frequency: string;
      credit_note_bas: string;
    } | null;
    codes: typeof STANDARD_CODES;
  };
  accounts: BankAccount[];
  /** Set from Salesforce (the LedgerForce package), not from a LedgerForce screen. */
  salesforce: { connected: boolean; trigger: boolean; parties: number; products: number };
  series: Series[];
  formats: typeof STANDARD_FORMATS;
  invoice: {
    brand_colour: string | null;
    brand_accent_colour: null;
    default_payment_terms_days: number | null;
    accepted_payment_methods: string[] | null;
    has_logo: boolean;
  };
  remittance: string | null;
  changes: Change[];
  opening: boolean;
  sod: {
    small_team_mode: boolean;
    thresholds: Record<string, string>;
    report_timezone: string;
    set_at: string | null;
    placeholder_defaults: boolean;
  };
}

const MONTH_END: Record<string, string> = { '01': '12-31', '07': '06-30' };
const pad = (prefix: string, n: number, width: number) =>
  `${prefix}${String(n).padStart(width, '0')}`;
const fixed4 = (v: string) => {
  const [i = '0', f = ''] = v.replace(/,/g, '').split('.');
  return `${i}.${f.padEnd(4, '0')}`;
};

/** The posting-profile cells, resolved as the module does for the template (no overrides). */
function cells(f: Fake) {
  const inForce = new Set(f.tax.codes.map((c) => c.code));
  return PARTIES.flatMap((party) =>
    PRODUCTS.map((product) => {
      const sale = party.kind === 'customer';
      const account = sale
        ? product.revenue_account
        : (product.expense_account ?? product.cogs_account);
      const tax =
        party.default_tax_code === 'GST' ? product.default_tax_code : party.default_tax_code;
      const base = {
        party_profile_id: party.id,
        product_profile_id: product.id,
        purpose: sale ? 'sale' : 'purchase',
        override: false,
      };
      const gap = !account
        ? {
            reason: 'account',
            message: `${product.code} has no ${sale ? 'revenue' : 'expense'} account`,
          }
        : !inForce.has(tax)
          ? { reason: 'tax_code', message: `tax code ${tax} is not in force on ${TODAY}` }
          : null;
      return gap
        ? {
            ...base,
            account,
            account_source: account ? 'product' : null,
            tax_code: null,
            tax_code_source: null,
            gap,
          }
        : {
            ...base,
            account,
            account_source: 'product',
            tax_code: tax,
            tax_code_source: party.default_tax_code === 'GST' ? 'product' : 'party',
            gap: null,
          };
    }),
  );
}

/** What each step's validator finds missing (wording of wizard-validators.ts). */
function missing(f: Fake, n: number): string[] {
  const out: string[] = [];
  switch (n) {
    case 1:
      if (!f.company.legal_name?.trim()) out.push('The legal name is missing');
      if (!f.company.abn) out.push('The ABN is missing');
      if (f.company.fiscal_years.length === 0)
        out.push('No fiscal year has been set up (fiscal year start)');
      return out;
    case 2:
      // The AU template binds every core system role when the company is provisioned.
      return out;
    case 3:
      if (f.tax.codes.length === 0) out.push(`No tax code is in force on ${TODAY}`);
      if (!f.tax.settings) {
        out.push('The GST accounting basis (cash or accrual) has not been set');
        out.push('The BAS reporting frequency (monthly, quarterly or annual) has not been set');
      }
      return out;
    case 4: {
      const active = f.accounts.filter((a) => a.status === 'active');
      if (active.length === 0) out.push('No bank account has been added');
      if (!active.some((a) => a.apca_user_id && a.aba_user_name))
        out.push('No bank account has an APCA user id and ABA user name (batch payments)');
      return out;
    }
    case 5:
      if (!f.salesforce.connected) out.push('Salesforce is not connected');
      if (!f.salesforce.trigger)
        out.push(
          'The Salesforce object that triggers invoicing (Opportunity or Order) has not been chosen',
        );
      return out;
    case 6:
      if (f.salesforce.parties === 0)
        out.push('No customer or supplier has been imported from Salesforce');
      if (f.salesforce.products === 0) out.push('No product has been imported from Salesforce');
      return out;
    case 7:
      for (const c of cells(f).filter((x) => x.gap)) {
        const party = PARTIES.find((x) => x.id === c.party_profile_id)?.code ?? '';
        const product = PRODUCTS.find((x) => x.id === c.product_profile_id)?.code ?? '';
        out.push(
          `Posting-profile gap: ${party} × ${product} (${c.purpose}): ${c.gap?.message ?? ''}`,
        );
      }
      return out;
    case 8: {
      if (!f.series.some((s) => s.code === 'ar_invoice_document' && s.status === 'active'))
        out.push('No invoice number series (ar_invoice_document) has been set up');
      if (f.formats.length === 0) out.push('No billing format has been set up');
      if (!f.invoice.brand_colour) out.push('Invoice branding (a brand colour) has not been set');
      if (f.invoice.default_payment_terms_days === null)
        out.push('Default payment terms have not been set');
      const methods = f.invoice.accepted_payment_methods;
      if (!methods?.length)
        out.push('No accepted payment method (bank transfer or Stripe) has been chosen');
      if (methods?.includes('stripe'))
        out.push(
          'Stripe is an accepted payment method but Stripe is not set up (no clearing account)',
        );
      if (methods?.includes('bank_transfer') && !f.remittance)
        out.push('No remittance bank account has been chosen for bank transfer');
      return out;
    }
    case 9:
      if (f.done.get(9)?.outcome === 'no_history' || f.opening) return out;
      return [
        'No opening balance has been posted, and the company has not declared that it has no history',
      ];
    case 10:
      // The signed-in Owner is an active Owner.
      if (!f.sod.set_at)
        out.push('Approval thresholds (segregation-of-duties settings) have not been saved');
      return out;
    default:
      return out;
  }
}

const masked = (a: BankAccount | undefined) =>
  a && {
    id: a.id,
    name: a.name,
    bsb: a.bsb,
    account_name: a.account_name,
    account_number: a.account_number,
    currency: a.currency,
    status: a.status,
  };

async function fakeApi(page: Page, who: Who): Promise<Fake> {
  const f: Fake = {
    who,
    errors: [],
    writes: [],
    keys: [],
    completions: [],
    done: new Map(),
    company: { legal_name: null, abn: null, base_currency: 'AUD', fiscal_years: [] },
    tax: { settings: null, codes: [] },
    accounts: [],
    salesforce: { connected: false, trigger: false, parties: 0, products: 0 },
    series: [],
    formats: [],
    invoice: {
      brand_colour: null,
      brand_accent_colour: null,
      default_payment_terms_days: null,
      accepted_payment_methods: null,
      has_logo: false,
    },
    remittance: null,
    changes: [],
    opening: false,
    sod: {
      small_team_mode: false,
      thresholds: {
        bill_self_approval: '1000.0000',
        credit_note_self_approval: '1000.0000',
        journal_approval: '5000.0000',
        batch_two_releasers: '10000.0000',
      },
      report_timezone: 'Australia/Sydney',
      set_at: null,
      placeholder_defaults: true,
    },
  };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (400|401|403|404|409|422|503)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const open = () => {
    for (let n = 1; n <= 10; n++) if (!f.done.has(n)) return n;
    return 11;
  };
  const step = (n: number) => {
    const d = f.done.get(n);
    const miss = missing(f, n);
    const o = open();
    return {
      step: n,
      title: TITLES[n - 1],
      status: d ? 'complete' : n === o ? 'in_progress' : 'not_started',
      locked: n > o,
      valid: miss.length === 0,
      missing: miss,
      outcome: d?.outcome ?? null,
      reason: d?.reason ?? null,
      completed_at: d?.at ?? null,
      completed_by: d?.by ?? null,
    };
  };
  const pendingOf = () => f.changes.find((c) => c.status === 'requested') ?? null;
  const changeView = (c: Change) => ({
    id: c.id,
    company_id: CO,
    status: c.status,
    replayed: false,
    bank_account: masked(f.accounts.find((a) => a.id === c.target)) ?? null,
    previous_bank_account: masked(f.accounts.find((a) => a.id === c.previous)) ?? null,
    requested_by: c.requested_by,
    requested_at: c.requested_at,
    decided_by: c.decided_by,
    decided_at: c.decided_at,
    reason: c.reason,
  });

  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|companies|setup|sod|accounts|posting-profiles|sync-issues)(\/|$)/.test(
        url.pathname,
      ),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      const method = req.method();
      const me = ME[f.who];
      const perms: readonly string[] = ROLE_TEMPLATES[me.role].permissions;
      const need = (p: string) =>
        perms.includes(p) ? null : send(route, 403, { error: 'forbidden', permission: p });
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: me.user_id,
          display_name: me.display_name,
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: [me.role], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co', base_currency: 'AUD' }]);

      if (method === 'GET') {
        if (path === '/accounts')
          return (
            need('gl.account.read') ??
            send(route, 200, {
              companies: [{ id: CO, name: 'Harbour & Co', base_currency: 'AUD' }],
              accounts: ACCOUNTS,
            })
          );
        if (path === '/sync-issues')
          return need('sync.issues.read') ?? send(route, 200, { issues: [], next_after: null });
        const denied = need(
          path === '/setup/opening-balances' ? 'settings.chart.manage' : 'settings.read',
        );
        if (denied) return denied;
        if (path === '/sod/settings') return send(route, 200, f.sod);
        expect(url.searchParams.get('company_id')).toBe(CO);
        if (path === '/setup/wizard')
          return send(route, 200, {
            company_id: CO,
            as_of: TODAY,
            complete: open() === 11,
            steps: TITLES.map((_, i) => step(i + 1)),
          });
        if (path === '/setup/company')
          return send(route, 200, {
            company_id: CO,
            name: 'Harbour & Co',
            ...f.company,
            base_currency_locked: f.opening,
          });
        if (path === '/setup/tax')
          return send(route, 200, { company_id: CO, as_of: TODAY, ...f.tax });
        if (path === '/setup/bank-accounts')
          return send(route, 200, {
            company_id: CO,
            base_currency: 'AUD',
            kms_configured: true,
            accounts: f.accounts,
            gl_accounts: BANK_GL.map((g) => ({
              id: g.id,
              code: g.code,
              name: g.name,
              currency: null,
              in_use: f.accounts.some((a) => a.status === 'active' && a.gl_account_id === g.id),
            })),
          });
        if (path === '/posting-profiles/matrix')
          return send(route, 200, {
            company_id: CO,
            as_of: TODAY,
            parties: PARTIES,
            products: PRODUCTS,
            cells: cells(f),
            choices: CHOICES,
          });
        if (path === '/setup/billing')
          return send(route, 200, {
            company_id: CO,
            series: [...f.series].sort((a, b) => a.code.localeCompare(b.code)),
            formats: f.formats,
            invoice: f.invoice,
            stripe: null,
            clearing_accounts: [ref('1210')].filter(Boolean),
            fee_accounts: [],
            payout_accounts: [],
            stripe_parties: [],
          });
        if (path === '/setup/remittance-account') {
          const p = pendingOf();
          return send(route, 200, {
            account: masked(f.accounts.find((a) => a.id === f.remittance)) ?? null,
            pending: p && changeView(p),
          });
        }
        if (path === '/setup/opening-balances')
          return f.opening
            ? send(route, 200, POSTED)
            : send(route, 404, { error: 'no_opening_balance' });
        return send(route, 404, { error: 'not_found' });
      }

      const body = req.postDataJSON() as Record<string, unknown>;
      const key = req.headers()['idempotency-key'] ?? '';
      f.writes.push([method, path]);
      // The journal preview writes nothing and carries no key; every other write needs one.
      if (path !== '/setup/opening-balances/preview') {
        f.keys.push(key);
        if (key.length < 8) return send(route, 400, { error: 'idempotency_key_required' });
      }
      const now = `${TODAY}T0${String(f.writes.length % 10)}:00:00.000Z`;

      // Approval amounts are tenant-wide (no company_id).
      if (path === '/sod/settings' && method === 'POST') {
        const denied = need('settings.sod.manage');
        if (denied) return denied;
        const t = body['thresholds'] as Record<string, string>;
        f.sod = {
          small_team_mode: body['small_team_mode'] as boolean,
          thresholds: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, fixed4(v)])),
          report_timezone: body['report_timezone'] as string,
          set_at: now,
          placeholder_defaults: false,
        };
        return send(route, 201, f.sod);
      }
      expect(body['company_id']).toBe(CO);

      const wizard = /^\/setup\/wizard\/steps\/(\d+)\/complete$/.exec(path);
      if (wizard && method === 'POST') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        const n = Number(wizard[1]);
        const reason = (body['no_history_reason'] as string | undefined)?.trim();
        if (n > open())
          return send(route, 409, {
            error: 'STEP_LOCKED',
            message: `step ${String(n)} is locked: complete step ${String(open())} first`,
          });
        const miss = missing(f, n);
        if (reason === undefined && miss.length > 0)
          return send(route, 422, {
            error: 'STEP_INVALID',
            message: `step ${String(n)} (${TITLES[n - 1] ?? ''}) is not ready`,
            missing: miss,
          });
        f.completions.push(n);
        f.done.set(n, {
          outcome: reason === undefined ? 'validated' : 'no_history',
          reason: reason ?? null,
          at: now,
          by: me.user_id,
        });
        return send(route, 201, { ...step(n), replayed: false });
      }

      if (path === '/setup/company' && method === 'PUT') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        Object.assign(f.company, {
          legal_name: body['legal_name'],
          abn: String(body['abn']).replace(/\s+/g, ''),
          base_currency: body['base_currency'],
        });
        return send(route, 200, {
          company_id: CO,
          name: 'Harbour & Co',
          ...f.company,
          base_currency_locked: false,
          changed: true,
        });
      }
      if (path === '/setup/company/fiscal-years' && method === 'POST') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        const m = /^(\d{4})-(\d{2})-01$/.exec(String(body['start']));
        const y = Number(m?.[1]);
        const end = `${String(m?.[2] === '01' ? y : y + 1)}-${MONTH_END[m?.[2] ?? ''] ?? '??'}`;
        const fy = {
          label: `FY${end.slice(0, 4)}`,
          start_date: String(body['start']),
          end_date: end,
        };
        f.company.fiscal_years.push(fy);
        return send(route, 201, { ...fy, periods: 12, replayed: false });
      }
      if (path === '/setup/tax' && method === 'PUT') {
        const denied = need('settings.tax.manage');
        if (denied) return denied;
        f.tax.settings = {
          effective_from: String(body['effective_from']),
          gst_basis: String(body['gst_basis']),
          bas_frequency: String(body['bas_frequency']),
          credit_note_bas: String(body['credit_note_bas']),
        };
        return send(route, 200, { settings: f.tax.settings, changed: true });
      }
      if (path === '/setup/tax/codes/standard' && method === 'POST') {
        const denied = need('settings.tax.manage');
        if (denied) return denied;
        const inserted = f.tax.codes.length === 0 ? STANDARD_CODES.length : 0;
        f.tax.codes = [...STANDARD_CODES];
        return send(route, inserted ? 201 : 200, { inserted });
      }
      if (path === '/setup/bank-accounts' && method === 'POST') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        const gl = BANK_GL.find((g) => g.id === body['gl_account_id']);
        if (!gl) return send(route, 404, { error: 'UNKNOWN_GL_ACCOUNT' });
        const number = String(body['account_number']).replace(/\s+/g, '');
        const digits = String(body['bsb']).replace(/[\s-]/g, '');
        const opt = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : null);
        const account: BankAccount = {
          id: id(0x18690 + f.accounts.length),
          name: String(body['name']).trim(),
          gl_account_id: gl.id,
          gl_account_code: gl.code,
          gl_account_name: gl.name,
          currency: String(body['currency']),
          bsb: `${digits.slice(0, 3)}-${digits.slice(3)}`,
          account_name: String(body['account_name']).trim(),
          account_number: `***${number.slice(-3)}`,
          apca_user_id: opt('apca_user_id'),
          aba_user_name: opt('aba_user_name'),
          aba_fi_mnemonic: opt('aba_fi_mnemonic'),
          status: 'active',
          ...ZONE,
          statement_timezone: String(body['statement_timezone'] ?? 'Australia/Sydney'),
        };
        f.accounts.push(account);
        return send(route, 201, { account, replayed: false });
      }
      if (path === '/setup/billing/series' && method === 'PUT') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        const s: Series = {
          code: String(body['code']),
          prefix: String(body['prefix']),
          pad_width: Number(body['pad_width']),
          next_number: pad(String(body['prefix']), 1, Number(body['pad_width'])),
          issued: false,
          status: 'active',
        };
        f.series = [...f.series.filter((x) => x.code !== s.code), s];
        return send(route, 200, { series: s, changed: true });
      }
      if (path === '/setup/billing/formats/standard' && method === 'POST') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        const inserted = f.formats.length === 0 ? STANDARD_FORMATS.length : 0;
        f.formats = [...STANDARD_FORMATS];
        return send(route, inserted ? 201 : 200, { inserted });
      }
      if (path === '/setup/billing/invoice' && method === 'PUT') {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        f.invoice = {
          ...f.invoice,
          brand_colour: String(body['brand_colour']).toUpperCase(),
          default_payment_terms_days: Number(body['default_payment_terms_days']),
          accepted_payment_methods: (body['accepted_payment_methods'] as string[]).slice().sort(),
        };
        return send(route, 200, { invoice: f.invoice, changed: true });
      }
      const change = /^\/setup\/remittance-account\/changes\/([^/]+)(?:\/(approve|reject))?$/.exec(
        path,
      );
      if (change) {
        const denied = need('settings.setup.manage');
        if (denied) return denied;
        const changeId = change[1] ?? '';
        if (!change[2] && method === 'PUT') {
          const target = body['bank_account_id'] as string | null;
          if (!f.accounts.some((a) => a.id === target))
            return send(route, 404, { error: 'BANK_ACCOUNT_NOT_FOUND' });
          const c: Change = {
            id: changeId,
            target,
            previous: f.remittance,
            status: 'requested',
            requested_by: me.user_id,
            requested_at: now,
            decided_by: null,
            decided_at: null,
            reason: null,
          };
          f.changes.push(c);
          return send(route, 201, changeView(c));
        }
        const c = f.changes.find((x) => x.id === changeId);
        if (!c || c.status !== 'requested' || change[2] !== 'approve')
          return send(route, 409, { error: 'NOT_PENDING', message: 'not pending' });
        // Maker-checker (ADR-0080): the person who asked cannot approve.
        if (c.requested_by === me.user_id)
          return send(route, 403, {
            error: 'sod_violation',
            rule: 'SOD_REMITTANCE_SELF_APPROVAL',
            small_team_exception_required: false,
          });
        Object.assign(c, { status: 'approved', decided_by: me.user_id, decided_at: now });
        f.remittance = c.target;
        return send(route, 200, changeView(c));
      }
      if (path === '/setup/opening-balances/preview' && method === 'POST')
        return need('settings.chart.manage') ?? send(route, 200, PREVIEW);
      if (path === '/setup/opening-balances' && method === 'POST') {
        const denied = need('settings.chart.manage');
        if (denied) return denied;
        f.opening = true;
        return send(route, 201, { ...POSTED, replayed: false });
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

// ---- Page helpers -----------------------------------------------------------------------------

async function assertPage(page: Page, width: number) {
  await page.evaluate(() => document.fonts.ready);
  expect((await page.title()).trim()).not.toBe('');
  await expect(page.locator('main')).toHaveCount(1);
  await expect(page.locator('h1')).toHaveCount(1);
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
  expect(await page.evaluate(genericnessProbe)).toEqual({
    shadows: [],
    bigRadius: [],
    caps: [],
    purple: [],
    dots: 0,
    arrows: 0,
  });
  expect(await page.locator('main .primary').count()).toBeLessThanOrEqual(1);
  // Masked everywhere (design §6.6): the clear account number is never on the page.
  expect(await page.content()).not.toContain(CLEAR_NUMBER);
}

const stepItem = (page: Page, n: number) =>
  page
    .getByRole('list', { name: 'Setup steps' })
    .getByRole('listitem')
    .filter({
      has: page.getByRole('heading', { level: 3, name: new RegExp(`^Step ${String(n)}:`) }),
    });
const region = (page: Page, name: string) => page.getByRole('region', { name });

/** From any screen a step links to, back to the wizard by the screen's own link (SS-PLAT-362). */
async function backToWizard(page: Page) {
  await page.getByRole('link', { name: /^Back to (Set up your company|the setup steps)$/ }).click();
  await expect(page).toHaveURL(/\/settings\/setup$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Set up your company' })).toBeVisible();
}

async function complete(page: Page, n: number) {
  await page
    .getByRole('button', { name: `Complete step ${String(n)}: ${TITLES[n - 1] ?? ''}` })
    .click();
  await expect(stepItem(page, n)).toContainText('Done');
  if (n < 10) await expect(stepItem(page, n + 1)).toContainText('Open now');
}

const OPERATING_OPTION = 'Operating: BSB 062-000, account ending 678';

// ---- The journey -------------------------------------------------------------------------------

for (const width of [1440, 390]) {
  test(`SS-PLAT-360: a fresh AU company completes all ten setup steps through the settings screens @ ${String(width)} [T-0182]`, async ({
    page,
    evidence,
  }) => {
    test.setTimeout(240_000);
    const wide = width > 600;
    /** Every step is evidenced at 1440; the key steps also at 390. */
    const shot = async (scenario: string, slug: string, key = false) => {
      await assertPage(page, width);
      if (wide || key) await evidence(scenario, `${slug}-${String(width)}`);
    };
    const f = await fakeApi(page, 'owner');
    await page.setViewportSize({ width, height: wide ? 900 : 844 });

    // The Owner starts from Settings.
    await page.goto(`${origin}/settings`);
    await page.getByRole('link', { name: 'Set up your company' }).click();
    await expect(page.getByText('0 of 10 steps done. Now: step 1, Company details.')).toBeVisible();
    await expect(stepItem(page, 1)).toContainText('The legal name is missing');
    await expect(stepItem(page, 1)).toContainText('The ABN is missing');
    await expect(page.getByRole('button', { name: /^Complete step/ })).toHaveCount(0);
    await shot('SS-PLAT-360', 'wizard-fresh-company', true);

    // Step 1: Company details.
    await stepItem(page, 1).getByRole('link', { name: 'Company details' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Company details' })).toBeVisible();
    await page.getByLabel('Legal name').fill('Harbour & Co Pty Ltd');
    await page.getByLabel('ABN').fill('51 824 753 556');
    await expect(page.getByLabel('Base currency')).toHaveValue('AUD');
    await page.getByRole('button', { name: 'Save company details' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Company details saved.' }),
    ).toBeVisible();
    await page.getByLabel('First month').selectOption({ label: 'July' });
    await page.getByLabel('Year it starts').fill('2026');
    await page.getByRole('button', { name: 'Add financial year' }).click();
    await expect(page.getByRole('table', { name: 'Financial years' })).toContainText('FY2027');
    await shot('SS-PLAT-360', 'step-1-company-details');
    await backToWizard(page);
    await expect(stepItem(page, 1)).toContainText('Nothing is missing');
    await complete(page, 1);
    expect(f.company.abn).toBe(VALID_ABN);

    // Step 2: the AU template's chart, with every system role bound.
    await expect(stepItem(page, 2)).toContainText('Nothing is missing');
    await stepItem(page, 2).getByRole('link', { name: 'Chart of accounts' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Chart of accounts' })).toBeVisible();
    await expect(page.getByRole('row', { name: /Trade debtors/ })).toContainText('AR_CONTROL');
    await shot('SS-PLAT-360', 'step-2-chart-of-accounts');
    await backToWizard(page);
    await complete(page, 2);

    // Step 3: Tax settings, with credit notes as ATO adjustments (accruals only, ADR-0124).
    await expect(stepItem(page, 3)).toContainText(`No tax code is in force on ${TODAY}`);
    await stepItem(page, 3).getByRole('link', { name: 'Tax settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Tax settings' })).toBeVisible();
    await page.getByRole('radio', { name: /^Accrual basis/ }).check();
    await page.getByRole('radio', { name: /^Quarterly/ }).check();
    await page
      .getByRole('group', { name: 'How credit notes show on the BAS' })
      .getByRole('radio', { name: /^ATO adjustment/ })
      .check();
    await page.getByLabel('Applies from').fill('2026-07');
    await page.getByRole('button', { name: 'Save tax settings' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Tax settings saved.' })).toBeVisible();
    await page.getByRole('button', { name: 'Add the standard Australian tax codes' }).click();
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: `${String(STANDARD_CODES.length)} tax codes added.` }),
    ).toBeVisible();
    await expect(page.getByRole('table', { name: 'Tax codes' })).toContainText('GST-FREE-EXPORT');
    await shot('SS-PLAT-360', 'step-3-tax-settings', true);
    expect(f.tax.settings).toEqual({
      effective_from: '2026-07-01',
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      credit_note_bas: 'ato_adjustment',
    });
    await backToWizard(page);
    await complete(page, 3);

    // Step 4: Bank accounts, with the ABA details batch payments need; the number is masked.
    await expect(stepItem(page, 4)).toContainText('No bank account has been added');
    await stepItem(page, 4).getByRole('link', { name: 'Bank accounts' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Bank accounts' })).toBeVisible();
    await page.getByLabel('GL account').selectOption({ label: '1010 Operating account' });
    await page.getByLabel('Name', { exact: true }).fill('Operating');
    await page.getByLabel('BSB').fill('062 000');
    await page.getByLabel('Account number').fill(CLEAR_NUMBER);
    await page.getByLabel('Account name').fill('Harbour & Co Pty Ltd');
    await page.getByLabel('APCA user id (optional)').fill('123456');
    await page.getByLabel('ABA user name (optional)').fill('HARBOUR CO');
    await page.getByLabel('Bank mnemonic (optional)').fill('CBA');
    await page.getByRole('button', { name: 'Add bank account' }).click();
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: 'Operating added: BSB 062-000, account ending 678.' }),
    ).toBeVisible();
    await shot('SS-PLAT-360', 'step-4-bank-accounts');
    await backToWizard(page);
    await complete(page, 4);

    // Step 5 links to the Salesforce connection screen (T-0518); Check again reads it afresh.
    await expect(stepItem(page, 5)).toContainText('Salesforce is not connected');
    await expect(stepItem(page, 5)).toContainText(
      'upload it to your External Client App in Salesforce, then check and connect',
    );
    await expect(
      stepItem(page, 5).getByRole('link', { name: 'Salesforce connection' }),
    ).toHaveAttribute('href', '/settings/salesforce');
    await shot('SS-PLAT-361', 'step-5-salesforce-not-connected', true);
    // The Owner connects the org and chooses what starts an invoice (faked here).
    f.salesforce.connected = true;
    f.salesforce.trigger = true;
    await stepItem(page, 5).getByRole('button', { name: 'Check again' }).click();
    await expect(stepItem(page, 5)).toContainText('Nothing is missing');
    await complete(page, 5);
    await expect(stepItem(page, 6)).toContainText('No product has been imported from Salesforce');
    await stepItem(page, 6).getByRole('link', { name: 'Salesforce sync issues' }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Salesforce sync issues' }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Nothing needs a person' })).toBeVisible();
    // The first import arrives: accounts and products from Salesforce.
    f.salesforce.parties = 12;
    f.salesforce.products = 5;
    await shot('SS-PLAT-361', 'step-6-sync-issues-empty');
    // Back on the steps, the wizard is read afresh: the import is seen without Check again.
    await backToWizard(page);
    await expect(stepItem(page, 6)).toContainText('Nothing is missing');
    await complete(page, 6);

    // Step 7: the posting-profile matrix of the AU template has no gaps.
    await expect(stepItem(page, 7)).toContainText('Gap check: no gaps');
    await stepItem(page, 7).getByRole('link', { name: 'Posting profiles' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Posting profiles' })).toBeVisible();
    await expect(
      page.getByText('No gaps: every combination has an account and a tax code.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /^Fill the gap/ })).toHaveCount(0);
    await shot('SS-PLAT-360', 'step-7-posting-profiles-no-gaps', true);
    await backToWizard(page);
    await complete(page, 7);

    // Step 8: Numbering and billing; bank transfer needs the remittance account.
    await stepItem(page, 8).getByRole('link', { name: 'Numbering and billing' }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Numbering and billing' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Save invoice numbering' }).click();
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: 'Invoice numbering saved: the next is INV-000001.' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Save credit note numbering' }).click();
    await expect(page.getByText('The first credit note will be CN-000001.')).toBeVisible();
    await page.getByRole('button', { name: 'Add the standard billing formats' }).click();
    await expect(page.getByRole('table', { name: 'Billing formats' })).toContainText(
      'Standard invoice',
    );
    await page.getByLabel('Brand colour').fill('#0a5c8a');
    await page.getByLabel('Payment terms (days)').fill('14');
    await page.getByRole('checkbox', { name: /^Bank transfer/ }).check();
    await page.getByRole('button', { name: 'Save invoice settings' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Invoice settings saved.' }),
    ).toBeVisible();
    await shot('SS-PLAT-360', 'step-8-numbering-and-billing');
    await backToWizard(page);
    await expect(stepItem(page, 8)).toContainText(
      'No remittance bank account has been chosen for bank transfer',
    );
    await stepItem(page, 8).getByRole('link', { name: 'Numbering and billing' }).click();
    await page.getByRole('link', { name: 'Remittance account' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Remittance account' })).toBeVisible();
    await page
      .getByLabel('Bank account to print on invoices')
      .selectOption({ label: OPERATING_OPTION });
    await page.getByRole('button', { name: 'Ask for this change' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Change asked for.' })).toBeVisible();
    await expect(region(page, 'Waiting for approval')).toContainText(
      'You asked for this change, so you can’t approve it',
    );
    await shot('SS-PLAT-360', 'step-8-remittance-requested');
    // Fran, the Finance Admin, approves it: a second person (ADR-0080).
    f.who = 'fa';
    await page.reload();
    const pending = region(page, 'Waiting for approval');
    await expect(pending).toContainText('Asked by someone else');
    await pending.getByRole('button', { name: 'Approve this change' }).click();
    await expect(
      page.getByRole('status').filter({
        hasText: `Approved. Invoices now print ${OPERATING_OPTION}.`,
      }),
    ).toBeVisible();
    await shot('SS-PLAT-360', 'step-8-remittance-approved');
    f.who = 'owner';
    await page.reload();
    await expect(region(page, 'On your invoices')).toContainText(OPERATING_OPTION);
    await page.getByRole('link', { name: 'Back to Numbering and billing' }).click();
    await backToWizard(page);
    await expect(stepItem(page, 8)).toContainText('Nothing is missing');
    await complete(page, 8);

    // Step 9: the opening balance, previewed by the engine and posted once.
    await stepItem(page, 9).getByRole('link', { name: 'Opening balances' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Opening balances' })).toBeVisible();
    await page.getByLabel('Conversion date').fill('2026-11-01');
    await page.getByLabel(/^Trial balance/).setInputFiles({
      name: 'trial-balance.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(TB, 'utf8'),
    });
    await page.getByRole('button', { name: 'Show the journal' }).click();
    const journal = page.getByRole('table', { name: 'Journal preview' });
    await expect(journal.locator('tfoot')).toContainText('Balanced');
    await expect(journal.locator('tfoot')).toContainText('17,400.00');
    await expect(journal).toContainText('Retained earnings');
    await shot('SS-PLAT-360', 'step-9-opening-balance-preview', true);
    await page.getByRole('button', { name: 'Post the opening balance' }).click();
    await expect(
      page.getByRole('heading', { name: 'The opening balance is posted' }),
    ).toBeVisible();
    await expect(page.getByText(/Journal OB-000001, dated 31 Oct 2026/)).toBeVisible();
    await shot('SS-PLAT-360', 'step-9-opening-balance-posted');
    await backToWizard(page);
    await complete(page, 9);

    // Step 10: the Owner saves the approval amounts.
    await expect(stepItem(page, 10)).toContainText(
      'Approval thresholds (segregation-of-duties settings) have not been saved',
    );
    await stepItem(page, 10).getByRole('link', { name: 'Approval amounts' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Approval amounts' })).toBeVisible();
    await page.getByLabel('Reason for the change').fill('First approval amounts for Harbour & Co');
    await page.getByRole('button', { name: 'Save approval amounts' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Approval amounts saved.' }),
    ).toBeVisible();
    await shot('SS-PLAT-360', 'step-10-approval-amounts');
    await backToWizard(page);
    await complete(page, 10);

    await expect(page.getByText('Setup is complete: all 10 steps are done.')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Complete step/ })).toHaveCount(0);
    await shot('SS-PLAT-360', 'wizard-setup-complete', true);

    // Once setup is complete, the everyday screens no longer point back to it (SS-PLAT-362).
    await stepItem(page, 2).getByRole('link', { name: 'Chart of accounts' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Chart of accounts' })).toBeVisible();
    await expect(page.getByRole('row', { name: /Trade debtors/ })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to the setup steps' })).toHaveCount(0);
    await shot('SS-PLAT-362', 'chart-after-setup-no-back-link', true);

    expect(f.completions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect([...f.done.values()].every((d) => d.outcome === 'validated')).toBe(true);
    // Every write carried its own Idempotency-Key.
    expect(new Set(f.keys).size).toBe(f.keys.length);
    expect(f.writes.filter(([, p]) => !p.startsWith('/setup/wizard/'))).toEqual([
      ['PUT', '/setup/company'],
      ['POST', '/setup/company/fiscal-years'],
      ['PUT', '/setup/tax'],
      ['POST', '/setup/tax/codes/standard'],
      ['POST', '/setup/bank-accounts'],
      ['PUT', '/setup/billing/series'],
      ['PUT', '/setup/billing/series'],
      ['POST', '/setup/billing/formats/standard'],
      ['PUT', '/setup/billing/invoice'],
      [
        'PUT',
        expect.stringMatching(/^\/setup\/remittance-account\/changes\/[^/]+$/) as unknown as string,
      ],
      [
        'POST',
        expect.stringMatching(
          /^\/setup\/remittance-account\/changes\/[^/]+\/approve$/,
        ) as unknown as string,
      ],
      ['POST', '/setup/opening-balances/preview'],
      ['POST', '/setup/opening-balances'],
      ['POST', '/sod/settings'],
    ]);
    expect(f.errors).toEqual([]);
  });
}
