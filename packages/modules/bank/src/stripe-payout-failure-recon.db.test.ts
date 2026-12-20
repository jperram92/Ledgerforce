/**
 * Bank reconciliation of Stripe payouts that failed after they were paid, against a real
 * PostgreSQL as lf_app (T-0436, RQ-0251, ADR-0142 amendment 1; SS-PLAT-421..424).
 *
 * Payouts are posted through the connector's own path (`processPayoutObject`: GP-027, and GP-061
 * for a failed one) with a stub client that hands back the balance transactions and the
 * `payout_failure` transaction. Two Harbour CSV statements on the operating account:
 * - November A (to 03/11): payout A's deposit (+500.00, trace id) and a reference-less +700.00;
 * - November B (to 14/11): A's return line (−500.00, trace id), a reference-less −260.00 (payout E's
 *   return), +300.00 and +450.00 deposits dated after payouts C and D failed.
 * Payout B (700.00) never reached the bank: its GP-027 and GP-061 are reconciled as a pair.
 * Nothing here writes a ledger table: matching and pairing record already posted entries.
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
import { findPeriod, setPeriodStatus } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import {
  acceptSuggestion,
  listLineMatching,
  reconcileFailedPayoutPair,
  runMatching,
} from './matching.ts';
import { validateCsvMapping } from './parse.ts';
import { completeReconciliation, reconciliationReport } from './reconciliation.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
let otherBankAccountId = '';
let accountant = '';
let novA = '';
let novB = '';
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const MAPPING = () =>
  validateCsvMapping(JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')));

const A = 'po_1T0436FailA0001';
const B = 'po_1T0436FailB0001';
const C = 'po_1T0436FailC0001';
const D = 'po_1T0436FailD0001';
const E = 'po_1T0436FailE0001';

const NOV_A = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '03/11/2026,HARBOUR STRIPE TRCT0436A01,,,500.00,"500.00",202611030001',
    '03/11/2026,STRIPE,,,700.00,"1,200.00",202611030002',
    '',
  ].join('\n'),
);
const NOV_B = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '07/11/2026,RETURN TRCT0436A01,,500.00,,"700.00",202611070003',
    '12/11/2026,STRIPE AU,,,300.00,"1,000.00",202611120004',
    '12/11/2026,DISHONOUR,,260.00,,"740.00",202611120005',
    '14/11/2026,STRIPE PAYMENTS AU,,,450.00,"1,190.00",202611140006',
    '',
  ].join('\n'),
);

const epoch = (d: string) => Date.parse(`${d}T09:00:00Z`) / 1000;
const failedOnOf: Record<string, string> = {};
const entryOf: Record<string, string> = {};
const failureEntryOf: Record<string, string> = {};

/** One charge of `cents` + 10.00 with a 10.00 fee (0.91 GST), and the payout of `cents`. */
function txns(id: string, cents: number): StripeBalanceTransaction[] {
  const gross = cents + 1000;
  return [
    {
      id: `txn_${id}C`,
      type: 'charge',
      amount: gross,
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

const centsOf: Record<string, number> = {};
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

function payoutObject(id: string, arrival: string, failed: boolean, trace: string | null) {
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
    trace_id: trace ? { status: 'supported', value: trace } : null,
    type: 'bank_account',
  };
}

async function payout(
  id: string,
  cents: number,
  arrival: string,
  failedOn: string | null,
  trace: string | null = null,
) {
  centsOf[id] = cents;
  if (failedOn) failedOnOf[id] = failedOn;
  const out = await processPayoutObject(
    f.db,
    payoutObject(id, arrival, failedOn !== null, trace),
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
        await sql<{ id: string; status: string }>`
          SELECT id::text, status FROM app.bank_statement_line
           WHERE bank_account_id = ${bankAccountId} AND description = ${description}`.execute(trx)
      ).rows,
  );
  const l = r[0];
  if (!l) throw new Error(`no line ${description}`);
  return l;
}
const matchingOf = async (description: string) =>
  f.inTenant(async (trx) => listLineMatching(trx, (await lineBy(description)).id));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014361');
  await seedBillingCompany(f);
  accountant = await f.addUser('accountant');
  [bankAccountId, otherBankAccountId] = await f.inTenant(async (trx) => {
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
    const main = await createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: MAPPING(),
    });
    const other = await createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Savings',
      bsb: '062000',
      accountNumber: '87654321',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1020'] ?? '',
      csvMapping: MAPPING(),
    });
    return [main, other];
  });
  await payout(A, 50000, '2026-11-03', '2026-11-06', 'TRCT0436A01');
  await payout(B, 70000, '2026-11-03', '2026-11-09');
  await payout(C, 30000, '2026-11-04', '2026-11-05');
  await payout(D, 45000, '2026-11-10', null);
  await payout(E, 26000, '2026-11-10', '2026-11-11');
  [novA, novB] = await f.inTenant(async (trx) => [
    (await importStatement(trx, { bankAccountId, content: NOV_A, fileName: 'harbour-a.csv' }))
      .statementId,
    (await importStatement(trx, { bankAccountId, content: NOV_B, fileName: 'harbour-b.csv' }))
      .statementId,
  ]);
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-421: the return line of a failed payout matches its GP-061 entry [T-0436]', () => {
  it('SS-PLAT-421 SS-PLAT-423 a matching run pairs deposit → GP-027 and return → GP-061, suggests E’s failure for the reference-less return, and offers C nothing after its failure', async () => {
    const before = await f.countEntries();
    const run = await f.inTenant((trx) => runMatching(trx, { bankAccountId }));
    // Auto: A's deposit and A's return. Suggestions: B for the +700.00 line (before B failed),
    // E's failure for −260.00, D (not failed yet) for +450.00. C's +300.00 line: nothing.
    expect(run).toEqual({ linesConsidered: 6, autoMatched: 2, suggested: 3 });
    expect(await f.countEntries()).toBe(before);

    const deposit = await matchingOf('HARBOUR STRIPE TRCT0436A01');
    expect(deposit.match).toMatchObject({
      journalEntryId: entryOf[A],
      sourceKind: 'journal_entry',
      method: 'auto_exact',
    });
    const ret = await matchingOf('RETURN TRCT0436A01');
    expect(ret.match).toMatchObject({
      journalEntryId: failureEntryOf[A],
      sourceKind: 'journal_entry',
      sourceId: failureEntryOf[A],
      method: 'auto_exact',
    });

    const c = await matchingOf('STRIPE AU');
    expect(c).toEqual({ match: null, suggestions: [] });
  });

  it('SS-PLAT-421 a reference-less return line gets the failure as a stored amount suggestion; accepting it matches the GP-061 entry', async () => {
    const line = await lineBy('DISHONOUR');
    const { suggestions } = await matchingOf('DISHONOUR');
    expect(suggestions).toEqual([
      expect.objectContaining({
        kind: 'candidate',
        sourceKind: 'stripe_payout_failure',
        journalEntryId: failureEntryOf[E],
        basis: 'amount',
        status: 'open',
      }),
    ]);
    const out = await f.inTenant((trx) =>
      acceptSuggestion(trx, {
        statementLineId: line.id,
        suggestionId: suggestions[0]?.id ?? '',
        by: accountant,
      }),
    );
    expect(out).toMatchObject({
      journalEntryId: failureEntryOf[E],
      sourceKind: 'journal_entry',
      sourceId: failureEntryOf[E],
    });
  });
});

describe('SS-PLAT-423: a payout that failed is no candidate for a deposit dated on or after the failure [T-0436]', () => {
  it('SS-PLAT-423 a suggestion stored before the payout failed cannot be accepted and the next run dismisses it', async () => {
    const line = await lineBy('STRIPE PAYMENTS AU');
    const open = (await matchingOf('STRIPE PAYMENTS AU')).suggestions;
    expect(open).toEqual([
      expect.objectContaining({ journalEntryId: entryOf[D], basis: 'amount', status: 'open' }),
    ]);
    failedOnOf[D] = '2026-11-13';
    centsOf[D] = 45000;
    const out = await processPayoutObject(
      f.db,
      payoutObject(D, '2026-11-10', true, null),
      {
        mode: 'test',
        payouts: { tenantId: f.tenantId, companyId: f.companyId, client },
        log: () => undefined,
      },
      { stripeEventId: null, via: 'sweep' },
    );
    expect(out.kind).toBe('payout_failure_posted');
    if (out.kind === 'payout_failure_posted') failureEntryOf[D] = out.failureEntryId;

    await expect(
      f.inTenant((trx) =>
        acceptSuggestion(trx, {
          statementLineId: line.id,
          suggestionId: open[0]?.id ?? '',
          by: accountant,
        }),
      ),
    ).rejects.toMatchObject({ code: 'PAYOUT_FAILED' });

    const run = await f.inTenant((trx) => runMatching(trx, { bankAccountId, runBy: accountant }));
    expect(run.autoMatched).toBe(0);
    expect(run.suggested).toBe(0);
    expect((await matchingOf('STRIPE PAYMENTS AU')).suggestions).toEqual([
      expect.objectContaining({ journalEntryId: entryOf[D], status: 'dismissed' }),
    ]);
  });
});

describe('SS-PLAT-422: a failed payout that never reached the bank is reconciled as a pair [T-0436]', () => {
  it('SS-PLAT-422 before pairing, both of B’s bank lines are outstanding book items', async () => {
    const r = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: novB, closingBalance: '1190.00' }),
    );
    const ids = r.unreconciledBookItems.map((b) => b.entryId);
    expect(ids).toEqual(expect.arrayContaining([entryOf[B], failureEntryOf[B]]));
    expect(r.balanced).toBe(true);
  });

  it('SS-PLAT-422 pairing records the offset, posts nothing, and is idempotent', async () => {
    const before = await f.countEntries();
    const out = await f.inTenant((trx) =>
      reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: B, by: accountant }),
    );
    expect(out).toMatchObject({
      payoutEntryId: entryOf[B],
      failureEntryId: failureEntryOf[B],
      replayed: false,
    });
    const again = await f.inTenant((trx) =>
      reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: B, by: accountant }),
    );
    expect(again).toEqual({ ...out, replayed: true });
    expect(await f.countEntries()).toBe(before);
    const audit = await f.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'bank.failed_payout_pair_reconciled' AND entity_id = $2`,
      [f.tenantId, out.offsetId],
    );
    expect(audit.rows[0]?.n).toBe('1');
  });

  it('SS-PLAT-422 the paired entries leave the outstanding items once both are dated on or before the as-of date', async () => {
    const r = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: novB, closingBalance: '1190.00' }),
    );
    const ids = r.unreconciledBookItems.map((b) => b.entryId);
    expect(ids).not.toContain(entryOf[B]);
    expect(ids).not.toContain(failureEntryOf[B]);
    expect(r.balanced).toBe(true);
    // As at 03/11 B's failure (09/11) has not happened: its GP-027 is still a reconciling item.
    const early = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: novA, closingBalance: '1200.00' }),
    );
    expect(early.unreconciledBookItems.map((b) => b.entryId)).toContain(entryOf[B]);
    expect(early.balanced).toBe(true);
  });

  it('SS-PLAT-422 a paired entry can no longer be matched to a statement line', async () => {
    const line = await lineBy('STRIPE');
    const open = (await matchingOf('STRIPE')).suggestions.find(
      (s) => s.journalEntryId === entryOf[B],
    );
    // Pairing dismissed the open suggestion of B's GP-027 for the +700.00 line.
    expect(open?.status).toBe('dismissed');
    await expect(
      f.inTenant((trx) =>
        acceptSuggestion(trx, {
          statementLineId: line.id,
          suggestionId: open?.id ?? '',
          by: accountant,
        }),
      ),
    ).rejects.toMatchObject({ code: 'SUGGESTION_CLOSED' });
    // The database refuses it too (bank_match_offset guard), whatever the caller.
    await expect(
      f.inTenant((trx) =>
        sql`
          INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                      source_kind, source_id, method, matched_by)
          VALUES (${f.companyId}, ${bankAccountId}, ${line.id}, ${entryOf[B]}, 'journal_entry',
                  ${entryOf[B]}, 'manual', ${accountant})`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_match_offset' });
    // A new run proposes neither entry again.
    const run = await f.inTenant((trx) => runMatching(trx, { bankAccountId }));
    expect(run.suggested).toBe(0);
    expect(
      (await matchingOf('STRIPE')).suggestions.filter((s) => s.journalEntryId === entryOf[B]),
    ).toHaveLength(1);
  });

  it('SS-PLAT-422 refusals: a matched pair, a payout that did not fail, an unknown payout, another bank account', async () => {
    const call = (stripePayoutId: string, bank = bankAccountId) =>
      f.inTenant((trx) =>
        reconcileFailedPayoutPair(trx, { bankAccountId: bank, stripePayoutId, by: accountant }),
      );
    await expect(call(A)).rejects.toMatchObject({ code: 'ALREADY_MATCHED' });
    await expect(call('po_1T0436NoSuchPay1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(C, otherBankAccountId)).rejects.toMatchObject({ code: 'NOT_A_CANDIDATE' });
    await expect(call('not a payout')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('SS-PLAT-424: the database guards a book offset [T-0436]', () => {
  const insertOffset = (
    debit: string,
    credit: string,
    source: string,
    kind = 'stripe_payout_failure',
  ) =>
    f.inTenant((trx) =>
      sql`
        INSERT INTO app.bank_book_offset (company_id, bank_account_id, source_kind, source_id,
                                          debit_entry_id, credit_entry_id, matched_by)
        VALUES (${f.companyId}, ${bankAccountId}, ${kind}, ${source}, ${debit}, ${credit}, ${accountant})`.execute(
        trx,
      ),
    );
  const failureRow = async (id: string) =>
    (
      await f.admin.query<{ id: string }>(
        `SELECT id::text FROM app.stripe_payout_failure WHERE tenant_id = $1 AND stripe_payout_id = $2`,
        [f.tenantId, id],
      )
    ).rows[0]?.id ?? '';

  it('SS-PLAT-424 lf_app cannot record a pair that is not one failed payout’s GP-027 and GP-061, or whose entries are matched', async () => {
    const c = await failureRow(C);
    await expect(insertOffset(failureEntryOf[C] ?? '', entryOf[C] ?? '', c)).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_book_offset_source',
    });
    await expect(insertOffset(entryOf[D] ?? '', failureEntryOf[C] ?? '', c)).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_book_offset_source',
    });
    await expect(
      insertOffset(entryOf[C] ?? '', failureEntryOf[C] ?? '', c, 'manual'),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_source' });
    await expect(
      insertOffset(entryOf[A] ?? '', failureEntryOf[A] ?? '', await failureRow(A)),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_matched' });
    // A second active pair of the same payout is refused by the unique index.
    await expect(
      insertOffset(entryOf[B] ?? '', failureEntryOf[B] ?? '', await failureRow(B)),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('SS-PLAT-424 lf_app cannot delete an offset or change anything but the undo columns', async () => {
    await expect(
      f.inTenant((trx) => sql`DELETE FROM app.bank_book_offset`.execute(trx)),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.bank_book_offset SET debit_entry_id = credit_entry_id`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('SS-PLAT-424: an offset is undone once, never brought back, and not under a completed reconciliation or a hard-locked period [T-0436 review M1, L1]', () => {
  const offsetOf = async (payoutId: string) =>
    (
      await f.admin.query<{ id: string }>(
        `SELECT o.id::text FROM app.bank_book_offset o
           JOIN app.stripe_payout_failure x ON x.tenant_id = o.tenant_id AND x.id = o.source_id
          WHERE o.tenant_id = $1 AND x.stripe_payout_id = $2 ORDER BY o.matched_at DESC LIMIT 1`,
        [f.tenantId, payoutId],
      )
    ).rows[0]?.id ?? '';
  const undo = (id: string) =>
    f.inTenant((trx) =>
      sql`
        UPDATE app.bank_book_offset
           SET status = 'unmatched', unmatched_by = ${accountant}, unmatched_at = clock_timestamp()
         WHERE id = ${id}`.execute(trx),
    );

  it('SS-PLAT-424 review R3: an undone pair cannot be reactivated after one of its entries was matched to a line', async () => {
    const id = await offsetOf(B);
    await undo(id);
    const line = await lineBy('STRIPE');
    // B's GP-027 is free again: a person matches it to the +700.00 line (allowed while unpaired).
    await f.inTenant((trx) =>
      sql`
        INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                    source_kind, source_id, method, matched_by)
        VALUES (${f.companyId}, ${bankAccountId}, ${line.id}, ${entryOf[B]}, 'journal_entry',
                ${entryOf[B]}, 'manual', ${accountant})`.execute(trx),
    );
    await f.inTenant((trx) =>
      sql`UPDATE app.bank_statement_line SET status = 'matched' WHERE id = ${line.id}`.execute(trx),
    );
    await expect(
      f.inTenant((trx) =>
        sql`
          UPDATE app.bank_book_offset SET status = 'matched', unmatched_at = NULL, unmatched_by = NULL
           WHERE id = ${id}`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_unmatched_final' });
    // Not even the undo columns of an undone pair change.
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.bank_book_offset SET unmatched_by = NULL WHERE id = ${id}`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_unmatched_final' });
    const state = await f.admin.query<{ matches: string; offsets: string }>(
      `SELECT (SELECT count(*) FROM app.bank_match WHERE tenant_id = $1 AND journal_entry_id = $2
                 AND status = 'matched')::text AS matches,
              (SELECT count(*) FROM app.bank_book_offset WHERE tenant_id = $1 AND debit_entry_id = $2
                 AND status = 'matched')::text AS offsets`,
      [f.tenantId, entryOf[B]],
    );
    expect(state.rows[0]).toEqual({ matches: '1', offsets: '0' });
    const r = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: novB, closingBalance: '1190.00' }),
    );
    expect(r.unreconciledBookItems.map((b) => b.entryId)).toContain(failureEntryOf[B]);
    expect(r.balanced).toBe(true);
  });

  it('SS-PLAT-424 an undo needs unmatched_by, and an active pair keeps its other columns', async () => {
    await f.inTenant((trx) =>
      reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: C, by: accountant }),
    );
    const id = await offsetOf(C);
    await expect(
      f.inTenant((trx) =>
        sql`
          UPDATE app.bank_book_offset SET status = 'unmatched', unmatched_at = clock_timestamp()
           WHERE id = ${id}`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_transition' });
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.bank_book_offset SET unmatched_by = ${accountant} WHERE id = ${id}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_transition' });
    // The table owner's privileges do not get around the column rule either (trigger, not grant).
    await expect(
      f.admin.query(
        `UPDATE app.bank_book_offset SET matched_at = matched_at - interval '1 day' WHERE id = $1`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_book_offset_immutable' });
  });

  it('SS-PLAT-424 review R4: a pair covered by a completed reconciliation cannot be undone', async () => {
    await f.inTenant((trx) =>
      reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId: D, by: accountant }),
    );
    await f.inTenant((trx) =>
      completeReconciliation(trx, {
        statementId: novB,
        closingBalance: '1190.00',
        completedBy: accountant,
      }),
    );
    await expect(undo(await offsetOf(C))).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_book_offset_reconciled',
    });
  });

  it('SS-PLAT-424 a pair whose later entry is in a hard-locked period cannot be undone', async () => {
    const financeAdmin = await f.addUser('finance_admin');
    await f.inTenant(async (trx) => {
      const p = await findPeriod(trx, f.companyId, '2026-11-13');
      await setPeriodStatus(trx, {
        periodId: p?.id ?? '',
        status: 'hard_locked',
        actorId: financeAdmin,
      });
    });
    await expect(undo(await offsetOf(D))).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_book_offset_period_open',
    });
  });
});
