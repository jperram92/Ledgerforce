/**
 * A Stripe payout failure posted after the payout's GP-027 entry was matched to a statement line
 * dated after the failure raises a Sync issue (T-0466, T-0454 security review F3, DL-1658,
 * DL-1716; SS-PLAT-514). Real PostgreSQL as lf_app; payouts go through the connector's own path
 * (`processPayoutObject`) with a posting outbox that records each `ledger.entry.posted` event, and
 * the read-only handler `stripe.payout.late_match` is run on the recorded GP-061 event as the outbox
 * would run it after the commit (the full outbox → Sync issue path is SS-PLAT-515, apps/worker).
 *
 * - match then failure (serial and with the match committing while the failure waits for the
 *   payout lock): the handler fails permanently naming the payout, the line, its date and the
 *   failure date;
 * - failure then match (the match waits for the failure's payout lock): the 0112 guard refuses the
 *   match, and the handler finds nothing;
 * - a line dated on the failure date is not flagged (DL-1640, DL-1658);
 * - Stripe redelivering the failure posts nothing and records no second event (one issue per
 *   payout); after the person unmatches, the handler succeeds (a retried issue resolves);
 * - other postings are ignored.
 * SS-PLAT-521 (T-0466 review L1 to L3, DL-1729, DL-1730; T-0496 changed the dates): X fails at
 * 12:00 UTC on 10/11 (23:00 in Sydney, still 10/11 at the bank) with its line on 11/11: flagged, with
 * the message that names bank account, line date and entry number, gives the bank's date and zone
 * and says to check the statement before unmatching; the release query in
 * Docs/process/release-conditions.md lists exactly what the handler flags. (Before T-0496, X failed
 * at 20:00 UTC — 11/11 in Sydney — and was flagged on the UTC date with "may differ by a day"; on the
 * bank's date that failure is no longer late: payout-bank-date.db.test.ts, SS-PLAT-543.)
 *
 * November statement: D (08/11), E (06/11), M (09/11), N (09/11), X (11/11). Payouts D, E, M, N, X all arrived
 * 05/11 and are posted paid first. Nothing here writes a ledger table except the connector.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  processPayoutObject,
  setStripeSettings,
  stripePayoutLateMatchHandler,
  type RetrievedBalanceTransaction,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import type { Database } from '@ledgerforce/db';
import type { PostedEvent } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import { validateCsvMapping } from './parse.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
let accountant = '';
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const MAPPING = () =>
  validateCsvMapping(JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')));

const D = 'po_1T0466LateD0001';
const E = 'po_1T0466LateE0001';
const M = 'po_1T0466LateM0001';
const N = 'po_1T0466LateN0001';
/** T-0466 review L2, T-0496: a failure at 12:00 UTC on 10/11, 23:00 on 10/11 in Sydney. */
const X = 'po_1T0466LateX0001';

const NOV = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '06/11/2026,STRIPE E,,,210.00,"210.00",202611060701',
    '08/11/2026,STRIPE D,,,200.00,"410.00",202611080702',
    '09/11/2026,STRIPE M,,,300.00,"710.00",202611090703',
    '09/11/2026,STRIPE N,,,400.00,"1,110.00",202611090704',
    '11/11/2026,STRIPE X,,,500.00,"1,610.00",202611110705',
    '',
  ].join('\n'),
);

const epoch = (d: string) => Date.parse(`${d}T09:00:00Z`) / 1000;
const failedOnOf: Record<string, string> = {};
/** A failure's exact time when it is not 09:00 UTC on its date. */
const failedAtOf: Record<string, number> = {};
const entryOf: Record<string, string> = {};
const failureEntryOf: Record<string, string> = {};
const centsOf: Record<string, number> = {};
/** Every `ledger.entry.posted` event the posting engine handed to the outbox, in order. */
const posted: PostedEvent[] = [];
/** Runs inside the posting transaction, after the event is recorded (to hold it open). */
let onPosted: (e: PostedEvent) => Promise<void> = () => Promise.resolve();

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
      created: failedAtOf[id] ?? epoch(failedOnOf[id] ?? '2026-11-30'),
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

async function deliverPayout(id: string, arrival: string, failedOn: string | null) {
  return processPayoutObject(
    f.db,
    payoutObject(id, arrival, failedOn !== null),
    {
      mode: 'test',
      payouts: { tenantId: f.tenantId, companyId: f.companyId, client },
      posting: {
        outbox: {
          enqueue: async (_trx, e) => {
            posted.push(e);
            await onPosted(e);
          },
        },
      },
      log: () => undefined,
    },
    { stripeEventId: null, via: 'sweep' },
  );
}
async function payout(id: string, cents: number, arrival: string, failedOn: string | null) {
  centsOf[id] = cents;
  if (failedOn) failedOnOf[id] = failedOn;
  const out = await deliverPayout(id, arrival, failedOn);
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
const handler = stripePayoutLateMatchHandler();
/** The outbox event the posting engine wrote for `entryId`, as the outbox delivers it. */
function eventOf(entryId: string) {
  const e = posted.find((p) => p.entryId === entryId);
  if (!e) throw new Error(`no ledger.entry.posted for ${entryId}`);
  return {
    id: randomUUID(),
    tenantId: f.tenantId,
    companyId: e.companyId,
    topic: 'ledger.entry.posted',
    aggregateType: 'journal_entry',
    aggregateId: e.entryId,
    payload: { ...e },
    createdAt: new Date(),
  };
}
const handle = (entryId: string) => f.inTenant((trx) => handler.handle(trx, eventOf(entryId)));
const match = (lineId: string, entryId: string) =>
  f.inTenant(async (trx) => {
    await insertMatch(trx, lineId, entryId);
    await markMatched(trx, lineId);
  });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046601');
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
  await payout(D, 20000, '2026-11-05', null);
  await payout(E, 21000, '2026-11-05', null);
  await payout(M, 30000, '2026-11-05', null);
  await payout(N, 40000, '2026-11-05', null);
  await payout(X, 50000, '2026-11-05', null);
  await f.inTenant((trx) =>
    importStatement(trx, { bankAccountId, content: NOV, fileName: 'harbour-nov.csv' }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-514: a payout failure posted after its GP-027 was matched to a later line raises a Sync issue [T-0466]', () => {
  it('SS-PLAT-514 match then failure: D matched to the 08/11 line, failure on 06/11 posted → the handler fails permanently naming payout, line and dates', async () => {
    const line = await lineBy('STRIPE D');
    await match(line, entryOf[D] ?? '');
    await payout(D, 20000, '2026-11-05', '2026-11-06');
    const failure = await handle(failureEntryOf[D] ?? '').then(
      () => null,
      (e: unknown) => e as Error & Record<string, unknown>,
    );
    expect(failure).toMatchObject({
      name: 'StripePayoutLateMatch',
      retryable: false,
      errorCode: 'PAYOUT_LATE_MATCH',
      stripePayoutId: D,
    });
    expect(failure?.message).toContain(D);
    expect(failure?.message).toContain('2026-11-08');
    expect(failure?.message).toContain('2026-11-06');
    // The match stays: nothing is unmatched automatically.
    expect(await activeMatch(line)).not.toBeNull();
  });

  it('SS-PLAT-514 Stripe redelivering D’s failure posts nothing and records no second event (one issue per payout)', async () => {
    const before = posted.length;
    for (let i = 0; i < 3; i++) {
      expect((await deliverPayout(D, '2026-11-05', '2026-11-06')).kind).toBe(
        'payout_failure_duplicate',
      );
    }
    expect(posted.length).toBe(before);
    expect(posted.filter((p) => p.entryId === failureEntryOf[D])).toHaveLength(1);
  });

  it('SS-PLAT-514 a line dated on the failure date is not flagged: E matched to the 06/11 line, failure on 06/11', async () => {
    const line = await lineBy('STRIPE E');
    await match(line, entryOf[E] ?? '');
    await payout(E, 21000, '2026-11-05', '2026-11-06');
    await expect(handle(failureEntryOf[E] ?? '')).resolves.toBeUndefined();
    expect(await activeMatch(line)).not.toBeNull();
  });

  it('SS-PLAT-514 match then failure, concurrently: the failure waits for the match’s payout lock, then posts and is flagged', async () => {
    const line = await lineBy('STRIPE M');
    const hold = gate();
    const matched = gate();
    const matching = f.inTenant(async (trx) => {
      await insertMatch(trx, line, entryOf[M] ?? '');
      await markMatched(trx, line);
      matched.open();
      await hold.opened;
    });
    await matched.opened;
    const failing = payout(M, 30000, '2026-11-05', '2026-11-07');
    try {
      expect(await stillPending(failing)).toBe('pending');
    } finally {
      hold.open();
    }
    await matching;
    await failing;
    await expect(handle(failureEntryOf[M] ?? '')).rejects.toMatchObject({
      errorCode: 'PAYOUT_LATE_MATCH',
      stripePayoutId: M,
    });
  });

  it('SS-PLAT-514 failure then match, concurrently: the match waits for the failure’s payout lock and is refused; nothing is flagged', async () => {
    const line = await lineBy('STRIPE N');
    const hold = gate();
    const inside = gate();
    onPosted = async (e) => {
      if (e.sourceType === 'payments_stripe_payout_failure') {
        inside.open();
        await hold.opened;
      }
    };
    const failing = payout(N, 40000, '2026-11-05', '2026-11-07');
    let matching: Promise<unknown> | undefined;
    try {
      await inside.opened;
      matching = match(line, entryOf[N] ?? '');
      expect(await stillPending(matching)).toBe('pending');
    } finally {
      hold.open();
      onPosted = () => Promise.resolve();
    }
    await failing;
    expect(matching).toBeDefined();
    await expect(matching).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_payout_failed',
    });
    expect(await activeMatch(line)).toBeNull();
    await expect(handle(failureEntryOf[N] ?? '')).resolves.toBeUndefined();
  });

  it('SS-PLAT-514 once the person unmatches D, the handler succeeds (a retried Sync issue resolves)', async () => {
    const line = await lineBy('STRIPE D');
    await f.inTenant(async (trx) => {
      await sql`UPDATE app.bank_match SET status = 'unmatched', unmatched_by = ${accountant},
                       unmatched_at = clock_timestamp()
                 WHERE statement_line_id = ${line} AND status = 'matched'`.execute(trx);
      await sql`UPDATE app.bank_statement_line SET status = 'unmatched' WHERE id = ${line}`.execute(
        trx,
      );
    });
    expect(await activeMatch(line)).toBeNull();
    await expect(handle(failureEntryOf[D] ?? '')).resolves.toBeUndefined();
  });

  it('SS-PLAT-514 other postings are ignored: the GP-027 event of M, whose line is after M’s failure', async () => {
    await expect(handle(entryOf[M] ?? '')).resolves.toBeUndefined();
  });
});

/** The GP-027 entry's number, as the journal screens show it. */
const entryNo = async (entryId: string) =>
  (
    await f.admin.query<{ entry_no: string }>(
      `SELECT entry_no FROM app.journal_entry WHERE tenant_id = $1 AND id = $2`,
      [f.tenantId, entryId],
    )
  ).rows[0]?.entry_no ?? '';

describe('SS-PLAT-521 the late-match message names what a person sees [T-0466 review L2, L3; T-0496]', () => {
  it('SS-PLAT-521 a failure at 12:00 UTC on 10/11 (23:00 on 10/11 in Sydney) with X matched to the 11/11 line: flagged, and the message names the bank account, the line date, the journal entry number and the bank date with its zone, and says to check the statement before unmatching', async () => {
    const line = await lineBy('STRIPE X');
    await match(line, entryOf[X] ?? '');
    failedAtOf[X] = Date.parse('2026-11-10T12:00:00Z') / 1000;
    await payout(X, 50000, '2026-11-05', '2026-11-10');
    const failure = await handle(failureEntryOf[X] ?? '').then(
      () => null,
      (e: unknown) => e as Error & Record<string, unknown>,
    );
    expect(failure).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH', stripePayoutId: X });
    const no = await entryNo(entryOf[X] ?? '');
    expect(no).not.toBe('');
    expect(failure?.message).toBe(
      `Stripe payout ${X} failed on 2026-11-10 (the bank's date, Australia/Sydney), but its payout entry ${no} is matched to the statement line dated 2026-11-11 on bank account Operating. A deposit after the failure is unlikely to come from this payout. Check the bank statement before you unmatch: unmatching cannot be undone, because the line can then never be matched to this payout again. If the deposit is not this payout, unmatch the line on the bank reconciliation screen and match it to the right entry, then retry this issue to close it. In a locked period, have the period reopened first. A line under a completed bank reconciliation cannot be unmatched, because LedgerForce cannot reopen a completed reconciliation yet: record the correction in an open period or ask your accountant, then ignore this issue with a note.`,
    );
    // No internal ids or labels: not the line's UUID, not the entry's UUID, not "GP-027".
    expect(failure?.message).not.toContain(line);
    expect(failure?.message).not.toContain(entryOf[X] ?? '-');
    expect(failure?.message).not.toContain('GP-027');
    // The 0112 guard uses the same bank date: X's line cannot be matched again once unmatched.
    expect(await activeMatch(line)).not.toBeNull();
  });
});

/** The release query of Docs/process/release-conditions.md, exactly as written there. */
function releaseQuery(): string {
  const doc = readFileSync(
    new URL('../../../../Docs/process/release-conditions.md', import.meta.url),
    'utf8',
  );
  const m = /release-query: payout-late-match -->\s*```sql\n([\s\S]*?)```/.exec(doc);
  if (!m?.[1]) throw new Error('release query not found in release-conditions.md');
  return m[1].trim().replace(/;$/, '');
}

describe('SS-PLAT-521 the release query lists late matches that were made before the handler was deployed [T-0466 review L1]', () => {
  it('SS-PLAT-521 as lf_app in the tenant: the matches the handler would flag (M on 09/11 after 07/11, X on 11/11 after 10/11), not D (unmatched), E (same day) or N (refused)', async () => {
    const q = releaseQuery();
    const rows = await f.inTenant(
      async (trx) => (await sql<Record<string, unknown>>`${sql.raw(q)}`.execute(trx)).rows,
    );
    const no = async (p: string) => entryNo(entryOf[p] ?? '');
    expect(rows).toEqual([
      {
        company_id: f.companyId,
        stripe_payout_id: M,
        failed_on: '2026-11-07',
        payout_entry_no: await no(M),
        bank_account: 'Operating',
        line_posted_on: '2026-11-09',
      },
      {
        company_id: f.companyId,
        stripe_payout_id: X,
        failed_on: '2026-11-10',
        payout_entry_no: await no(X),
        bank_account: 'Operating',
        line_posted_on: '2026-11-11',
      },
    ]);
    // The handler flags the same payouts.
    for (const p of [M, X]) {
      await expect(handle(failureEntryOf[p] ?? '')).rejects.toMatchObject({ stripePayoutId: p });
    }
    for (const p of [D, E, N])
      await expect(handle(failureEntryOf[p] ?? '')).resolves.toBeUndefined();
  });

  it('SS-PLAT-521 the query reads nothing outside the tenant it is run in', async () => {
    const q = releaseQuery();
    const other = randomUUID();
    const rows = await f.db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${other}, true)`.execute(trx);
      return (await sql`${sql.raw(q)}`.execute(trx)).rows;
    });
    expect(rows).toEqual([]);
  });
});
