/**
 * T-0500 (ADR-0148, DL-1781, DL-1782; RQ-0263 addendum): a bank account's statement time zone is a
 * setting a person confirms. Real PostgreSQL as lf_app; payouts and failures go through the
 * connector's own path (`processPayoutObject`), the late-match handler is the worker's.
 *
 * SS-PLAT-558 — the setting:
 * - an account added without a zone stores the suggestion (Perth for Bankwest) as "not confirmed";
 *   existing accounts keep Sydney, not confirmed (packages/db payout-bank-date-upgrade test);
 * - a confirmed zone records who confirmed it and when (the database's clock), and is audited
 *   whatever path updates it;
 * - lf_app may update only the zone and who set it; it cannot claim "confirmed" without a user,
 *   cannot change another tenant's account, and still cannot change the BSB;
 * - only the listed Australian zones are accepted; an archived account is refused.
 * SS-PLAT-559 — what a change does, and nothing silent:
 * - reviewer case 1 (AC-4): Perth bank, a payout matched to its 07/11 line, then the payout fails
 *   at 14:30 UTC on 06/11 (22:30 in Perth): flagged. Under the Sydney default it is silent; the
 *   change to Perth raises it, with a note that the zone changed;
 * - reviewer case 2 (AC-5): the same failure first, then a match to the 06/11 line: refused;
 * - the preview counts exactly what the change raises;
 * - a flagged match that the new zone no longer calls late keeps its issue open, and gets a note;
 * - concurrency: a change against a match, a failure and the late-match handler, both commit
 *   orders, through one lock (`app.bank_account_zone_lock_key`): nothing is missed.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  processPayoutObject,
  recheckPayoutLateMatches,
  setStripeSettings,
  STRIPE_PAYOUT_LATE_MATCH_RECHECK,
  stripePayoutLateMatchHandler,
  type RetrievedBalanceTransaction,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import type { Database } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveCompanyBankAccount, createCompanyBankAccount } from './bank-accounts.ts';
import { validateCsvMapping } from './parse.ts';
import { runMatching } from './matching.ts';
import { importStatement } from './statements.ts';
import {
  BANK_STATEMENT_TIMEZONE_CHANGED,
  setStatementTimezone,
  StatementTimezoneError,
  statementTimezoneImpact,
  type StatementTimezoneEvent,
} from './statement-timezone.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const MAPPING = () =>
  validateCsvMapping(
    JSON.parse(
      readFileSync(new URL('../fixtures/harbour-csv-mapping.json', import.meta.url)).toString(
        'utf8',
      ),
    ),
  );
const at = (iso: string) => Date.parse(iso) / 1000;
const handler = stripePayoutLateMatchHandler();
type Trx = Transaction<Database>;

interface Ctx {
  f: LedgerFixture;
  bankAccountId: string;
  owner: string;
  cents: Record<string, number>;
  failedAt: Record<string, number>;
  entry: Record<string, string>;
  failureEntry: Record<string, string>;
  /** Outbox events the zone changes published. */
  events: StatementTimezoneEvent[];
}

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

function client(c: Ctx) {
  return {
    listPayoutBalanceTransactions: (id: string) =>
      Promise.resolve(txns(id.slice(3), c.cents[id] ?? 0)),
    retrieveBalanceTransaction: (txn: string): Promise<RetrievedBalanceTransaction> => {
      const id = `po_${txn.slice(4, -1)}`;
      const cents = c.cents[id] ?? 0;
      return Promise.resolve({
        id: txn,
        type: 'payout_failure',
        amount: cents,
        fee: 0,
        net: cents,
        currency: 'aud',
        fee_details: [],
        created: c.failedAt[id] ?? at('2026-11-30T09:00:00Z'),
        source: id,
      });
    },
  };
}

function payoutObject(c: Ctx, id: string, arrival: string, failed: boolean) {
  return {
    id,
    object: 'payout',
    amount: c.cents[id],
    arrival_date: at(`${arrival}T00:00:00Z`),
    automatic: true,
    balance_transaction: `txn_${id.slice(3)}P`,
    created: at(`${arrival}T00:00:00Z`) - 86_400,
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

/** Posts the payout as paid, or as failed at `failedAt` (UTC ISO instant). */
async function payout(c: Ctx, id: string, cents: number, arrival: string, failedAt?: string) {
  c.cents[id] = cents;
  if (failedAt) c.failedAt[id] = at(failedAt);
  const out = await processPayoutObject(
    c.f.db,
    payoutObject(c, id, arrival, failedAt !== undefined),
    {
      mode: 'test',
      payouts: { tenantId: c.f.tenantId, companyId: c.f.companyId, client: client(c) },
      posting: { outbox: { enqueue: async () => {} } },
      log: () => undefined,
    },
    { stripeEventId: null, via: 'sweep' },
  );
  if (out.kind !== 'payout_posted' && out.kind !== 'payout_failure_posted') {
    throw new Error(`payout ${id}: ${JSON.stringify(out)}`);
  }
  c.entry[id] = out.entryId;
  if (out.kind === 'payout_failure_posted') c.failureEntry[id] = out.failureEntryId;
}

async function setup(seed: string, lines: string[], bsb = '302100') {
  const f = await createLedgerFixture(seed);
  await seedBillingCompany(f);
  const owner = await f.addUser('owner');
  const bankAccountId = await f.inTenant(async (trx) => {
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
    // No zone given: the suggestion is stored, not confirmed (an account added before T-0500
    // has Sydney and is not confirmed either).
    return createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Bankwest Operating',
      bsb,
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: f.acct['1010'] ?? '',
      csvMapping: MAPPING(),
    });
  });
  const csv = Buffer.from(
    ['Date,Description,Reference,Debit,Credit,Balance,Transaction ID', ...lines, ''].join('\n'),
  );
  await f.inTenant((trx) =>
    importStatement(trx, { bankAccountId, content: csv, fileName: `${seed}.csv` }),
  );
  const c: Ctx = {
    f,
    bankAccountId,
    owner,
    cents: {},
    failedAt: {},
    entry: {},
    failureEntry: {},
    events: [],
  };
  return c;
}

const outboxOf = (c: Ctx) => ({
  publish: async (_trx: Trx, e: StatementTimezoneEvent) => {
    c.events.push(e);
  },
});

async function lineBy(c: Ctx, description: string): Promise<string> {
  const r = await c.f.admin.query<{ id: string }>(
    `SELECT id::text FROM app.bank_statement_line WHERE bank_account_id = $1 AND description = $2`,
    [c.bankAccountId, description],
  );
  const id = r.rows[0]?.id;
  if (!id) throw new Error(`no line ${description}`);
  return id;
}

const insertMatch = (c: Ctx, trx: Trx, lineId: string, entryId: string) =>
  sql`
    INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                source_kind, source_id, method, matched_by)
    VALUES (${c.f.companyId}, ${c.bankAccountId}, ${lineId}, ${entryId}, 'journal_entry',
            ${entryId}, 'manual', ${c.owner})`.execute(trx);

const markMatched = (trx: Trx, lineId: string) =>
  sql`UPDATE app.bank_statement_line SET status = 'matched' WHERE id = ${lineId}`.execute(trx);

const match = (c: Ctx, lineId: string, entryId: string) =>
  c.f.inTenant(async (trx) => {
    await insertMatch(c, trx, lineId, entryId);
    await markMatched(trx, lineId);
  });

const ledgerEvent = (c: Ctx, entryId: string) => ({
  id: randomUUID(),
  tenantId: c.f.tenantId,
  companyId: c.f.companyId,
  topic: 'ledger.entry.posted',
  aggregateType: 'journal_entry',
  aggregateId: entryId,
  payload: { entryId, companyId: c.f.companyId, sourceType: 'payments_stripe_payout_failure' },
  createdAt: new Date(),
});

const asOutboxEvent = (c: Ctx, e: StatementTimezoneEvent) => ({
  id: randomUUID(),
  tenantId: c.f.tenantId,
  companyId: e.companyId,
  topic: e.topic,
  aggregateType: e.aggregateType,
  aggregateId: e.aggregateId,
  payload: e.payload,
  createdAt: new Date(),
});

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & Record<string, unknown>,
  );

/** The late-match handler on the failure's ledger.entry.posted event: its error, or null. */
const flagged = (c: Ctx, id: string) =>
  outcome(c.f.inTenant((trx) => handler.handle(trx, ledgerEvent(c, c.failureEntry[id] ?? ''))));

const zoneRow = async (c: Ctx) =>
  (
    await c.f.admin.query<{
      statement_timezone: string;
      statement_timezone_set_by: string | null;
      confirmed: boolean;
    }>(
      `SELECT statement_timezone, statement_timezone_set_by::text,
              statement_timezone_confirmed_at IS NOT NULL AS confirmed
         FROM app.bank_account WHERE id = $1`,
      [c.bankAccountId],
    )
  ).rows[0];

const change = (c: Ctx, zone: string, trx?: Trx) => {
  const run = (t: Trx) =>
    setStatementTimezone(t, c.f.companyId, c.bankAccountId, {
      zone,
      userId: c.owner,
      outbox: outboxOf(c),
    });
  return trx ? run(trx) : c.f.inTenant(run);
};

/** Waits until `n` sessions wait for an advisory lock (a bounded poll, not a sleep deciding success). */
async function waiters(c: Ctx, n: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const r = await c.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
    );
    if ((r.rows[0]?.n ?? 0) >= n) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`expected ${String(n)} advisory lock waiter(s)`);
}

/** A transaction held open at a point of the test's choosing. */
function held<R>(c: Ctx, body: (trx: Trx) => Promise<R>) {
  let release = () => {};
  let reached = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const atGate = new Promise<void>((r) => (reached = r));
  const done = c.f.inTenant(async (trx) => {
    const r = await body(trx);
    reached();
    await gate;
    return r;
  });
  return { atGate, release, done };
}

// Payouts (arrival 05/11). Lines on the Bankwest account:
const P1 = 'po_1T0500PerP1001'; // AC-4: matched to 07/11, fails 14:30 UTC 06/11
const P2 = 'po_1T0500PerP2001'; // AC-5: fails 14:30 UTC 06/11, then the 06/11 line
const P3 = 'po_1T0500PerP3001'; // flagged under Perth; no longer late under Sydney
const P4 = 'po_1T0500PerP4001'; // concurrency: change in flight, then the failure and handler
const P5 = 'po_1T0500PerP5001'; // concurrency: handler in flight, then the change
const P6 = 'po_1T0500PerP6001'; // concurrency: change in flight, then a match (guard)
const P7 = 'po_1T0500PerP7001'; // concurrency: match in flight, then the change
const FAIL = '2026-11-06T14:30:00Z'; // 06/11 22:30 in Perth, 07/11 01:30 in Sydney (AEDT)

let bw: Ctx;

beforeAll(async () => {
  bw = await setup('01900000-0000-7000-8000-000000050001', [
    '07/11/2026,STRIPE P1,,,101.00,"101.00",202611070001',
    '06/11/2026,STRIPE P2,,,102.00,"203.00",202611060002',
    '07/11/2026,STRIPE P3,,,103.00,"306.00",202611070003',
    '07/11/2026,STRIPE P4,,,104.00,"410.00",202611070004',
    '07/11/2026,STRIPE P5,,,105.00,"515.00",202611070005',
    '06/11/2026,STRIPE P6,,,106.00,"621.00",202611060006',
    '06/11/2026,STRIPE P7,,,107.00,"728.00",202611060007',
  ]);
  for (const [id, cents] of [
    [P1, 10100],
    [P2, 10200],
    [P3, 10300],
    [P4, 10400],
    [P5, 10500],
    [P6, 10600],
    [P7, 10700],
  ] as const) {
    await payout(bw, id, cents, '2026-11-05');
  }
}, 240_000);

afterAll(async () => {
  await (bw as Ctx | undefined)?.f.close();
});

describe('SS-PLAT-558 the statement time zone is a setting a person confirms [T-0500]', () => {
  it('SS-PLAT-558 a Bankwest account added without a zone stores Perth as a suggestion, not confirmed', async () => {
    expect(await zoneRow(bw)).toEqual({
      statement_timezone: 'Australia/Perth',
      statement_timezone_set_by: null,
      confirmed: false,
    });
  });

  it('SS-PLAT-558 an account added with a zone by a person is confirmed by that person', async () => {
    const id = await bw.f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, bw.f.companyId, {
        name: 'Perth Savings',
        bsb: '306001',
        accountNumber: '87654321',
        accountName: 'Harbour & Co Pty Ltd',
        currency: 'AUD',
        glAccountId: bw.f.acct['1020'] ?? '',
        statementTimezone: 'Australia/Perth',
        createdBy: bw.owner,
      }),
    );
    const r = await bw.f.admin.query<{ z: string; by: string; confirmed: boolean }>(
      `SELECT statement_timezone AS z, statement_timezone_set_by::text AS by,
              statement_timezone_confirmed_at IS NOT NULL AS confirmed
         FROM app.bank_account WHERE id = $1`,
      [id],
    );
    expect(r.rows[0]).toEqual({ z: 'Australia/Perth', by: bw.owner, confirmed: true });
    // Archived, so that 1020 can take the next test's account. Its zone can still be corrected
    // (bank review F4, DL-1805): its old matches are still judged by it, in the late-match check and
    // the release query.
    await bw.f.inTenant((trx) => archiveCompanyBankAccount(trx, bw.f.companyId, id));
    const corrected = await bw.f.inTenant((trx) =>
      setStatementTimezone(trx, bw.f.companyId, id, {
        zone: 'Australia/Sydney',
        userId: bw.owner,
        outbox: outboxOf(bw),
      }),
    );
    expect(corrected).toMatchObject({ changed: true, after: { zone: 'Australia/Sydney' } });
  });

  it('SS-PLAT-558 a zone given without the person who chose it is refused', async () => {
    await expect(
      bw.f.inTenant((trx) =>
        createCompanyBankAccount(trx, kms, bw.f.companyId, {
          name: 'Perth Savings 2',
          bsb: '306001',
          accountNumber: '87654322',
          accountName: 'Harbour & Co Pty Ltd',
          currency: 'AUD',
          glAccountId: bw.f.acct['1020'] ?? '',
          statementTimezone: 'Australia/Perth',
        }),
      ),
    ).rejects.toThrow(/who chose/);
  });

  it('SS-PLAT-558 only the listed Australian zones are accepted', async () => {
    for (const zone of ['UTC', 'America/New_York', 'Australia/Lord_Howe', 'Mars/Olympus']) {
      await expect(change(bw, zone), zone).rejects.toBeInstanceOf(StatementTimezoneError);
    }
    expect((await zoneRow(bw))?.confirmed).toBe(false);
  });

  it('SS-PLAT-558 lf_app may update only the zone, must name the user, cannot set who or when itself, and cannot touch the BSB', async () => {
    await expect(
      bw.f.inTenant((trx) =>
        sql`UPDATE app.bank_account SET statement_timezone = 'Australia/Perth' WHERE id = ${bw.bankAccountId}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_account_timezone_set_by' });
    // A user of another tenant is not a user of this one.
    const stranger = randomUUID();
    await expect(
      bw.f.inTenant(async (trx) => {
        await sql`SELECT set_config('app.actor_user_id', ${stranger}, true)`.execute(trx);
        await sql`UPDATE app.bank_account SET statement_timezone = 'Australia/Perth' WHERE id = ${bw.bankAccountId}`.execute(
          trx,
        );
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_account_timezone_set_by' });
    // A disabled user of this tenant is not accepted either (security review I1, DL-1804).
    const gone = await bw.f.addUser('owner');
    await bw.f.admin.query(`UPDATE app.app_user SET status = 'disabled' WHERE id = $1`, [gone]);
    await expect(
      bw.f.inTenant(async (trx) => {
        await sql`SELECT set_config('app.actor_user_id', ${gone}, true)`.execute(trx);
        await sql`UPDATE app.bank_account SET statement_timezone = 'Australia/Perth' WHERE id = ${bw.bankAccountId}`.execute(
          trx,
        );
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_account_timezone_set_by' });
    for (const column of [
      'statement_timezone_set_by',
      'statement_timezone_confirmed_at',
      'bsb',
    ] as const) {
      await expect(
        bw.f.inTenant((trx) =>
          sql`UPDATE app.bank_account SET ${sql.ref(column)} = NULL WHERE id = ${bw.bankAccountId}`.execute(
            trx,
          ),
        ),
        column,
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect(await zoneRow(bw)).toMatchObject({
      statement_timezone: 'Australia/Perth',
      statement_timezone_set_by: null,
    });
  });

  it('SS-PLAT-558 another tenant cannot change it', async () => {
    const other = await createLedgerFixture('01900000-0000-7000-8000-000000050002', {
      tdb: bw.f.tdb,
    });
    const otherUser = await other.addUser('owner');
    const r = await other.inTenant(async (trx) => {
      await sql`SELECT set_config('app.actor_user_id', ${otherUser}, true)`.execute(trx);
      return sql`UPDATE app.bank_account SET statement_timezone = 'Australia/Sydney'
                  WHERE id = ${bw.bankAccountId}`.execute(trx);
    });
    expect(r.numAffectedRows ?? 0n).toBe(0n);
    const viaModule = await other
      .inTenant((trx) =>
        setStatementTimezone(trx, bw.f.companyId, bw.bankAccountId, {
          zone: 'Australia/Perth',
          userId: otherUser,
          outbox: outboxOf(bw),
        }),
      )
      .catch((e: unknown) => e);
    expect(viaModule).toBeUndefined();
    expect(await zoneRow(bw)).toMatchObject({
      statement_timezone: 'Australia/Perth',
      statement_timezone_set_by: null,
    });
    await other.close();
  });

  it('SS-PLAT-558 an update by direct SQL as lf_app, naming the user, is confirmed and audited like the app’s own', async () => {
    await bw.f.inTenant(async (trx) => {
      await sql`SELECT set_config('app.actor_user_id', ${bw.owner}, true)`.execute(trx);
      await sql`UPDATE app.bank_account SET statement_timezone = 'Australia/Perth' WHERE id = ${bw.bankAccountId}`.execute(
        trx,
      );
    });
    expect(await zoneRow(bw)).toEqual({
      statement_timezone: 'Australia/Perth',
      statement_timezone_set_by: bw.owner,
      confirmed: true,
    });
    const audit = await bw.f.admin.query(
      `SELECT actor_user_id::text AS actor, before, after FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'bank_account.statement_timezone_set' AND entity_id = $2`,
      [bw.f.tenantId, bw.bankAccountId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor: bw.owner,
      before: { statement_timezone: 'Australia/Perth', confirmed: false },
      after: { statement_timezone: 'Australia/Perth', confirmed: true },
    });
  });
});

describe('SS-PLAT-559 a change of zone hides nothing [T-0500]', () => {
  it('SS-PLAT-559 AC-4 under Sydney the late match is silent; the preview counts it; the change to Perth confirms the zone, is audited and raises it with a note', async () => {
    // The person first confirms Sydney (as every account before T-0500 has it). Nothing is matched
    // or failed yet, so nothing is raised.
    expect(await change(bw, 'Australia/Sydney')).toMatchObject({
      becameLate: [],
      noLongerLate: [],
    });
    const line = await lineBy(bw, 'STRIPE P1');
    await match(bw, line, bw.entry[P1] ?? '');
    await payout(bw, P1, 10100, '2026-11-05', FAIL);
    // Sydney: 01:30 on 07/11, so the 07/11 line is not after it: silent.
    expect(await flagged(bw, P1)).toBeNull();

    const preview = await bw.f.inTenant((trx) =>
      statementTimezoneImpact(trx, bw.f.companyId, bw.bankAccountId, 'Australia/Perth'),
    );
    expect(preview?.becomeLate.map((x) => x.stripePayoutId)).toEqual([P1]);
    expect(preview?.becomeLate[0]).toMatchObject({
      postedOn: '2026-11-07',
      bankDateBefore: '2026-11-07',
      bankDateAfter: '2026-11-06',
    });
    expect(preview?.noLongerLate).toEqual([]);

    bw.events.length = 0;
    const r = await change(bw, 'Australia/Perth');
    expect(r).toMatchObject({
      changed: true,
      before: { zone: 'Australia/Sydney', confirmed: true },
      after: { zone: 'Australia/Perth', confirmed: true },
    });
    expect(r?.becameLate.map((x) => x.stripePayoutId)).toEqual([P1]);
    expect(await zoneRow(bw)).toEqual({
      statement_timezone: 'Australia/Perth',
      statement_timezone_set_by: bw.owner,
      confirmed: true,
    });
    const audit = await bw.f.admin.query<{
      actor_user_id: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }>(
      `SELECT actor_user_id::text, before, after FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'bank_account.statement_timezone_set'
          AND entity_id = $2 ORDER BY id DESC LIMIT 1`,
      [bw.f.tenantId, bw.bankAccountId],
    );
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: bw.owner,
      before: { statement_timezone: 'Australia/Sydney', confirmed: true },
      after: { statement_timezone: 'Australia/Perth', confirmed: true },
    });

    // One event per payout, for the late-match handler; it flags with a note about the change.
    expect(bw.events).toHaveLength(1);
    const e = bw.events[0];
    expect(e).toMatchObject({
      topic: BANK_STATEMENT_TIMEZONE_CHANGED,
      aggregateType: 'journal_entry',
      aggregateId: bw.failureEntry[P1],
      payload: { kind: 'became_late', from: 'Australia/Sydney', to: 'Australia/Perth' },
    });
    const err = await outcome(
      bw.f.inTenant((trx) => handler.handle(trx, asOutboxEvent(bw, e as StatementTimezoneEvent))),
    );
    expect(err).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH', stripePayoutId: P1 });
    expect(err?.message).toContain("2026-11-06 (the bank's date, Australia/Perth)");
    expect(err?.message).toContain(
      'The statement time zone of bank account Bankwest Operating was changed from Australia/Sydney to Australia/Perth.',
    );
    // And the failure's own check now agrees.
    expect(await flagged(bw, P1)).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH' });
  });

  it('SS-PLAT-559 AC-5 Perth: the failure first, then a match to the 06/11 line is refused', async () => {
    await payout(bw, P2, 10200, '2026-11-05', FAIL);
    const line = await lineBy(bw, 'STRIPE P2');
    await expect(match(bw, line, bw.entry[P2] ?? '')).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_payout_failed',
    });
  });

  it('SS-PLAT-559 confirming the zone already set changes nothing and raises nothing', async () => {
    bw.events.length = 0;
    const r = await change(bw, 'Australia/Perth');
    expect(r).toMatchObject({ changed: false, becameLate: [], noLongerLate: [] });
    expect(bw.events).toEqual([]);
  });

  it('SS-PLAT-559 a flagged match the new zone no longer calls late keeps its issue open, and gets a note', async () => {
    const line = await lineBy(bw, 'STRIPE P3');
    await match(bw, line, bw.entry[P3] ?? '');
    await payout(bw, P3, 10300, '2026-11-05', FAIL);
    // Perth: flagged. Record it as the outbox would: an open Sync issue for the late-match handler.
    const err = await flagged(bw, P3);
    expect(err).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH' });
    const issue = await openIssue(bw, bw.failureEntry[P3] ?? '', err?.message ?? '');

    const preview = await bw.f.inTenant((trx) =>
      statementTimezoneImpact(trx, bw.f.companyId, bw.bankAccountId, 'Australia/Sydney'),
    );
    // P1 is matched too, but its issue was never recorded here, so only P3 counts.
    expect(preview?.noLongerLate.map((x) => x.stripePayoutId)).toEqual([P3]);
    expect(preview?.becomeLate).toEqual([]);

    bw.events.length = 0;
    const r = await change(bw, 'Australia/Sydney');
    expect(r?.noLongerLate.map((x) => x.stripePayoutId)).toEqual([P3]);
    expect(await issueStatus(bw, issue)).toBe('open');
    expect(bw.events).toHaveLength(1);
    const note = bw.events[0] as StatementTimezoneEvent;
    expect(note.payload).toMatchObject({ kind: 'no_longer_late', to: 'Australia/Sydney' });
    const noteErr = await outcome(
      bw.f.inTenant((trx) => handler.handle(trx, asOutboxEvent(bw, note))),
    );
    expect(noteErr).toMatchObject({ errorCode: 'PAYOUT_ZONE_CHANGED', stripePayoutId: P3 });
    expect(noteErr?.message).toContain(
      'The statement time zone of bank account Bankwest Operating was changed from Australia/Perth to Australia/Sydney.',
    );
    expect(noteErr?.message).toContain('The earlier issue stays open');
    // Once the person has dealt with the earlier issue, retrying the note closes it.
    await bw.f.admin.query(
      `UPDATE app.sync_issue SET status = 'ignored', status_changed_by = $2 WHERE id = $1`,
      [issue, bw.owner],
    );
    expect(
      await outcome(bw.f.inTenant((trx) => handler.handle(trx, asOutboxEvent(bw, note)))),
    ).toBeNull();
    // Back to Perth for the tests below.
    await change(bw, 'Australia/Perth');
  });
});

describe('SS-PLAT-559 a zone change, a match, a failure and the late-match handler at the same time [T-0500]', () => {
  it('SS-PLAT-559 change in flight (Perth to Sydney and back), then the failure: the handler waits for the change and reads the zone it committed', async () => {
    // P4 matched to 07/11 under Perth. A change to Sydney is in flight; the failure posts and its
    // handler starts: it must wait, then read Sydney (01:30 on 07/11: not late). Then the reverse.
    const line = await lineBy(bw, 'STRIPE P4');
    await match(bw, line, bw.entry[P4] ?? '');
    const toSydney = held(bw, (trx) => change(bw, 'Australia/Sydney', trx));
    await toSydney.atGate;
    await payout(bw, P4, 10400, '2026-11-05', FAIL);
    const check = flagged(bw, P4);
    await waiters(bw, 1);
    toSydney.release();
    await toSydney.done;
    expect(await check).toBeNull();
    // Reverse: back to Perth in flight; the handler waits and then flags.
    const toPerth = held(bw, (trx) => change(bw, 'Australia/Perth', trx));
    await toPerth.atGate;
    const again = flagged(bw, P4);
    await waiters(bw, 1);
    toPerth.release();
    const r = await toPerth.done;
    // The change saw the failure (committed before it started) and raised it itself, too.
    expect(r?.becameLate.map((x) => x.stripePayoutId)).toContain(P4);
    expect(await again).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH', stripePayoutId: P4 });
  });

  it('SS-PLAT-559 handler in flight under Sydney, then the change to Perth: the change waits, then sees the failure and raises it', async () => {
    await change(bw, 'Australia/Sydney');
    const line = await lineBy(bw, 'STRIPE P5');
    await match(bw, line, bw.entry[P5] ?? '');
    await payout(bw, P5, 10500, '2026-11-05', FAIL);
    const running = held(bw, (trx) =>
      outcome(handler.handle(trx, ledgerEvent(bw, bw.failureEntry[P5] ?? ''))),
    );
    await running.atGate;
    bw.events.length = 0;
    const changing = change(bw, 'Australia/Perth');
    await waiters(bw, 1);
    running.release();
    expect(await running.done).toBeNull(); // Sydney: not late
    const r = await changing;
    expect(r?.becameLate.map((x) => x.stripePayoutId)).toContain(P5);
    expect(bw.events.map((e) => e.aggregateId)).toContain(bw.failureEntry[P5]);
  });

  it('SS-PLAT-559 change to Perth in flight, then a match of the 06/11 line: the guard waits and refuses it under Perth', async () => {
    await change(bw, 'Australia/Sydney');
    await payout(bw, P6, 10600, '2026-11-05', FAIL); // Sydney: 07/11; Perth: 06/11
    const line = await lineBy(bw, 'STRIPE P6');
    const toPerth = held(bw, (trx) => change(bw, 'Australia/Perth', trx));
    await toPerth.atGate;
    const matching = outcome(match(bw, line, bw.entry[P6] ?? ''));
    await waiters(bw, 1);
    toPerth.release();
    await toPerth.done;
    expect(await matching).toMatchObject({ code: '23514', constraint: 'bank_match_payout_failed' });
  });

  it('SS-PLAT-559 a match of the 06/11 line in flight under Sydney, then the change to Perth: the change waits and then counts the committed match', async () => {
    await change(bw, 'Australia/Sydney');
    await payout(bw, P7, 10700, '2026-11-05', FAIL);
    const line = await lineBy(bw, 'STRIPE P7');
    const matching = held(bw, async (trx) => {
      await insertMatch(bw, trx, line, bw.entry[P7] ?? '');
      await markMatched(trx, line);
    });
    await matching.atGate;
    bw.events.length = 0;
    const changing = change(bw, 'Australia/Perth');
    await waiters(bw, 1);
    matching.release();
    await matching.done;
    const r = await changing;
    // The line is on the Perth failure date (06/11) and the match was made after the failure was
    // received: a match the guard refuses under Perth. The change counts it (security review F1,
    // bank review F2, DL-1803; it superseded the DL-1640 expectation here, which is for a match
    // made before the failure arrived) and its event raises it.
    expect(r?.after.zone).toBe('Australia/Perth');
    expect(r?.becameLate.map((x) => x.stripePayoutId)).toContain(P7);
    const e = bw.events.find((x) => x.aggregateId === bw.failureEntry[P7]);
    expect(e?.payload).toMatchObject({ kind: 'became_late', to: 'Australia/Perth' });
    const err = await outcome(
      bw.f.inTenant((trx) => handler.handle(trx, asOutboxEvent(bw, e as StatementTimezoneEvent))),
    );
    expect(err).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH', stripePayoutId: P7 });
    expect(await flagged(bw, P7)).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH' });
  });
});

/** Records an open late-match Sync issue for a failure entry, as the outbox would after a dead letter. */
async function openIssue(c: Ctx, failureEntryId: string, message: string): Promise<string> {
  const ev = await c.f.admin.query<{ id: string }>(
    `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload)
     VALUES ($1, $2, 'ledger.entry.posted', 'journal_entry', $3,
             jsonb_build_object('sourceType', 'payments_stripe_payout_failure'))
     RETURNING id::text`,
    [c.f.tenantId, c.f.companyId, failureEntryId],
  );
  const r = await c.f.admin.query<{ id: string }>(
    `INSERT INTO app.sync_issue (tenant_id, company_id, event_id, handler, connector, attempts,
                                 error_name, error_code, retryable, error_message, dead_letter_job_id)
     VALUES ($1, $2, $3, 'stripe.payout.late_match', 'stripe', 1, 'StripePayoutLateMatch',
             'PAYOUT_LATE_MATCH', false, $4, $5)
     RETURNING id::text`,
    [c.f.tenantId, c.f.companyId, ev.rows[0]?.id, message.slice(0, 1000), randomUUID()],
  );
  return r.rows[0]?.id ?? '';
}

const issueStatus = async (c: Ctx, id: string) =>
  (
    await c.f.admin.query<{ status: string }>(`SELECT status FROM app.sync_issue WHERE id = $1`, [
      id,
    ])
  ).rows[0]?.status;

/** A release query of Docs/process/release-conditions.md, exactly as written there. */
function releaseQuery(name: string): string {
  const doc = readFileSync(
    new URL('../../../../Docs/process/release-conditions.md', import.meta.url),
    'utf8',
  );
  const m = new RegExp(`release-query: ${name} -->\\s*\`\`\`sql\\n([\\s\\S]*?)\`\`\``).exec(doc);
  if (!m?.[1]) throw new Error(`release query ${name} not found in release-conditions.md`);
  return m[1].trim().replace(/;$/, '');
}

const runRelease = async (c: Ctx, name: string) =>
  (await c.f.inTenant((trx) => sql.raw<Record<string, string>>(releaseQuery(name)).execute(trx)))
    .rows;

/** Waits until `n` sessions wait for any lock (advisory, row or transaction). Bounded poll. */
async function lockWaiters(c: Ctx, n: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const r = await c.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`,
    );
    if ((r.rows[0]?.n ?? 0) >= n) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`expected ${String(n)} lock waiter(s)`);
}

// A second tenant: one rule for the guard, the change, the handler and the release query (DL-1803).
const Q1 = 'po_1T0500SamQ1001'; // round trip: refused under Perth, matched under Sydney, back to Perth
const Q2 = 'po_1T0500SamQ2001'; // matched to the 06/11 line BEFORE the failure arrived: never raised
const Q3 = 'po_1T0500SamQ3001'; // arrival 08/11 after a failure on 06/11 UTC: the arrival floor
const Q4 = 'po_1T0500SamQ4001'; // a matching run against a zone change (lock order, DL-1804)

describe('SS-PLAT-559 one late-match rule for the guard, the change, the handler and the release query [T-0500]', () => {
  let q: Ctx;

  beforeAll(async () => {
    q = await setup('01900000-0000-7000-8000-000000050003', [
      '06/11/2026,STRIPE Q1,,,111.00,"111.00",202611060011',
      '06/11/2026,STRIPE Q2,,,112.00,"223.00",202611060012',
      '07/11/2026,STRIPE Q3,,,113.00,"336.00",202611070013',
      // The payout id in the description: the matching run auto-matches it (exact, by reference).
      `05/11/2026,STRIPE ${Q4},,,114.00,"450.00",202611050014`,
    ]);
    await payout(q, Q1, 11100, '2026-11-05');
    await payout(q, Q2, 11200, '2026-11-05');
    await payout(q, Q3, 11300, '2026-11-08');
    await payout(q, Q4, 11400, '2026-11-05');
  }, 240_000);

  afterAll(async () => {
    await (q as Ctx | undefined)?.f.close();
  });

  it('SS-PLAT-559 the release query lists unconfirmed accounts, archived ones too, until a person confirms the zone', async () => {
    const old = await q.f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, q.f.companyId, {
        name: 'Old CBA',
        bsb: '062000',
        accountNumber: '11112222',
        accountName: 'Harbour & Co Pty Ltd',
        currency: 'AUD',
        glAccountId: q.f.acct['1020'] ?? '',
      }),
    );
    await q.f.inTenant((trx) => archiveCompanyBankAccount(trx, q.f.companyId, old));
    const before = await runRelease(q, 'unconfirmed-bank-zones');
    expect(before).toEqual([
      expect.objectContaining({
        bank_account: 'Bankwest Operating',
        bsb: '302-100',
        statement_timezone: 'Australia/Perth',
        status: 'active',
      }),
      expect.objectContaining({
        bank_account: 'Old CBA',
        statement_timezone: 'Australia/Sydney',
        status: 'archived',
      }),
    ]);
    expect(await change(q, 'Australia/Sydney')).toMatchObject({ becameLate: [] });
    // The archived account is confirmed too (its zone may be corrected, DL-1805).
    await q.f.inTenant((trx) =>
      setStatementTimezone(trx, q.f.companyId, old, {
        zone: 'Australia/Sydney',
        userId: q.owner,
        outbox: outboxOf(q),
      }),
    );
    expect(await runRelease(q, 'unconfirmed-bank-zones')).toEqual([]);
  });

  it('SS-PLAT-559 a match made before the failure arrived, on its bank date, is not raised; a failure before arrival is dated from the arrival', async () => {
    // Under Sydney: Q2 matched to its 06/11 line, then the failure (07/11 01:30 in Sydney).
    await match(q, await lineBy(q, 'STRIPE Q2'), q.entry[Q2] ?? '');
    await payout(q, Q2, 11200, '2026-11-05', FAIL);
    // Q3 arrives 08/11 and is matched to a 07/11 line; Stripe dates its failure before that.
    await match(q, await lineBy(q, 'STRIPE Q3'), q.entry[Q3] ?? '');
    await payout(q, Q3, 11300, '2026-11-08', FAIL);
    const preview = await q.f.inTenant((trx) =>
      statementTimezoneImpact(trx, q.f.companyId, q.bankAccountId, 'Australia/Perth'),
    );
    expect(preview?.becomeLate).toEqual([]);
    q.events.length = 0;
    const r = await change(q, 'Australia/Perth');
    expect(r?.becameLate).toEqual([]);
    expect(q.events).toEqual([]);
    expect(await flagged(q, Q2)).toBeNull();
    expect(await flagged(q, Q3)).toBeNull();
    expect((await runRelease(q, 'payout-late-match')).map((x) => x['stripe_payout_id'])).toEqual(
      [],
    );
  });

  it('SS-PLAT-559 Perth to Sydney and back: the match the guard refused under Perth, made under Sydney, is listed, raised and in the release query', async () => {
    await payout(q, Q1, 11100, '2026-11-05', FAIL); // Perth: 06/11
    const line = await lineBy(q, 'STRIPE Q1');
    await expect(match(q, line, q.entry[Q1] ?? '')).rejects.toMatchObject({
      constraint: 'bank_match_payout_failed',
    });
    await change(q, 'Australia/Sydney'); // 07/11: the 06/11 line is before it
    await match(q, line, q.entry[Q1] ?? '');
    expect(await flagged(q, Q1)).toBeNull();

    const preview = await q.f.inTenant((trx) =>
      statementTimezoneImpact(trx, q.f.companyId, q.bankAccountId, 'Australia/Perth'),
    );
    expect(preview?.becomeLate).toEqual([
      expect.objectContaining({
        stripePayoutId: Q1,
        postedOn: '2026-11-06',
        bankDateBefore: '2026-11-07',
        bankDateAfter: '2026-11-06',
      }),
    ]);
    q.events.length = 0;
    const r = await change(q, 'Australia/Perth');
    expect(r?.becameLate.map((x) => x.stripePayoutId)).toEqual([Q1]);
    expect(q.events).toHaveLength(1);
    const err = await outcome(
      q.f.inTenant((trx) =>
        handler.handle(trx, asOutboxEvent(q, q.events[0] as StatementTimezoneEvent)),
      ),
    );
    expect(err).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH', stripePayoutId: Q1 });
    expect(err?.message).toContain(
      'is matched to the statement line dated 2026-11-06 on bank account Bankwest Operating, the failure date, after the failure was recorded: LedgerForce now refuses that, so another statement time zone allowed it.',
    );
    expect(await flagged(q, Q1)).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH' });
    expect((await runRelease(q, 'payout-late-match')).map((x) => x['stripe_payout_id'])).toEqual([
      Q1,
    ]);
  });

  it('SS-PLAT-559 an event an older worker completed without raising anything: the nightly recheck raises the late match, once', async () => {
    // Q1 is late under Perth (test above) and no Sync issue exists for it: as if the change's event
    // had been completed by a worker without the late-match handler (security review F3).
    const published: StatementTimezoneEvent[] = [];
    const recheckOutbox = {
      publish: async (trx: Trx, e: StatementTimezoneEvent) => {
        published.push(e);
        await sql`INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
                  VALUES (${e.companyId}, ${e.topic}, ${e.aggregateType}, ${e.aggregateId},
                          ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
      },
    };
    const night = (iso: string) =>
      q.f.inTenant((trx) =>
        recheckPayoutLateMatches(trx, {
          companyId: q.f.companyId,
          outbox: recheckOutbox,
          now: new Date(iso),
        }),
      );
    expect(await night('2026-11-20T16:05:00Z')).toEqual([q.failureEntry[Q1]]);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      topic: STRIPE_PAYOUT_LATE_MATCH_RECHECK,
      aggregateType: 'journal_entry',
      aggregateId: q.failureEntry[Q1],
      payload: { sourceType: 'payments_stripe_payout_failure' },
    });
    expect(handler.topics).toContain(STRIPE_PAYOUT_LATE_MATCH_RECHECK);
    const err = await outcome(
      q.f.inTenant((trx) =>
        handler.handle(trx, asOutboxEvent(q, published[0] as StatementTimezoneEvent)),
      ),
    );
    expect(err).toMatchObject({ errorCode: 'PAYOUT_LATE_MATCH', stripePayoutId: Q1 });
    // The same night again (a retried job): nothing more.
    expect(await night('2026-11-20T18:00:00Z')).toEqual([]);
    // The issue is recorded (the outbox dead-letters the event): nothing more on later nights,
    // whatever the issue's status. Q2 and Q3 were never late.
    await openIssue(q, q.failureEntry[Q1] ?? '', err?.message ?? '');
    expect(await night('2026-11-21T16:05:00Z')).toEqual([]);
    expect(published).toHaveLength(1);
  });

  it('SS-PLAT-559 a matching run and a zone change in two sessions: both commit, no deadlock (row lock, then zone lock)', async () => {
    // The connector holds Q4's payout lock, so the run stops in the guard with the account row
    // locked. The change starts: it must wait for the row before it takes the zone lock.
    const payoutLock = held(q, (trx) =>
      sql`SELECT pg_advisory_xact_lock(app.stripe_payout_lock_key(${Q4}))`.execute(trx),
    );
    await payoutLock.atGate;
    const run = outcome(
      q.f.inTenant((trx) => runMatching(trx, { bankAccountId: q.bankAccountId, runBy: q.owner })),
    );
    await waiters(q, 1);
    const changing = outcome(change(q, 'Australia/Hobart'));
    await lockWaiters(q, 2);
    payoutLock.release();
    await payoutLock.done;
    expect(await run).toBeNull();
    expect(await changing).toBeNull();
    const m = await q.f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.bank_match WHERE journal_entry_id = $1 AND status = 'matched'`,
      [q.entry[Q4]],
    );
    expect(m.rows[0]?.n).toBe(1);
    expect((await zoneRow(q))?.statement_timezone).toBe('Australia/Hobart');
  });

  it('SS-PLAT-559 a change made from a preview of another zone is refused (a late replay of an old request)', async () => {
    // The person previewed while the zone was Perth; it is Hobart now.
    await expect(
      q.f.inTenant((trx) =>
        setStatementTimezone(trx, q.f.companyId, q.bankAccountId, {
          zone: 'Australia/Sydney',
          expectedZone: 'Australia/Perth',
          userId: q.owner,
          outbox: outboxOf(q),
        }),
      ),
    ).rejects.toMatchObject({ code: 'ZONE_CHANGED' });
    expect((await zoneRow(q))?.statement_timezone).toBe('Australia/Hobart');
  });
});

// A third tenant: security re-review 2 (L1, L3, L4, N2; DL-1816).
const R1 = 'po_1T0500RevR1001'; // recheck: real-clock nights, an ignored issue, then a new match
const R2 = 'po_1T0500RevR2001'; // a match that waits behind the failure's posting (L3)
const R3 = 'po_1T0500RevR3001'; // a backdated matched_at by direct SQL (N2)
const HOUR = 3_600_000;

describe('SS-PLAT-559 the recheck and the match time after security re-review 2 [T-0500]', () => {
  let r: Ctx;

  beforeAll(async () => {
    r = await setup('01900000-0000-7000-8000-000000050004', [
      '07/11/2026,STRIPE R1,,,121.00,"121.00",202611070021',
      '06/11/2026,STRIPE R1B,,,121.00,"242.00",202611060022',
      '06/11/2026,STRIPE R2,,,122.00,"364.00",202611060023',
      '06/11/2026,STRIPE R3,,,123.00,"487.00",202611060024',
    ]);
    await payout(r, R1, 12100, '2026-11-05');
    await payout(r, R2, 12200, '2026-11-05');
    await payout(r, R3, 12300, '2026-11-05');
  }, 240_000);

  afterAll(async () => {
    await (r as Ctx | undefined)?.f.close();
  });

  const recheckOutbox = {
    publish: async (trx: Trx, e: StatementTimezoneEvent) => {
      await sql`INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
                VALUES (${e.companyId}, ${e.topic}, ${e.aggregateType}, ${e.aggregateId},
                        ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
    },
  };
  /** A night `hours` after the real clock: the events the recheck itself writes carry real times. */
  const night = (start: number, hours: number) =>
    r.f.inTenant((trx) =>
      recheckPayoutLateMatches(trx, {
        companyId: r.f.companyId,
        outbox: recheckOutbox,
        now: new Date(start + hours * HOUR),
      }),
    );
  const ignoreIssue = (id: string) =>
    r.f.admin.query(
      `UPDATE app.sync_issue SET status = 'ignored', status_changed_by = $2, note = 'checked'
        WHERE id = $1`,
      [id, r.owner],
    );
  const directZone = (zone: string) =>
    r.f.inTenant(async (trx) => {
      await sql`SELECT set_config('app.actor_user_id', ${r.owner}, true)`.execute(trx);
      await sql`UPDATE app.bank_account SET statement_timezone = ${zone}
                 WHERE id = ${r.bankAccountId}`.execute(trx);
    });

  it('SS-PLAT-559 the recheck: once a night, again without an issue, silent after an issue about this match, raised again for a new match or a later zone confirmation (L1, L4)', async () => {
    // Perth (the stored suggestion): R1 matched to its 07/11 line, then the failure (06/11 22:30
    // in Perth): late, and no issue exists.
    await match(r, await lineBy(r, 'STRIPE R1'), r.entry[R1] ?? '');
    await payout(r, R1, 12100, '2026-11-05', FAIL);
    const t0 = Date.now();
    const R1F = r.failureEntry[R1];
    expect(await night(t0, 0)).toEqual([R1F]);
    expect(await night(t0, 19)).toEqual([]); // the 20-hour window
    expect(await night(t0, 21)).toEqual([R1F]); // still no issue: again
    // An issue about this match, ignored by a person: silent.
    await ignoreIssue(await openIssue(r, R1F ?? '', 'late'));
    expect(await night(t0, 42)).toEqual([]);

    // The person unmatches; under Sydney the payout is matched to the 06/11 line, then the zone is
    // set back to Perth; both changes' events are lost (an older worker). The old issue is about
    // the earlier match: it does not silence the new one.
    await r.f.inTenant((trx) =>
      sql`UPDATE app.bank_match SET status = 'unmatched', unmatched_by = ${r.owner},
                   unmatched_at = clock_timestamp()
             WHERE journal_entry_id = ${r.entry[R1]} AND status = 'matched'`.execute(trx),
    );
    await change(r, 'Australia/Sydney');
    await match(r, await lineBy(r, 'STRIPE R1B'), r.entry[R1] ?? '');
    await change(r, 'Australia/Perth');
    expect(await night(t0, 64)).toEqual([R1F]);

    // An issue about the new match, ignored: silent. A later confirmation of the zone (here by
    // direct SQL, away and back) is a new decision: the late match is raised once more.
    await ignoreIssue(await openIssue(r, R1F ?? '', 'late again'));
    expect(await night(t0, 86)).toEqual([]);
    await directZone('Australia/Sydney');
    await directZone('Australia/Perth');
    expect(await night(t0, 108)).toEqual([R1F]);
    expect(await night(t0, 130)).toEqual([R1F]); // no issue for it yet: once a night
  });

  it('SS-PLAT-559 a match that waits behind the failure’s posting is timed after it: a later zone change lists it (L3)', async () => {
    await change(r, 'Australia/Sydney');
    const line = await lineBy(r, 'STRIPE R2');
    const lock = held(r, (trx) =>
      sql`SELECT pg_advisory_xact_lock(app.stripe_payout_lock_key(${R2}))`.execute(trx),
    );
    await lock.atGate;
    // The failure queues first for the payout lock, then the match (in the guard).
    const failing = payout(r, R2, 12200, '2026-11-05', FAIL);
    await waiters(r, 1);
    const matching = outcome(match(r, line, r.entry[R2] ?? ''));
    await waiters(r, 2);
    lock.release();
    await lock.done;
    await failing;
    expect(await matching).toBeNull(); // Sydney: the failure is 07/11, the line 06/11
    const t = await r.f.admin.query<{ after: boolean }>(
      `SELECT m.matched_at > x.received_at AS after
         FROM app.bank_match m, app.stripe_payout_failure x
        WHERE m.journal_entry_id = $1 AND m.status = 'matched' AND x.entry_id = $2`,
      [r.entry[R2], r.failureEntry[R2]],
    );
    expect(t.rows).toEqual([{ after: true }]);
    const changed = await change(r, 'Australia/Perth');
    expect(changed?.becameLate.map((x) => x.stripePayoutId)).toContain(R2);
  });

  it('SS-PLAT-559 a payout match cannot be backdated by direct SQL: the guard sets the time (N2)', async () => {
    await change(r, 'Australia/Sydney');
    const line = await lineBy(r, 'STRIPE R3');
    await r.f.inTenant(async (trx) => {
      await sql`
        INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                    source_kind, source_id, method, matched_by, matched_at)
        VALUES (${r.f.companyId}, ${r.bankAccountId}, ${line}, ${r.entry[R3]}, 'journal_entry',
                ${r.entry[R3]}, 'manual', ${r.owner}, '2020-01-01T00:00:00Z')`.execute(trx);
      await markMatched(trx, line);
    });
    const m = await r.f.admin.query<{ recent: boolean }>(
      `SELECT matched_at > now() - interval '5 minutes' AS recent FROM app.bank_match
        WHERE journal_entry_id = $1 AND status = 'matched'`,
      [r.entry[R3]],
    );
    expect(m.rows).toEqual([{ recent: true }]);
  });
});
