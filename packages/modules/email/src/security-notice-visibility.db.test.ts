/**
 * Undeliverable security notices and the failing-notices count (T-0219, T-0220, ADR-0127,
 * RQ-0209) against a real PostgreSQL as lf_app. The notices are written by the real approving
 * transactions (0072 remittance account changes, 0025 supplier bank-detail changes) and fail
 * through the real dispatcher (T-0197) with a refusing sender. The superuser only seeds sessions
 * and the Salesforce connection, and inspects.
 *
 * SS-PLAT-242 (db) — `listNoRecipientSecurityNotices` lists the tenant's no-recipient notices of
 *   both kinds, newest first, with what they are about, the account's last 3 digits, the change
 *   id and, for a supplier linked to Salesforce, the link to its Account (where contacts live);
 *   sent, pending and failed notices are not in it; another tenant lists none.
 * SS-PLAT-262 (db, T-0300 m-4, RQ-0214) — the Salesforce link is returned only for an https
 *   instance URL on a Salesforce-owned host (`*.salesforce.com`, `*.force.com`) without a port;
 *   any other stored host gives no link.
 * SS-PLAT-244 (db) — `countFailingSecurityNotices` counts the tenant's failed notices only (never
 *   pending, sent or no-recipient ones); another tenant counts zero.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { approveRemittanceAccountChange, requestRemittanceAccountChange } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import {
  addContact,
  createParty,
  requestBankDetailChange,
  setContactRole,
  verifyBankDetailChange,
} from '@ledgerforce/parties';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import type { Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchSecurityNotices } from './security-notice-email.ts';
import {
  countFailingSecurityNotices,
  listNoRecipientSecurityNotices,
} from './security-notice-visibility.ts';
import type { EmailMessage, EmailSender } from './sender.ts';

type Trx = Transaction<Database>;

const TENANT = '01900000-0000-7000-8000-000000021901';
const OTHER = '01900000-0000-7000-8000-000000021902';
const NOTE = 'Phoned the supplier on the number on file; they confirmed the new account.';

const refusing: EmailSender = {
  send(m: EmailMessage): Promise<string> {
    const e = new Error(`421 4.7.0 <${m.to.join(',')}> try again later`) as Error & {
      code: string;
      responseCode: number;
    };
    e.code = 'EENVELOPE';
    e.responseCode = 421;
    return Promise.reject(e);
  },
};
const accepting: EmailSender = { send: () => Promise.resolve('<ok@sink.test>') };

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

let f: LedgerFixture;
let owner = '';
let clerk = '';
let remittanceNoRecipient = '';
let lonelyChange = '';
let quietChange = '';

async function bankAccount(trx: Trx, glAccountId: string, last3: string): Promise<string> {
  const id = randomUUID();
  await trx
    .insertInto('app.bank_account')
    .values({
      id,
      company_id: f.companyId,
      gl_account_id: glAccountId,
      name: `Account ${last3}`,
      currency: 'AUD',
      bsb: '062-000',
      account_name: 'Harbour',
      account_number_last3: last3,
      account_number_ct: randomBytes(8),
      account_number_iv: randomBytes(12),
      account_number_tag: randomBytes(16),
      dek_wrapped: randomBytes(60),
      kek_id: 'k1',
      enc_version: 1,
    })
    .execute();
  return id;
}

async function person(trx: Trx, name: string, role: string): Promise<string> {
  const u = await trx
    .insertInto('app.app_user')
    .values({
      email: `${name.toLowerCase().replace(/ /g, '.')}@visible.test`,
      display_name: name,
      status: 'active',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx.insertInto('app.user_role').values({ user_id: u.id, role }).execute();
  return u.id;
}

async function remittanceChange(bankAccountId: string, by: string, approver: string) {
  const changeId = randomUUID();
  const companyId = f.companyId;
  await f.inTenant((trx) =>
    requestRemittanceAccountChange(trx, { companyId, changeId, bankAccountId, requestedBy: by }),
  );
  await f.inTenant((trx) =>
    approveRemittanceAccountChange(trx, { companyId, changeId, approvedBy: approver }),
  );
  return changeId;
}

/** A fresh MFA session of a user (step-up for bank-detail writes, migration 0025). */
async function session(userId: string): Promise<string> {
  const { rows } = await f.admin.query<{ id: string }>(
    `INSERT INTO app.session (tenant_id, user_id, secret_sha256, created_at, last_seen_at,
                              absolute_expires_at, idle_timeout_seconds, user_session_epoch,
                              amr, acr, auth_time)
     VALUES ($1, $2, $3, clock_timestamp() - interval '1 hour', clock_timestamp(),
             clock_timestamp() + interval '11 hours', 1800,
             (SELECT session_epoch FROM app.app_user WHERE tenant_id = $1 AND id = $2),
             ARRAY['pwd','otp'], NULL, clock_timestamp() - interval '5 seconds')
     RETURNING id`,
    [f.tenantId, userId, randomBytes(32).toString('hex')],
  );
  return rows[0]?.id ?? '';
}

async function supplier(
  legalName: string,
  remittanceEmail: string | null,
  salesforceAccountId?: string,
): Promise<string> {
  return f.inTenant(async (trx) => {
    const p = await createParty(trx, f.companyId, {
      legalName,
      roles: ['supplier'],
      ...(salesforceAccountId ? { salesforceAccountId } : {}),
    });
    if (remittanceEmail) {
      const c = await addContact(trx, f.companyId, p, { name: 'Accounts', email: remittanceEmail });
      await setContactRole(trx, c, 'remittance', true);
    }
    return p;
  });
}

async function bankDetailChange(partyId: string, accountNumber: string): Promise<string> {
  const { changeId } = await f.inTenant(async (trx) =>
    requestBankDetailChange(trx, kms, {
      partyId,
      account: { bsb: '062-000', accountNumber, accountName: 'Supplier', source: 'ui' },
      requestedBy: clerk,
      sessionId: await session(clerk),
    }),
  );
  const verifySession = await session(owner);
  await f.inTenant((trx) =>
    verifyBankDetailChange(trx, {
      changeId,
      verifiedBy: owner,
      sessionId: verifySession,
      confirmationNote: NOTE,
    }),
  );
  return changeId;
}

beforeAll(async () => {
  f = await createLedgerFixture(TENANT);
  await f.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Other Pty Ltd')`, [OTHER]);
  let a1 = '';
  let a2 = '';
  let accountant = '';
  let approver = '';
  await f.inTenant(async (trx) => {
    a1 = await bankAccount(trx, f.acct['1010'] ?? '', '678');
    a2 = await bankAccount(trx, f.acct['1020'] ?? '', '321');
    accountant = await person(trx, 'Ann Accountant', 'accountant');
    approver = await person(trx, 'Abe Approver', 'approver');
  });
  // No Owner or Finance Admin yet: the approval writes one no_recipient notice (0072).
  const c0 = await remittanceChange(a1, accountant, approver);
  remittanceNoRecipient =
    (
      await f.admin.query<{ id: string }>(
        `SELECT id FROM app.remittance_account_notice WHERE change_id = $1`,
        [c0],
      )
    ).rows[0]?.id ?? '';
  await f.inTenant(async (trx) => {
    owner = await person(trx, 'Oscar Owner', 'owner');
    clerk = await person(trx, 'Ada Clerk', 'ap_clerk');
  });
  // Sent: one remittance change while the sender accepts.
  await remittanceChange(a2, accountant, approver);
  await dispatchSecurityNotices(f.db, f.tenantId, { sender: accepting, now: new Date() });
  // Failed: the next remittance change and a supplier change with a contact, refused twice.
  await remittanceChange(a1, accountant, approver);
  const office = await supplier('Office Supplies Pty Ltd', 'accounts@office-supplies.test');
  await bankDetailChange(office, '111222987');
  const t0 = Date.now();
  for (let i = 0; i < 2; i += 1)
    await dispatchSecurityNotices(f.db, f.tenantId, {
      sender: refusing,
      now: new Date(t0 + i * 10 * 60 * 1000),
    });
  // Pending (written, not dispatched yet): another change with a contact.
  await bankDetailChange(office, '111222333');
  // No recipient: two suppliers without a remittance contact.
  lonelyChange = await bankDetailChange(await supplier('No Contact Pty Ltd', null), '555666777');
  // Quiet Traders is linked to a Salesforce Account and the company has an active connection.
  quietChange = await bankDetailChange(
    await supplier('Quiet Traders', null, '001G000001SUbc4IAD'),
    '000111654',
  );
  await f.admin.query(
    `INSERT INTO app.salesforce_connection (id, tenant_id, company_id, auth_flow, login_url, username,
                                            consumer_key, instance_url)
     VALUES ($1, $2, $3, 'authorization_code_pkce', 'https://login.salesforce.com',
             'integration@harbour.example', 'consumer-key', 'https://harbour.my.salesforce.com')`,
    [randomUUID(), TENANT, f.companyId],
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const bankNotice = async (changeId: string) =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id FROM app.bank_detail_change_notice WHERE change_id = $1`,
      [changeId],
    )
  ).rows[0]?.id ?? '';

describe('SS-PLAT-242: no-recipient security notices are listed in their tenant', () => {
  it('SS-PLAT-242 both kinds, newest first, with context, last 3 digits and change id; nothing else [T-0219]', async () => {
    const list = await f.inTenant((trx) => listNoRecipientSecurityNotices(trx));
    expect(list).toEqual([
      {
        kind: 'bank_details_changed',
        id: await bankNotice(quietChange),
        context: 'Quiet Traders',
        accountLast3: '654',
        createdAt: expect.any(Date) as unknown,
        changeId: quietChange,
        salesforceAccountUrl: 'https://harbour.my.salesforce.com/001G000001SUbc4IAD',
        acknowledgement: null,
      },
      {
        kind: 'bank_details_changed',
        id: await bankNotice(lonelyChange),
        context: 'No Contact Pty Ltd',
        accountLast3: '777',
        createdAt: expect.any(Date) as unknown,
        changeId: lonelyChange,
        salesforceAccountUrl: null,
        acknowledgement: null,
      },
      {
        kind: 'remittance_account_changed',
        id: remittanceNoRecipient,
        context: 'Harbour & Co Pty Ltd',
        accountLast3: '678',
        createdAt: expect.any(Date) as unknown,
        changeId: expect.any(String) as unknown,
        salesforceAccountUrl: null,
        acknowledgement: null,
      },
    ]);
    expect(JSON.stringify(list)).not.toMatch(/555666777|000111654|666777|111654/);
  });

  it('SS-PLAT-242 another tenant lists none [T-0219]', async () => {
    expect(await withTenant(f.db, OTHER, (trx) => listNoRecipientSecurityNotices(trx))).toEqual([]);
  });
});

describe('SS-PLAT-244: failing security notices are counted cheaply, per tenant', () => {
  it('SS-PLAT-244 counts failed notices of both kinds only [T-0220]', async () => {
    const { rows } = await f.admin.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM (
         SELECT status FROM app.remittance_account_notice WHERE tenant_id = $1
         UNION ALL SELECT status FROM app.bank_detail_change_notice WHERE tenant_id = $1) s
        GROUP BY status ORDER BY status`,
      [TENANT],
    );
    // The fixture really has every status, so the count below proves what it leaves out.
    expect(rows).toEqual([
      { status: 'failed', n: 2 },
      { status: 'no_recipient', n: 3 },
      { status: 'pending', n: 1 },
      { status: 'sent', n: 1 },
    ]);
    expect(await f.inTenant((trx) => countFailingSecurityNotices(trx))).toBe(2);
  });

  it('SS-PLAT-244 another tenant counts zero [T-0220]', async () => {
    expect(await withTenant(f.db, OTHER, (trx) => countFailingSecurityNotices(trx))).toBe(0);
  });
});

describe('SS-PLAT-262: the Salesforce link points only at a Salesforce host (T-0300 m-4)', () => {
  it('SS-PLAT-262 a stored instance URL outside *.salesforce.com / *.force.com gives no link [T-0300]', async () => {
    const quiet = async () =>
      (await f.inTenant((trx) => listNoRecipientSecurityNotices(trx))).find(
        (n) => n.changeId === quietChange,
      )?.salesforceAccountUrl;
    const setInstance = (url: string) =>
      f.admin.query(`UPDATE app.salesforce_connection SET instance_url = $2 WHERE tenant_id = $1`, [
        TENANT,
        url,
      ]);
    try {
      for (const url of [
        'https://harbour.my.salesforce.com.evil.example',
        'https://evilsalesforce.com',
        'https://login-salesforce.example',
        'https://harbour.my.salesforce.com:8443',
      ]) {
        await setInstance(url);
        expect(await quiet(), url).toBeNull();
      }
      await setInstance('https://harbour.lightning.force.com');
      expect(await quiet()).toBe('https://harbour.lightning.force.com/001G000001SUbc4IAD');
    } finally {
      await setInstance('https://harbour.my.salesforce.com');
    }
    expect(await quiet()).toBe('https://harbour.my.salesforce.com/001G000001SUbc4IAD');
  });
});
