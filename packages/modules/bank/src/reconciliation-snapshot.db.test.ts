/**
 * The reconciliation report reads balance, lines and items from one snapshot (T-0474, T-0454
 * security re-review R1, `.agent/evidence/T-0454/security-review-2.md`) against a real PostgreSQL
 * as lf_app (SS-PLAT-486, SS-PLAT-487):
 * - SS-PLAT-486: with the closing balance 300.00 too low and a +300.00 bank entry posted between the
 *   report's reads, `completeReconciliation` is refused NOT_BALANCED (as serially, before and after
 *   the posting) and no reconciliation is stored.
 * - SS-PLAT-487: the report shown on screen, read during the same posting, has a book balance and
 *   outstanding items that agree (both without or both with the entry).
 *
 * The bank entries are Stripe payouts posted through the connector's path (`processPayoutObject`):
 * A (04/11, 651.00, matched at setup) and E / F (08/11, 300.00 each, posted during a report). The
 * November statement is A plus a zero interest line on 12/11, so as-of is 12/11. Nothing here
 * writes a ledger table except through the connector's posting.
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
import { completeReconciliation, reconciliationReport } from './reconciliation.ts';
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

const A = 'po_1T0474SnapA0001';
const E = 'po_1T0474SnapE0001';
const F = 'po_1T0474SnapF0001';
/** The true closing balance is 651.00; the race tests give one 300.00 too low. */
const LOW = '351.00';

const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/11/2026,STRIPE A,,,651.00,"651.00",202611040401',
    '12/11/2026,INTEREST,,,0.00,"651.00",202611120402',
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
function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}
const complete = (trx: Transaction<Database>, closingBalance: string) =>
  completeReconciliation(trx, { statementId: nov, closingBalance, completedBy: accountant });
const recs = async () =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id::text FROM app.bank_reconciliation WHERE tenant_id = $1 AND statement_id = $2`,
      [f.tenantId, nov],
    )
  ).rows;

/**
 * Pause a transaction right after the report's book-balance read has returned: the window between
 * build()'s statements that the review's probe used. With one statement, the pause comes after
 * the whole report has been read.
 */
function pauseAfterBookBalance() {
  const reached = gate();
  const resume = gate();
  const marked = new WeakSet<QueryId>();
  const plugin: KyselyPlugin = {
    transformQuery: (args) => {
      if (JSON.stringify(args.node).includes('AS balance')) marked.add(args.queryId);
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
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014741');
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
  nov = await f.inTenant(
    async (trx) =>
      (await importStatement(trx, { bankAccountId, content: NOV, fileName: 'harbour-nov.csv' }))
        .statementId,
  );
  const lineA = await lineBy('STRIPE A');
  await f.inTenant(async (trx) => {
    await insertMatch(trx, lineA, entryOf[A] ?? '');
    await markMatched(trx, lineA);
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-486: a bank entry posted while a completion reads its report cannot make a statement that does not tie complete [T-0474]', () => {
  it('SS-PLAT-486 serially, a closing balance 300.00 too low is NOT_BALANCED', async () => {
    await expect(f.inTenant((trx) => complete(trx, LOW))).rejects.toMatchObject({
      code: 'NOT_BALANCED',
    });
  });

  it('SS-PLAT-486 with E’s +300.00 posted between the report’s reads, the completion is still NOT_BALANCED and nothing is stored', async () => {
    const pause = pauseAfterBookBalance();
    const completing = f.inTenant((trx) => complete(trx.withPlugin(pause.plugin), LOW));
    await pause.reached;
    try {
      // The posting takes no bank-account lock: it commits while the completion is paused.
      await payout(E, 30000, '2026-11-08', null);
    } finally {
      pause.resume();
    }
    await expect(completing).rejects.toMatchObject({ code: 'NOT_BALANCED' });
    expect(await recs()).toEqual([]);
  });

  it('SS-PLAT-486 after the posting, serially, it is still NOT_BALANCED by -300.00', async () => {
    await expect(f.inTenant((trx) => complete(trx, LOW))).rejects.toMatchObject({
      code: 'NOT_BALANCED',
      message: expect.stringContaining('difference -300.0000') as unknown,
    });
  });
});

describe('SS-PLAT-487: the report on screen reads book balance and items from the same snapshot [T-0474]', () => {
  it('SS-PLAT-487 with F’s +300.00 posted during the read, balance and items agree; the figures are those of a serial read', async () => {
    const before = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: nov, closingBalance: '651.00' }),
    );
    const pause = pauseAfterBookBalance();
    const reading = f.inTenant((trx) =>
      reconciliationReport(trx.withPlugin(pause.plugin), {
        statementId: nov,
        closingBalance: '651.00',
      }),
    );
    await pause.reached;
    try {
      await payout(F, 30000, '2026-11-08', null);
    } finally {
      pause.resume();
    }
    const during = await reading;
    // Book balance and outstanding items come from one snapshot: before F (as `before`).
    expect(during.bookBalance.toNumericString()).toBe(before.bookBalance.toNumericString());
    expect(during.unreconciledBookItems.map((i) => i.entryId)).toEqual(
      before.unreconciledBookItems.map((i) => i.entryId),
    );
    expect(during.difference.toNumericString()).toBe(before.difference.toNumericString());
    expect(before.balanced).toBe(true);
    expect(during.balanced).toBe(true);
    const after = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: nov, closingBalance: '651.00' }),
    );
    expect(after.bookBalance.toNumericString()).toBe('1251.0000');
    expect(after.unreconciledBookItems.map((i) => i.entryId)).toContain(entryOf[F]);
    expect(after.balanced).toBe(true);
  });
});
