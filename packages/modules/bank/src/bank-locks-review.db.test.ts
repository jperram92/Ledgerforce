/**
 * T-0454 security review fixes (`.agent/evidence/T-0454/security-review-1.md`) against a real
 * PostgreSQL as lf_app (SS-PLAT-463..465):
 * - SS-PLAT-463 (F1): a match committed while a completion builds its report cannot make a
 *   statement that does not tie look balanced: the completion holds the bank account FOR UPDATE,
 *   which also excludes a match insert's foreign-key check (DL-1642).
 * - SS-PLAT-464 (F2): a completed reconciliation row never changes (migration 0115): no reopen,
 *   no re-complete, at any isolation level; an UPDATE waits for a holder of the account lock and
 *   is then refused (DL-1657).
 * - SS-PLAT-465 (F3): a failure ingested late leaves a GP-027 match on a line dated after the
 *   failure standing (DL-1658; the Sync issue is T-0466).
 *
 * Payouts are posted through the connector's path (`processPayoutObject`). November statement:
 * A (04/11, 651.00, matched at setup), D (08/11, 200.00: payout D arrived 05/11 and is reported
 * failed on 06/11 after its match) and B (10/11, 300.00, outstanding). December: C (12/12, 5.00).
 * Nothing here writes a ledger table.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  processPayoutObject,
  setStripeSettings,
  type RetrievedBalanceTransaction,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import type { Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type KyselyPlugin, type QueryId, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import { validateCsvMapping } from './parse.ts';
import { completeReconciliation } from './reconciliation.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
let accountant = '';
let nov = '';
let dec = '';
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const MAPPING = () =>
  validateCsvMapping(JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')));

const A = 'po_1T0454RevwA0001';
const B = 'po_1T0454RevwB0001';
const C = 'po_1T0454RevwC0001';
const D = 'po_1T0454RevwD0001';
/** The true November closing balance; the race test is given one out by 300.00. */
const CLOSING = '1151.00';
const WRONG = '1451.00';

const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/11/2026,STRIPE A,,,651.00,"651.00",202611040301',
    '08/11/2026,STRIPE D,,,200.00,"851.00",202611080302',
    '10/11/2026,STRIPE B,,,300.00,"1,151.00",202611100303',
    '',
  ].join('\n'),
);
const DEC = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '12/12/2026,STRIPE C,,,5.00,"1,156.00",202612120304',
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

const statementOf = (content: Buffer, fileName: string) =>
  f.inTenant(
    async (trx) => (await importStatement(trx, { bankAccountId, content, fileName })).statementId,
  );
const complete = (trx: Transaction<Database>, statementId: string, closingBalance: string) =>
  completeReconciliation(trx, { statementId, closingBalance, completedBy: accountant });
const novRec = async () =>
  (
    await f.admin.query<{ id: string; status: string }>(
      `SELECT id::text, status FROM app.bank_reconciliation WHERE tenant_id = $1 AND statement_id = $2`,
      [f.tenantId, nov],
    )
  ).rows;
const reopen = (trx: Transaction<Database>, id: string) =>
  sql`UPDATE app.bank_reconciliation
         SET status = 'reopened', reopened_by = ${accountant}, reopened_at = clock_timestamp(),
             reopen_reason = 'statement corrected'
       WHERE id = ${id}`.execute(trx);

/**
 * A plugin that pauses a transaction right after the report's unreconciled-lines query has
 * returned (the window between build()'s statements that the review's probe used).
 */
function pauseAfterLinesQuery() {
  const reached = gate();
  const resume = gate();
  const marked = new WeakSet<QueryId>();
  const plugin: KyselyPlugin = {
    transformQuery: (args) => {
      if (JSON.stringify(args.node).includes('l.description, l.reference, l.status')) {
        marked.add(args.queryId);
      }
      return args.node;
    },
    transformResult: async (args) => {
      if (marked.has(args.queryId)) {
        reached.open();
        await resume.opened;
      }
      return args.result;
    },
  };
  return { plugin, reached: reached.opened, resume: resume.open };
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014631');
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
  await payout(A, 65100, '2026-11-04', null);
  await payout(D, 20000, '2026-11-05', null);
  await payout(B, 30000, '2026-11-10', null);
  await payout(C, 500, '2026-12-12', null);
  nov = await statementOf(NOV, 'harbour-nov.csv');
  dec = await statementOf(DEC, 'harbour-dec.csv');
  const lineA = await lineBy('STRIPE A');
  const lineC = await lineBy('STRIPE C');
  await f.inTenant(async (trx) => {
    await insertMatch(trx, lineA, entryOf[A] ?? '');
    await markMatched(trx, lineA);
    await insertMatch(trx, lineC, entryOf[C] ?? '');
    await markMatched(trx, lineC);
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-465: a failure ingested late leaves a match on a later line standing [T-0454 F3]', () => {
  it('SS-PLAT-465 D (arrived 05/11) matched to the 08/11 line, then reported failed on 06/11: the failure posts and the match stays (T-0466 will raise a Sync issue)', async () => {
    const line = await lineBy('STRIPE D');
    await f.inTenant(async (trx) => {
      await insertMatch(trx, line, entryOf[D] ?? '');
      await markMatched(trx, line);
    });
    const match = await activeMatch(line);
    expect(match).not.toBeNull();
    await payout(D, 20000, '2026-11-05', '2026-11-06');
    const failure = await f.admin.query<{ failed_on: string }>(
      `SELECT to_char(failed_on, 'YYYY-MM-DD') AS failed_on FROM app.stripe_payout_failure
        WHERE tenant_id = $1 AND stripe_payout_id = $2`,
      [f.tenantId, D],
    );
    expect(failure.rows[0]?.failed_on).toBe('2026-11-06');
    expect(await activeMatch(line)).toBe(match);
  });
});

describe('SS-PLAT-463: a match committed during a completion cannot make a statement that does not tie look balanced [T-0454 F1]', () => {
  it('SS-PLAT-463 serially, the closing balance out by 300.00 is NOT_BALANCED', async () => {
    await expect(f.inTenant((trx) => complete(trx, nov, WRONG))).rejects.toMatchObject({
      code: 'NOT_BALANCED',
    });
  });

  it('SS-PLAT-463 with B’s 300.00 match started between the report’s queries, the completion is still NOT_BALANCED and no reconciliation is stored', async () => {
    const pause = pauseAfterLinesQuery();
    const completing = f.inTenant((trx) => complete(trx.withPlugin(pause.plugin), nov, WRONG));
    await pause.reached;
    const line = await lineBy('STRIPE B');
    const matching = f.inTenant(async (trx) => {
      await insertMatch(trx, line, entryOf[B] ?? '');
      await markMatched(trx, line);
    });
    let waited: unknown;
    try {
      waited = await stillPending(matching, 400);
    } finally {
      pause.resume();
    }
    await expect(completing).rejects.toMatchObject({ code: 'NOT_BALANCED' });
    // The match waited for the completion (account FOR UPDATE vs its FK check), then committed.
    expect(waited).toBe('pending');
    await matching;
    expect(await activeMatch(line)).not.toBeNull();
    expect(await novRec()).toEqual([]);
  });

  it('SS-PLAT-463 with the true closing balance the statement completes', async () => {
    const r = await f.inTenant((trx) => complete(trx, nov, CLOSING));
    expect(r.report.balanced).toBe(true);
    expect(await novRec()).toEqual([{ id: r.reconciliationId, status: 'completed' }]);
  });
});

describe('SS-PLAT-464: a completed reconciliation never changes [T-0454 F2]', () => {
  it('SS-PLAT-464 lf_app cannot reopen it, change its figures or set it back to completed (23514 bank_reconciliation_immutable)', async () => {
    const [rec] = await novRec();
    const id = rec?.id ?? '';
    const refused = { code: '23514', constraint: 'bank_reconciliation_immutable' };
    await expect(f.inTenant((trx) => reopen(trx, id))).rejects.toMatchObject(refused);
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.bank_reconciliation SET reopen_reason = 'x' WHERE id = ${id}`.execute(trx),
      ),
    ).rejects.toMatchObject(refused);
    // The review's sequence in one transaction stops at its first step.
    await expect(
      f.inTenant(async (trx) => {
        await reopen(trx, id);
        await sql`UPDATE app.bank_reconciliation
                     SET status = 'completed', reopened_by = NULL, reopened_at = NULL, reopen_reason = NULL
                   WHERE id = ${id}`.execute(trx);
      }),
    ).rejects.toMatchObject(refused);
    // A no-op update changes nothing and passes.
    await f.inTenant((trx) =>
      sql`UPDATE app.bank_reconciliation SET status = status WHERE id = ${id}`.execute(trx),
    );
    expect(await novRec()).toEqual([{ id, status: 'completed' }]);
  });

  it('SS-PLAT-464 under REPEATABLE READ or SERIALIZABLE any UPDATE of it is refused (25000 bank_read_committed)', async () => {
    const [rec] = await novRec();
    const id = rec?.id ?? '';
    for (const level of ['repeatable read', 'serializable'] as const) {
      await expect(
        atIsolation(level, (trx) =>
          sql`UPDATE app.bank_reconciliation SET status = status WHERE id = ${id}`.execute(trx),
        ),
      ).rejects.toMatchObject({ code: '25000', constraint: 'bank_read_committed' });
    }
  });

  it('SS-PLAT-464 an UPDATE waits for a holder of the bank-account lock (the December completion), then is refused', async () => {
    const [rec] = await novRec();
    const id = rec?.id ?? '';
    const done = gate();
    const release = gate();
    const completing = f.inTenant(async (trx) => {
      const r = await complete(trx, dec, '1156.00');
      done.open();
      await release.opened;
      return r;
    });
    await done.opened;
    const updating = f.inTenant((trx) => reopen(trx, id));
    let waited: unknown;
    try {
      waited = await stillPending(updating);
    } finally {
      release.open();
    }
    expect((await completing).report.balanced).toBe(true);
    expect(waited).toBe('pending');
    await expect(updating).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_reconciliation_immutable',
    });
  });
});
