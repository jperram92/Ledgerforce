/**
 * T-0496 (RQ-0263, DL-1752..DL-1754): a failed Stripe payout is compared with a statement line on
 * the bank's date — the failure instant in the bank account's statement time zone, never before the
 * payout's arrival day — in the bank-match guard, the late-match handler, the release query and the
 * matcher, through one SQL function `app.payout_failure_bank_date`. Real PostgreSQL as lf_app;
 * payouts and failures go through the connector's own path (`processPayoutObject`).
 *
 * SS-PLAT-542 — the shared function: 20:00 UTC is the next day in Sydney; just before and after
 *   local midnight; Sydney's daylight saving start and end; a zone behind UTC; never before
 *   arrival; a failure without its instant (recorded before this change) keeps its stored date.
 *   The bank account's zone defaults to Australia/Sydney, must be a known zone, and lf_app cannot
 *   change it; a failure's instant must agree with its stored date.
 * SS-PLAT-543 — guard and handler use the bank date, both commit orders. Sydney (AEDT): a failure at
 *   20:00 UTC on 06/11 is 07/11: a match to the 07/11 line made before it is not flagged; after it,
 *   the 06/11 line can be matched and the 07/11 line cannot (the failure date counts as after,
 *   DL-1591). 12:59 / 13:00 UTC on 08/11 (23:59 / 00:00 local) with a 09/11 line: flagged / not.
 *   New York (EST): a failure at 02:00 UTC on 07/11 is 06/11: the 06/11 line is refused and an
 *   earlier match to the 07/11 line is flagged.
 * SS-PLAT-544 — the matcher: a payout failing on the bank date 07/11 is matched automatically to its
 *   06/11 line, and not to a 07/11 line; a suggestion of a payout for its 06/11 line made before the
 *   payout failed (07/11 at the bank) is not dismissed by the next run and can be accepted.
 * SS-PLAT-545 — the message gives the bank date and zone without "may differ by a day" (and keeps
 *   "check the bank statement first"); a failure recorded before this change (no instant) keeps the
 *   UTC comparison and the old message; the release query lists exactly what the handler flags.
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
import { post, type PostedEvent } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import { acceptSuggestion, runMatching } from './matching.ts';
import { reconciliationReport } from './reconciliation.ts';
import { validateCsvMapping } from './parse.ts';
import { importStatement } from './statements.ts';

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

/** One company with one bank account ("Operating") whose statement dates in `zone`. */
interface Ctx {
  f: LedgerFixture;
  bankAccountId: string;
  accountant: string;
  cents: Record<string, number>;
  failedAt: Record<string, number>;
  entry: Record<string, string>;
  failureEntry: Record<string, string>;
  posted: PostedEvent[];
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

/** Posts the payout as paid (no failure) or as failed at `failedAt` (UTC ISO instant). */
async function payout(c: Ctx, id: string, cents: number, arrival: string, failedAt?: string) {
  c.cents[id] = cents;
  if (failedAt) c.failedAt[id] = at(failedAt);
  const out = await processPayoutObject(
    c.f.db,
    payoutObject(c, id, arrival, failedAt !== undefined),
    {
      mode: 'test',
      payouts: { tenantId: c.f.tenantId, companyId: c.f.companyId, client: client(c) },
      posting: {
        outbox: {
          enqueue: async (_trx, e) => {
            c.posted.push(e);
          },
        },
      },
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

async function setup(seed: string, zone: string | null, lines: string[], into?: LedgerFixture) {
  const f = await createLedgerFixture(seed, into ? { tdb: into.tdb } : {});
  await seedBillingCompany(f);
  const accountant = await f.addUser('accountant');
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
  // A bank outside Sydney time (here New York, which the app's list does not offer): set directly
  // as lf_app, naming the user who set it, as migration 0121 requires of every update (T-0500).
  if (zone) await setZone(f, bankAccountId, zone, accountant);
  const csv = Buffer.from(
    ['Date,Description,Reference,Debit,Credit,Balance,Transaction ID', ...lines, ''].join('\n'),
  );
  await f.inTenant((trx) =>
    importStatement(trx, { bankAccountId, content: csv, fileName: `${seed}.csv` }),
  );
  const c: Ctx = {
    f,
    bankAccountId,
    accountant,
    cents: {},
    failedAt: {},
    entry: {},
    failureEntry: {},
    posted: [],
  };
  return c;
}

/** A direct update of the zone as lf_app, naming the user (app.actor_user_id; migration 0121). */
const setZone = (f: LedgerFixture, bankAccountId: string, zone: string, user: string) =>
  f.inTenant(async (trx) => {
    await sql`SELECT set_config('app.actor_user_id', ${user}, true)`.execute(trx);
    await sql`UPDATE app.bank_account SET statement_timezone = ${zone} WHERE id = ${bankAccountId}`.execute(
      trx,
    );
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

const insertMatch = (c: Ctx, trx: Transaction<Database>, lineId: string, entryId: string) =>
  sql`
    INSERT INTO app.bank_match (company_id, bank_account_id, statement_line_id, journal_entry_id,
                                source_kind, source_id, method, matched_by)
    VALUES (${c.f.companyId}, ${c.bankAccountId}, ${lineId}, ${entryId}, 'journal_entry',
            ${entryId}, 'manual', ${c.accountant})`.execute(trx);

const match = (c: Ctx, lineId: string, entryId: string) =>
  c.f.inTenant(async (trx) => {
    await insertMatch(c, trx, lineId, entryId);
    await sql`UPDATE app.bank_statement_line SET status = 'matched' WHERE id = ${lineId}`.execute(
      trx,
    );
  });

const activeMatch = async (c: Ctx, lineId: string) =>
  (
    await c.f.admin.query<{ journal_entry_id: string }>(
      `SELECT journal_entry_id::text FROM app.bank_match
        WHERE tenant_id = $1 AND statement_line_id = $2 AND status = 'matched'`,
      [c.f.tenantId, lineId],
    )
  ).rows[0]?.journal_entry_id ?? null;

function eventOf(c: Ctx, entryId: string, sourceType = 'payments_stripe_payout_failure') {
  return {
    id: randomUUID(),
    tenantId: c.f.tenantId,
    companyId: c.f.companyId,
    topic: 'ledger.entry.posted',
    aggregateType: 'journal_entry',
    aggregateId: entryId,
    payload: { entryId, companyId: c.f.companyId, sourceType },
    createdAt: new Date(),
  };
}

/** Runs the late-match handler on the failure's event: the error it throws, or null. */
const flagged = (c: Ctx, id: string) =>
  c.f
    .inTenant((trx) => handler.handle(trx, eventOf(c, c.failureEntry[id] ?? '')))
    .then(
      () => null,
      (e: unknown) => e as Error & Record<string, unknown>,
    );

const entryNo = async (c: Ctx, entryId: string) =>
  (
    await c.f.admin.query<{ entry_no: string }>(
      `SELECT entry_no FROM app.journal_entry WHERE tenant_id = $1 AND id = $2`,
      [c.f.tenantId, entryId],
    )
  ).rows[0]?.entry_no ?? '';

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

/**
 * Records a failure of a paid payout directly, the way the connector records it: the GP-061 entry
 * (Dr clearing 1210, Cr bank 1010) dated `failedOn`, and the failure row with `failedAt` — NULL as
 * the connector recorded failures before this change.
 */
async function recordFailure(
  trx: Transaction<Database>,
  c: Ctx,
  id: string,
  amount: string,
  failedOn: string,
  failedAt: string | null,
): Promise<string> {
  const { entryId } = await post(trx, {
    companyId: c.f.companyId,
    idempotencyKey: `stripe-payout-failure:${id}`,
    entryDate: failedOn,
    sourceType: 'payments_stripe_payout_failure',
    memo: `Stripe payout ${id} failed (account_closed)`,
    lines: [
      { account: { id: c.f.acct['1210'] ?? '' }, debit: amount },
      { account: { id: c.f.acct['1010'] ?? '' }, credit: amount },
    ],
  });
  await trx
    .insertInto('app.stripe_payout_failure')
    .values({
      company_id: c.f.companyId,
      stripe_payout_id: id,
      failure_balance_transaction: `txn_${id.slice(3)}F`,
      failure_code: 'account_closed',
      failed_on: failedOn,
      ...(failedAt === null ? {} : { failed_at: failedAt }),
      amount: `${amount}00`,
      entry_id: entryId,
    })
    .execute();
  return entryId;
}

let syd: Ctx;
let nyc: Ctx;

// Sydney statement (AEDT, UTC+11 in November).
const A = 'po_1T0496SydA0001';
const B = 'po_1T0496SydB0001';
const C = 'po_1T0496SydC0001';
const G = 'po_1T0496SydG0001';
const H = 'po_1T0496SydH0001';
const K = 'po_1T0496SydK0001';
const L = 'po_1T0496SydL0001';
const P = 'po_1T0496SydP0001';
const Z = 'po_1T0496SydZ0001';
const W = 'po_1T0496SydW0001';
const T = 'po_1T0496SydT0001';
// New York statement (EST, UTC−5 in November).
const Q = 'po_1T0496NycQ0001';
const R = 'po_1T0496NycR0001';

beforeAll(async () => {
  syd = await setup('01900000-0000-7000-8000-000000049601', null, [
    '07/11/2026,STRIPE A,,,101.00,"101.00",202611070001',
    '06/11/2026,STRIPE B,,,102.00,"203.00",202611060002',
    '07/11/2026,STRIPE C,,,103.00,"306.00",202611070003',
    '09/11/2026,STRIPE G,,,107.00,"413.00",202611090004',
    '09/11/2026,STRIPE H,,,108.00,"521.00",202611090005',
    `06/11/2026,STRIPE K,${K},,111.00,"632.00",202611060006`,
    `07/11/2026,STRIPE L,${L},,112.00,"744.00",202611070007`,
    '07/11/2026,STRIPE P,,,116.00,"860.00",202611070008',
    '06/11/2026,STRIPE T,,,118.00,"978.00",202611060009',
    // K's return, 14 days after K's failure at the bank (07/11) and 15 after its UTC date (06/11).
    `21/11/2026,STRIPE K RETURN,${K},111.00,,"867.00",202611210010`,
  ]);
  nyc = await setup(
    '01900000-0000-7000-8000-000000049602',
    'America/New_York',
    [
      '06/11/2026,STRIPE Q,,,121.00,"121.00",202611060011',
      '07/11/2026,STRIPE R,,,122.00,"243.00",202611070012',
    ],
    syd.f,
  );
  for (const [id, cents] of [
    [A, 10100],
    [B, 10200],
    [C, 10300],
    [G, 10700],
    [H, 10800],
    [K, 11100],
    [L, 11200],
    [P, 11600],
    [T, 11800],
  ] as const) {
    await payout(syd, id, cents, '2026-11-05');
  }
  await payout(nyc, Q, 12100, '2026-11-05');
  await payout(nyc, R, 12200, '2026-11-05');
}, 240_000);

afterAll(async () => {
  await (nyc as Ctx | undefined)?.f.close();
  await (syd as Ctx | undefined)?.f.close();
});

const bankDate = (c: Ctx, failedOn: string, failedAt: string | null, arrival: string) =>
  c.f.inTenant(
    async (trx) =>
      (
        await sql<{ d: string }>`
          SELECT to_char(app.payout_failure_bank_date(${failedOn}::date, ${failedAt}::timestamptz,
                         ${arrival}::date, ${c.bankAccountId}::uuid), 'YYYY-MM-DD') AS d`.execute(
          trx,
        )
      ).rows[0]?.d,
  );

describe('SS-PLAT-542 one function gives the failure’s date at the bank [T-0496]', () => {
  it('SS-PLAT-542 Sydney: 20:00 UTC is the next day; 12:59 and 13:00 UTC are either side of local midnight', async () => {
    expect(await bankDate(syd, '2026-11-06', '2026-11-06T20:00:00Z', '2026-11-05')).toBe(
      '2026-11-07',
    );
    expect(await bankDate(syd, '2026-11-08', '2026-11-08T12:59:00Z', '2026-11-05')).toBe(
      '2026-11-08',
    );
    expect(await bankDate(syd, '2026-11-08', '2026-11-08T13:00:00Z', '2026-11-05')).toBe(
      '2026-11-09',
    );
  });

  it('SS-PLAT-542 Sydney daylight saving: midnight is 14:00 UTC under AEST and 13:00 UTC under AEDT', async () => {
    // Starts Sunday 04/10/2026 02:00 local; ends Sunday 05/04/2026 03:00 local.
    expect(await bankDate(syd, '2026-10-03', '2026-10-03T13:30:00Z', '2026-09-01')).toBe(
      '2026-10-03',
    );
    expect(await bankDate(syd, '2026-10-04', '2026-10-04T13:30:00Z', '2026-09-01')).toBe(
      '2026-10-05',
    );
    expect(await bankDate(syd, '2026-04-04', '2026-04-04T13:30:00Z', '2026-03-01')).toBe(
      '2026-04-05',
    );
    expect(await bankDate(syd, '2026-04-05', '2026-04-05T13:30:00Z', '2026-03-01')).toBe(
      '2026-04-05',
    );
  });

  it('SS-PLAT-542 a zone behind UTC: 02:00 UTC on 07/11 is 06/11 in New York, but never before arrival', async () => {
    expect(await bankDate(nyc, '2026-11-07', '2026-11-07T02:00:00Z', '2026-11-05')).toBe(
      '2026-11-06',
    );
    expect(await bankDate(nyc, '2026-11-07', '2026-11-07T02:00:00Z', '2026-11-07')).toBe(
      '2026-11-07',
    );
    expect(await bankDate(syd, '2026-11-05', '2026-10-30T20:00:00Z', '2026-11-05')).toBe(
      '2026-11-05',
    );
  });

  it('SS-PLAT-542 a failure recorded without its instant keeps its stored date', async () => {
    expect(await bankDate(syd, '2026-11-06', null, '2026-11-05')).toBe('2026-11-06');
    expect(await bankDate(nyc, '2026-11-06', null, '2026-11-05')).toBe('2026-11-06');
  });

  it('SS-PLAT-542 another tenant’s bank account is not read: its zone is not used (the stored date is)', async () => {
    const d = await syd.f.inTenant(
      async (trx) =>
        (
          await sql<{ d: string }>`
            SELECT to_char(app.payout_failure_bank_date('2026-11-07'::date,
                           '2026-11-07T02:00:00Z'::timestamptz, '2026-11-05'::date,
                           ${nyc.bankAccountId}::uuid), 'YYYY-MM-DD') AS d`.execute(trx)
        ).rows[0]?.d,
    );
    expect(d).toBe('2026-11-07');
  });

  it('SS-PLAT-542 the zone must be a region name such as Australia/Perth: UTC, localtime, posixrules, Factory, Etc/… and posix/… are refused [bank review I2]', async () => {
    for (const bad of [
      'UTC',
      'localtime',
      'posixrules',
      'Factory',
      'Etc/GMT-10',
      'posix/Australia/Sydney',
    ]) {
      await expect(
        setZone(syd.f, syd.bankAccountId, bad, syd.accountant),
        bad,
      ).rejects.toMatchObject({ code: '23514', constraint: 'bank_account_statement_timezone' });
    }
    for (const good of ['Australia/Perth', 'Australia/Sydney']) {
      await setZone(syd.f, syd.bankAccountId, good, syd.accountant);
    }
  });

  // T-0500 (ADR-0148 amends ADR-0145): lf_app may now change the zone, but only naming the user
  // who chose it; the setting's own rules are tested in statement-timezone.db.test.ts (SS-PLAT-558).
  it('SS-PLAT-542 the bank account’s zone: Sydney by default, a known zone only, and lf_app cannot change it without naming who chose it', async () => {
    const zone = await syd.f.admin.query<{ statement_timezone: string }>(
      `SELECT statement_timezone FROM app.bank_account WHERE id = $1`,
      [syd.bankAccountId],
    );
    expect(zone.rows[0]?.statement_timezone).toBe('Australia/Sydney');
    await expect(
      syd.f.admin.query(
        `UPDATE app.bank_account SET statement_timezone = 'Mars/Olympus' WHERE id = $1`,
        [syd.bankAccountId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      syd.f.inTenant((trx) =>
        sql`UPDATE app.bank_account SET statement_timezone = 'UTC' WHERE id = ${syd.bankAccountId}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      syd.f.inTenant((trx) =>
        sql`UPDATE app.bank_account SET statement_timezone = 'Australia/Perth' WHERE id = ${syd.bankAccountId}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_account_timezone_set_by' });
    expect(
      (
        await syd.f.admin.query<{ statement_timezone: string }>(
          `SELECT statement_timezone FROM app.bank_account WHERE id = $1`,
          [syd.bankAccountId],
        )
      ).rows[0]?.statement_timezone,
    ).toBe('Australia/Sydney');
  });

  it('SS-PLAT-542 a stored failure date that disagrees with the failure’s instant is refused', async () => {
    // Z: paid, never failed here; everything is rolled back with the refused insert.
    await payout(syd, Z, 11900, '2026-11-05');
    await expect(
      syd.f.inTenant((trx) =>
        recordFailure(trx, syd, Z, '119.00', '2026-11-06', '2026-11-07T01:00:00Z'),
      ),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/failed_at/) });
  });
});

describe('SS-PLAT-543 the guard and the late-match handler compare on the bank date, both commit orders [T-0496]', () => {
  it('SS-PLAT-543 Sydney, match then failure: A matched to the 07/11 line, failure at 20:00 UTC on 06/11 (07/11 local) → not flagged', async () => {
    const line = await lineBy(syd, 'STRIPE A');
    await match(syd, line, syd.entry[A] ?? '');
    await payout(syd, A, 10100, '2026-11-05', '2026-11-06T20:00:00Z');
    expect(await flagged(syd, A)).toBeNull();
    expect(await activeMatch(syd, line)).toBe(syd.entry[A]);
    const stored = await syd.f.admin.query<{ failed_on: string; failed_at: Date }>(
      `SELECT to_char(failed_on, 'YYYY-MM-DD') AS failed_on, failed_at
         FROM app.stripe_payout_failure WHERE tenant_id = $1 AND stripe_payout_id = $2`,
      [syd.f.tenantId, A],
    );
    // The GP-061 entry keeps the UTC date; the instant is stored next to it.
    expect(stored.rows[0]?.failed_on).toBe('2026-11-06');
    expect(stored.rows[0]?.failed_at.toISOString()).toBe('2026-11-06T20:00:00.000Z');
  });

  it('SS-PLAT-543 Sydney, failure then match: the 06/11 line (before the local failure date) can be matched; the 07/11 line cannot', async () => {
    await payout(syd, B, 10200, '2026-11-05', '2026-11-06T20:00:00Z');
    await payout(syd, C, 10300, '2026-11-05', '2026-11-06T20:00:00Z');
    const b = await lineBy(syd, 'STRIPE B');
    await match(syd, b, syd.entry[B] ?? '');
    expect(await activeMatch(syd, b)).toBe(syd.entry[B]);
    expect(await flagged(syd, B)).toBeNull();
    const c = await lineBy(syd, 'STRIPE C');
    await expect(match(syd, c, syd.entry[C] ?? '')).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_payout_failed',
    });
    expect(await activeMatch(syd, c)).toBeNull();
  });

  it('SS-PLAT-543 Sydney, either side of local midnight: 12:59 UTC on 08/11 (23:59 local) with the 09/11 line is flagged; 13:00 UTC (00:00 on 09/11) is not', async () => {
    const g = await lineBy(syd, 'STRIPE G');
    const h = await lineBy(syd, 'STRIPE H');
    await match(syd, g, syd.entry[G] ?? '');
    await match(syd, h, syd.entry[H] ?? '');
    await payout(syd, G, 10700, '2026-11-05', '2026-11-08T12:59:00Z');
    await payout(syd, H, 10800, '2026-11-05', '2026-11-08T13:00:00Z');
    expect(await flagged(syd, G)).toMatchObject({
      errorCode: 'PAYOUT_LATE_MATCH',
      stripePayoutId: G,
    });
    expect(await flagged(syd, H)).toBeNull();
  });

  it('SS-PLAT-543 New York, failure then match: 02:00 UTC on 07/11 is 06/11 at the bank, so the 06/11 line is refused', async () => {
    await payout(nyc, Q, 12100, '2026-11-05', '2026-11-07T02:00:00Z');
    const q = await lineBy(nyc, 'STRIPE Q');
    await expect(match(nyc, q, nyc.entry[Q] ?? '')).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_payout_failed',
    });
  });

  it('SS-PLAT-543 New York, match then failure: R matched to the 07/11 line, failure at 02:00 UTC on 07/11 (06/11 local) → flagged', async () => {
    const r = await lineBy(nyc, 'STRIPE R');
    await match(nyc, r, nyc.entry[R] ?? '');
    await payout(nyc, R, 12200, '2026-11-05', '2026-11-07T02:00:00Z');
    expect(await flagged(nyc, R)).toMatchObject({
      errorCode: 'PAYOUT_LATE_MATCH',
      stripePayoutId: R,
    });
  });
});

describe('SS-PLAT-544 the matcher uses the bank date [T-0496]', () => {
  it('SS-PLAT-544 K and L fail at 20:00 UTC on 06/11 (07/11 at the bank): K’s 06/11 line is matched automatically, L’s 07/11 line is not', async () => {
    await payout(syd, K, 11100, '2026-11-05', '2026-11-06T20:00:00Z');
    await payout(syd, L, 11200, '2026-11-05', '2026-11-06T20:00:00Z');
    await syd.f.inTenant((trx) =>
      runMatching(trx, { bankAccountId: syd.bankAccountId, runBy: syd.accountant }),
    );
    expect(await activeMatch(syd, await lineBy(syd, 'STRIPE K'))).toBe(syd.entry[K]);
    expect(await activeMatch(syd, await lineBy(syd, 'STRIPE L'))).toBeNull();
  });
});

describe('SS-PLAT-544 the return line is matched on the bank date [T-0496 bank review F5]', () => {
  it('SS-PLAT-544 K’s return dated 21/11, 14 days after K failed at the bank (07/11) and 15 after its UTC date: matched to K’s failure entry', async () => {
    // K failed in the test above; this run sees the return line within 14 days of the bank date.
    await syd.f.inTenant((trx) =>
      runMatching(trx, { bankAccountId: syd.bankAccountId, runBy: syd.accountant }),
    );
    expect(await activeMatch(syd, await lineBy(syd, 'STRIPE K RETURN'))).toBe(syd.failureEntry[K]);
  });
});

describe('SS-PLAT-544 suggestions use the bank date [T-0496]', () => {
  it('SS-PLAT-544 T’s suggestion for its 06/11 line (made while T was paid) stays open after T fails at 20:00 UTC on 06/11 (07/11 at the bank), and accepting it matches the line', async () => {
    const line = await lineBy(syd, 'STRIPE T');
    const open = async () =>
      (
        await syd.f.admin.query<{ id: string }>(
          `SELECT id::text FROM app.bank_match_entry_suggestion
            WHERE tenant_id = $1 AND statement_line_id = $2 AND status = 'open'`,
          [syd.f.tenantId, line],
        )
      ).rows.map((r) => r.id);
    const [suggestion] = await open();
    expect(suggestion).toBeDefined();
    await payout(syd, T, 11800, '2026-11-05', '2026-11-06T20:00:00Z');
    await syd.f.inTenant((trx) =>
      runMatching(trx, { bankAccountId: syd.bankAccountId, runBy: syd.accountant }),
    );
    expect(await open()).toEqual([suggestion]);
    await syd.f.inTenant((trx) =>
      acceptSuggestion(trx, {
        statementLineId: line,
        suggestionId: suggestion ?? '',
        by: syd.accountant,
      }),
    );
    expect(await activeMatch(syd, line)).toBe(syd.entry[T]);
    expect(await flagged(syd, T)).toBeNull();
  });
});

describe('SS-PLAT-545 the message and the release query [T-0496]', () => {
  it('SS-PLAT-545 a flagged failure names its bank date and zone, without "may differ by a day", and keeps "check the statement first"', async () => {
    const e = await flagged(syd, G);
    const no = await entryNo(syd, syd.entry[G] ?? '');
    expect(e?.message).toBe(
      `Stripe payout ${G} failed on 2026-11-08 (the bank's date, Australia/Sydney), but its payout entry ${no} is matched to the statement line dated 2026-11-09 on bank account Operating. A deposit after the failure is unlikely to come from this payout. Check the bank statement before you unmatch: unmatching cannot be undone, because the line can then never be matched to this payout again. If the deposit is not this payout, unmatch the line on the bank reconciliation screen and match it to the right entry, then retry this issue to close it. In a locked period, have the period reopened first. A line under a completed bank reconciliation cannot be unmatched, because LedgerForce cannot reopen a completed reconciliation yet: record the correction in an open period or ask your accountant, then ignore this issue with a note.`,
    );
  });

  it('SS-PLAT-545 a failure recorded before this change (no instant) keeps the UTC comparison and the old message', async () => {
    const line = await lineBy(syd, 'STRIPE P');
    await match(syd, line, syd.entry[P] ?? '');
    syd.failureEntry[P] = await syd.f.inTenant((trx) =>
      recordFailure(trx, syd, P, '116.00', '2026-11-06', null),
    );
    const e = await flagged(syd, P);
    const no = await entryNo(syd, syd.entry[P] ?? '');
    expect(e?.message).toBe(
      `Stripe payout ${P} failed on 2026-11-06 (UTC), but its payout entry ${no} is matched to the statement line dated 2026-11-07 on bank account Operating. A deposit after the failure is unlikely to come from this payout, but the bank dates its lines in its own time zone, so the dates may differ by a day. Check the bank statement before you unmatch: unmatching cannot be undone, because the line can then never be matched to this payout again. If the deposit is not this payout, unmatch the line on the bank reconciliation screen and match it to the right entry, then retry this issue to close it. In a locked period, have the period reopened first. A line under a completed bank reconciliation cannot be unmatched, because LedgerForce cannot reopen a completed reconciliation yet: record the correction in an open period or ask your accountant, then ignore this issue with a note.`,
    );
  });

  it('SS-PLAT-545 the release query lists exactly what the handler flags, with the bank date: G and P (Sydney), R (New York); not A, B, H, K or T', async () => {
    const q = releaseQuery();
    const run = (c: Ctx) =>
      c.f.inTenant(
        async (trx) => (await sql<Record<string, unknown>>`${sql.raw(q)}`.execute(trx)).rows,
      );
    expect(await run(syd)).toEqual([
      {
        company_id: syd.f.companyId,
        stripe_payout_id: P,
        failed_on: '2026-11-06',
        payout_entry_no: await entryNo(syd, syd.entry[P] ?? ''),
        bank_account: 'Operating',
        line_posted_on: '2026-11-07',
      },
      {
        company_id: syd.f.companyId,
        stripe_payout_id: G,
        failed_on: '2026-11-08',
        payout_entry_no: await entryNo(syd, syd.entry[G] ?? ''),
        bank_account: 'Operating',
        line_posted_on: '2026-11-09',
      },
    ]);
    expect(await run(nyc)).toEqual([
      {
        company_id: nyc.f.companyId,
        stripe_payout_id: R,
        failed_on: '2026-11-06',
        payout_entry_no: await entryNo(nyc, nyc.entry[R] ?? ''),
        bank_account: 'Operating',
        line_posted_on: '2026-11-07',
      },
    ]);
    for (const p of [A, B, H, K, T]) expect(await flagged(syd, p), p).toBeNull();
  });
});

describe('SS-PLAT-545 the bank reconciliation shows the bank’s date of a failed payout [T-0496 bank review F4]', () => {
  it('SS-PLAT-545 W failed at 20:00 UTC on 06/11 (07/11 at the bank): the failed-payout pair says it failed on 2026-11-07', async () => {
    // Arrival on the statement's first day, so its payout entry is an outstanding item here.
    await payout(syd, W, 12900, '2026-11-06', '2026-11-06T20:00:00Z');
    const st = await syd.f.admin.query<{ id: string }>(
      `SELECT id FROM app.bank_statement WHERE bank_account_id = $1`,
      [syd.bankAccountId],
    );
    const report = await syd.f.inTenant((trx) =>
      reconciliationReport(trx, { statementId: st.rows[0]?.id ?? '', closingBalance: '0.00' }),
    );
    const pair = report.failedPayoutPairs.find((p) => p.stripePayoutId === W);
    expect(pair?.failedOn).toBe('2026-11-07');
  });
});
