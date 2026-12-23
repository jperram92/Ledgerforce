/**
 * The reconciliation report's start date comes from the same snapshot as its figures (T-0474
 * security review V1, `.agent/evidence/T-0474/security-review-1.md`), against a real PostgreSQL as
 * lf_app (SS-PLAT-487):
 * - the report on screen, read while a statement with an earlier line is imported, equals a serial
 *   read after the import (start date, lines, items, difference);
 * - a completion during which the account's earliest statement is voided (direct lf_app SQL) is
 *   refused NOT_BALANCED, as serially before (-5.00) and after (-20.00) the void.
 *
 * Bank entries are Stripe payouts posted through the connector (`processPayoutObject`): H (01/11,
 * 20.00), G (03/11, 100.00) and A (04/11, 651.00, matched to its line). Statements: S0 (02/11, 1.00),
 * November (A, and a zero interest line on 12/11, so as-of 12/11), and S9 (01/11, 5.00) imported in
 * the first test. Book balance at as-of: 771.00. Nothing here writes a ledger table except through
 * the connector's posting.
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

const A = 'po_1T0474StrtA0001';
const G = 'po_1T0474StrtG0001';
const H = 'po_1T0474StrtH0001';

/** The account's first statement: one unmatched line on 02/11. */
const S0 = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '02/11/2026,EARLY X,,,1.00,"1.00",202611020501',
    '',
  ].join('\n'),
);
const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/11/2026,STRIPE A,,,651.00,"652.00",202611040502',
    '12/11/2026,INTEREST,,,0.00,"652.00",202611120503',
    '',
  ].join('\n'),
);
/** Imported later, with a line dated before every other: it moves the start date to 01/11. */
const S9 = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '01/11/2026,EARLY Y,,,5.00,"5.00",202611010504',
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
let s9 = '';
const importOf = (content: Buffer, fileName: string) =>
  f.inTenant(
    async (trx) => (await importStatement(trx, { bankAccountId, content, fileName })).statementId,
  );
const report = (trx: Transaction<Database>, closingBalance: string) =>
  reconciliationReport(trx, { statementId: nov, closingBalance });
const recs = async () =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id::text FROM app.bank_reconciliation WHERE tenant_id = $1 AND statement_id = $2`,
      [f.tenantId, nov],
    )
  ).rows;
const view = (r: Awaited<ReturnType<typeof reconciliationReport>>) => ({
  startDate: r.startDate,
  lines: r.unreconciledLines.map((l) => l.id),
  items: r.unreconciledBookItems.map((i) => i.entryId),
  linesTotal: r.unreconciledLinesTotal.toNumericString(),
  itemsTotal: r.unreconciledBookTotal.toNumericString(),
  book: r.bookBalance.toNumericString(),
  difference: r.difference.toNumericString(),
});

/** Pause a transaction right after the first query whose SQL contains `marker` has returned. */
function pauseAfter(marker: string) {
  const reached = gate();
  const resume = gate();
  const marked = new WeakSet<QueryId>();
  let done = false;
  const plugin: KyselyPlugin = {
    transformQuery: (args) => {
      if (!done && JSON.stringify(args.node).includes(marker)) {
        done = true;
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
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014742');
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
  await payout(H, 2000, '2026-11-01', null);
  await payout(G, 10000, '2026-11-03', null);
  await payout(A, 65100, '2026-11-04', null);
  await importOf(S0, 'harbour-s0.csv');
  nov = await importOf(NOV, 'harbour-nov.csv');
  const lineA = await lineBy('STRIPE A');
  await f.inTenant(async (trx) => {
    await insertMatch(trx, lineA, entryOf[A] ?? '');
    await markMatched(trx, lineA);
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-487: the report’s start date comes from the same snapshot as its figures [T-0474 V1]', () => {
  it('SS-PLAT-487 the report read while S9 (an earlier line) is imported equals a serial read after the import', async () => {
    const before = view(await f.inTenant((trx) => report(trx, '652.00')));
    expect(before.startDate).toBe('2026-11-02');
    const pause = pauseAfter('AS reconciliation_id');
    const reading = f.inTenant((trx) => report(trx.withPlugin(pause.plugin), '652.00'));
    await pause.reached;
    try {
      s9 = await importOf(S9, 'harbour-s9.csv');
    } finally {
      pause.resume();
    }
    const during = view(await reading);
    const after = view(await f.inTenant((trx) => report(trx, '652.00')));
    expect(after.startDate).toBe('2026-11-01');
    expect(after.items).toEqual(expect.arrayContaining([entryOf[H], entryOf[G]]));
    expect(after).not.toEqual(before);
    expect(during).toEqual(after);
  });

  it('SS-PLAT-487 serially, before the void, a closing balance of 652.00 is NOT_BALANCED by -5.00', async () => {
    await expect(
      f.inTenant((trx) =>
        completeReconciliation(trx, {
          statementId: nov,
          closingBalance: '652.00',
          completedBy: accountant,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'NOT_BALANCED',
      message: expect.stringContaining('difference -5.0000') as unknown,
    });
  });

  it('SS-PLAT-487 S9 voided by lf_app during the completion: still NOT_BALANCED, nothing stored; serially after, -20.00', async () => {
    const pause = pauseAfter('FOR UPDATE OF s');
    const completing = f.inTenant((trx) =>
      completeReconciliation(trx.withPlugin(pause.plugin), {
        statementId: nov,
        closingBalance: '652.00',
        completedBy: accountant,
      }),
    );
    await pause.reached;
    try {
      // Voiding another statement takes neither the account nor this statement's lock.
      await f.inTenant((trx) =>
        sql`UPDATE app.bank_statement SET status = 'voided' WHERE id = ${s9}`.execute(trx),
      );
    } finally {
      pause.resume();
    }
    await expect(completing).rejects.toMatchObject({ code: 'NOT_BALANCED' });
    expect(await recs()).toEqual([]);
    await expect(
      f.inTenant((trx) =>
        completeReconciliation(trx, {
          statementId: nov,
          closingBalance: '652.00',
          completedBy: accountant,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'NOT_BALANCED',
      message: expect.stringContaining('difference -20.0000') as unknown,
    });
  });
});
