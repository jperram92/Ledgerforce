/**
 * The reconciliation report accepts a snapshot only when the statement it reads is as that snapshot
 * sees it (T-0474 security re-review 2, `.agent/evidence/T-0474/security-review-2.md` N1, N2, N4),
 * against a real PostgreSQL as lf_app (SS-PLAT-499). Each test fails when one part of the check is
 * removed (mutation runs in `.agent/evidence/T-0474/review2-mutation.txt`):
 * - lines with equal date, import time and line number are listed in line-id order (V2 tie-breaker);
 * - a statement voided while its report is read is refused STATEMENT_VOIDED, as serially (N2);
 * - a later line added to the statement while its report is read moves the as-of date, and the
 *   report equals a serial read afterwards (the as-of comparison);
 * - a start date that moves after each of three reads ends the completion CONCURRENT_CHANGE, with
 *   nothing stored, no internal id in the message, and the account lock released (the 3-read limit).
 *
 * Bank entries are Stripe payouts posted through the connector: P1 (01/11, 10.00), P5 (05/11,
 * 50.00, matched to its line) and P15 (15/11, 150.00). Statements S1, S2, S3 (one line each on
 * 01/11, 02/11, 03/11), November (P5 and a zero line on 12/11), and three statements T1..T3 inserted
 * in one transaction as lf_app with one line each on 06/11, line 1, whose ids run against the
 * insertion order. Lines are inserted directly as lf_app (INSERT is granted, 0013); nothing here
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
import { Money } from '@ledgerforce/shared/money';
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

const P1 = 'po_1T0474ChckP0001';
const P5 = 'po_1T0474ChckP0005';
const P15 = 'po_1T0474ChckP0015';
const csv = (date: string, desc: string, amount: string, txn: string) =>
  Buffer.from(
    [
      'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
      `${date},${desc},,,${amount},"${amount}",${txn}`,
      '',
    ].join('\n'),
  );
const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '05/11/2026,STRIPE P5,,,50.00,"50.00",202611050601',
    '12/11/2026,INTEREST,,,0.00,"50.00",202611120602',
    '',
  ].join('\n'),
);
/** Line ids of T1, T2, T3 in insertion order: descending, so heap order is not id order. */
const TIE = [
  '01900000-0000-7000-8000-00000474f003',
  '01900000-0000-7000-8000-00000474f002',
  '01900000-0000-7000-8000-00000474f001',
];
const early: string[] = [];
let t1 = '';
const hex = (n: number) => n.toString(16).padStart(64, '0');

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
const importOf = (content: Buffer, fileName: string) =>
  f.inTenant(
    async (trx) => (await importStatement(trx, { bankAccountId, content, fileName })).statementId,
  );
const recs = async () =>
  (
    await f.admin.query<{ id: string }>(
      `SELECT id::text FROM app.bank_reconciliation WHERE tenant_id = $1 AND statement_id = $2`,
      [f.tenantId, nov],
    )
  ).rows;
const view = (r: Awaited<ReturnType<typeof reconciliationReport>>) => ({
  asOf: r.asOf,
  startDate: r.startDate,
  lines: r.unreconciledLines.map((l) => l.id),
  items: r.unreconciledBookItems.map((i) => i.entryId),
  book: r.bookBalance.toNumericString(),
  difference: r.difference.toNumericString(),
});
const complete = (trx: Transaction<Database>, closingBalance: string) =>
  completeReconciliation(trx, { statementId: nov, closingBalance, completedBy: accountant });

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
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014743');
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
  await payout(P1, 1000, '2026-11-01', null);
  await payout(P5, 5000, '2026-11-05', null);
  await payout(P15, 15000, '2026-11-15', null);
  early.push(await importOf(csv('01/11/2026', 'EARLY 1', '1.00', '202611010611'), 's1.csv'));
  early.push(await importOf(csv('02/11/2026', 'EARLY 2', '2.00', '202611020612'), 's2.csv'));
  early.push(await importOf(csv('03/11/2026', 'EARLY 3', '3.00', '202611030613'), 's3.csv'));
  nov = await importOf(NOV, 'harbour-nov.csv');
  const lineP5 = await lineBy('STRIPE P5');
  await f.inTenant(async (trx) => {
    await insertMatch(trx, lineP5, entryOf[P5] ?? '');
    await markMatched(trx, lineP5);
  });
  // T1..T3: one transaction, so one imported_at; each one line on 06/11, line_no 1.
  await f.inTenant(async (trx) => {
    for (const [k, lineId] of TIE.entries()) {
      const s = await sql<{ id: string }>`
        INSERT INTO app.bank_statement (company_id, bank_account_id, currency, format, file_name,
                                        file_sha256, lines_total)
        VALUES (${f.companyId}, ${bankAccountId}, 'AUD', 'csv', ${`t${k + 1}.csv`}, ${hex(0x4740 + k)}, 1)
        RETURNING id::text`.execute(trx);
      const sid = s.rows[0]?.id ?? '';
      if (k === 0) t1 = sid;
      await sql`
        INSERT INTO app.bank_statement_line (id, company_id, bank_account_id, statement_id, line_no,
                                             posted_on, amount, description, dedupe_key)
        VALUES (${lineId}, ${f.companyId}, ${bankAccountId}, ${sid}, 1, '2026-11-06', 6.00,
                ${`TIE ${k + 1}`}, ${`h:${hex(0x4750 + k)}`})`.execute(trx);
    }
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-499: the report accepts a snapshot only when its statement is as that snapshot sees it [T-0474 re-review 2]', () => {
  it('SS-PLAT-499 lines with equal date, import time and line number are listed in line-id order', async () => {
    const r = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: nov, closingBalance: '0.00' }),
    );
    const ties = r.unreconciledLines.map((l) => l.id).filter((id) => TIE.includes(id));
    expect(ties).toEqual([...TIE].sort());
  });

  it('SS-PLAT-499 a statement voided while its report is read is refused STATEMENT_VOIDED, as serially', async () => {
    const pause = pauseAfter('AS reconciliation_id');
    const reading = f.inTenant((trx) =>
      reconciliationReport(trx.withPlugin(pause.plugin), {
        statementId: t1,
        closingBalance: '6.00',
      }),
    );
    await pause.reached;
    try {
      await f.inTenant((trx) =>
        sql`UPDATE app.bank_statement SET status = 'voided' WHERE id = ${t1}`.execute(trx),
      );
    } finally {
      pause.resume();
    }
    await expect(reading).rejects.toMatchObject({ code: 'STATEMENT_VOIDED' });
    await expect(
      f.inTenant((trx) => reconciliationReport(trx, { statementId: t1, closingBalance: '6.00' })),
    ).rejects.toMatchObject({ code: 'STATEMENT_VOIDED' });
  });

  it('SS-PLAT-499 a later line added while the report is read moves the as-of date; the report equals a serial read after', async () => {
    const before = view(
      await f.inTenant((trx) =>
        reconciliationReport(trx, { statementId: nov, closingBalance: '0.00' }),
      ),
    );
    expect(before.asOf).toBe('2026-11-12');
    const pause = pauseAfter('AS reconciliation_id');
    const reading = f.inTenant((trx) =>
      reconciliationReport(trx.withPlugin(pause.plugin), {
        statementId: nov,
        closingBalance: '0.00',
      }),
    );
    await pause.reached;
    try {
      await f.inTenant((trx) =>
        sql`
          INSERT INTO app.bank_statement_line (company_id, bank_account_id, statement_id, line_no,
                                               posted_on, amount, description, dedupe_key)
          VALUES (${f.companyId}, ${bankAccountId}, ${nov}, 3, '2026-11-20', 0.00, 'LATE',
                  ${`h:${hex(0x4760)}`})`.execute(trx),
      );
    } finally {
      pause.resume();
    }
    const during = view(await reading);
    const after = view(
      await f.inTenant((trx) =>
        reconciliationReport(trx, { statementId: nov, closingBalance: '0.00' }),
      ),
    );
    expect(after.asOf).toBe('2026-11-20');
    expect(after.items).toContain(entryOf[P15]);
    expect(during).toEqual(after);
  });

  it('SS-PLAT-499 a start date that moves after each of three reads ends the completion CONCURRENT_CHANGE; nothing stored, lock released', async () => {
    // After the locked header read and after each of the first two snapshot reads, void the
    // statement holding the earliest line (S1, then S2, then S3): each snapshot then sees a start
    // date other than the one it was filtered by.
    const voids = [...early];
    const marked = new WeakSet<QueryId>();
    const plugin: KyselyPlugin = {
      transformQuery: (args) => {
        const q = JSON.stringify(args.node);
        if (q.includes('FOR UPDATE OF s') || q.includes('ord_lid')) marked.add(args.queryId);
        return args.node;
      },
      transformResult: async (args) => {
        const sid = voids.shift();
        if (marked.has(args.queryId) && sid !== undefined) {
          await f.inTenant((trx) =>
            sql`UPDATE app.bank_statement SET status = 'voided' WHERE id = ${sid}`.execute(trx),
          );
        } else if (sid !== undefined) voids.unshift(sid);
        return args.result;
      },
    };
    const refused = await f
      .inTenant((trx) => complete(trx.withPlugin(plugin), '0.00'))
      .then(
        () => null,
        (e: unknown) => e as { code: string; message: string },
      );
    expect(refused).toMatchObject({ code: 'CONCURRENT_CHANGE' });
    expect(refused?.message).not.toContain(bankAccountId);
    expect(refused?.message).toContain('try again');
    expect(voids).toEqual([]);
    expect(await recs()).toEqual([]);
    // The account lock is released: a serial completion with the balancing closing balance succeeds.
    const r = await f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: nov, closingBalance: '0.00' }),
    );
    const closing = Money.zero('AUD').sub(r.difference).toNumericString();
    const done = await f.inTenant((trx) => complete(trx, closing));
    expect(done.report.difference.toNumericString()).toBe('0.0000');
    expect(await recs()).toHaveLength(1);
  });
});
