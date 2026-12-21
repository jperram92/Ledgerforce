/**
 * Undo a reconciled failed-payout pair (T-0446) and the failed payouts on the reconciliation
 * report, with the database guard for a failed payout's deposit match (T-0447 review L3), against
 * a real PostgreSQL as lf_app (RQ-0251, ADR-0142 amendment 1; SS-PLAT-432..435).
 *
 * Payouts are posted through the connector's own path (`processPayoutObject`: GP-027, and GP-061
 * for a failed one), as in the T-0436 test. One Harbour CSV statement on the operating account:
 * Q's deposit before its failure (04/11), deposits of Q's amount on and after Q's failure (06/11,
 * 07/11), interest (10/11) and R's deposit before R's failure (12/11). P (600.00) never reached the
 * bank. Nothing here writes a ledger table.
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
import { reconcileFailedPayoutPair } from './matching.ts';
import { validateCsvMapping } from './parse.ts';
import {
  completeReconciliation,
  reconciliationReport,
  undoFailedPayoutPair,
} from './reconciliation.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
let otherBankAccountId = '';
let accountant = '';
let nov = '';
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const MAPPING = () =>
  validateCsvMapping(JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')));

const P = 'po_1T0446PairP0001';
const Q = 'po_1T0446PairQ0001';
const R = 'po_1T0446PairR0001';
const CLOSING = '1501.00';

const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/11/2026,STRIPE Q,,,400.00,"400.00",202611040101',
    '06/11/2026,STRIPE SAME DAY,,,400.00,"800.00",202611060102',
    '07/11/2026,STRIPE LATE,,,400.00,"1,200.00",202611070103',
    '10/11/2026,INTEREST,,,1.00,"1,201.00",202611100104',
    '12/11/2026,STRIPE R,,,300.00,"1,501.00",202611120105',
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
        await sql<{ id: string }>`
          SELECT id::text FROM app.bank_statement_line
           WHERE bank_account_id = ${bankAccountId} AND description = ${description}`.execute(trx)
      ).rows,
  );
  const l = r[0];
  if (!l) throw new Error(`no line ${description}`);
  return l.id;
}
const matchEntry = (lineId: string, entryId: string) =>
  f.inTenant((trx) =>
    sql`
      INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                  source_kind, source_id, method, matched_by)
      VALUES (${f.companyId}, ${bankAccountId}, ${lineId}, ${entryId}, 'journal_entry',
              ${entryId}, 'manual', ${accountant})`.execute(trx),
  );
const report = () =>
  f.inTenant((trx) => reconciliationReport(trx, { statementId: nov, closingBalance: CLOSING }));
const pairIds = async () => (await report()).failedPayoutPairs.map((p) => p.stripePayoutId);
const undo = (stripePayoutId: string, bank = bankAccountId) =>
  f.inTenant((trx) =>
    undoFailedPayoutPair(trx, { bankAccountId: bank, stripePayoutId, by: accountant }),
  );
const pair = (stripePayoutId: string) =>
  f.inTenant((trx) =>
    reconcileFailedPayoutPair(trx, { bankAccountId, stripePayoutId, by: accountant }),
  );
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

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014461');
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
  await payout(P, 60000, '2026-11-05', '2026-11-09');
  await payout(Q, 40000, '2026-11-04', '2026-11-06');
  await payout(R, 30000, '2026-11-12', '2026-11-13');
  nov = await f.inTenant(
    async (trx) =>
      (await importStatement(trx, { bankAccountId, content: NOV, fileName: 'harbour-nov.csv' }))
        .statementId,
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-435: the report lists failed payouts whose pair is still outstanding [T-0447]', () => {
  it('SS-PLAT-435 P and Q are listed with both entries; R (after the as-of date) is not', async () => {
    const r = await report();
    expect(r.asOf).toBe('2026-11-12');
    // Ordered by failure date. Entries before the first statement line (04/11) would be the
    // opening position, not items (DL-0326).
    expect(r.failedPayoutPairs).toEqual([
      expect.objectContaining({ stripePayoutId: Q, failedOn: '2026-11-06' }),
      expect.objectContaining({
        stripePayoutId: P,
        failedOn: '2026-11-09',
        payoutEntry: expect.objectContaining({ entryId: entryOf[P], entryDate: '2026-11-05' }),
        failureEntry: expect.objectContaining({
          entryId: failureEntryOf[P],
          entryDate: '2026-11-09',
        }),
      }),
    ]);
    expect(r.failedPayoutPairs[1]?.amount.toNumericString()).toBe('600.0000');
    expect(r.failedPayoutPairs[1]?.payoutEntry.amount.toNumericString()).toBe('600.0000');
    expect(r.failedPayoutPairs[1]?.failureEntry.amount.toNumericString()).toBe('-600.0000');
    expect(r.reconciledPairs).toEqual([]);
    expect(r.balanced).toBe(true);
  });
});

describe('SS-PLAT-434: the database refuses matching a failed payout’s deposit entry to a line dated on or after the failure [T-0447 L3]', () => {
  it('SS-PLAT-434 lf_app cannot match Q’s GP-027 to a line on or after Q failed; a line before is fine and Q leaves the pair list', async () => {
    await expect(matchEntry(await lineBy('STRIPE LATE'), entryOf[Q] ?? '')).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_payout_failed',
    });
    await expect(
      matchEntry(await lineBy('STRIPE SAME DAY'), entryOf[Q] ?? ''),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_match_payout_failed' });
    const line = await lineBy('STRIPE Q');
    await matchEntry(line, entryOf[Q] ?? '');
    await f.inTenant((trx) =>
      sql`UPDATE app.bank_statement_line SET status = 'matched' WHERE id = ${line}`.execute(trx),
    );
    expect(await pairIds()).toEqual([P]);
  });

  it('SS-PLAT-434 the guard waits for the payout’s lock (the connector’s key), so a failure posted meanwhile is seen', async () => {
    const held = gate();
    const release = gate();
    const holder = f.inTenant(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stripe_payout:${R}`}, 0))`.execute(
        trx,
      );
      held.open();
      await release.opened;
    });
    await held.opened;
    const line = await lineBy('STRIPE R');
    const insert = f.inTenant(async (trx) => {
      await sql`
        INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                    source_kind, source_id, method, matched_by)
        VALUES (${f.companyId}, ${bankAccountId}, ${line}, ${entryOf[R]}, 'journal_entry',
                ${entryOf[R]}, 'manual', ${accountant})`.execute(trx);
      throw new Error('roll back');
    });
    expect(await stillPending(insert)).toBe('pending');
    release.open();
    await holder;
    // R's deposit (12/11) is before R's failure (13/11): allowed once the lock is free.
    await expect(insert).rejects.toThrow('roll back');
  });
});

describe('SS-PLAT-432: a reconciled failed-payout pair can be undone [T-0446]', () => {
  it('SS-PLAT-432 pairing P moves it from the pair list to the reconciled pairs', async () => {
    const out = await pair(P);
    const r = await report();
    expect(r.failedPayoutPairs).toEqual([]);
    expect(r.reconciledPairs).toEqual([
      expect.objectContaining({
        offsetId: out.offsetId,
        stripePayoutId: P,
        payoutEntry: expect.objectContaining({ entryId: entryOf[P] }),
        failureEntry: expect.objectContaining({ entryId: failureEntryOf[P] }),
      }),
    ]);
  });

  it('SS-PLAT-432 undo: the offset is kept as unmatched, both entries are outstanding again, audited, nothing posted', async () => {
    const before = await f.countEntries();
    const { offsetId } = (await report()).reconciledPairs[0] ?? { offsetId: '' };
    const out = await undo(P);
    expect(out).toEqual({
      offsetId,
      stripePayoutId: P,
      payoutEntryId: entryOf[P],
      failureEntryId: failureEntryOf[P],
    });
    expect(await f.countEntries()).toBe(before);
    const row = await f.admin.query<{ status: string; unmatched_by: string; at: boolean }>(
      `SELECT status, unmatched_by::text, unmatched_at IS NOT NULL AS at FROM app.bank_book_offset
        WHERE tenant_id = $1 AND id = $2`,
      [f.tenantId, offsetId],
    );
    expect(row.rows[0]).toEqual({ status: 'unmatched', unmatched_by: accountant, at: true });
    const audit = await f.admin.query<{ n: string; after: Record<string, unknown> }>(
      `SELECT count(*) OVER ()::text AS n, after FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'bank.failed_payout_pair_undone' AND entity_id = $2`,
      [f.tenantId, offsetId],
    );
    expect(audit.rows[0]?.n).toBe('1');
    expect(audit.rows[0]?.after).toMatchObject({ stripePayoutId: P, bankAccountId });
    const r = await report();
    expect(r.unreconciledBookItems.map((b) => b.entryId)).toEqual(
      expect.arrayContaining([entryOf[P], failureEntryOf[P]]),
    );
    expect(r.failedPayoutPairs.map((p) => p.stripePayoutId)).toEqual([P]);
    expect(r.reconciledPairs).toEqual([]);
    expect(r.balanced).toBe(true);
  });

  it('SS-PLAT-432 refusals: nothing to undo (NOT_MATCHED), an unknown payout (NOT_FOUND), another bank account (NOT_MATCHED)', async () => {
    await expect(undo(P)).rejects.toMatchObject({ code: 'NOT_MATCHED' });
    await expect(undo('po_1T0446NoSuchPay1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(undo('not a payout')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await pair(P);
    await expect(undo(P, otherBankAccountId)).rejects.toMatchObject({ code: 'NOT_MATCHED' });
  });
});

describe('SS-PLAT-433: an undo is refused under a completed reconciliation or a hard-locked period, and waits for a completion in progress [T-0446]', () => {
  it('SS-PLAT-433 an undo waits for a reconciliation being completed (shared bank-account lock) and is then refused RECONCILED', async () => {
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
      return r;
    });
    await done.opened;
    const undoing = undo(P);
    expect(await stillPending(undoing)).toBe('pending');
    release.open();
    expect((await completing).report.balanced).toBe(true);
    await expect(undoing).rejects.toMatchObject({ code: 'RECONCILED' });
    // P stays reconciled.
    expect((await report()).reconciledPairs.map((p) => p.stripePayoutId)).toEqual([P]);
  });

  it('SS-PLAT-433 a pair whose later entry is in a hard-locked period cannot be undone (PERIOD_LOCKED)', async () => {
    // R's entries (12/11, 13/11) are after the completed reconciliation (to 12/11).
    await pair(R);
    const financeAdmin = await f.addUser('finance_admin');
    await f.inTenant(async (trx) => {
      const p = await findPeriod(trx, f.companyId, '2026-11-13');
      await setPeriodStatus(trx, {
        periodId: p?.id ?? '',
        status: 'hard_locked',
        actorId: financeAdmin,
      });
    });
    await expect(undo(R)).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
  });
});
