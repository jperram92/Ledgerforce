/**
 * A Stripe payout that fails after it was paid → GP-061 (T-0402, RQ-0248, ADR-0142;
 * SS-PLAT-407, SS-PLAT-408, SS-PLAT-409).
 *
 * Real PostgreSQL as lf_app. Payout event bodies are signed here with a per-run secret; the
 * payouts' balance transactions and their `payout_failure` transactions come from the local
 * Stripe stub replaying the documented failure/sweep fixture (GET only, never the network). The
 * payout owner is the deployment configuration (DL-1486).
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import { post } from '@ledgerforce/ledger';
import { approvedTables, parsePostings } from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import {
  loadCassette,
  PAYOUT_FAILURE_SWEEP_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';
import { handleStripeWebhook, setStripeSettings, type StripeWebhookConfig } from './webhook.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const gp061 = approvedTables(parsePostings(readFileSync(FILE, 'utf8'))).find(
  (t) => t.entryId === 'GP-061',
);

const GP061 = 'po_1T0402Gp061Payout1';
const NOT_POSTED = 'po_1T0402FailNotPost1';
const REPAY = 'po_1T0402RepayAfter01';
const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;
const NOW = Date.UTC(2026, 11, 10, 9, 0, 0) / 1000;
const secret = `whsec_${randomBytes(24).toString('hex')}`;

let f: LedgerFixture;
let stub: RecordedStripe;
let cfg: StripeWebhookConfig;
const CODE_OF: Record<string, string> = {
  'setting:stripe.clearing_account': '1210',
  'bank:OPERATING': '1010',
};
const money = (s: string) => `${s}${s.includes('.') ? '00' : '.0000'}`;

function payoutObject(o: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: GP061,
    object: 'payout',
    amount: 135132,
    arrival_date: day('2026-11-17'),
    automatic: true,
    balance_transaction: 'txn_1T0402Gp061Payout',
    created: day('2026-11-16'),
    currency: 'aud',
    description: 'STRIPE PAYOUT',
    failure_balance_transaction: null,
    failure_code: null,
    failure_message: null,
    livemode: false,
    metadata: {},
    method: 'standard',
    reconciliation_status: 'completed',
    source_type: 'card',
    statement_descriptor: 'HARBOUR STRIPE',
    status: 'paid',
    trace_id: { status: 'supported', value: 'TRCGp061Pay' },
    type: 'bank_account',
    ...o,
  };
}
const failed = (o: Partial<Record<string, unknown>> = {}) =>
  payoutObject({
    status: 'failed',
    failure_balance_transaction: 'txn_1T0402Gp061Failure',
    failure_code: 'account_closed',
    failure_message: 'The bank account has been closed.',
    ...o,
  });

const event = (id: string, type: string, object: Record<string, unknown>) =>
  JSON.stringify({
    id,
    object: 'event',
    api_version: '2026-10-28.endive',
    created: NOW - 60,
    livemode: false,
    type,
    data: { object },
  });
const sign = (body: string) =>
  `t=${String(NOW)},v1=${createHmac('sha256', secret)
    .update(`${String(NOW)}.${body}`)
    .digest('hex')}`;
const deliver = (body: string) => handleStripeWebhook(f.db, Buffer.from(body), sign(body), cfg);

interface LineRow {
  code: string;
  debit: string;
  credit: string;
  party_id: string | null;
  source_type: string;
  entry_date: string;
  status: string;
}
const linesOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<LineRow>`
          SELECT a.code, l.debit::text, l.credit::text, l.party_id::text, e.source_type,
                 to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, e.status
            FROM app.journal_line l JOIN app.account a ON a.id = l.account_id
            JOIN app.journal_entry e ON e.id = l.entry_id
           WHERE l.entry_id = ${entryId} ORDER BY l.line_no`.execute(trx)
      ).rows,
  );
/** Σ debit − Σ credit of an account code over some entries. */
const net = (code: string, entries: string[]) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ n: string }>`
          SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(19,2)::text AS n
            FROM app.journal_line l JOIN app.account a ON a.id = l.account_id
           WHERE a.code = ${code} AND l.entry_id = ANY(${entries}::uuid[])`.execute(trx)
      ).rows[0]?.n,
  );
const failureRows = () =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{
          stripe_payout_id: string;
          failure_balance_transaction: string;
          failure_code: string | null;
          failed_on: string;
          amount: string;
          entry_id: string;
        }>`SELECT stripe_payout_id, failure_balance_transaction, failure_code,
                  to_char(failed_on, 'YYYY-MM-DD') AS failed_on, amount::text, entry_id::text
             FROM app.stripe_payout_failure ORDER BY received_at`.execute(trx)
      ).rows,
  );
const auditCount = async (action: string, entityId: string) =>
  (
    (
      await f.admin.query(
        `SELECT count(*)::int AS n FROM audit.audit_log WHERE action = $1 AND entity_id = $2`,
        [action, entityId],
      )
    ).rows[0] as { n: number }
  ).n;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000040201');
  await seedBillingCompany(f);
  stub = await startRecordedStripe(loadCassette(PAYOUT_FAILURE_SWEEP_FIXTURE));
  await f.inTenant(async (trx) => {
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
  });
  cfg = {
    secrets: [secret],
    mode: 'test',
    outbox: { publish: async () => undefined },
    now: () => NOW,
    log: () => undefined,
    payouts: {
      tenantId: f.tenantId,
      companyId: f.companyId,
      client: new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url }),
    },
  };
}, 120_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

let gp027Entry = '';
let gp061Entry = '';

describe('SS-PLAT-407: a payout that fails after paid posts GP-061 once [T-0402]', () => {
  it('SS-PLAT-407 a failure balance transaction that is not a clean payout_failure is refused and posts nothing', async () => {
    const paid = await deliver(event('evt_1T0402Gp061Paid1', 'payout.paid', payoutObject()));
    expect(paid).toMatchObject({ kind: 'payout_posted', stripePayoutId: GP061 });
    gp027Entry = paid.kind === 'payout_posted' ? paid.entryId : '';
    const entries = await f.countEntries();
    await expect(
      deliver(
        event(
          'evt_1T0402BadFail001',
          'payout.failed',
          failed({ failure_balance_transaction: 'txn_1T0402BadFailure1' }),
        ),
      ),
    ).rejects.toMatchObject({ name: 'StripePayoutError', code: 'INVALID_PAYOUT' });
    expect(await f.countEntries()).toBe(entries);
    expect(await failureRows()).toEqual([]);
  });

  it('SS-PLAT-407 the signed payout.failed posts exactly GP-061 dated the failure (UTC), records it once and leaves GP-027 posted', async () => {
    const out = await deliver(event('evt_1T0402Gp061Fail1', 'payout.failed', failed()));
    expect(out).toMatchObject({
      kind: 'payout_failure_posted',
      eventId: 'evt_1T0402Gp061Fail1',
      stripePayoutId: GP061,
      entryId: gp027Entry,
      failedOn: '2026-11-20',
      payoutPostedNow: false,
    });
    gp061Entry = out.kind === 'payout_failure_posted' ? out.failureEntryId : '';
    const rows = await linesOf(gp061Entry);
    expect(gp061?.lines.length).toBe(2);
    expect(rows).toHaveLength(gp061?.lines.length ?? -1);
    gp061?.lines.forEach((g, i) => {
      const at = `GP-061 line ${String(i + 1)}`;
      expect(rows[i]?.code, at).toBe(CODE_OF[g.binding]);
      expect(rows[i]?.debit, at).toBe(money(g.debit));
      expect(rows[i]?.credit, at).toBe(money(g.credit));
      expect(rows[i]?.party_id ?? null, at).toBeNull();
    });
    expect(
      rows.every(
        (r) =>
          r.source_type === 'payments_stripe_payout_failure' &&
          r.entry_date === '2026-11-20' &&
          r.status === 'posted',
      ),
    ).toBe(true);
    // GP-027 is not reversed; the fees stay expensed; the bank nets to 0.00 over the pair.
    expect((await linesOf(gp027Entry)).every((r) => r.status === 'posted')).toBe(true);
    expect(await net('1010', [gp027Entry, gp061Entry])).toBe('0.00');
    expect(await net('6120', [gp027Entry, gp061Entry])).toBe('21.53');
    expect(await net('1210', [gp027Entry, gp061Entry])).toBe('-23.68');
    expect(await failureRows()).toEqual([
      {
        stripe_payout_id: GP061,
        failure_balance_transaction: 'txn_1T0402Gp061Failure',
        failure_code: 'account_closed',
        failed_on: '2026-11-20',
        amount: '1351.3200',
        entry_id: gp061Entry,
      },
    ]);
    expect(await auditCount('stripe.payout_failed', gp061Entry)).toBe(1);
  });

  it('SS-PLAT-407 a redelivery and a later event of the failed payout post nothing and call Stripe no more', async () => {
    const entries = await f.countEntries();
    const calls = stub.received.length;
    for (const [id, type] of [
      ['evt_1T0402Gp061Fail1', 'payout.failed'],
      ['evt_1T0402Gp061Recon', 'payout.reconciliation_completed'],
    ] as const) {
      expect(await deliver(event(id, type, failed()))).toMatchObject({
        kind: 'payout_failure_duplicate',
        eventId: id,
        stripePayoutId: GP061,
        entryId: gp027Entry,
        failureEntryId: gp061Entry,
      });
    }
    // The old payout.paid snapshot of the failed payout is still a GP-027 duplicate.
    expect(
      await deliver(event('evt_1T0402Gp061Paid1', 'payout.paid', payoutObject())),
    ).toMatchObject({ kind: 'payout_duplicate', entryId: gp027Entry });
    expect(await f.countEntries()).toBe(entries);
    expect(await failureRows()).toHaveLength(1);
    expect(stub.received.length).toBe(calls);
  });

  it('failed payouts that must not post are ignored without an API call: manual, reconciliation pending while unposted, no failure transaction, canceled', async () => {
    const calls = stub.received.length;
    const other = { id: 'po_1T0402NeverSeen01', amount: 5000 };
    const cases: [string, Record<string, unknown>, string][] = [
      ['evt_1T0402FailMan01', failed({ ...other, automatic: false }), 'manual_payout'],
      [
        'evt_1T0402FailPend1',
        failed({ ...other, reconciliation_status: 'in_progress' }),
        'payout_reconciliation_pending',
      ],
      [
        'evt_1T0402FailNoTx1',
        failed({ ...other, failure_balance_transaction: null }),
        'malformed_payout',
      ],
      ['evt_1T0402Cancel001', failed({ ...other, status: 'canceled' }), 'payout_not_paid'],
    ];
    for (const [id, obj, reason] of cases) {
      expect(await deliver(event(id, 'payout.failed', obj)), id).toEqual({
        kind: 'ignored',
        eventId: id,
        reason,
      });
    }
    expect(stub.received.length).toBe(calls);
  });
});

describe('SS-PLAT-408: a payout that failed before it was posted still expenses its fees [T-0402]', () => {
  it('SS-PLAT-408 payout.failed for an unposted payout posts GP-027 and then GP-061 in one go; the bank nets to 0.00', async () => {
    const out = await deliver(
      event(
        'evt_1T0402NotPostF01',
        'payout.failed',
        failed({
          id: NOT_POSTED,
          amount: 9410,
          arrival_date: day('2026-11-06'),
          failure_balance_transaction: 'txn_1T0402NotPostFail',
          failure_code: 'no_account',
        }),
      ),
    );
    expect(out).toMatchObject({
      kind: 'payout_failure_posted',
      stripePayoutId: NOT_POSTED,
      failedOn: '2026-11-06',
      payoutPostedNow: true,
    });
    if (out.kind !== 'payout_failure_posted') return;
    const gp027 = await linesOf(out.entryId);
    expect(gp027.map((r) => [r.code, r.debit, r.credit, r.source_type, r.entry_date])).toEqual([
      ['1010', '94.1000', '0.0000', 'payments_stripe_payout', '2026-11-06'],
      ['6120', '5.3600', '0.0000', 'payments_stripe_payout', '2026-11-06'],
      [expect.any(String), '0.5400', '0.0000', 'payments_stripe_payout', '2026-11-06'],
      ['1210', '0.0000', '100.0000', 'payments_stripe_payout', '2026-11-06'],
    ]);
    expect(
      (await linesOf(out.failureEntryId)).map((r) => [r.code, r.debit, r.credit, r.source_type]),
    ).toEqual([
      ['1210', '94.1000', '0.0000', 'payments_stripe_payout_failure'],
      ['1010', '0.0000', '94.1000', 'payments_stripe_payout_failure'],
    ]);
    expect(await net('1010', [out.entryId, out.failureEntryId])).toBe('0.00');
    expect(await auditCount('stripe.payout_posted', out.entryId)).toBe(1);
    expect(await auditCount('stripe.payout_failed', out.failureEntryId)).toBe(1);
  });

  it('SS-PLAT-408 the later payout that re-pays the returned funds brings Stripe clearing back to where GP-027 alone would leave it', async () => {
    const out = await deliver(
      event(
        'evt_1T0402RepayPaid1',
        'payout.paid',
        payoutObject({ id: REPAY, arrival_date: day('2026-11-24'), trace_id: null }),
      ),
    );
    expect(out).toMatchObject({ kind: 'payout_posted', stripePayoutId: REPAY });
    const repay = out.kind === 'payout_posted' ? out.entryId : '';
    expect((await linesOf(repay)).map((r) => [r.code, r.debit, r.credit])).toEqual([
      ['1010', '1351.3200', '0.0000'],
      ['1210', '0.0000', '1351.3200'],
    ]);
    const all = [gp027Entry, gp061Entry, repay];
    // GP-003 debited clearing 1,375.00: the three entries credit exactly that, as one paid payout.
    expect(await net('1210', all)).toBe('-1375.00');
    expect(await net('1010', all)).toBe('1351.32');
    expect(await net('6120', all)).toBe('21.53');
  });
});

describe('SS-PLAT-409: app.stripe_payout_failure is guarded, insert-only and tenant-isolated [T-0402]', () => {
  it('SS-PLAT-409 RLS is ENABLED and FORCED; lf_app may only SELECT and INSERT', async () => {
    const t = await f.admin.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
        WHERE oid = 'app.stripe_payout_failure'::regclass`,
    );
    expect(t.rows[0]).toEqual({ rls: true, force: true });
    const g = await f.admin.query<{ p: string }>(
      `SELECT privilege_type AS p FROM information_schema.role_table_grants
        WHERE grantee = 'lf_app' AND table_schema = 'app' AND table_name = 'stripe_payout_failure'
        ORDER BY 1`,
    );
    expect(g.rows.map((r) => r.p)).toEqual(['INSERT', 'SELECT']);
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.stripe_payout_failure SET failure_code = 'other' WHERE entry_id = ${gp061Entry}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      f.inTenant((trx) =>
        sql`DELETE FROM app.stripe_payout_failure WHERE entry_id = ${gp061Entry}`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('SS-PLAT-409 the guard refuses an entry that is not its own posted failure entry, a wrong date or amount, and an unknown payout', async () => {
    // A further failure-type entry of 1.00 through the posting engine, never linked to a payout.
    const loose = await f.inTenant(async (trx) =>
      post(trx, {
        companyId: f.companyId,
        idempotencyKey: 'test-T-0402-loose-failure',
        entryDate: '2026-11-20',
        sourceType: 'payments_stripe_payout_failure',
        memo: 'guard probe',
        lines: [
          { account: { id: f.acct['1210'] ?? '' }, debit: '1.00' },
          { account: { id: f.acct['1010'] ?? '' }, credit: '1.00' },
        ],
      }),
    );
    const insert = (o: {
      payout?: string;
      entry?: string;
      on?: string;
      amount?: string;
      txn?: string;
    }) =>
      f.inTenant(async (trx) => {
        await sql`
          INSERT INTO app.stripe_payout_failure (company_id, stripe_payout_id, failure_balance_transaction,
                                                 failure_code, failed_on, amount, entry_id)
          VALUES (${f.companyId}, ${o.payout ?? GP061}, ${o.txn ?? 'txn_1T0402GuardProbe01'}, 'account_closed',
                  ${o.on ?? '2026-11-20'}, ${o.amount ?? '1.00'}, ${o.entry ?? loose.entryId})`.execute(
          trx,
        );
      });
    await expect(insert({ entry: gp027Entry, amount: '1351.32' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'stripe_payout_failure_entry',
    });
    await expect(insert({ on: '2026-11-21' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'stripe_payout_failure_entry',
    });
    // The loose entry is 1.00 but the payout is 1,351.32; and 1,351.32 against the 1.00 entry.
    await expect(insert({})).rejects.toMatchObject({
      code: '23514',
      constraint: 'stripe_payout_failure_amount',
    });
    await expect(insert({ amount: '1351.32' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'stripe_payout_failure_amount',
    });
    await expect(insert({ payout: 'po_1T0402NoSuchPayout' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'stripe_payout_failure_payout',
    });
    // One failure per payout: the real record already exists.
    await expect(
      insert({ entry: gp061Entry, amount: '1351.32', txn: 'txn_1T0402Gp061Failure' }),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
