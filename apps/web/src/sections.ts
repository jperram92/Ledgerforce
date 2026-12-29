/**
 * The shell's sections (design IA §2, T-0081 brief) and their empty states. Wording follows P12:
 * plain words first, the accounting term as a gloss in brackets. Nothing here invents data: each
 * empty state says what will appear and what has to happen first.
 */
/** A page inside a section, listed on the section's page (T-0093). */
export interface SubPage {
  to:
    | '/settings/setup'
    | '/settings/company'
    | '/settings/tax'
    | '/settings/bank-accounts'
    | '/settings/billing'
    | '/settings/remittance-account'
    | '/settings/approvals'
    | '/settings/bills-mailbox'
    | '/settings/salesforce'
    | '/settings/users'
    | '/reports/control-exceptions'
    | '/reports/audit-log'
    | '/settings/sync-issues'
    | '/settings/security-notices'
    | '/accounting/journals'
    | '/accounting/chart'
    | '/accounting/posting-profiles'
    | '/accounting/close'
    | '/bank/statements'
    | '/bank/match'
    | '/bank/reconciliation'
    | '/sales/invoices'
    | '/sales/batches'
    | '/sales/receipts'
    | '/sales/credit-notes'
    | '/purchases/bills'
    | '/purchases/inbox'
    | '/purchases/payment-batches'
    | '/purchases/bank-details'
    | '/reports/trial-balance'
    | '/reports/profit-and-loss'
    | '/reports/balance-sheet'
    | '/reports/gl-detail'
    | '/reports/aged-receivables'
    | '/reports/aged-payables'
    | '/reports/bas';
  name: string;
  text: string;
}

export interface Section {
  /** Navigation label and page title. */
  name: string;
  path: '/' | '/sales' | '/purchases' | '/bank' | '/reports' | '/settings';
  heading: string;
  gloss: string;
  emptyHeading: string;
  emptyText: string;
  pages?: readonly SubPage[];
}

export const SECTIONS: readonly Section[] = [
  {
    name: 'Timeline',
    path: '/',
    heading: 'Your money over time',
    gloss: 'Cash in the bank, what customers owe you and what you owe, on one date line.',
    emptyHeading: 'Nothing on your timeline yet',
    emptyText:
      'It fills in once bank statements and invoices are in LedgerForce. Solid marks will show what has happened, dashed marks what is expected.',
  },
  {
    name: 'Sales',
    path: '/sales',
    heading: 'Sales',
    gloss: 'Invoices, credit notes and money customers pay you (accounts receivable).',
    emptyHeading: 'No invoices yet',
    emptyText:
      'Invoices appear here when a deal is closed won in Salesforce or someone creates one.',
    pages: [
      {
        to: '/sales/invoices',
        name: 'Invoices',
        text: 'Every invoice to customers: drafts, posted and void, with the journal behind each.',
      },
      {
        to: '/sales/batches',
        name: 'Batch billing',
        text: 'Invoice every customer with billing due in a period at once, after a preview.',
      },
      {
        to: '/sales/receipts',
        name: 'Receipts',
        text: 'Money customers paid that is not yet matched to an invoice: allocate it to one.',
      },
      {
        to: '/sales/credit-notes',
        name: 'Credit notes',
        text: 'Credit part of a posted invoice, with the journal shown before it posts.',
      },
    ],
  },
  {
    name: 'Purchases',
    path: '/purchases',
    heading: 'Purchases',
    gloss: 'Bills from suppliers and the payments you make to them (accounts payable).',
    emptyHeading: 'No bills yet',
    emptyText: 'Bills appear here when suppliers email them in or someone enters one.',
    pages: [
      {
        to: '/purchases/bills',
        name: 'Bills',
        text: 'Enter and code supplier bills, send them for approval and see what they post.',
      },
      // Bills inbox (T-0136).
      {
        to: '/purchases/inbox',
        name: 'Bills inbox',
        text: 'Bills suppliers emailed in: download the PDF and code it into a draft bill.',
      },
      // Supplier payments (T-0087, UC-06).
      {
        to: '/purchases/payment-batches',
        name: 'Payment batches',
        text: 'Release batches of supplier payments: who is paid, to which account, and what was left out.',
      },
      {
        to: '/purchases/bank-details',
        name: 'Bank details to verify',
        text: 'Check a supplier’s new bank details with them and verify the change.',
      },
    ],
  },
  {
    name: 'Bank',
    path: '/bank',
    heading: 'Bank',
    gloss:
      'Your bank accounts, their statements, and matching them to your books (reconciliation).',
    emptyHeading: 'No bank statements yet',
    emptyText: 'Statements appear here after one is imported from your bank.',
    pages: [
      // Bank reconciliation (T-0088, UC-08).
      {
        to: '/bank/statements',
        name: 'Bank statements',
        text: 'Import the statement files your bank sends: CSV, OFX or CAMT.053.',
      },
      {
        to: '/bank/match',
        name: 'Match statement lines',
        text: 'Match each bank line to your books, or create a transaction for it.',
      },
      {
        to: '/bank/reconciliation',
        name: 'Reconciliation report',
        text: 'Whether the statement agrees with your books, and what is left to explain.',
      },
    ],
  },
  {
    name: 'Reports',
    path: '/reports',
    heading: 'Reports',
    gloss:
      'Trial balance, profit and loss, balance sheet and who owes what, built from posted journals.',
    emptyHeading: 'No reports to show yet',
    emptyText: 'Reports are built from posted journals, and there are none yet.',
    pages: [
      // Ledger reports (T-0089).
      {
        to: '/reports/trial-balance',
        name: 'Trial balance',
        text: 'Every account’s balance on its debit or credit side, and whether debits equal credits.',
      },
      {
        to: '/reports/profit-and-loss',
        name: 'Profit and loss',
        text: 'What you earned and spent between two dates, and the profit or loss.',
      },
      {
        to: '/reports/balance-sheet',
        name: 'Balance sheet',
        text: 'What the business owns, owes and is worth on one day.',
      },
      {
        to: '/reports/gl-detail',
        name: 'General ledger detail',
        text: 'Every posted line behind an account, with the running balance.',
      },
      {
        to: '/reports/aged-receivables',
        name: 'Aged receivables',
        text: 'What each customer owes you, by how late it is.',
      },
      {
        to: '/reports/aged-payables',
        name: 'Aged payables',
        text: 'What you owe each supplier, by how late it is.',
      },
      // BAS preparation and its lodgement warnings (T-0420).
      {
        to: '/reports/bas',
        name: 'BAS preparation',
        text: 'The BAS labels for a period, and the adjustment notes to hold before you lodge it.',
      },
      {
        to: '/reports/control-exceptions',
        name: 'Weekly control exceptions',
        text: 'When a separation-of-duties rule was relaxed for a small team, and the Owner’s acknowledgement.',
      },
      {
        to: '/reports/audit-log',
        name: 'Audit log',
        text: 'Every change: who did what, to which record, and when.',
      },
      {
        to: '/accounting/journals',
        name: 'Manual journals',
        text: 'Accruals, corrections and adjustments written by hand, with the journal shown before it posts.',
      },
      {
        to: '/accounting/chart',
        name: 'Chart of accounts',
        text: 'The accounts your books are kept in, by number and type.',
      },
      // Posting-profile matrix (T-0188, IA S13).
      {
        to: '/accounting/posting-profiles',
        name: 'Posting profiles',
        text: 'Which account each kind of customer or supplier posts to for each kind of product, and any gaps.',
      },
      {
        to: '/accounting/close',
        name: 'Month-end close',
        text: 'Lock a month step by step: sales, purchases, bank, adjustments, review, close.',
      },
    ],
  },
  {
    name: 'Settings',
    path: '/settings',
    heading: 'Settings',
    gloss: 'Your company, the people who use LedgerForce, and the Salesforce connection.',
    emptyHeading: 'Nothing to set up here yet',
    emptyText:
      'Company details, users and roles, and the Salesforce connection will be set up from here.',
    pages: [
      // Setup wizard (T-0091).
      {
        to: '/settings/setup',
        name: 'Set up your company',
        text: 'The ten setup steps: how far you have got and what is still missing.',
      },
      // Settings screens for setup steps 1 and 3 (T-0176).
      {
        to: '/settings/company',
        name: 'Company details',
        text: 'The legal name, ABN, base currency and financial years.',
      },
      {
        to: '/settings/tax',
        name: 'Tax settings',
        text: 'How you account for GST, how often you lodge the BAS, and the tax codes.',
      },
      // Bank accounts, setup step 4 (T-0185).
      {
        to: '/settings/bank-accounts',
        name: 'Bank accounts',
        text: 'Your bank accounts, numbers masked, and the details batch payment files need.',
      },
      // Settings screens for setup steps 8 and 10 (T-0186).
      {
        to: '/settings/billing',
        name: 'Numbering and billing',
        text: 'Invoice and credit note numbers, billing formats, invoice colour, payment terms and how customers pay.',
      },
      // The bank account printed on invoices, part of setup step 8 (T-0183).
      {
        to: '/settings/remittance-account',
        name: 'Remittance account',
        text: 'The bank account printed on invoices for bank transfer. A second person approves every change.',
      },
      // Where supplier bills arrive by email (T-0237, ADR-0111).
      {
        to: '/settings/bills-mailbox',
        name: 'Bills mailbox',
        text: 'The address suppliers can send bills to, and the mailbox LedgerForce reads them from.',
      },
      {
        to: '/settings/approvals',
        name: 'Approval amounts',
        text: 'The amounts above which a second person must approve, and small-team mode.',
      },
      {
        to: '/settings/users',
        name: 'People and roles',
        text: 'Invite people, give and remove roles, and disable people who leave.',
      },
      // Connecting Salesforce, setup step 5 (T-0518, ADR-0151).
      {
        to: '/settings/salesforce',
        name: 'Salesforce connection',
        text: 'Connect your Salesforce org with a certificate LedgerForce makes, test it, and choose what starts an invoice.',
      },
      {
        to: '/settings/sync-issues',
        name: 'Salesforce sync issues',
        text: 'Changes that could not be sent to Salesforce: what went wrong, and retry or ignore them.',
      },
      // Failed security notices (T-0209, ADR-0097).
      {
        to: '/settings/security-notices',
        name: 'Failed security notices',
        text: 'Emails about a changed bank account that could not be delivered: what went wrong, and send one again now.',
      },
    ],
  },
];

export const pageTitle = (name: string) => `${name} – LedgerForce`;
