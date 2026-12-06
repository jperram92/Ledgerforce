/**
 * Undeliverable security notices over HTTP (T-0219, ADR-0127, RQ-0209). Real PostgreSQL as lf_app,
 * real sessions; the notices are written by the real approving transactions (0072, 0025). The
 * superuser only seeds users and sessions and inspects.
 *
 * SS-PLAT-242 (API) — GET /security-notices/no-recipient lists the tenant's no-recipient notices
 *   (both kinds, newest first, account last 3 digits, change id) for holders of
 *   security_notices.read (Owner, Finance Admin, Auditor); the Accountant and clerks get 403;
 *   another tenant sees none.
 * SS-PLAT-244 (API) — GET /auth/me carries `attention.failed_security_notices` (the tenant's failed
 *   notices) for holders of security_notices.read only, and only when it is above zero; for
 *   everyone else the body is unchanged (T-0220).
 * SS-PLAT-262 (API, T-0300 m-3) — an API token never gets the counts: /auth/me answers a token
 *   401 unauthenticated whatever its scopes (a token is not a session, ADR-0027), so a token
 *   without security_notices.read held by an Owner learns nothing; the Owner's session does.
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { approveRemittanceAccountChange, requestRemittanceAccountChange } from '@ledgerforce/ar';
import { dispatchSecurityNotices, type EmailMessage, type EmailSender } from '@ledgerforce/email';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createParty, requestBankDetailChange, verifyBankDetailChange } from '@ledgerforce/parties';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const TENANT = '01900000-0000-7000-8000-000000021911';
const OTHER = '01900000-0000-7000-8000-000000021912';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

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

let f: LedgerFixture;
let api: Api;
const cookies = new Map<string, string>();
const people: Record<string, { id: string; tenant: string; role: string }> = {
  owner: { id: randomUUID(), tenant: TENANT, role: 'owner' },
  fa: { id: randomUUID(), tenant: TENANT, role: 'finance_admin' },
  auditor: { id: randomUUID(), tenant: TENANT, role: 'auditor' },
  accountant: { id: randomUUID(), tenant: TENANT, role: 'accountant' },
  clerk: { id: randomUUID(), tenant: TENANT, role: 'ap_clerk' },
  approver: { id: randomUUID(), tenant: TENANT, role: 'approver' },
  ownerB: { id: randomUUID(), tenant: OTHER, role: 'owner' },
};
const idOf = (who: string): string => people[who]?.id ?? '';

function call(path: string, who: string): Promise<Response> {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  return fetch(`${api.url}${path}`, { headers: h });
}

async function addPerson(who: string): Promise<void> {
  const p = people[who];
  if (!p) throw new Error(who);
  await f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [p.id, p.tenant, `${who.toLowerCase()}@undeliverable.test`, who],
  );
  await f.admin.query('INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)', [
    p.tenant,
    p.id,
    p.role,
  ]);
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

async function bankAccount(glAccountId: string, last3: string): Promise<string> {
  const id = randomUUID();
  await f.inTenant((trx) =>
    trx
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
      .execute(),
  );
  return id;
}

async function remittanceChange(bankAccountId: string): Promise<string> {
  const changeId = randomUUID();
  const companyId = f.companyId;
  await f.inTenant((trx) =>
    requestRemittanceAccountChange(trx, {
      companyId,
      changeId,
      bankAccountId,
      requestedBy: idOf('accountant'),
    }),
  );
  await f.inTenant((trx) =>
    approveRemittanceAccountChange(trx, { companyId, changeId, approvedBy: idOf('approver') }),
  );
  return changeId;
}

let remittanceChangeId = '';
let supplierChangeId = '';

beforeAll(async () => {
  f = await createLedgerFixture(TENANT);
  await f.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Other Pty Ltd')`, [OTHER]);
  // Nobody holds Owner or Finance Admin yet: the approval writes one no_recipient notice (0072).
  for (const who of ['accountant', 'approver', 'ownerB']) await addPerson(who);
  const bankAccountId = await bankAccount(f.acct['1010'] ?? '', '678');
  remittanceChangeId = await remittanceChange(bankAccountId);
  for (const who of ['owner', 'fa', 'auditor', 'clerk']) await addPerson(who);
  // Failing: a change now notifies the Owner and the Finance Admin; the mail server refuses both.
  await remittanceChange(await bankAccount(f.acct['1020'] ?? '', '321'));
  await dispatchSecurityNotices(f.db, f.tenantId, { sender: refusing, now: new Date() });
  // A supplier with no remittance contact: verification writes one no_recipient notice (0025).
  const party = await f.inTenant((trx) =>
    createParty(trx, f.companyId, { legalName: 'No Contact Pty Ltd', roles: ['supplier'] }),
  );
  const clerkSession = await session(idOf('clerk'));
  const { changeId } = await f.inTenant((trx) =>
    requestBankDetailChange(trx, kms, {
      partyId: party,
      account: {
        bsb: '062-000',
        accountNumber: '555666777',
        accountName: 'Supplier',
        source: 'ui',
      },
      requestedBy: idOf('clerk'),
      sessionId: clerkSession,
    }),
  );
  supplierChangeId = changeId;
  const ownerSession = await session(idOf('owner'));
  await f.inTenant((trx) =>
    verifyBankDetailChange(trx, {
      changeId,
      verifiedBy: idOf('owner'),
      sessionId: ownerSession,
      confirmationNote: 'Phoned the supplier on the number on file; confirmed.',
    }),
  );
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
  for (const [who, p] of Object.entries(people)) {
    if (!api.sessions) throw new Error('sessions not configured');
    cookies.set(
      who,
      await api.sessions.create(p.tenant, {
        userId: p.id,
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(),
      }),
    );
  }
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-242: no-recipient security notices are listed for administrators of their tenant', () => {
  it('SS-PLAT-242 Owner, Finance Admin and Auditor see both kinds, newest first, masked [T-0219]', async () => {
    for (const who of ['owner', 'fa', 'auditor']) {
      const res = await call('/security-notices/no-recipient', who);
      expect(res.status, who).toBe(200);
      const body = (await res.json()) as { notices: Record<string, unknown>[] };
      expect(body.notices).toEqual([
        {
          kind: 'bank_details_changed',
          id: expect.any(String) as unknown,
          context: 'No Contact Pty Ltd',
          account_last3: '777',
          created_at: expect.any(String) as unknown,
          change_id: supplierChangeId,
          salesforce_account_url: null,
          acknowledgement: null,
        },
        {
          kind: 'remittance_account_changed',
          id: expect.any(String) as unknown,
          context: 'Harbour & Co Pty Ltd',
          account_last3: '678',
          created_at: expect.any(String) as unknown,
          change_id: remittanceChangeId,
          salesforce_account_url: null,
          acknowledgement: null,
        },
      ]);
      expect(JSON.stringify(body)).not.toMatch(/555666777|666777/);
    }
  });

  it('SS-PLAT-242 the Accountant and a clerk are refused; another tenant sees none [T-0219]', async () => {
    for (const who of ['accountant', 'clerk']) {
      expect((await call('/security-notices/no-recipient', who)).status, who).toBe(403);
    }
    const other = await call('/security-notices/no-recipient', 'ownerB');
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({ notices: [] });
  });
});

/** An API token of `who` with `scopes`, issued over HTTP from their MFA session. */
async function issueToken(who: string, scopes: string[]): Promise<string> {
  const res = await fetch(`${api.url}/api-tokens`, {
    method: 'POST',
    headers: {
      cookie: `lf_session=${cookies.get(who) ?? ''}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: `T-0300 ${scopes.join(' ')}`, scopes }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

describe('SS-PLAT-262: an API token never receives the attention counts of /auth/me (T-0300 m-3)', () => {
  it('SS-PLAT-262 an Owner token, with or without security_notices.read, is refused /auth/me without counts; the session gets them [T-0300]', async () => {
    const me = (token: string) =>
      fetch(`${api.url}/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    for (const scopes of [['ar.read'], ['security_notices.read']]) {
      const res = await me(await issueToken('owner', scopes));
      const text = await res.text();
      // A token is not a session (ADR-0027): who-am-I and its alert are for the signed-in shell.
      expect(res.status, scopes.join()).toBe(401);
      expect(JSON.parse(text), scopes.join()).toEqual({ error: 'unauthenticated' });
      expect(text, scopes.join()).not.toMatch(/attention|security_notices|failed/);
    }
    // Positive control: the same Owner's session gets the counts.
    expect(await (await call('/auth/me', 'owner')).json()).toMatchObject({
      attention: { failed_security_notices: 2, unacknowledged_no_recipient_security_notices: 2 },
    });
  });
});

describe('SS-PLAT-244: /auth/me tells administrators how many security notices are failing', () => {
  it('SS-PLAT-244 Owner, Finance Admin and Auditor get the count of failed notices [T-0220]', async () => {
    for (const who of ['owner', 'fa', 'auditor']) {
      const res = await call('/auth/me', who);
      expect(res.status, who).toBe(200);
      expect(await res.json(), who).toEqual({
        tenant_id: TENANT,
        user_id: idOf(who),
        display_name: who,
        // T-0289 (ADR-0129): the two no-recipient notices are unacknowledged.
        attention: { failed_security_notices: 2, unacknowledged_no_recipient_security_notices: 2 },
      });
    }
  });

  it('SS-PLAT-244 without security_notices.read, or at zero, the body is unchanged [T-0220]', async () => {
    for (const who of ['accountant', 'clerk', 'approver']) {
      const res = await call('/auth/me', who);
      expect(res.status, who).toBe(200);
      expect(await res.json(), who).toEqual({
        tenant_id: TENANT,
        user_id: idOf(who),
        display_name: who,
      });
    }
    const other = await call('/auth/me', 'ownerB');
    expect(await other.json()).toEqual({
      tenant_id: OTHER,
      user_id: idOf('ownerB'),
      display_name: 'ownerB',
    });
  });
});
