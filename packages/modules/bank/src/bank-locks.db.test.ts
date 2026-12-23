/**
 * Bank reconciliation locks (T-0454, DL-1615, T-0446/T-0447 security review DL-1631) against a real
 * PostgreSQL as lf_app (SS-PLAT-448..451):
 * - SS-PLAT-448: unmatchLine, and a direct lf_app unmatch or pair undo, wait for a reconciliation
 *   being completed (the bank-account row lock, taken in the module and in the database), so a
 *   covered line is refused RECONCILED instead of slipping in before the completion commits.
 * - SS-PLAT-449: the payout lock key is one SQL function used by the 0112 guard and by the
 *   connector's own `lockPayout`.
 * - SS-PLAT-450: the reconciliation guards refuse a transaction that is not READ COMMITTED; a
 *   failure posted after a same-day match leaves that match standing (DL-1640).
 * - SS-PLAT-451: pairing a failed payout and matching its deposit at the same time do not deadlock.
 *
 * Payouts are posted through the connector's path (`processPayoutObject`), as in the T-0446 test.
 * One Harbour CSV statement on the operating account: Q's deposit before its failure (04/11), S's
 * deposit (08/11; S fails later on that day), T's deposit (10/11) and interest (11/11). P never
 * reached the bank. Nothing here writes a ledger table.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  lockPayout,
  processPayoutObject,
  setStripeSettings,
  type RetrievedBalanceTransaction,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import type { Database } from '@ledgerforce/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import { reconcileFailedPayoutPair } from './matching.ts';
import { validateCsvMapping } from './parse.ts';
import { completeReconciliation, unmatchLine } from './reconciliation.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
let accountant = '';
let nov = '';
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const MAPPING = () =>
  validateCsvMapping(JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')));

const P = 'po_1T0454LockP0001';
const Q = 'po_1T0454LockQ0001';
const S = 'po_1T0454LockS0001';
const T = 'po_1T0454LockT0001';
const CLOSING = '951.00';

const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/11/2026,STRIPE Q,,,400.00,"400.00",202611040201',
    '08/11/2026,STRIPE S,,,250.00,"650.00",202611080202',
    '10/11/2026,STRIPE T,,,300.00,"950.00",202611100203',
    '11/11/2026,INTEREST,,,1.00,"951.00",202611110204',
    '',
  ].join('\n'),
);

const epoch = (d: string) => Date.parse(`${d}T09:00:00Z`) / 1000;
const failedOnOf: Record<string, string> = {};
const entryOf: Record<string, string> = {};
const failureEntryOf: Record<string, string> = {};
const centsOf: Record<string, number> = {};

/** One charge of `cents` + 10.00 with a 10.00 fee (0.91 GST), and the payout of `cents`. */
function txns(id: string, cents: number): StripeBalanceTransaction[] {
  return [
    {
      id: `txn_${id}C`,
      type: 'charge',
      amount: cents + 1000,
      fee: 1000,
      net: cents,
      currency: 'aud',
      fee_details: [
        {
          amount: 909,
          currency: 'aud',
          description: 'Stripe processing fees',
          type: 'stripe_fee',
          application: null,
        },
        { amount: 91, currency: 'aud', description: 'GST', type: 'tax', application: null },
      ],
    },
    {
      id: `txn_${id}P`,
      type: 'payout',
      amount: -cents,
      fee: 0,
      net: -cents,
      currency: 'aud',
      fee_details: [],
    },
  ];
}

const client = {
  listPayoutBalanceTransactions: (id: string) =>
    Promise.resolve(txns(id.slice(3), centsOf[id] ?? 0)),
  retrieveBalanceTransaction: (txn: string): Promise<RetrievedBalanceTransaction> => {
    const id = `po_${txn.slice(4, -1)}`;
    const cents = centsOf[id] ?? 0;
    return Promise.resolve({
      id: txn,
      type: 'payout_failure',
      amount: cents,
      fee: 0,
      net: cents,
      currency: 'aud',
      fee_details: [],
      created: epoch(failedOnOf[id] ?? '2026-11-30'),
      source: id,
    });
  },
};

function payoutObject(id: string, arrival: string, failed: boolean) {
  return {
    id,
    object: 'payout',
    amount: centsOf[id],
    arrival_date: epoch(arrival),
    automatic: true,
    balance_transaction: `txn_${id.slice(3)}P`,
    created: epoch(arrival) - 86_400,
    currency: 'aud',
    description: 'STRIPE PAYOUT',
    failure_balance_transaction: failed ? `txn_${id.slice(3)}F` : null,
    failure_code: failed ? 'account_closed' : null,
    failure_message: null,
    livemode: false,
    metadata: {},
    method: 'standard',
    reconciliation_status: 'completed',
    source_type: 'card',
    statement_descriptor: null,
    status: failed ? 'failed' : 'paid',
    trace_id: null,
    type: 'bank_account',
  };
}

async function payout(id: string, cents: number, arrival: string, failedOn: string | null) {
  centsOf[id] = cents;
  if (failedOn) failedOnOf[id] = failedOn;
  const out = await processPayoutObject(
    f.db,
    payoutObject(id, arrival, failedOn !== null),
    {
      mode: 'test',
      payouts: { tenantId: f.tenantId, companyId: f.companyId, client },
      log: () => undefined,
    },
    { stripeEventId: null, via: 'sweep' },
  );
  if (out.kind !== 'payout_posted' && out.kind !== 'payout_failure_posted') {
    throw new Error(`payout ${id}: ${JSON.stringify(out)}`);
  }
  entryOf[id] = out.entryId;
  if (out.kind === 'payout_failure_posted') failureEntryOf[id] = out.failureEntryId;
}

async function lineBy(description: string) {
  const r = await f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string }>`
          SELECT id::text FROM app.bank_statement_line
           WHERE bank_account_id = ${bankAccountId} AND description = ${description}`.execute(trx)
      ).rows,
  );
  const l = r[0];
  if (!l) throw new Error(`no line ${description}`);
  return l.id;
}
const insertMatch = (trx: Transaction<Database>, lineId: string, entryId: string) =>
  sql`
    INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                source_kind, source_id, method, matched_by)
    VALUES (${f.companyId}, ${bankAccountId}, ${lineId}, ${entryId}, 'journal_entry',
            ${entryId}, 'manual', ${accountant})`.execute(trx);
const markMatched = (trx: Transaction<Database>, lineId: string) =>
  sql`UPDATE app.bank_statement_line SET status = 'matched' WHERE id = ${lineId}`.execute(trx);
const activeMatch = async (lineId: string) =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id::text FROM app.bank_match
        WHERE tenant_id = $1 AND statement_line_id = $2 AND status = 'matched'`,
      [f.tenantId, lineId],
    )
  ).rows[0]?.id ?? null;
/** Resolves after `ms` with 'pending' unless `p` settled first. */
const stillPending = (p: Promise<unknown>, ms = 600) =>
  Promise.race([
    p.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((r) => setTimeout(() => r('pending'), ms)),
  ]);
function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}
/** A tenant transaction at another isolation level (withTenant always uses READ COMMITTED). */
const atIsolation = <R>(
  level: 'repeatable read' | 'serializable',
  fn: (trx: Transaction<Database>) => Promise<R>,
) =>
  f.db
    .transaction()
    .setIsolationLevel(level)
    .execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${f.tenantId}, true)`.execute(trx);
      return fn(trx);
    });
/**
 * Hold a completion of the November statement open until `release` opens; it then commits, or
 * rolls back when `rollback` is set.
 */
function holdCompletion(rollback: boolean) {
  const done = gate();
  const release = gate();
  const completing = f.inTenant(async (trx) => {
    const r = await completeReconciliation(trx, {
      statementId: nov,
      closingBalance: CLOSING,
      completedBy: accountant,
    });
    done.open();
    await release.opened;
    if (rollback) throw new Error('completion rolled back');
    return r;
  });
  return { done: done.opened, release: release.open, completing };
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014541');
  await seedBillingCompany(f);
  accountant = await f.addUser('accountant');
  bankAccountId = await f.inTenant(async (trx) => {
    const p = await trx
      .insertInto('app.party')
      .values({
        company_id: f.companyId,
        legal_name: 'Stripe Payments Australia Pty Ltd',
        status: 'active',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.party_role')
      .values({ company_id: f.companyId, party_id: p.id, role: 'supplier' })
      .execute();
    await setStripeSettings(trx, f.companyId, {
      clearingAccountId: f.acct['1210'] ?? '',
      feeAccountId: f.acct['6120'] ?? '',
      payoutAccountId: f.acct['1010'] ?? '',
      stripePartyId: p.id,
    });
    return createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: MAPPING(),
    });
  });
  await payout(Q, 40000, '2026-11-04', '2026-11-06');
  await payout(P, 60000, '2026-11-05', '2026-11-09');
  await payout(S, 25000, '2026-11-08', null);
  await payout(T, 30000, '2026-11-10', null);
  nov = await f.inTenant(
    async (trx) =>
      (await importStatement(trx, { bankAccountId, content: NOV, fileName: 'harbour-nov.csv' }))
        .statementId,
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-449: one payout lock key, shared by the 0112 guard and the connector [T-0454 L1]', () => {
  it('SS-PLAT-449 while the connector’s own lockPayout holds T, a match of T’s deposit waits; then it is recorded', async () => {
    const held = gate();
    const release = gate();
    const holder = f.inTenant(async (trx) => {
      try {
        await lockPayout(trx, T);
      } finally {
        held.open();
      }
      await release.opened;
    });
    await held.opened;
    const line = await lineBy('STRIPE T');
    const insert = f.inTenant(async (trx) => {
      await insertMatch(trx, line, entryOf[T] ?? '');
      await markMatched(trx, line);
    });
    let waited: unknown;
    try {
      waited = await stillPending(insert);
    } finally {
      release.open();
    }
    expect(waited).toBe('pending');
    await holder;
    await insert;
    expect(await activeMatch(line)).not.toBeNull();
  });

  it('SS-PLAT-449 the key is the SQL function app.stripe_payout_lock_key, and the 0112 guard calls it', async () => {
    const r = await f.admin.query<{ guard: string; fn: boolean }>(
      `SELECT pg_get_functiondef('app.bank_match_payout_failure_guard()'::regprocedure) AS guard,
              to_regprocedure('app.stripe_payout_lock_key(text)') IS NOT NULL AS fn`,
    );
    expect(r.rows[0]?.fn).toBe(true);
    expect(r.rows[0]?.guard).toContain('app.stripe_payout_lock_key(payout_id)');
  });
});

describe('SS-PLAT-451: pairing a failed payout while its deposit is being matched does not deadlock [T-0454 I2]', () => {
  it('SS-PLAT-451 a match holding Q’s entry lock completes; the pairing then waits and is refused ALREADY_MATCHED', async () => {
    const line = await lineBy('STRIPE Q');
    const held = gate();
    const go = gate();
    // As recordMatch: the entry's advisory lock (0110 guard) is held before the insert's FK check
    // on the bank account.
    const matching = f.inTenant(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(app.bank_entry_lock_key(${entryOf[Q]}::uuid))`.execute(
        trx,
      );
      held.open();
      await go.opened;
      await insertMatch(trx, line, entryOf[Q] ?? '');
      await markMatched(trx, line);
    });
    await held.opened;
    // The pairing locks the bank account, then waits for the entry lock in the 0110 guard.
    const pairing = f.inTenant((trx) =>
      reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: Q, by: accountant }),
    );
    let waited: unknown;
    try {
      waited = await stillPending(pairing);
    } finally {
      go.open();
    }
    expect(waited).toBe('pending');
    await expect(matching).resolves.toBeUndefined();
    await expect(pairing).rejects.toMatchObject({ code: 'ALREADY_MATCHED' });
    expect(await activeMatch(line)).not.toBeNull();
  });
});

describe('SS-PLAT-450: the guards need READ COMMITTED; a failure posted after a same-day match leaves the match [T-0454 L2, L4]', () => {
  it('SS-PLAT-450 S’s deposit matched on 08/11, then S fails on 08/11: the failure posts and the match stands (DL-1640)', async () => {
    const line = await lineBy('STRIPE S');
    await f.inTenant(async (trx) => {
      await insertMatch(trx, line, entryOf[S] ?? '');
      await markMatched(trx, line);
    });
    const match = await activeMatch(line);
    await payout(S, 25000, '2026-11-08', '2026-11-08');
    expect(failureEntryOf[S]).toEqual(expect.any(String));
    expect(await activeMatch(line)).toBe(match);
    // A new match on that line would be refused (0112 governs new matches).
    await expect(
      f.inTenant(async (trx) => {
        await sql`UPDATE app.bank_match SET status = 'unmatched', unmatched_by = ${accountant},
                         unmatched_at = clock_timestamp() WHERE id = ${match}`.execute(trx);
        await insertMatch(trx, line, entryOf[S] ?? '');
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_match_payout_failed' });
  });

  it('SS-PLAT-450 under REPEATABLE READ or SERIALIZABLE, matching, pairing, unmatching, undoing and completing are refused', async () => {
    const interest = await lineBy('INTEREST');
    const tLine = await lineBy('STRIPE T');
    const tMatch = await activeMatch(tLine);
    for (const level of ['repeatable read', 'serializable'] as const) {
      const refused = { code: '25000', constraint: 'bank_read_committed' };
      // Insert of a match (the 0110/0112 guards).
      await expect(
        atIsolation(level, (trx) => insertMatch(trx, interest, entryOf[T] ?? '')),
      ).rejects.toMatchObject(refused);
      // Insert of an offset (the 0110 guard).
      await expect(
        atIsolation(level, (trx) =>
          reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: P, by: accountant }),
        ),
      ).rejects.toMatchObject(refused);
      // A match's unmatch (0057) and a completion (bank_reconciliation insert).
      await expect(
        atIsolation(level, (trx) =>
          sql`UPDATE app.bank_match SET status = 'unmatched', unmatched_by = ${accountant},
                     unmatched_at = clock_timestamp() WHERE id = ${tMatch}`.execute(trx),
        ),
      ).rejects.toMatchObject(refused);
      await expect(
        atIsolation(level, (trx) =>
          completeReconciliation(trx, {
            statementId: nov,
            closingBalance: CLOSING,
            completedBy: accountant,
          }),
        ),
      ).rejects.toMatchObject(refused);
      // Reading is fine.
      await expect(
        atIsolation(level, (trx) => sql`SELECT count(*) FROM app.bank_match`.execute(trx)),
      ).resolves.toBeDefined();
    }
    // An offset's undo (0111): pair P under READ COMMITTED first.
    const { offsetId } = await f.inTenant((trx) =>
      reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: P, by: accountant }),
    );
    for (const level of ['repeatable read', 'serializable'] as const) {
      await expect(
        atIsolation(level, (trx) =>
          sql`UPDATE app.bank_book_offset SET status = 'unmatched', unmatched_by = ${accountant},
                     unmatched_at = clock_timestamp() WHERE id = ${offsetId}`.execute(trx),
        ),
      ).rejects.toMatchObject({ code: '25000', constraint: 'bank_read_committed' });
    }
    expect(await activeMatch(tLine)).toBe(tMatch);
  });
});

describe('SS-PLAT-448: unmatching and undoing wait for a reconciliation being completed [T-0454, L3]', () => {
  it('SS-PLAT-448 a direct lf_app unmatch waits for the completion (database lock)', async () => {
    const line = await lineBy('STRIPE T');
    const match = await activeMatch(line);
    const h = holdCompletion(true);
    await h.done;
    const direct = f.inTenant(async (trx) => {
      await sql`UPDATE app.bank_match SET status = 'unmatched', unmatched_by = ${accountant},
                       unmatched_at = clock_timestamp() WHERE id = ${match}`.execute(trx);
      throw new Error('unmatch rolled back');
    });
    let waited: unknown;
    try {
      waited = await stillPending(direct);
    } finally {
      h.release();
    }
    expect(waited).toBe('pending');
    await expect(h.completing).rejects.toThrow('completion rolled back');
    await expect(direct).rejects.toThrow('unmatch rolled back');
    expect(await activeMatch(line)).toBe(match);
  });

  it('SS-PLAT-448 a direct lf_app undo of a pair waits for the completion (database lock in the 0111 path)', async () => {
    const existing = (
      await f.admin.query<{ id: string }>(
        `SELECT id::text FROM app.bank_book_offset WHERE tenant_id = $1 AND status = 'matched'`,
        [f.tenantId],
      )
    ).rows[0]?.id;
    const offset =
      existing ??
      (
        await f.inTenant((trx) =>
          reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: P, by: accountant }),
        )
      ).offsetId;
    const h = holdCompletion(true);
    await h.done;
    const direct = f.inTenant(async (trx) => {
      await sql`UPDATE app.bank_book_offset SET status = 'unmatched', unmatched_by = ${accountant},
                       unmatched_at = clock_timestamp() WHERE id = ${offset}`.execute(trx);
      throw new Error('undo rolled back');
    });
    let waited: unknown;
    try {
      waited = await stillPending(direct);
    } finally {
      h.release();
    }
    expect(waited).toBe('pending');
    await expect(h.completing).rejects.toThrow('completion rolled back');
    await expect(direct).rejects.toThrow('undo rolled back');
  });

  it('SS-PLAT-448 unmatchLine of a covered line waits for the completion, then is refused RECONCILED', async () => {
    const line = await lineBy('STRIPE T');
    const match = await activeMatch(line);
    const h = holdCompletion(false);
    await h.done;
    const unmatching = f.inTenant((trx) =>
      unmatchLine(trx, { statementLineId: line, by: accountant }),
    );
    let waited: unknown;
    try {
      waited = await stillPending(unmatching);
    } finally {
      h.release();
    }
    expect(waited).toBe('pending');
    expect((await h.completing).report.balanced).toBe(true);
    await expect(unmatching).rejects.toMatchObject({ code: 'RECONCILED' });
    expect(await activeMatch(line)).toBe(match);
  });
});
