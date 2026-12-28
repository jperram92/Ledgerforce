/**
 * Role templates and permission catalogue (design §6.4, ADR-0023, T-0012).
 *
 * Single source of truth for "which role may do what". The database knows only the role ids
 * (`app.role_template_exists`, migration 0016) so assignments can be checked; the role → permission
 * mapping lives here, as immutable code, so that it is reviewed and versioned with the code that
 * enforces it. A user's permissions are the union over their active role assignments.
 *
 * What this file does NOT decide (hook points for other tasks):
 *  - segregation of duties, e.g. "Owner cannot release a batch they created" (T-0015);
 *  - MFA and step-up (T-0013) — `mfaRequired` below is data for that task;
 *  - connector scopes of the Integration role and API tokens (§6.2, connector tasks).
 */

/** `read` permissions change nothing; the Auditor holds every one of them (design §6.4). */
export type PermissionKind = 'read' | 'write';

const P = <const T extends Record<string, PermissionKind>>(t: T): T => t;

/** Every permission the product checks. Format: `<area>.<object>.<action>` (or `<area>.<action>`). */
export const PERMISSIONS = P({
  // Platform
  'company.read': 'read',
  'users.read': 'read',
  'users.manage': 'write', // invite, disable (leaver), reassign
  'users.roles.assign': 'write', // grant/revoke any role except Owner (mover, design §6.3)
  'users.roles.assign_owner': 'write', // grant/revoke the Owner role
  'subscription.manage': 'write',
  'audit_log.read': 'read',
  'settings.read': 'read',
  'settings.sod.manage': 'write', // SoD thresholds and small-team mode; Owner only (T-0015, ADR-0026)
  'settings.company.create': 'write', // the tenant's first company; Owner only (T-0516, ADR-0150)
  // Configuration (Finance Admin)
  'settings.chart.manage': 'write',
  'settings.setup.manage': 'write', // DL-0477 item 4 (T-0157, T-0169)
  'settings.tax.manage': 'write',
  'settings.posting_rules.author': 'write',
  'settings.posting_rules.activate': 'write',
  'period.close': 'write',
  'period.lock': 'write',
  'period.lock.override': 'write',
  'period.reopen': 'write',
  // General ledger and reporting
  'gl.account.read': 'read',
  'gl.journal.read': 'read',
  'gl.journal.post': 'write', // manual journals
  'gl.journal.approve': 'write',
  'reports.run': 'read',
  // Parties and their bank details
  'parties.read': 'read',
  'parties.manage': 'write',
  'parties.bank_account.read': 'read', // masked to the last 3 characters (ADR-0018)
  'parties.bank_account.change_request': 'write',
  'parties.bank_account.verify': 'write',
  // Bank
  'bank.read': 'read',
  'bank.statement.import': 'write',
  'bank.reconcile': 'write',
  // Tax
  'tax.read': 'read',
  'tax.bas.prepare': 'write',
  // Accounts receivable
  'ar.read': 'read',
  'ar.invoice.create': 'write',
  'ar.invoice.send': 'write',
  'ar.credit_note.create': 'write',
  'ar.credit_note.approve': 'write',
  'ar.receipt.record': 'write',
  'ar.dunning.run': 'write',
  'ar.batch.run': 'write', // UC-02, SS-UC02-07
  'ar.batch.approve': 'write',
  // DL-0477 (T-0169): maker-checker for single invoices and customer refunds.
  'ar.invoice.approve': 'write',
  'ar.refund.create': 'write',
  'ar.refund.approve': 'write',
  // T-0487, RQ-0258, DL-1711: the files of earlier invoice PDF versions (they may print a replaced
  // bank account) and of a legacy PDF that needs review; never a token scope.
  'ar.invoice.pdf_history.read': 'read',
  // T-0487, DL-1712: a person's review of a legacy PDF before it is issued again; step-up.
  'ar.invoice.pdf_review': 'write',
  // Accounts payable
  'ap.read': 'read',
  'ap.bill.enter': 'write',
  'ap.bill.approve': 'write',
  'ap.payment_batch.create': 'write',
  'ap.payment_batch.approve': 'write',
  'ap.payment_batch.release': 'write',
  // T-0241, ADR-0116: cancel an unreleased batch (maker or checker); step-up, never a token scope.
  'ap.payment_batch.cancel': 'write',
  // Payroll (by integration, ADR-0010)
  'payroll.read': 'read',
  'payroll.employee_bank.read': 'read',
  'payroll.pay_run.import': 'write',
  'payroll.net_pay_batch.create': 'write',
  'payroll.net_pay_batch.release': 'write',
  // Integrations: the Sync issues inbox (design §5.6 rule 2, T-0071)
  'sync.issues.read': 'read',
  'sync.issues.manage': 'write', // one-click retry, ignore
  // Failed security notices (T-0209, ADR-0097): an administrator list, not Sync issues.
  'security_notices.read': 'read', // Owner, Finance Admin; Auditor as every read (§6.4)
  'security_notices.retry': 'write', // retry now; Owner, Finance Admin
  // T-0289, ADR-0129: record how a no-recipient notice was confirmed; Owner, Finance Admin; never
  // a token scope (a bearer credential cannot attest a phone call).
  'security_notices.acknowledge': 'write',
});

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
const READ_PERMISSIONS = ALL_PERMISSIONS.filter((p) => PERMISSIONS[p] === 'read');

export function isPermission(p: string): p is Permission {
  return Object.hasOwn(PERMISSIONS, p);
}

/** The ten role templates of design §6.4. Ids are mirrored by `app.role_template_exists` (0016). */
export const ROLE_IDS = [
  'owner',
  'finance_admin',
  'accountant',
  'ar_clerk',
  'ap_clerk',
  'approver',
  'payroll_officer',
  'auditor',
  'sales_user',
  'integration',
] as const;
export type RoleId = (typeof ROLE_IDS)[number];

export function isRoleId(r: string): r is RoleId {
  return (ROLE_IDS as readonly string[]).includes(r);
}

export interface RoleTemplate {
  id: RoleId;
  name: string;
  permissions: readonly Permission[];
  /** Design §6.2: MFA mandatory for this role (enforced by T-0013). */
  mfaRequired: boolean;
  /** Design §6.4: Sales user has no UI access by default; Integration never logs in interactively. */
  interactiveLogin: boolean;
}

const ACCOUNTANT: readonly Permission[] = [
  'company.read',
  'sync.issues.read',
  'sync.issues.manage',
  'settings.read',
  'gl.account.read',
  'gl.journal.read',
  'gl.journal.post',
  'reports.run',
  'parties.read',
  'parties.manage',
  'parties.bank_account.read',
  'bank.read',
  'bank.statement.import',
  'bank.reconcile',
  'tax.read',
  'tax.bas.prepare',
  'ar.read',
  'ap.read',
  'payroll.read',
];

const define = (t: RoleTemplate): RoleTemplate =>
  Object.freeze({ ...t, permissions: Object.freeze([...new Set(t.permissions)]) });

export const ROLE_TEMPLATES: Readonly<Record<RoleId, RoleTemplate>> = Object.freeze({
  // Everything; SoD (T-0015) still stops releasing a batch they created.
  owner: define({
    id: 'owner',
    name: 'Owner',
    permissions: ALL_PERMISSIONS,
    mfaRequired: true,
    interactiveLogin: true,
  }),
  // Adviser equivalent: the Accountant's work plus configuration, periods and user roles (mover,
  // §6.3). Not the Owner role, users.manage, subscription, approvals or releases.
  finance_admin: define({
    id: 'finance_admin',
    name: 'Finance Admin',
    permissions: [
      ...ACCOUNTANT,
      'users.read',
      'users.roles.assign',
      'audit_log.read',
      'settings.chart.manage',
      'settings.setup.manage',
      'settings.tax.manage',
      'settings.posting_rules.author',
      'settings.posting_rules.activate', // SoD: not one they authored (T-0015)
      'period.close',
      'period.lock',
      'period.lock.override',
      'period.reopen', // SoD: two approvers and a reason (T-0015)
      'ar.batch.approve', // UC-02 actors: Approver/Finance Admin approves
      'ar.invoice.approve', // DL-0477
      'ar.refund.create',
      'ar.refund.approve',
      'ar.invoice.pdf_history.read', // T-0487, DL-1711
      'ar.invoice.pdf_review', // T-0487, DL-1712
      'security_notices.read', // T-0209, ADR-0097
      'security_notices.retry',
      'security_notices.acknowledge', // T-0289, ADR-0129
    ],
    mfaRequired: true,
    interactiveLogin: true,
  }),
  accountant: define({
    id: 'accountant',
    name: 'Accountant',
    permissions: ACCOUNTANT,
    mfaRequired: true,
    interactiveLogin: true,
  }),
  ar_clerk: define({
    id: 'ar_clerk',
    name: 'AR Clerk',
    permissions: [
      'company.read',
      'parties.read',
      'parties.manage',
      'ar.read',
      'ar.invoice.create',
      'ar.invoice.send',
      'ar.credit_note.create',
      'ar.receipt.record',
      'ar.refund.create', // DL-0477: creates, never approves
      'ar.dunning.run',
      'ar.batch.run',
    ],
    mfaRequired: false,
    interactiveLogin: true,
  }),
  ap_clerk: define({
    id: 'ap_clerk',
    name: 'AP Clerk',
    permissions: [
      'company.read',
      'parties.read',
      'parties.manage',
      'parties.bank_account.read',
      'parties.bank_account.change_request',
      'ap.read',
      'ap.bill.enter',
      'ap.payment_batch.create',
      'ap.payment_batch.cancel', // ADR-0116: withdraws an unreleased batch
    ],
    mfaRequired: true,
    interactiveLogin: true,
  }),
  // Approves within limits; SoD (T-0015) stops approving what they created.
  approver: define({
    id: 'approver',
    name: 'Approver',
    permissions: [
      'company.read',
      'parties.read',
      'parties.bank_account.read',
      'gl.account.read',
      'gl.journal.read',
      'gl.journal.approve',
      'ar.read',
      'ar.credit_note.approve',
      'ar.batch.approve',
      'ar.invoice.approve', // DL-0477
      'ar.refund.approve',
      'ar.invoice.pdf_history.read', // T-0487, DL-1711
      'ar.invoice.pdf_review', // T-0487, DL-1712: checks and approves invoices
      'ap.read',
      'ap.bill.approve',
      'ap.payment_batch.approve',
      'ap.payment_batch.release',
      'ap.payment_batch.cancel', // ADR-0116: rejects an unreleased batch
    ],
    mfaRequired: false,
    interactiveLogin: true,
  }),
  payroll_officer: define({
    id: 'payroll_officer',
    name: 'Payroll Officer',
    permissions: [
      'company.read',
      'parties.read',
      'payroll.read',
      'payroll.employee_bank.read',
      'payroll.pay_run.import',
      'payroll.net_pay_batch.create',
    ],
    mfaRequired: true,
    interactiveLogin: true,
  }),
  // Read-only everything, including the audit log.
  auditor: define({
    id: 'auditor',
    name: 'Auditor',
    permissions: READ_PERMISSIONS,
    mfaRequired: false,
    interactiveLogin: true,
  }),
  // Sees status on Salesforce records (through the Salesforce package, §5.4), not in LedgerForce.
  sales_user: define({
    id: 'sales_user',
    name: 'Sales user (via Salesforce)',
    permissions: [],
    mfaRequired: false,
    interactiveLogin: false,
  }),
  // Only the scopes of its connector (connector tasks); no product permission, no interactive login.
  integration: define({
    id: 'integration',
    name: 'Integration (service)',
    permissions: [],
    mfaRequired: false,
    interactiveLogin: false,
  }),
});

/** Union of the permissions of the given roles. Unknown role ids grant nothing. */
export function permissionsOf(roles: Iterable<string>): ReadonlySet<Permission> {
  const out = new Set<Permission>();
  for (const r of roles) {
    if (!isRoleId(r)) continue;
    for (const p of ROLE_TEMPLATES[r].permissions) out.add(p);
  }
  return out;
}

export function rolesAllow(roles: Iterable<string>, permission: Permission): boolean {
  return permissionsOf(roles).has(permission);
}

/** Which permission it takes to grant or revoke `role`. */
export function permissionToAssign(role: RoleId): Permission {
  return role === 'owner' ? 'users.roles.assign_owner' : 'users.roles.assign';
}

/** Design §6.2 / ADR-0025: true when any of the roles has a template with `mfaRequired`. */
export function rolesRequireMfa(roles: Iterable<string>): boolean {
  for (const r of roles) if (isRoleId(r) && ROLE_TEMPLATES[r].mfaRequired) return true;
  return false;
}

/**
 * Design §6.2 / ADR-0025: actions that need a fresh step-up re-authentication — releasing payment
 * batches (and cancelling an unreleased one, ADR-0116), changing bank details, reopening a locked
 * period. A route whose permission is listed here needs step-up even if it forgot
 * `@RequireStepUp` (fail closed, T-0013).
 */
export const STEP_UP_PERMISSIONS: readonly Permission[] = Object.freeze([
  'ap.payment_batch.release',
  'ap.payment_batch.cancel', // T-0241, ADR-0116: discards releases, stalls payments
  'payroll.net_pay_batch.release',
  'parties.bank_account.change_request',
  'parties.bank_account.verify',
  'period.reopen',
  'period.lock.override',
  'ar.invoice.pdf_review', // T-0487, DL-1712: decides what bank account a customer is told to pay
  'settings.company.create', // T-0516, ADR-0150: creates a legal entity and its books
]);

/**
 * ADR-0027 / RQ-0031: permissions an API token may never carry. A token is a bearer credential
 * that skips the interactive login, so it gets nothing that needs a fresh step-up, and nothing
 * that administers users, roles, SoD settings or the subscription. Mirrored by
 * `app.token_scope_allowed` (migration 0022).
 */
export const TOKEN_FORBIDDEN_SCOPES: readonly Permission[] = Object.freeze([
  ...STEP_UP_PERMISSIONS,
  'users.manage',
  'users.roles.assign',
  'users.roles.assign_owner',
  'settings.sod.manage',
  'subscription.manage',
  'security_notices.acknowledge', // T-0289, ADR-0129: an attestation by a person
  'ar.invoice.pdf_history.read', // T-0487, DL-1711: a token never fetches a replaced bank account
]);

/** A permission an API token may carry as a scope (ADR-0027). */
export function isTokenScope(p: string): p is Permission {
  return isPermission(p) && !TOKEN_FORBIDDEN_SCOPES.includes(p);
}
