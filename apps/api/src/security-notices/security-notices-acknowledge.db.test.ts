/**
 * Acknowledging no-recipient security notices over HTTP (T-0289, ADR-0129, RQ-0211). Real
 * PostgreSQL as lf_app, real sessions; the notices are written by the real approving transactions
 * (0072, 0025) and fail through the real dispatcher. The superuser only seeds users and sessions
 * and inspects.
 *
 * SS-PLAT-249 (API) — `POST /security-notices/:kind/:id/acknowledge` needs
 *   security_notices.acknowledge (Owner, Finance Admin; never a token scope) and an
 *   Idempotency-Key: 201 new, 200 replay (same person, same note), 409 a second one or a notice
 *   that had a recipient, 403 the change's requester (sod_violation SOD_SECURITY_NOTICE_SELF_ACK,
 *   security review 1 MAJOR-1), 400 a missing key, a short note or a note holding an account or
 *   phone number, 404 an
 *   unknown notice or another tenant's; audited; the list carries the acknowledgement; and
 *   `GET /auth/me` gives `attention.unacknowledged_no_recipient_security_notices` beside the
 *   failed count, each only when above zero.
 * SS-PLAT-263 (API, T-0304 LOW-1, INFO-1) — a replay by the person who already acknowledged a
 *   notice answers 200 with or without `sod_exception` and records no second SoD exception or
 *   action; an uppercase notice id in the URL is the same notice (201, then 200 on replay).
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { approveRemittanceAccountChange, requestRemittanceAccountChange } from '@ledgerforce/ar';
import { dispatchSecurityNotices, type EmailSender } from '@ledgerforce/email';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createParty, requestBankDetailChange, verifyBankDetailChange } from '@ledgerforce/parties';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const TENANT = '01900000-0000-7000-8000-000000028911';
const OTHER = '01900000-0000-7000-8000-000000028912';
const PHONED = 'Phoned the supplier on the number on file; they confirmed the new account.';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

const refusing: EmailSender = {
  send(): Promise<string> {
    const e = new Error('421 4.7.0 try again later') as Error & {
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
  fay: { id: randomUUID(), tenant: TENANT, role: 'accountant' },
  accountant: { id: randomUUID(), tenant: TENANT, role: 'accountant' },
  approver: { id: randomUUID(), tenant: TENANT, role: 'approver' },
  owner: { id: randomUUID(), tenant: TENANT, role: 'owner' },
  fa: { id: randomUUID(), tenant: TENANT, role: 'finance_admin' },
  auditor: { id: randomUUID(), tenant: TENANT, role: 'auditor' },
  clerk: { id: randomUUID(), tenant: TENANT, role: 'ap_clerk' },
  ownerB: { id: randomUUID(), tenant: OTHER, role: 'owner' },
};
const idOf = (who: string): string => people[who]?.id ?? '';

function call(
  method: string,
  path: string,
  who: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Response> {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin', ...headers };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const acknowledge = (
  kind: string,
  id: string,
  who: string,
  note: unknown,
  key?: string,
  extra: Record<string, unknown> = {},
) =>
  call(
    'POST',
    `/security-notices/${kind}/${id}/acknowledge`,
    who,
    key === undefined ? {} : { 'idempotency-key': key },
    { note, ...extra },
  );

async function addPerson(who: string): Promise<void> {
  const p = people[who];
  if (!p) throw new Error(who);
  await f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [p.id, p.tenant, `${who.toLowerCase()}@acknowledge.test`, who],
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

async function remittanceChange(bankAccountId: string, requester: string): Promise<string> {
  const changeId = randomUUID();
  const companyId = f.companyId;
  await f.inTenant((trx) =>
    requestRemittanceAccountChange(trx, {
      companyId,
      changeId,
      bankAccountId,
      requestedBy: idOf(requester),
    }),
  );
  await f.inTenant((trx) =>
    approveRemittanceAccountChange(trx, { companyId, changeId, approvedBy: idOf('approver') }),
  );
  return changeId;
}

const firstNotice = async (table: string, changeId: string) =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id FROM app.${table} WHERE change_id = $1 ORDER BY id LIMIT 1`,
      [changeId],
    )
  ).rows[0]?.id ?? '';

const audits = async (noticeId: string) =>
  (
    await f.admin.query<{ action: string; actor_user_id: string; after: Record<string, unknown> }>(
      `SELECT action, actor_user_id, after FROM audit.audit_log
        WHERE entity_type = 'security_notice_acknowledgement' AND entity_id = $1 ORDER BY id`,
      [noticeId],
    )
  ).rows;

let remittanceNotice = '';
let supplierNotice = '';
let failedNotice = '';

beforeAll(async () => {
  f = await createLedgerFixture(TENANT);
  await f.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Other Pty Ltd')`, [OTHER]);
  // Nobody holds Owner or Finance Admin yet: Fay asks, the approval has nobody to tell (0072).
  for (const who of ['fay', 'accountant', 'approver', 'ownerB']) await addPerson(who);
  remittanceNotice = await firstNotice(
    'remittance_account_notice',
    await remittanceChange(await bankAccount(f.acct['1010'] ?? '', '678'), 'fay'),
  );
  for (const who of ['owner', 'fa', 'auditor', 'clerk']) await addPerson(who);
  // Fay is promoted afterwards: Finance Admin now, but she requested that change.
  await f.admin.query(
    `INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, 'finance_admin')`,
    [TENANT, idOf('fay')],
  );
  // Failing: a change now notifies the Owner and both Finance Admins; the mail server refuses.
  failedNotice = await firstNotice(
    'remittance_account_notice',
    await remittanceChange(await bankAccount(f.acct['1020'] ?? '', '321'), 'accountant'),
  );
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
  const ownerSession = await session(idOf('owner'));
  await f.inTenant((trx) =>
    verifyBankDetailChange(trx, {
      changeId,
      verifiedBy: idOf('owner'),
      sessionId: ownerSession,
      confirmationNote: PHONED,
    }),
  );
  supplierNotice = await firstNotice('bank_detail_change_notice', changeId);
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

const me = async (who: string) => (await call('GET', '/auth/me', who)).json();

describe('SS-PLAT-249: administrators acknowledge no-recipient notices over HTTP', () => {
  it('SS-PLAT-249 /auth/me counts failed and unacknowledged notices separately for readers only [T-0289]', async () => {
    for (const who of ['owner', 'fa', 'auditor']) {
      expect(await me(who), who).toEqual({
        tenant_id: TENANT,
        user_id: idOf(who),
        display_name: who,
        attention: { failed_security_notices: 3, unacknowledged_no_recipient_security_notices: 2 },
      });
    }
    for (const who of ['accountant', 'clerk', 'approver']) {
      expect(await me(who), who).toEqual({
        tenant_id: TENANT,
        user_id: idOf(who),
        display_name: who,
      });
    }
  });

  it('SS-PLAT-249 the permission is known and never a token scope [T-0289]', async () => {
    const { rows } = await f.admin.query<{ known: boolean; scope: boolean }>(
      `SELECT app.permission_known('security_notices.acknowledge') AS known,
              app.token_scope_allowed('security_notices.acknowledge') AS scope`,
    );
    expect(rows[0]).toEqual({ known: true, scope: false });
  });

  it('SS-PLAT-249 refusals: key, note, role, requester, unknown, other tenant, had a recipient [T-0289]', async () => {
    const S = 'bank_details_changed';
    const R = 'remittance_account_changed';
    expect((await acknowledge(S, supplierNotice, 'owner', PHONED)).status).toBe(400);
    const short = await acknowledge(S, supplierNotice, 'owner', ' ok ', 'k-short');
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ error: 'invalid_note' });
    expect((await acknowledge(S, supplierNotice, 'owner', 42, 'k-num')).status).toBe(400);
    for (const who of ['auditor', 'accountant', 'clerk']) {
      expect((await acknowledge(S, supplierNotice, who, PHONED, `k-${who}`)).status, who).toBe(403);
    }
    const requester = await acknowledge(R, remittanceNotice, 'fay', PHONED, 'k-fay');
    expect(requester.status).toBe(403);
    // Superseded expectation (DL-1221): the refusal now comes from the SoD engine, as for every
    // other maker-checker step, with the rule and whether a small-team exception could allow it.
    expect(await requester.json()).toEqual({
      error: 'sod_violation',
      rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
      small_team_exception_required: false,
    });
    const denials = await f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log
        WHERE action = 'sod_violation' AND entity_type = 'security_notice' AND entity_id = $1`,
      [remittanceNotice],
    );
    expect(denials.rows.map((r) => r.after['rule'])).toEqual(['SOD_SECURITY_NOTICE_SELF_ACK']);
    const digits = await acknowledge(
      S,
      supplierNotice,
      'owner',
      'Called Jo, confirmed account 12345678 is theirs.',
      'k-digits',
    );
    expect(digits.status).toBe(400);
    expect(await digits.json()).toMatchObject({ error: 'note_contains_number' });
    expect((await acknowledge(S, randomUUID(), 'owner', PHONED, 'k-unknown')).status).toBe(404);
    expect((await acknowledge('nonsense', supplierNotice, 'owner', PHONED, 'k-kind')).status).toBe(
      404,
    );
    expect((await acknowledge(R, supplierNotice, 'owner', PHONED, 'k-wrong-kind')).status).toBe(
      404,
    );
    expect((await acknowledge(S, supplierNotice, 'ownerB', PHONED, 'k-other')).status).toBe(404);
    const failed = await acknowledge(R, failedNotice, 'owner', PHONED, 'k-failed');
    expect(failed.status).toBe(409);
    expect(await failed.json()).toMatchObject({ error: 'security_notice_not_no_recipient' });
    const { rows } = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.security_notice_acknowledgement`,
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('SS-PLAT-249 201 records it, a replay answers 200, a different second one 409; audited; listed [T-0289]', async () => {
    const S = 'bank_details_changed';
    const first = await acknowledge(S, supplierNotice, 'owner', PHONED, 'k-ack-1');
    expect(first.status).toBe(201);
    const body = (await first.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: S,
      id: supplierNotice,
      context: 'No Contact Pty Ltd',
      account_last3: '777',
      acknowledgement: { by: 'owner', note: PHONED, at: expect.any(String) as unknown },
    });
    const again = await acknowledge(S, supplierNotice, 'owner', PHONED, 'k-ack-2');
    expect(again.status).toBe(200);
    const other = await acknowledge(
      S,
      supplierNotice,
      'fa',
      'Met them in person this morning.',
      'k-3',
    );
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: 'security_notice_already_acknowledged' });
    expect(await audits(supplierNotice)).toEqual([
      {
        action: 'POST /security-notices/:kind/:id/acknowledge',
        actor_user_id: idOf('owner'),
        after: expect.objectContaining({ kind: S, created: true, note: PHONED }) as unknown,
      },
      {
        action: 'POST /security-notices/:kind/:id/acknowledge',
        actor_user_id: idOf('owner'),
        after: expect.objectContaining({ kind: S, created: false }) as unknown,
      },
    ]);
    const list = (await (
      await call('GET', '/security-notices/no-recipient', 'auditor')
    ).json()) as {
      notices: { id: string; acknowledgement: unknown }[];
    };
    expect(list.notices.find((n) => n.id === supplierNotice)?.acknowledgement).toEqual(
      body['acknowledgement'],
    );
    expect(list.notices.find((n) => n.id === remittanceNotice)?.acknowledgement).toBeNull();
    expect(await me('owner')).toMatchObject({
      attention: { failed_security_notices: 3, unacknowledged_no_recipient_security_notices: 1 },
    });
  });

  it('SS-PLAT-254 small-team mode: the requester, alone eligible, needs a recorded exception; then the count leaves /auth/me [T-0289]', async () => {
    const R = 'remittance_account_changed';
    await f.admin.query(
      `INSERT INTO app.sod_settings (tenant_id, small_team_mode, set_by, reason)
       VALUES ($1, true, $2, 'Only Fay looks after the books now')`,
      [TENANT, idOf('owner')],
    );
    // Fay is now the only one who may acknowledge (the Owner and the other Finance Admin left).
    await f.admin.query(
      `UPDATE app.user_role SET revoked_at = clock_timestamp(), revoked_by = $2,
              revoke_reason = 'Left the business'
        WHERE tenant_id = $1 AND user_id = ANY($3::uuid[])`,
      [TENANT, idOf('owner'), [idOf('owner'), idOf('fa')]],
    );
    const note = 'Checked the new account with our bank in branch; it is ours.';
    const without = await acknowledge(R, remittanceNotice, 'fay', note, 'k-st-1');
    expect(without.status).toBe(403);
    expect(await without.json()).toEqual({
      error: 'sod_violation',
      rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
      small_team_exception_required: true,
    });
    const r = await acknowledge(R, remittanceNotice, 'fay', note, 'k-st-2', {
      sod_exception: { reason: 'Only I am left; I checked it with the bank in person.' },
    });
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ acknowledgement: { by: 'fay', note } });
    const ex = await f.admin.query<{ rule: string; step: string; actor_user_id: string }>(
      `SELECT rule, step, actor_user_id FROM app.sod_exception
        WHERE tenant_id = $1 AND subject_type = 'security_notice' AND subject_id = $2`,
      [TENANT, remittanceNotice],
    );
    expect(ex.rows).toEqual([
      {
        rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
        step: 'security_notice.acknowledge',
        actor_user_id: idOf('fay'),
      },
    ]);
    expect(await me('fay')).toEqual({
      tenant_id: TENANT,
      user_id: idOf('fay'),
      display_name: 'fay',
      attention: { failed_security_notices: 3 },
    });
  });
});

describe('SS-PLAT-263: replays stay idempotent and the notice id is case-insensitive (T-0304)', () => {
  const R = 'remittance_account_changed';
  const note = 'Checked the new account with our bank in branch; it is ours.';
  const sodRows = async (subject: string) =>
    (
      await f.admin.query<{ exceptions: number; actions: number }>(
        `SELECT (SELECT count(*)::int FROM app.sod_exception
                  WHERE tenant_id = $1 AND subject_type = 'security_notice' AND subject_id = $2) AS exceptions,
                (SELECT count(*)::int FROM app.sod_action
                  WHERE tenant_id = $1 AND subject_type = 'security_notice' AND subject_id = $2) AS actions`,
        [TENANT, subject],
      )
    ).rows[0];

  it('SS-PLAT-263 the small-team requester replays with and without the exception: 200, no second exception or action [T-0304]', async () => {
    // Fay acknowledged her own change as a small-team exception in SS-PLAT-254 above.
    const before = await sodRows(remittanceNotice);
    expect(before).toEqual({ exceptions: 1, actions: 1 });
    const withException = await acknowledge(R, remittanceNotice, 'fay', note, 'k-rp-1', {
      sod_exception: { reason: 'Only I am left; I checked it with the bank in person.' },
    });
    expect(withException.status).toBe(200);
    expect(await withException.json()).toMatchObject({ acknowledgement: { by: 'fay', note } });
    const without = await acknowledge(R, remittanceNotice, 'fay', note, 'k-rp-2');
    expect(without.status).toBe(200);
    expect(await without.json()).toMatchObject({ acknowledgement: { by: 'fay', note } });
    const upper = await acknowledge(R, remittanceNotice.toUpperCase(), 'fay', note, 'k-rp-3');
    expect(upper.status).toBe(200);
    expect(await sodRows(remittanceNotice)).toEqual(before);
    // A different note from the same person is still a second acknowledgement: 409, nothing new.
    const different = await acknowledge(R, remittanceNotice, 'fay', `${note} Again.`, 'k-rp-4');
    expect(different.status).toBe(409);
    expect(await sodRows(remittanceNotice)).toEqual(before);
  });

  it('SS-PLAT-263 an uppercase notice id acknowledges the notice (201) and answers in lowercase [T-0304]', async () => {
    // A fresh no-recipient notice: the clerk asks, the Owner (back with a new grant) verifies.
    await f.admin.query(
      `INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [TENANT, idOf('owner')],
    );
    const party = await f.inTenant((trx) =>
      createParty(trx, f.companyId, { legalName: 'Upper Case Pty Ltd', roles: ['supplier'] }),
    );
    const { changeId } = await f.inTenant(async (trx) =>
      requestBankDetailChange(trx, kms, {
        partyId: party,
        account: {
          bsb: '062-000',
          accountNumber: '444555888',
          accountName: 'Supplier',
          source: 'ui',
        },
        requestedBy: idOf('clerk'),
        sessionId: await session(idOf('clerk')),
      }),
    );
    const ownerSession = await session(idOf('owner'));
    await f.inTenant((trx) =>
      verifyBankDetailChange(trx, {
        changeId,
        verifiedBy: idOf('owner'),
        sessionId: ownerSession,
        confirmationNote: PHONED,
      }),
    );
    const notice = await firstNotice('bank_detail_change_notice', changeId);
    const S = 'bank_details_changed';
    const first = await acknowledge(S, notice.toUpperCase(), 'fay', PHONED, 'k-up-1');
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ id: notice, acknowledgement: { by: 'fay' } });
    const replay = await acknowledge(S, notice.toUpperCase(), 'fay', PHONED, 'k-up-2');
    expect(replay.status).toBe(200);
    expect((await audits(notice)).map((a) => a.after)).toEqual([
      expect.objectContaining({ created: true }),
      expect.objectContaining({ created: false }),
    ]);
  });
});
