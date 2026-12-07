/**
 * Acknowledging no-recipient security notices (T-0289, ADR-0129, RQ-0211) against a real
 * PostgreSQL as lf_app. The notices are written by the real approving transactions (0072
 * remittance account changes, 0025 supplier bank-detail changes); failed ones fail through the real
 * dispatcher (T-0197). The superuser only seeds sessions and settings, and inspects.
 *
 * SS-PLAT-248 (db) — `acknowledgeSecurityNotice` stores one append-only acknowledgement per
 *   no-recipient notice with who, when (database clock) and how it was confirmed; a replay by the
 *   same person with the same note adds nothing; a second one, a short note, a notice that had a
 *   recipient, someone who is not an active Owner or Finance Admin and the change's requester are
 *   refused (the requester is allowed in small-team mode); UPDATE and DELETE are refused;
 *   `listNoRecipientSecurityNotices` carries the acknowledgement; and
 *   `countUnacknowledgedNoRecipientSecurityNotices` counts what is left, per tenant.
 * SS-PLAT-254 (db, security review 1 MAJOR-1) — the requester needs small-team mode AND a recorded
 *   SoD exception (SOD_SECURITY_NOTICE_SELF_ACK) for that notice; it then shows on the weekly
 *   SoD exception report.
 * SS-PLAT-255 (db, MINOR-1/2) — a revoked role or a disabled user is refused; a note holding 6 or
 *   more digits (an account or phone number) is refused.
 * SS-PLAT-264 (db, T-0304 LOW-2, RQ-0214) — numbers split by dots, slashes or several spaces, and
 *   fullwidth or Arabic-Indic digits, are refused by the module and by the database guard; ISO and
 *   day/month/year dates are accepted; `app.note_holds_number` (migration 0098) and the shared
 *   `noteHoldsNumber` agree on every case of NOTE_NUMBER_CASES.
 * SS-PLAT-268 (db, T-0315 LOW-A, RQ-0216) — Unicode format characters (Cf), default-ignorable code
 *   points and enclosing marks are removed, group separators directly between digits join them,
 *   and superscript, subscript and enclosed digits fold to their digits, in the database
 *   (`app.note_holds_number`, migration 0099) exactly as in the shared function: every removed
 *   range and every digit form is run through both, and the guard refuses the review's strings.
 * SS-PLAT-286 (db, T-0322, T-0315 review LOW-2, RQ-0219) — generic combining marks are removed,
 *   `:` and `|` (and look-alikes) separate, space runs count once and ` , ` joins digits, while
 *   clock times stay prose (migration 0101): every new table entry runs through both copies, and
 *   the guard refuses the review's strings and accepts a note with a date, times and a list.
 * SS-PLAT-292 (db, T-0334, T-0322 review LOW-3/INFO-4, DL-1345) — the documented accidental-paste
 *   scope (a clock time next to other digits through a space; colon look-alikes that are not
 *   folded) is accepted by `app.note_holds_number` exactly as by `noteHoldsNumber`.
 * SS-PLAT-293 (db, T-0334, T-0322 review INFO-5, DL-1346) — a seeded fast-check comparison of
 *   both copies over random digits, separators, look-alikes, combining marks and spaces finds no
 *   difference, so an edit that changes what one copy matches at some position fails CI.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { approveRemittanceAccountChange, requestRemittanceAccountChange } from '@ledgerforce/ar';
import { withTenant, type Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createParty, requestBankDetailChange, verifyBankDetailChange } from '@ledgerforce/parties';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import fc from 'fast-check';
import {
  NOTE_ACCEPTED_ENCODING_CASES,
  NOTE_BARS,
  NOTE_COLONS,
  NOTE_COMBINING_RANGES,
  NOTE_DIGIT_FORMS,
  NOTE_GROUP_SEPARATORS,
  NOTE_NUMBER_CASES,
  NOTE_REMOVED_RANGES,
  noteHoldsNumber,
} from '@ledgerforce/shared/guards';
import { sql, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acknowledgeSecurityNotice,
  countUnacknowledgedNoRecipientSecurityNotices,
  SecurityNoticeAcknowledgeRefused,
} from './security-notice-acknowledgement.ts';
import { dispatchSecurityNotices } from './security-notice-email.ts';
import {
  countFailingSecurityNotices,
  listNoRecipientSecurityNotices,
} from './security-notice-visibility.ts';
import type { EmailSender } from './sender.ts';

type Trx = Transaction<Database>;

const TENANT = '01900000-0000-7000-8000-000000028901';
const OTHER = '01900000-0000-7000-8000-000000028902';
const PHONED = 'Phoned the supplier on the number on file; they confirmed the new account.';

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

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

let f: LedgerFixture;
let owner = '';
let fay = '';
let ann = '';
let clerk = '';
let remittanceNotice = '';
let lonelyNotice = '';
let lonelyNotice2 = '';
let failedNotice = '';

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
      email: `${name.toLowerCase().replace(/ /g, '.')}@ack.test`,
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

/** A verified change for a supplier without a remittance contact: one no_recipient notice. */
async function lonelySupplierNotice(legalName: string, accountNumber: string): Promise<string> {
  const partyId = await f.inTenant((trx) =>
    createParty(trx, f.companyId, { legalName, roles: ['supplier'] }),
  );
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
      confirmationNote: PHONED,
    }),
  );
  const { rows } = await f.admin.query<{ id: string }>(
    `SELECT id FROM app.bank_detail_change_notice WHERE change_id = $1`,
    [changeId],
  );
  return rows[0]?.id ?? '';
}

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof SecurityNoticeAcknowledgeRefused) return e.reason;
    throw e;
  }
  return 'accepted';
};

const ack = (
  noticeId: string,
  by: string,
  note: string,
  kind: 'bank_details_changed' | 'remittance_account_changed' = 'bank_details_changed',
) =>
  f.inTenant((trx) => acknowledgeSecurityNotice(trx, { kind, noticeId, acknowledgedBy: by, note }));

beforeAll(async () => {
  f = await createLedgerFixture(TENANT);
  await f.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Other Pty Ltd')`, [OTHER]);
  let a1 = '';
  let a2 = '';
  let approver = '';
  await f.inTenant(async (trx) => {
    a1 = await bankAccount(trx, f.acct['1010'] ?? '', '678');
    a2 = await bankAccount(trx, f.acct['1020'] ?? '', '321');
    ann = await person(trx, 'Ann Accountant', 'accountant');
    fay = await person(trx, 'Fay Finance', 'accountant');
    approver = await person(trx, 'Abe Approver', 'approver');
  });
  // No Owner or Finance Admin yet: Fay (then an Accountant) asks, the approval has nobody to tell.
  const c0 = await remittanceChange(a1, fay, approver);
  remittanceNotice =
    (
      await f.admin.query<{ id: string }>(
        `SELECT id FROM app.remittance_account_notice WHERE change_id = $1`,
        [c0],
      )
    ).rows[0]?.id ?? '';
  await f.inTenant(async (trx) => {
    owner = await person(trx, 'Oscar Owner', 'owner');
    clerk = await person(trx, 'Ada Clerk', 'ap_clerk');
    // Fay is promoted afterwards: she now holds Finance Admin but requested that change.
    await trx.insertInto('app.user_role').values({ user_id: fay, role: 'finance_admin' }).execute();
  });
  // Failed: the next remittance change notifies the Owner and Fay; the mail server refuses.
  const c1 = await remittanceChange(a2, ann, approver);
  await dispatchSecurityNotices(f.db, f.tenantId, { sender: refusing, now: new Date() });
  failedNotice =
    (
      await f.admin.query<{ id: string }>(
        `SELECT id FROM app.remittance_account_notice WHERE change_id = $1 LIMIT 1`,
        [c1],
      )
    ).rows[0]?.id ?? '';
  lonelyNotice = await lonelySupplierNotice('No Contact Pty Ltd', '555666777');
  lonelyNotice2 = await lonelySupplierNotice('Quiet Traders', '000111654');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-248: a no-recipient notice is acknowledged once, in an append-only record', () => {
  it('SS-PLAT-248 before any acknowledgement: three unacknowledged, two failed, nothing on the list [T-0289]', async () => {
    expect(await f.inTenant((trx) => countUnacknowledgedNoRecipientSecurityNotices(trx))).toBe(3);
    expect(await f.inTenant((trx) => countFailingSecurityNotices(trx))).toBe(2);
    const list = await f.inTenant((trx) => listNoRecipientSecurityNotices(trx));
    expect(list.map((n) => n.acknowledgement)).toEqual([null, null, null]);
  });

  it('SS-PLAT-248 the Owner acknowledges with who, when and how; the list carries it; the count drops [T-0289]', async () => {
    const before = Date.now();
    const r = await ack(lonelyNotice, owner, `  ${PHONED}  `);
    expect(r.created).toBe(true);
    expect(r.acknowledgement).toEqual({
      byUserId: owner,
      byName: 'Oscar Owner',
      at: expect.any(Date) as unknown,
      note: PHONED,
    });
    expect(r.acknowledgement.at.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    const list = await f.inTenant((trx) => listNoRecipientSecurityNotices(trx));
    expect(list.find((n) => n.id === lonelyNotice)?.acknowledgement).toEqual(r.acknowledgement);
    expect(list.filter((n) => n.acknowledgement === null)).toHaveLength(2);
    expect(await f.inTenant((trx) => countUnacknowledgedNoRecipientSecurityNotices(trx))).toBe(2);
    const { rows } = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.security_notice_acknowledgement WHERE tenant_id = $1`,
      [TENANT],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('SS-PLAT-248 a replay adds nothing; a different second acknowledgement is refused [T-0289]', async () => {
    const replay = await ack(lonelyNotice, owner, PHONED);
    expect(replay.created).toBe(false);
    expect(replay.acknowledgement.note).toBe(PHONED);
    expect(
      await refusal(ack(lonelyNotice, owner, 'Met the supplier in person at their office.')),
    ).toBe('ALREADY_ACKNOWLEDGED');
    expect(await refusal(ack(lonelyNotice, fay, PHONED))).toBe('ALREADY_ACKNOWLEDGED');
  });

  it('SS-PLAT-248 a short note, a failed notice, an unknown notice and an Accountant are refused [T-0289]', async () => {
    expect(await refusal(ack(lonelyNotice2, owner, '  ok   '))).toBe('INVALID_NOTE');
    expect(await refusal(ack(lonelyNotice2, owner, 'x'.repeat(1001)))).toBe('INVALID_NOTE');
    expect(await refusal(ack(failedNotice, owner, PHONED, 'remittance_account_changed'))).toBe(
      'NOT_NO_RECIPIENT',
    );
    expect(await refusal(ack(randomUUID(), owner, PHONED))).toBe('NOT_FOUND');
    // A bank-detail notice id asked as a remittance notice is not found either.
    expect(await refusal(ack(lonelyNotice2, owner, PHONED, 'remittance_account_changed'))).toBe(
      'NOT_FOUND',
    );
    expect(await refusal(ack(lonelyNotice2, ann, PHONED))).toBe('NOT_ALLOWED');
    expect(await f.inTenant((trx) => countUnacknowledgedNoRecipientSecurityNotices(trx))).toBe(2);
  });

  it('SS-PLAT-248 the database refuses a direct insert by someone without the role, and forces the time [T-0289]', async () => {
    await expect(
      f.inTenant((trx) =>
        sql`INSERT INTO app.security_notice_acknowledgement
              (notice_kind, bank_detail_notice_id, note, acknowledged_by)
            VALUES ('bank_details_changed', ${lonelyNotice2}, ${PHONED}, ${clerk})`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      f.inTenant((trx) =>
        sql`INSERT INTO app.security_notice_acknowledgement
              (notice_kind, remittance_notice_id, note, acknowledged_by)
            VALUES ('remittance_account_changed', ${failedNotice}, ${PHONED}, ${owner})`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  // Superseded expectation (security review 1, MAJOR-1; DL-1221): small-team mode alone used to be
  // enough. Now the requester needs small-team mode AND a recorded SoD exception for this notice,
  // so the act appears on the weekly SoD exception report (design §6.5, as 0025/0071).
  it('SS-PLAT-254 the requester is refused, also in small-team mode without a recorded exception [T-0289]', async () => {
    expect(await refusal(ack(remittanceNotice, fay, PHONED, 'remittance_account_changed'))).toBe(
      'REQUESTER',
    );
    await f.admin.query(
      `INSERT INTO app.sod_settings (tenant_id, small_team_mode, set_by, reason)
       VALUES ($1, true, $2, 'Two people run the business')`,
      [TENANT, owner],
    );
    expect(
      await refusal(
        ack(
          remittanceNotice,
          fay,
          'Checked the new account with the bank in branch; it is ours.',
          'remittance_account_changed',
        ),
      ),
    ).toBe('REQUESTER');
    // An exception for another rule, subject or person does not count either.
    expect(
      await refusal(
        f.inTenant(async (trx) => {
          await sql`INSERT INTO app.sod_exception (rule, subject_type, subject_id, step,
                                                   actor_user_id, kind, reason)
                    VALUES ('SOD_SECURITY_NOTICE_SELF_ACK', 'security_notice', ${lonelyNotice2},
                            'security_notice.acknowledge', ${fay}, 'recorded_exception',
                            'Only two of us; I phoned the bank myself.')`.execute(trx);
          return acknowledgeSecurityNotice(trx, {
            kind: 'remittance_account_changed',
            noticeId: remittanceNotice,
            acknowledgedBy: fay,
            note: 'Checked the new account with the bank in branch; it is ours.',
          });
        }),
      ),
    ).toBe('REQUESTER');
    expect(await f.inTenant((trx) => countUnacknowledgedNoRecipientSecurityNotices(trx))).toBe(2);
  });

  it('SS-PLAT-254 in small-team mode, with the exception recorded first, it is accepted and on the weekly review [T-0289]', async () => {
    const r = await f.inTenant(async (trx) => {
      await sql`INSERT INTO app.sod_exception (rule, subject_type, subject_id, step, actor_user_id,
                                               kind, reason)
                VALUES ('SOD_SECURITY_NOTICE_SELF_ACK', 'security_notice', ${remittanceNotice},
                        'security_notice.acknowledge', ${fay}, 'recorded_exception',
                        'Only two of us; I phoned the bank myself.')`.execute(trx);
      return acknowledgeSecurityNotice(trx, {
        kind: 'remittance_account_changed',
        noticeId: remittanceNotice,
        acknowledgedBy: fay,
        note: 'Checked the new account with the bank in branch; it is ours.',
      });
    });
    expect(r.created).toBe(true);
    expect(r.acknowledgement.byName).toBe('Fay Finance');
    expect(await f.inTenant((trx) => countUnacknowledgedNoRecipientSecurityNotices(trx))).toBe(1);
    const report = await f.inTenant((trx) =>
      sql<{ rule: string; subject_id: string; actor_user_id: string; acknowledged: boolean }>`
        SELECT rule, subject_id, actor_user_id, acknowledged
          FROM app.sod_exception_report(
                 (date_trunc('week', (clock_timestamp() AT TIME ZONE app.sod_report_timezone())))::date)`
        .execute(trx)
        .then((x) => x.rows),
    );
    expect(report).toContainEqual({
      rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
      subject_id: remittanceNotice,
      actor_user_id: fay,
      acknowledged: false,
    });
    const { rows } = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'sod.exception_recorded' AND entity_id = $2`,
      [TENANT, remittanceNotice],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('SS-PLAT-255 a revoked Finance Admin role and a disabled user are refused [T-0289]', async () => {
    let revoked = '';
    let disabled = '';
    await f.inTenant(async (trx) => {
      revoked = await person(trx, 'Rex Revoked', 'finance_admin');
      disabled = await person(trx, 'Dee Disabled', 'finance_admin');
    });
    await f.admin.query(
      `UPDATE app.user_role SET revoked_at = clock_timestamp(), revoked_by = $3,
              revoke_reason = 'Left the business'
        WHERE tenant_id = $1 AND user_id = $2`,
      [TENANT, revoked, owner],
    );
    await f.admin.query(
      `UPDATE app.app_user SET status = 'disabled' WHERE tenant_id = $1 AND id = $2`,
      [TENANT, disabled],
    );
    expect(await refusal(ack(lonelyNotice2, revoked, PHONED))).toBe('NOT_ALLOWED');
    expect(await refusal(ack(lonelyNotice2, disabled, PHONED))).toBe('NOT_ALLOWED');
  });

  it('SS-PLAT-255 a note with an account or phone number (6 or more digits) is refused [T-0289]', async () => {
    for (const note of [
      'Called Jo, confirmed account 12345678 is theirs.',
      'Phoned 0412 345 678 and they confirmed it.',
      'BSB 062-000 confirmed by phone with Jo.',
    ]) {
      expect(await refusal(ack(lonelyNotice2, owner, note)), note).toBe('NOTE_HAS_NUMBER');
      await expect(
        f.inTenant((trx) =>
          sql`INSERT INTO app.security_notice_acknowledgement
                (notice_kind, bank_detail_notice_id, note, acknowledged_by)
              VALUES ('bank_details_changed', ${lonelyNotice2}, ${note}, ${owner})`.execute(trx),
        ),
        note,
      ).rejects.toMatchObject({ code: '23514' });
    }
    // Dates and short numbers are fine.
    const ok = await ack(
      lonelyNotice2,
      owner,
      'Phoned on 30/11/2026 at 2:15 pm; ext 204 confirmed.',
    );
    expect(ok.created).toBe(true);
  });

  it('SS-PLAT-248 acknowledgements are never updated or deleted [T-0289]', async () => {
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.security_notice_acknowledgement SET note = 'changed later on'`.execute(trx),
      ),
    ).rejects.toThrow();
    await expect(
      f.inTenant((trx) => sql`DELETE FROM app.security_notice_acknowledgement`.execute(trx)),
    ).rejects.toThrow();
    const { rows } = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.security_notice_acknowledgement WHERE tenant_id = $1`,
      [TENANT],
    );
    expect(rows[0]?.n).toBe(3);
  });

  it('SS-PLAT-248 another tenant sees, counts and acknowledges nothing of this tenant [T-0289]', async () => {
    expect(
      await withTenant(f.db, OTHER, (trx) => countUnacknowledgedNoRecipientSecurityNotices(trx)),
    ).toBe(0);
    expect(
      await withTenant(f.db, OTHER, (trx) =>
        sql<{ n: number }>`SELECT count(*)::int AS n FROM app.security_notice_acknowledgement`
          .execute(trx)
          .then((r) => r.rows[0]?.n),
      ),
    ).toBe(0);
    expect(
      await refusal(
        withTenant(f.db, OTHER, (trx) =>
          acknowledgeSecurityNotice(trx, {
            kind: 'bank_details_changed',
            noticeId: lonelyNotice2,
            acknowledgedBy: owner,
            note: PHONED,
          }),
        ),
      ),
    ).toBe('NOT_FOUND');
  });
});

describe('SS-PLAT-264: the note filter of re-review 2, in the module and the database (T-0304)', () => {
  it('SS-PLAT-264 app.note_holds_number and the shared function agree on every case [T-0304]', async () => {
    for (const [note, holds] of NOTE_NUMBER_CASES) {
      const { rows } = await f.admin.query<{ holds: boolean }>(
        'SELECT app.note_holds_number($1) AS holds',
        [note],
      );
      expect(rows[0]?.holds, note).toBe(holds);
      expect(noteHoldsNumber(note), note).toBe(holds);
    }
  });

  it('SS-PLAT-264 split and non-ASCII numbers are refused by the module and the guard; a note with an ISO date is accepted [T-0304]', async () => {
    const notice = await lonelySupplierNotice('Dotted Numbers Pty Ltd', '222333444');
    for (const note of [
      'Called Jo, account 123.456.78 is theirs.',
      'Called Jo, account 12/34/56/78 is theirs.',
      'Called Jo, account 12  34  56  78 is theirs.',
      'Called Jo, account \uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18 is theirs.',
      'Called Jo, account \u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667 is theirs.',
    ]) {
      expect(await refusal(ack(notice, owner, note)), note).toBe('NOTE_HAS_NUMBER');
      await expect(
        f.inTenant((trx) =>
          sql`INSERT INTO app.security_notice_acknowledgement
                (notice_kind, bank_detail_notice_id, note, acknowledged_by)
              VALUES ('bank_details_changed', ${notice}, ${note}, ${owner})`.execute(trx),
        ),
        note,
      ).rejects.toMatchObject({ code: '23514', constraint: 'security_notice_ack_note_number' });
    }
    const ok = await ack(notice, owner, 'Phoned Jo on 2026-11-30 on the number we had; confirmed.');
    expect(ok.created).toBe(true);
  });
});

describe('SS-PLAT-268: format characters, group separators and digit forms, in the module and the database (T-0315)', () => {
  const holds = async (note: string): Promise<boolean | undefined> =>
    (await f.admin.query<{ holds: boolean }>('SELECT app.note_holds_number($1) AS holds', [note]))
      .rows[0]?.holds;

  it('SS-PLAT-268 every removed range, digit form and group separator gives the same answer in PostgreSQL and TypeScript [T-0315]', async () => {
    const notes: [string, boolean][] = [];
    for (const [lo, hi] of NOTE_REMOVED_RANGES) {
      const [a, b] = [String.fromCodePoint(lo), String.fromCodePoint(hi)];
      notes.push([`12${a}34${b}56`, true], [`ab${a}cd${b}ef 12345`, false]);
    }
    for (const [first, , count] of NOTE_DIGIT_FORMS)
      for (let k = 0; k < count; k += 1) {
        const ch = String.fromCodePoint(first + k);
        notes.push([ch.repeat(6), true], [`x${ch}y`, false]);
      }
    for (const c of NOTE_GROUP_SEPARATORS)
      notes.push([`12${c}345${c}6`, true], [`123${c} 456`, false]);
    for (const [note, expected] of notes) {
      expect(noteHoldsNumber(note), JSON.stringify(note)).toBe(expected);
      expect(await holds(note), JSON.stringify(note)).toBe(expected);
    }
  });

  it('SS-PLAT-268 the guard refuses the review strings; prose with commas and list markers is accepted [T-0315]', async () => {
    const notice = await lonelySupplierNotice('Format Characters Pty Ltd', '333444555');
    for (const note of [
      'Called Jo, account 12\u200e3456 is theirs.',
      'Called Jo, account \u202b12\u202c34\u202e56\u202c78 is theirs.',
      'Called Jo, account 1\u066b2\u066b3\u066b4\u066b5\u066b6 is theirs.',
      'Called Jo, account 12,345,678 is theirs.',
      'Called Jo, phone 0412_345_678 is theirs.',
      'Called Jo, account ¹²³⁴⁵⁶⁷⁸ is theirs.',
      'Called Jo, account ①②③④⑤⑥⑦⑧ is theirs.',
    ]) {
      expect(await refusal(ack(notice, owner, note)), note).toBe('NOTE_HAS_NUMBER');
      await expect(
        f.inTenant((trx) =>
          sql`INSERT INTO app.security_notice_acknowledgement
                (notice_kind, bank_detail_notice_id, note, acknowledged_by)
              VALUES ('bank_details_changed', ${notice}, ${note}, ${owner})`.execute(trx),
        ),
        note,
      ).rejects.toMatchObject({ code: '23514', constraint: 'security_notice_ack_note_number' });
    }
    const ok = await ack(
      notice,
      owner,
      'Called on 30/11/2026, 10.30 am; step ① of ③ done, ext 204.',
    );
    expect(ok.created).toBe(true);
  });
});

describe('SS-PLAT-286: combining marks, : and | separators, space runs and spaced commas, in the module and the database (T-0322)', () => {
  it('SS-PLAT-286 every combining-mark range, colon and bar look-alike, space run and spaced comma gives the same answer in PostgreSQL and TypeScript [T-0322]', async () => {
    const notes: [string, boolean][] = [];
    for (const [lo, hi] of NOTE_COMBINING_RANGES)
      for (let c = lo; c <= hi; c += 1) {
        const m = String.fromCodePoint(c);
        notes.push([`1${m}2${m}3${m}4${m}5${m}6${m}`, true], [`ab${m}cd 12345${m}`, false]);
      }
    for (const c of [...NOTE_COLONS, ...NOTE_BARS, ':', '|'])
      notes.push([`12${c}34${c}56${c}78`, true], [`ab${c}cd 1${c}2${c}3`, false]);
    for (const gap of [' ', '  ', '    ', '\t\t\t\t', ' , ', ' ,', ', ', ' | ', ' : '])
      notes.push([`123${gap}456`, gap !== ', ']);
    for (const t of ['0:00', '9:05', '10:30', '23:59', '10:30:15', '10:30-11:45', '23:59:59'])
      notes.push([`Called at ${t}, ext 204.`, false], [`Called on 30/11/2026 ${t}.`, false]);
    for (const [note, expected] of notes) {
      expect(noteHoldsNumber(note), JSON.stringify(note)).toBe(expected);
      const { rows } = await f.admin.query<{ holds: boolean }>(
        'SELECT app.note_holds_number($1) AS holds',
        [note],
      );
      expect(rows[0]?.holds, JSON.stringify(note)).toBe(expected);
    }
  });

  it('SS-PLAT-286 the guard refuses the LOW-2 strings; a note with a date, times and a list is accepted [T-0322]', async () => {
    const notice = await lonelySupplierNotice('Colon Separators Pty Ltd', '444555666');
    for (const note of [
      'Called Jo, BSB 062:000 acct 1234:5678 is theirs.',
      'Called Jo, account 12|34|56|78 is theirs.',
      'Called Jo, account 12    34    56 is theirs.',
      'Called Jo, account 12 , 345 , 678 is theirs.',
      'Called Jo, account 1̲2̲3̲4̲5̲6̲ is theirs.',
      'Called Jo, account 1́2́3́4́5́6́ is theirs.',
    ]) {
      expect(await refusal(ack(notice, owner, note)), note).toBe('NOTE_HAS_NUMBER');
      await expect(
        f.inTenant((trx) =>
          sql`INSERT INTO app.security_notice_acknowledgement
                (notice_kind, bank_detail_notice_id, note, acknowledged_by)
              VALUES ('bank_details_changed', ${notice}, ${note}, ${owner})`.execute(trx),
        ),
        note,
      ).rejects.toMatchObject({ code: '23514', constraint: 'security_notice_ack_note_number' });
    }
    const ok = await ack(
      notice,
      owner,
      'Phoned Jo on 30/11/2026 10:30, again 14:00-14:20; ext 204, 205 confirmed.',
    );
    expect(ok.created).toBe(true);
  });
});

describe('SS-PLAT-292: the accepted time-shaped and colon look-alike encodings, in the database (T-0334)', () => {
  it('SS-PLAT-292 app.note_holds_number accepts every pinned encoding, like the shared function [T-0334]', async () => {
    expect(NOTE_ACCEPTED_ENCODING_CASES.length).toBeGreaterThanOrEqual(6);
    for (const [note, holds] of NOTE_ACCEPTED_ENCODING_CASES) {
      const { rows } = await f.admin.query<{ holds: boolean }>(
        'SELECT app.note_holds_number($1) AS holds',
        [note],
      );
      expect(rows[0]?.holds, note).toBe(holds);
      expect(noteHoldsNumber(note), note).toBe(holds);
    }
  });
});

/**
 * SS-PLAT-293 generator (T-0322 security review INFO-5, DL-1346). Parity of the two copies rests
 * on each pattern having one alternative that fits at every position, so PostgreSQL's longest
 * match and JavaScript's first match pick the same text. A note is up to three digit groups (1-4
 * ASCII digits, clock-time shapes with hours 0-29 and minutes or seconds 00-69, date shapes,
 * other-script digits and digit forms), each followed by up to three joining characters (the
 * separators the patterns know, look-alikes that fold to them, group separators, look-alikes that
 * do not fold, combining and format marks, Unicode spaces and letters). Short notes keep the
 * answer on the boundary the patterns decide. The seed and run count are fixed, so the test is
 * deterministic; a failure prints the shrunk note and the seed.
 */
const FUZZ_SEED = 20_261_206;
const FUZZ_RUNS = 500;
const cp = (...points: number[]): string[] => points.map((p) => String.fromCodePoint(p));
const twoDigits = (max: number) =>
  fc.integer({ min: 0, max }).map((n) => String(n).padStart(2, '0'));
const fuzzGroup = fc.oneof(
  { arbitrary: fc.stringMatching(/^[0-9]{1,4}$/), weight: 6 },
  {
    arbitrary: fc
      .tuple(
        fc.integer({ min: 0, max: 29 }),
        fc.boolean(),
        twoDigits(69),
        fc.option(twoDigits(69), { nil: undefined }),
      )
      .map(
        ([h, pad, m, s]) =>
          `${pad ? String(h).padStart(2, '0') : String(h)}:${m}${s === undefined ? '' : `:${s}`}`,
      ),
    weight: 3,
  },
  {
    arbitrary: fc
      .tuple(
        fc.integer({ min: 0, max: 35 }),
        fc.integer({ min: 0, max: 35 }),
        fc.constantFrom('2026', '1999', '26', '2126'),
        fc.constantFrom('-', '/', '.'),
        fc.boolean(),
      )
      .map(([d, m, y, s, iso]) =>
        iso ? `${y}${s}${String(m)}${s}${String(d)}` : `${String(d)}${s}${String(m)}${s}${y}`,
      ),
    weight: 1,
  },
  {
    // Fullwidth, Arabic-Indic, Extended Arabic-Indic, Devanagari and mathematical digits;
    // superscript, subscript, circled and dingbat digit forms; CJK one and Roman twelve.
    arbitrary: fc.constantFrom(
      ...cp(0xff13, 0x663, 0x6f7, 0x96f, 0x1d7ce, 0xb2, 0x2085, 0x2460, 0x2469, 0x2776),
      ...cp(0x4e00, 0x216b),
    ),
    weight: 1,
  },
);
const fuzzJoinChar = fc.oneof(
  { arbitrary: fc.constantFrom(':', '|', '.', '-', '/', ' ', ','), weight: 8 },
  {
    // Look-alikes that fold: fullwidth, small, ratio and modifier colons; fullwidth, broken and
    // box bars, divides; en dash, minus; fullwidth full stop; fullwidth, fraction slash; group
    // separators (underscore, apostrophes, Arabic decimal and thousands, fullwidth comma).
    arbitrary: fc.constantFrom(
      ...cp(0xff1a, 0xfe55, 0x2236, 0xa789, 0xff5c, 0xa6, 0x2502, 0x2223, 0x2013, 0x2212),
      ...cp(0xff0e, 0xff0f, 0x2044, 0x5f, 0x27, 0x2019, 0x66b, 0x66c, 0xff0c),
    ),
    weight: 2,
  },
  {
    // Look-alikes that do not fold (ADR-0129 amendment for T-0334): triangular, raised, Hebrew
    // and two-dot colons; middle dot, semicolon, tilde, multiplication sign.
    arbitrary: fc.constantFrom(...cp(0x2d0, 0x2f8, 0x5c3, 0x205a, 0xb7, 0x3b, 0x7e, 0xd7)),
    weight: 1,
  },
  {
    // Combining low line and acute, combining symbol mark, keycap, zero-width space, LRM,
    // variation selector 16, soft hyphen.
    arbitrary: fc.constantFrom(...cp(0x332, 0x301, 0x20d0, 0x20e3, 0x200b, 0x200e, 0xfe0f, 0xad)),
    weight: 1,
  },
  // Tab, line feed, no-break space, ideographic space.
  { arbitrary: fc.constantFrom(...cp(0x9, 0xa, 0xa0, 0x3000)), weight: 1 },
  { arbitrary: fc.constantFrom('a', 'x', 'O', 'l', 'pm '), weight: 1 },
);
const fuzzJoin = fc
  .array(fuzzJoinChar, { minLength: 0, maxLength: 3 })
  .map((chars) => chars.join(''));
const fuzzNote = fc
  .tuple(fuzzJoin, fc.array(fc.tuple(fuzzGroup, fuzzJoin), { minLength: 1, maxLength: 3 }))
  .map(([lead, parts]) => lead + parts.map(([group, join]) => group + join).join(''));

describe('SS-PLAT-293: a seeded random comparison of the SQL and TypeScript note filters (T-0334)', () => {
  it('SS-PLAT-293 the seeded notes include refused and accepted ones, times and colon look-alikes [T-0334]', () => {
    const notes = fc.sample(fuzzNote, { seed: FUZZ_SEED, numRuns: FUZZ_RUNS });
    const refused = notes.filter((n) => noteHoldsNumber(n)).length;
    expect(refused).toBeGreaterThan(FUZZ_RUNS / 5);
    expect(FUZZ_RUNS - refused).toBeGreaterThan(FUZZ_RUNS / 5);
    expect(
      notes.filter((n) => /(?:^|[^0-9])[0-9]{1,2}:[0-5][0-9](?![0-9])/.test(n)).length,
    ).toBeGreaterThan(FUZZ_RUNS / 10);
    expect(notes.some((n) => /[：﹕∶꞉ː˸׃⁚]/u.test(n))).toBe(true);
  });

  it('SS-PLAT-293 app.note_holds_number and noteHoldsNumber agree on every seeded random note [T-0334]', async () => {
    await fc.assert(
      fc.asyncProperty(fuzzNote, async (note) => {
        const { rows } = await f.admin.query<{ holds: boolean }>(
          'SELECT app.note_holds_number($1) AS holds',
          [note],
        );
        expect(rows[0]?.holds, JSON.stringify(note)).toBe(noteHoldsNumber(note));
      }),
      { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
    );
  });
});
