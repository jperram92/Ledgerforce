/**
 * Code-based TanStack Router routes (RQ-0025 F1, DL-0110): `/sign-in` outside the shell; a pathless
 * layout route `shell` holding the sections and a catch-all not-found. No path starts with `/auth`
 * or `/t/`, which belong to the API on the same origin.
 */
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
} from '@tanstack/react-router';
import { AuditLogPage } from './admin/AuditLogPage.tsx';
import { AUDIT_FILTER_KEYS, type AuditQuery } from './admin/client.ts';
import { ControlExceptionsPage } from './admin/ControlExceptionsPage.tsx';
import { UserPage } from './admin/UserPage.tsx';
import { UsersPage } from './admin/UsersPage.tsx';
import { MatchPage } from './bank/MatchPage.tsx';
import { ReportPage } from './bank/ReportPage.tsx';
import { StatementsPage } from './bank/StatementsPage.tsx';
import { TransactionPage } from './bank/TransactionPage.tsx';
import { ClosePage } from './close/ClosePage.tsx';
import { ChartPage } from './gl/ChartPage.tsx';
import { JournalFormPage } from './gl/JournalFormPage.tsx';
import { JournalPage } from './gl/JournalPage.tsx';
import { isJournalStatus, JournalsPage } from './gl/JournalsPage.tsx';
import type { JournalStatus } from './gl/client.ts';
import { NotFoundPage, SectionPage } from './pages.tsx';
import { SECTIONS } from './sections.ts';
import { OpeningBalancesPage } from './setup/OpeningBalancesPage.tsx';
import { PostingProfilesPage } from './setup/PostingProfilesPage.tsx';
import { WizardPage } from './setup/WizardPage.tsx';
import { CompanySettingsPage } from './settings/CompanySettingsPage.tsx';
import { TaxSettingsPage } from './settings/TaxSettingsPage.tsx';
import { BankAccountsPage } from './settings/BankAccountsPage.tsx';
import { RemittanceAccountPage } from './settings/RemittanceAccountPage.tsx';
import { SalesforceConnectionPage } from './settings/SalesforceConnectionPage.tsx';
import { BillingSettingsPage } from './settings/BillingSettingsPage.tsx';
import { ApprovalSettingsPage } from './settings/ApprovalSettingsPage.tsx';
import { BillsMailboxPage } from './settings/BillsMailboxPage.tsx';
import { Shell } from './Shell.tsx';
import { sameOriginReturnPath } from './return-to.ts';
import { everyKey } from './search.ts';
import { SignInPage, type SignInReason } from './SignIn.tsx';
import { inboxSearch } from './sync/logic.ts';
import { SecurityNoticesPage } from './notices/SecurityNoticesPage.tsx';
import { SyncIssuePage } from './sync/SyncIssuePage.tsx';
import { SyncIssuesPage } from './sync/SyncIssuesPage.tsx';
import { BatchesPage } from './sales/BatchesPage.tsx';
import { BatchPage } from './sales/BatchPage.tsx';
import { InvoicePage } from './sales/InvoicePage.tsx';
import { InvoicesPage } from './sales/InvoicesPage.tsx';
import { CreditNotePage } from './sales/CreditNotePage.tsx';
import { ReceiptsPage } from './sales/ReceiptsPage.tsx';
import { BillFormPage } from './purchases/BillFormPage.tsx';
import { BillPage } from './purchases/BillPage.tsx';
import { BillsPage } from './purchases/BillsPage.tsx';
import { InboxCodePage, InboxPage } from './purchases/InboxPage.tsx';
import { BankDetailsPage } from './purchases/BankDetailsPage.tsx';
import { PaymentBatchPage } from './purchases/PaymentBatchPage.tsx';
import { PaymentBatchesPage } from './purchases/PaymentBatchesPage.tsx';
import { AgedPage } from './reports/AgedPage.tsx';
import { BasPreparationPage } from './reports/BasPreparationPage.tsx';
import { BalanceSheetPage } from './reports/BalanceSheetPage.tsx';
import { GlDetailPage } from './reports/GlDetailPage.tsx';
import { dayParam, glDetailSearch, rangeSearch } from './reports/logic.ts';
import { ProfitAndLossPage } from './reports/ProfitAndLossPage.tsx';
import { TrialBalancePage } from './reports/TrialBalancePage.tsx';

const rootRoute = createRootRoute({ component: Outlet });

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'sign-in',
  // `return_to` (T-0441, DL-1608): kept only as a same-origin relative path (review I-4).
  validateSearch: everyKey(
    ['reason', 'return_to'],
    (search): { reason?: SignInReason; return_to?: string } => {
      const returnTo = sameOriginReturnPath(search['return_to']);
      return {
        ...(search['reason'] === 'signed-out' || search['reason'] === 'expired'
          ? { reason: search['reason'] }
          : {}),
        ...(returnTo === null ? {} : { return_to: returnTo }),
      };
    },
  ),
  component: function SignInRoute() {
    const { reason, return_to: raw } = signInRoute.useSearch();
    // Checked again here (defence in depth; everyKey already overrides a dropped key, T-0462).
    const returnTo = sameOriginReturnPath(raw) ?? undefined;
    return <SignInPage reason={reason} returnTo={returnTo} />;
  },
});

const shellRoute = createRoute({ getParentRoute: () => rootRoute, id: 'shell', component: Shell });

const sectionRoutes = SECTIONS.map((section) =>
  createRoute({
    getParentRoute: () => shellRoute,
    path: section.path,
    component: () => <SectionPage section={section} />,
  }),
);

// Administration (T-0093): people and roles under Settings; the control-exceptions report and
// the audit log under Reports (IA §2, S19).
const usersRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/users',
  component: UsersPage,
});

const userRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/users/$userId',
  component: function UserRoute() {
    const { userId } = userRoute.useParams();
    return <UserPage key={userId} userId={userId} />;
  },
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const exceptionsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/control-exceptions',
  validateSearch: everyKey(['week'], (search): { week?: string } =>
    typeof search['week'] === 'string' && DAY.test(search['week']) ? { week: search['week'] } : {},
  ),
  component: function ExceptionsRoute() {
    const { week } = exceptionsRoute.useSearch();
    return <ControlExceptionsPage week={week} />;
  },
});

const auditRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/audit-log',
  validateSearch: everyKey(AUDIT_FILTER_KEYS, (search): AuditQuery => {
    const out: AuditQuery = {};
    for (const k of AUDIT_FILTER_KEYS) {
      const v = search[k];
      if (typeof v === 'string' && v !== '') out[k] = v;
    }
    return out;
  }),
  component: function AuditRoute() {
    return <AuditLogPage search={auditRoute.useSearch()} />;
  },
});

// Salesforce sync issues inbox (T-0092, RQ-0047 F1): under Settings until a Salesforce sync area
// joins the navigation (P14).
const syncIssuesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/sync-issues',
  validateSearch: everyKey(['status', 'after'], inboxSearch),
  component: function SyncIssuesRoute() {
    return <SyncIssuesPage search={syncIssuesRoute.useSearch()} />;
  },
});

const syncIssueRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/sync-issues/$issueId',
  component: function SyncIssueRoute() {
    const { issueId } = syncIssueRoute.useParams();
    return <SyncIssuePage key={issueId} issueId={issueId} />;
  },
});

// Failed security notices (T-0209, ADR-0097): an administrator list under Settings, not Sync issues.
const securityNoticesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/security-notices',
  component: SecurityNoticesPage,
});

// Setup wizard (T-0091, DL-0600): under Settings; the API owns /setup/wizard on the same origin.
const setupRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/setup',
  component: WizardPage,
});

// Settings screens for wizard steps 1 and 3 (T-0176, ADR-0081); the API owns /setup/company and
// /setup/tax on the same origin.
const companySettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/company',
  component: CompanySettingsPage,
});
const taxSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/tax',
  component: TaxSettingsPage,
});
// Bank accounts, wizard step 4 (T-0185, ADR-0084); the API owns /setup/bank-accounts.
const bankAccountsSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/bank-accounts',
  component: BankAccountsPage,
});
// Wizard steps 8 and 10 (T-0186, ADR-0085); the API owns /setup/billing and /sod/settings.
const billingSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/billing',
  component: BillingSettingsPage,
});
// The remittance account, part of wizard step 8 (T-0183, ADR-0080); the API owns
// /setup/remittance-account.
const remittanceSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/remittance-account',
  component: RemittanceAccountPage,
});
// Salesforce connection, wizard step 5 (T-0518, ADR-0151); the API owns /setup/salesforce.
const salesforceConnectionRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/salesforce',
  component: SalesforceConnectionPage,
});
// Bills mailbox (T-0237, ADR-0111); the API owns /setup/bills-mailbox and the OAuth callback
// sends the browser back here with ?mailbox=connected or ?mailbox_error=<code> (ADR-0105 rule 4).
const billsMailboxRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/bills-mailbox',
  validateSearch: everyKey(
    ['mailbox', 'mailbox_error'],
    (search): { mailbox?: string; mailbox_error?: string } => ({
      ...(search['mailbox'] === 'connected' ? { mailbox: 'connected' } : {}),
      ...(typeof search['mailbox_error'] === 'string' &&
      /^[a-z_]{1,40}$/.test(search['mailbox_error'])
        ? { mailbox_error: search['mailbox_error'] }
        : {}),
    }),
  ),
  component: function BillsMailboxRoute() {
    const search = billsMailboxRoute.useSearch();
    return <BillsMailboxPage search={search} />;
  },
});
const approvalSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/approvals',
  component: ApprovalSettingsPage,
});
// Opening balances, wizard step 9 (T-0177, DL-0651); the API owns /setup/opening-balances.
const openingBalancesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'settings/setup/opening-balances',
  component: OpeningBalancesPage,
});

// GL (T-0082, DL-0226): chart of accounts and manual journals under /accounting, listed on Reports.
const chartRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/chart',
  component: ChartPage,
});

// Posting-profile matrix (T-0188, IA S13, wizard step 7); the API owns /posting-profiles.
const postingProfilesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/posting-profiles',
  component: PostingProfilesPage,
});

// Month-end close checklist (T-0090, UC-10).
const closeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/close',
  validateSearch: everyKey(['period'], (search): { period?: string } =>
    typeof search['period'] === 'string' && search['period'] !== ''
      ? { period: search['period'] }
      : {},
  ),
  component: function CloseRoute() {
    const { period } = closeRoute.useSearch();
    return <ClosePage {...(period ? { periodId: period } : {})} />;
  },
});

// Bank reconciliation (T-0088, UC-08): the web owns /bank/*, the API serves /bank-rec (T-0149).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
interface BankSearch {
  account?: string;
  statement?: string;
  line?: string;
  closing?: string;
}
const bankSearch = everyKey(['account', 'statement', 'line', 'closing'], parseBankSearch);
function parseBankSearch(search: Record<string, unknown>): BankSearch {
  const out: BankSearch = {};
  for (const k of ['account', 'statement', 'line'] as const) {
    const v = search[k];
    if (typeof v === 'string' && UUID.test(v)) out[k] = v;
  }
  const c = search['closing'];
  if (typeof c === 'string' && /^-?\d{1,15}(\.\d{1,4})?$/.test(c)) out.closing = c;
  return out;
}
const opt = <K extends string>(k: K, v: string | undefined) =>
  (v === undefined ? {} : { [k]: v }) as Partial<Record<K, string>>;

const bankStatementsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'bank/statements',
  validateSearch: bankSearch,
  component: function BankStatementsRoute() {
    const { account } = bankStatementsRoute.useSearch();
    return <StatementsPage key={account ?? ''} {...opt('accountId', account)} />;
  },
});

const bankMatchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'bank/match',
  validateSearch: bankSearch,
  component: function BankMatchRoute() {
    const { account, statement } = bankMatchRoute.useSearch();
    return <MatchPage {...opt('accountId', account)} {...opt('statementId', statement)} />;
  },
});

const bankTransactionRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'bank/match/transaction',
  validateSearch: bankSearch,
  component: function BankTransactionRoute() {
    const { account, statement, line } = bankTransactionRoute.useSearch();
    return (
      <TransactionPage
        key={line ?? ''}
        {...opt('accountId', account)}
        {...opt('statementId', statement)}
        {...opt('lineId', line)}
      />
    );
  },
});

const bankReconciliationRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'bank/reconciliation',
  validateSearch: bankSearch,
  component: function BankReconciliationRoute() {
    const { account, statement, closing } = bankReconciliationRoute.useSearch();
    return (
      <ReportPage
        key={`${statement ?? ''}:${closing ?? ''}`}
        {...opt('accountId', account)}
        {...opt('statementId', statement)}
        {...opt('closing', closing)}
      />
    );
  },
});

const journalsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/journals',
  validateSearch: everyKey(['status'], (search): { status?: JournalStatus } =>
    isJournalStatus(search['status']) ? { status: search['status'] } : {},
  ),
  component: function JournalsRoute() {
    const { status } = journalsRoute.useSearch();
    return <JournalsPage status={status} />;
  },
});

const newJournalRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/journals/new',
  component: () => <JournalFormPage />,
});

const journalRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/journals/$journalId',
  component: function JournalRoute() {
    const { journalId } = journalRoute.useParams();
    return <JournalPage key={journalId} journalId={journalId} />;
  },
});

const editJournalRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'accounting/journals/$journalId/edit',
  component: function EditJournalRoute() {
    const { journalId } = editJournalRoute.useParams();
    return <JournalFormPage key={journalId} journalId={journalId} />;
  },
});

const notFoundRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '$',
  component: NotFoundPage,
});

const invoicesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'sales/invoices',
  component: () => <InvoicesPage />,
});

const invoiceRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'sales/invoices/$invoiceId',
  // `company_id` (T-0441, DL-1610): the company of a Salesforce PDF link's landing page.
  validateSearch: everyKey(['company_id'], (search): { company_id?: string } =>
    typeof search['company_id'] === 'string' && UUID.test(search['company_id'])
      ? { company_id: search['company_id'] }
      : {},
  ),
  component: function InvoiceRoute() {
    const { invoiceId } = invoiceRoute.useParams();
    const { company_id: companyId } = invoiceRoute.useSearch();
    return (
      <InvoicePage
        key={invoiceId}
        invoiceId={invoiceId}
        companyIdHint={
          typeof companyId === 'string' && UUID.test(companyId) ? companyId : undefined
        }
      />
    );
  },
});

// Receipts and credit notes (T-0085, UC-03, UC-11).
const receiptsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'sales/receipts',
  component: () => <ReceiptsPage />,
});

const uuidParam = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : undefined;

const creditNotesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'sales/credit-notes',
  validateSearch: everyKey(
    ['invoice', 'credit_note', 'refund'],
    (search): { invoice?: string; credit_note?: string; refund?: string } => {
      const invoice = uuidParam(search['invoice']);
      const note = uuidParam(search['credit_note']);
      const refund = uuidParam(search['refund']);
      return {
        ...(invoice ? { invoice } : {}),
        ...(note ? { credit_note: note } : {}),
        ...(refund ? { refund } : {}),
      };
    },
  ),
  component: function CreditNotesRoute() {
    const { invoice, credit_note, refund } = creditNotesRoute.useSearch();
    return (
      <CreditNotePage
        key={`${invoice ?? ''}:${credit_note ?? ''}:${refund ?? ''}`}
        {...(invoice ? { invoiceId: invoice } : {})}
        {...(credit_note ? { creditNoteId: credit_note } : {})}
        {...(refund ? { refundId: refund } : {})}
      />
    );
  },
});

// Batch billing (T-0084, UC-02): choose a period and preview; one run with its exception list.
const batchesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'sales/batches',
  component: () => <BatchesPage />,
});

const batchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'sales/batches/$batchId',
  component: function BatchRoute() {
    const { batchId } = batchRoute.useParams();
    return <BatchPage key={batchId} batchId={batchId} />;
  },
});

// Supplier bills (T-0086).
const billsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/bills',
  // ?coded=<bill id>: the bill just coded from the inbox (T-0136), announced on the list.
  validateSearch: everyKey(['coded'], (s): { coded?: string } =>
    typeof s['coded'] === 'string' && /^[0-9a-f-]{36}$/i.test(s['coded'])
      ? { coded: s['coded'] }
      : {},
  ),
  component: function BillsRoute() {
    const { coded } = billsRoute.useSearch();
    return <BillsPage {...(coded ? { coded } : {})} />;
  },
});

// Bills inbox (T-0136): emailed bills and coding one into a draft.
const inboxRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/inbox',
  component: () => <InboxPage />,
});

const inboxItemRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/inbox/$itemId',
  component: function InboxItemRoute() {
    const { itemId } = inboxItemRoute.useParams();
    return <InboxCodePage key={itemId} itemId={itemId} />;
  },
});

const newBillRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/bills/new',
  component: () => <BillFormPage />,
});

const billRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/bills/$billId',
  component: function BillRoute() {
    const { billId } = billRoute.useParams();
    return <BillPage key={billId} billId={billId} />;
  },
});

// Supplier payments (T-0087, UC-06): batch release with step-up, bank-detail verification.
const paymentBatchesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/payment-batches',
  component: () => <PaymentBatchesPage />,
});

const paymentBatchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/payment-batches/$batchId',
  component: function PaymentBatchRoute() {
    const { batchId } = paymentBatchRoute.useParams();
    return <PaymentBatchPage key={batchId} batchId={batchId} />;
  },
});

const bankDetailsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'purchases/bank-details',
  validateSearch: everyKey(['change'], (search): { change?: string } =>
    typeof search['change'] === 'string' && search['change'] !== ''
      ? { change: search['change'] }
      : {},
  ),
  component: function BankDetailsRoute() {
    const { change } = bankDetailsRoute.useSearch();
    return <BankDetailsPage {...(change ? { changeId: change } : {})} />;
  },
});

// Ledger reports (T-0089, DL-0450): the web app owns /reports/*, the API serves /gl, /ar, /ap.
const trialBalanceRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/trial-balance',
  validateSearch: everyKey(['from', 'to'], rangeSearch),
  component: function TrialBalanceRoute() {
    return <TrialBalancePage search={trialBalanceRoute.useSearch()} />;
  },
});

const profitAndLossRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/profit-and-loss',
  validateSearch: everyKey(['from', 'to'], rangeSearch),
  component: function ProfitAndLossRoute() {
    return <ProfitAndLossPage search={profitAndLossRoute.useSearch()} />;
  },
});

const balanceSheetRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/balance-sheet',
  validateSearch: everyKey(['as_at'], dayParam('as_at')),
  component: function BalanceSheetRoute() {
    return <BalanceSheetPage search={balanceSheetRoute.useSearch()} />;
  },
});

const glDetailRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/gl-detail',
  validateSearch: everyKey(['from', 'to', 'account_id', 'party_id'], glDetailSearch),
  component: function GlDetailRoute() {
    return <GlDetailPage search={glDetailRoute.useSearch()} />;
  },
});

const agedReceivablesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/aged-receivables',
  validateSearch: everyKey(['as_of'], dayParam('as_of')),
  component: function AgedReceivablesRoute() {
    return <AgedPage kind="receivables" search={agedReceivablesRoute.useSearch()} />;
  },
});

const agedPayablesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/aged-payables',
  validateSearch: everyKey(['as_of'], dayParam('as_of')),
  component: function AgedPayablesRoute() {
    return <AgedPage kind="payables" search={agedPayablesRoute.useSearch()} />;
  },
});

const basPreparationRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: 'reports/bas',
  validateSearch: everyKey(['from', 'to'], rangeSearch),
  component: function BasPreparationRoute() {
    return <BasPreparationPage search={basPreparationRoute.useSearch()} />;
  },
});

const routeTree = rootRoute.addChildren([
  signInRoute,
  shellRoute.addChildren([
    ...sectionRoutes,
    usersRoute,
    userRoute,
    exceptionsRoute,
    auditRoute,
    syncIssuesRoute,
    syncIssueRoute,
    securityNoticesRoute,
    setupRoute,
    companySettingsRoute,
    taxSettingsRoute,
    bankAccountsSettingsRoute,
    remittanceSettingsRoute,
    billsMailboxRoute,
    salesforceConnectionRoute,
    billingSettingsRoute,
    approvalSettingsRoute,
    openingBalancesRoute,
    chartRoute,
    postingProfilesRoute,
    closeRoute,
    bankStatementsRoute,
    bankMatchRoute,
    bankTransactionRoute,
    bankReconciliationRoute,
    journalsRoute,
    invoicesRoute,
    invoiceRoute,
    receiptsRoute,
    creditNotesRoute,
    batchesRoute,
    batchRoute,
    billsRoute,
    newBillRoute,
    billRoute,
    inboxRoute,
    inboxItemRoute,
    paymentBatchesRoute,
    paymentBatchRoute,
    bankDetailsRoute,
    trialBalanceRoute,
    profitAndLossRoute,
    balanceSheetRoute,
    glDetailRoute,
    agedReceivablesRoute,
    agedPayablesRoute,
    basPreparationRoute,
    newJournalRoute,
    journalRoute,
    editJournalRoute,
    notFoundRoute,
  ]),
]);

/**
 * Search params are plain text both ways (T-0093): every parameter of this app is a string, so
 * `before=7` stays `before=7` instead of TanStack's JSON default (`before=%227%22`).
 */
export function parsePlainSearch(searchStr: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(searchStr));
}

export function stringifyPlainSearch(search: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(search)) {
    if (typeof v === 'string' && v !== '') p.set(k, v);
  }
  const s = p.toString();
  return s === '' ? '' : `?${s}`;
}

export function createAppRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    parseSearch: parsePlainSearch,
    stringifySearch: stringifyPlainSearch,
    ...(history ? { history } : {}),
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
