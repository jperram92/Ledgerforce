/**
 * Stripe payout webhook → GP-027 (T-0130, RQ-0241, ADR-0138; SS-PLAT-364, SS-PLAT-367).
 *
 * Real PostgreSQL as lf_app. The `payout.paid` / `payout.reconciliation_completed` bodies are
 * signed here with a per-run secret (node:crypto, independent of the verifier); the payout's
 * balance transactions come from the local Stripe stub replaying the documented payouts fixture
 * (never the network). The payout owner is the deployment configuration (DL-1486).
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import { approvedTables, parsePostings } from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import {
  loadCassette,
  PAYOUTS_FIXTURE,
  startRecordedStripe,
  type RecordedStripe,
} from './testing/index.ts';
import { handleStripeWebhook, setStripeSettings, type StripeWebhookConfig } from './webhook.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const gp027 = approvedTables(parsePostings(readFileSync(FILE, 'utf8'))).find(
  (t) => t.entryId === 'GP-027',
);

const PAYOUT = 'po_1T0130Gp027Payout1';
const ARRIVAL = Date.UTC(2026, 10, 17) / 1000; // 2026-11-17 00:00 UTC
const NOW = Date.UTC(2026, 10, 17, 9, 0, 0) / 1000;
const secret = `whsec_${randomBytes(24).toString('hex')}`;

let f: LedgerFixture;
let stub: RecordedStripe;
let stripeParty = '';
let gstPaidCode = '';
const logged: Record<string, unknown>[] = [];
const CODE_OF: Record<string, () => string> = {
  'bank:OPERATING': () => '1010',
  'setting:stripe.fee_account': () => '6120',
  'tax:GST.paid': () => gstPaidCode,
  'setting:stripe.clearing_account': () => '1210',
};
const money = (s: string) =>
  s === '' ? '0.0000' : `${s.replace(/,/g, '')}${s.includes('.') ? '00' : '.0000'}`;

function payoutObject(o: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: PAYOUT,
    object: 'payout',
    amount: 135132,
    arrival_date: ARRIVAL,
    automatic: true,
    balance_transaction: 'txn_1T0130Gp027Payout',
    created: ARRIVAL - 86_400,
    currency: 'aud',
    description: 'STRIPE PAYOUT',
    livemode: false,
    metadata: {},
    method: 'standard',
    reconciliation_status: 'completed',
    source_type: 'card',
    statement_descriptor: 'HARBOUR STRIPE',
    status: 'paid',
    trace_id: { status: 'supported', value: 'TRC20261117001' },
    type: 'bank_account',
    ...o,
  };
}

function event(id: string, type: string, object: Record<string, unknown>, livemode = false) {
  return JSON.stringify({
    id,
    object: 'event',
    api_version: '2026-10-28.endive',
    created: NOW - 60,
    livemode,
    type,
    data: { object },
  });
}

const sign = (body: string, t = NOW) =>
  `t=${String(t)},v1=${createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex')}`;

let cfg: StripeWebhookConfig;
const deliver = (body: string, c: StripeWebhookConfig = cfg) =>
  handleStripeWebhook(f.db, Buffer.from(body), sign(body), c);

const payoutRows = () =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{
          stripe_payout_id: string;
          entry_id: string;
          arrival_date: string;
          statement_descriptor: string | null;
          trace_id: string | null;
        }>`SELECT stripe_payout_id, entry_id::text, to_char(arrival_date, 'YYYY-MM-DD') AS arrival_date,
                  statement_descriptor, trace_id
             FROM app.stripe_payout ORDER BY created_at`.execute(trx)
      ).rows,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000013001');
  await seedBillingCompany(f);
  stub = await startRecordedStripe(loadCassette(PAYOUTS_FIXTURE));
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
    stripeParty = p.id;
    await setStripeSettings(trx, f.companyId, {
      clearingAccountId: f.acct['1210'] ?? '',
      feeAccountId: f.acct['6120'] ?? '',
      payoutAccountId: f.acct['1010'] ?? '',
      stripePartyId: stripeParty,
    });
    gstPaidCode =
      (
        await sql<{ code: string }>`
        SELECT a.code FROM app.account_system_role r JOIN app.account a ON a.id = r.account_id
         WHERE r.company_id = ${f.companyId} AND r.role = 'GST_PAID'`.execute(trx)
      ).rows[0]?.code ?? '';
  });
  cfg = {
    secrets: [secret],
    mode: 'test',
    outbox: { publish: async () => undefined },
    now: () => NOW,
    log: (l) => logged.push(l),
    payouts: {
      tenantId: f.tenantId,
      companyId: f.companyId,
      client: new StripeClient({ secretKey: 'sk_test_dummy', mode: 'test', baseUrl: stub.url }),
    },
  };
}, 120_000);

afterAll(async () => {
  await stub.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-367: payout events that must not post yet post nothing [T-0130]', () => {
  it('SS-PLAT-367 reconciliation still in progress, a manual payout, an unpaid payout, the other mode and no configured owner are ignored without an API call', async () => {
    const { payouts: _owner, ...noOwner } = cfg;
    const cases: [string, string, Record<string, unknown>, string, StripeWebhookConfig?][] = [
      [
        'evt_1T0130Pending01',
        'payout.paid',
        payoutObject({ reconciliation_status: 'in_progress' }),
        'payout_reconciliation_pending',
      ],
      ['evt_1T0130Manual001', 'payout.paid', payoutObject({ automatic: false }), 'manual_payout'],
      [
        'evt_1T0130Transit01',
        'payout.reconciliation_completed',
        payoutObject({ status: 'in_transit' }),
        'payout_not_paid',
      ],
      ['evt_1T0130Badid0001', 'payout.paid', payoutObject({ id: 'po_x' }), 'malformed_payout'],
      [
        'evt_1T0130NoOwner01',
        'payout.paid',
        payoutObject(),
        'payout_owner_not_configured',
        noOwner,
      ],
    ];
    for (const [id, type, obj, reason, c] of cases) {
      expect(await deliver(event(id, type, obj), c), id).toEqual({
        kind: 'ignored',
        eventId: id,
        reason,
      });
    }
    const live = event(
      'evt_1T0130Live00001',
      'payout.paid',
      payoutObject({ livemode: true }),
      true,
    );
    expect(await deliver(live)).toEqual({
      kind: 'ignored',
      eventId: 'evt_1T0130Live00001',
      reason: 'livemode_mismatch',
    });
    expect(logged.some((l) => l['event'] === 'stripe.payout_owner_not_configured')).toBe(true);
    expect(stub.received).toEqual([]);
    expect(await payoutRows()).toEqual([]);
  });
});

describe('SS-PLAT-364: a signed payout.paid posts GP-027 once; replays post nothing [T-0130]', () => {
  it('SS-PLAT-364 AC-1 the recorded payout.paid and its recorded balance transactions post exactly GP-027 in the configured company', async () => {
    const out = await deliver(event('evt_1T0130Paid00001', 'payout.paid', payoutObject()));
    expect(out).toMatchObject({
      kind: 'payout_posted',
      eventId: 'evt_1T0130Paid00001',
      stripePayoutId: PAYOUT,
    });
    const entryId = out.kind === 'payout_posted' ? out.entryId : '';
    const rows = await f.inTenant(
      async (trx) =>
        (
          await sql<{
            code: string;
            debit: string;
            credit: string;
            party_id: string | null;
            source_type: string;
            entry_date: string;
          }>`
            SELECT a.code, l.debit::text, l.credit::text, l.party_id::text, e.source_type,
                   to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date
              FROM app.journal_line l JOIN app.account a ON a.id = l.account_id
              JOIN app.journal_entry e ON e.id = l.entry_id
             WHERE l.entry_id = ${entryId} ORDER BY l.line_no`.execute(trx)
        ).rows,
    );
    expect(rows).toHaveLength(gp027?.lines.length ?? -1);
    gp027?.lines.forEach((g, i) => {
      const at = `GP-027 line ${String(i + 1)}`;
      expect(rows[i]?.code, at).toBe(CODE_OF[g.binding]?.());
      expect(rows[i]?.debit, at).toBe(money(g.debit));
      expect(rows[i]?.credit, at).toBe(money(g.credit));
      expect(rows[i]?.party_id ?? null, at).toBe(g.party ? stripeParty : null);
    });
    expect(
      rows.every(
        (r) => r.source_type === 'payments_stripe_payout' && r.entry_date === '2026-11-17',
      ),
    ).toBe(true);
    expect(await payoutRows()).toEqual([
      {
        stripe_payout_id: PAYOUT,
        entry_id: entryId,
        arrival_date: '2026-11-17',
        statement_descriptor: 'HARBOUR STRIPE',
        trace_id: 'TRC20261117001',
      },
    ]);
    expect(stub.received.map((r) => r.matched)).toEqual(['list-gp027']);
    // The audit log is not readable by lf_app; read it as the admin.
    const audit = (
      await f.admin.query(
        `SELECT count(*)::int AS n FROM audit.audit_log
          WHERE action = 'stripe.payout_posted' AND entity_id = $1`,
        [entryId],
      )
    ).rows[0] as { n: number };
    expect(audit.n).toBe(1);
  });

  it('SS-PLAT-364 AC-1 a redelivery and the later payout.reconciliation_completed post nothing and call Stripe no more', async () => {
    const [first] = await payoutRows();
    const entries = await f.countEntries();
    const again = await deliver(event('evt_1T0130Paid00001', 'payout.paid', payoutObject()));
    const later = await deliver(
      event('evt_1T0130Recon0001', 'payout.reconciliation_completed', payoutObject()),
    );
    for (const o of [again, later]) {
      expect(o).toMatchObject({
        kind: 'payout_duplicate',
        stripePayoutId: PAYOUT,
        entryId: first?.entry_id,
      });
    }
    expect(await f.countEntries()).toBe(entries);
    expect(await payoutRows()).toHaveLength(1);
    expect(stub.received).toHaveLength(1);
  });

  it('a bad signature is refused before anything is read', async () => {
    const body = event(
      'evt_1T0130Forged001',
      'payout.paid',
      payoutObject({ id: 'po_1T0130PagedPayout1' }),
    );
    // Change the first hex digit of the signature to a different one (never a no-op).
    const forged = sign(body).replace(/v1=(.)/, (_m, c: string) => `v1=${c === '0' ? '1' : '0'}`);
    expect(forged).not.toBe(sign(body));
    await expect(handleStripeWebhook(f.db, Buffer.from(body), forged, cfg)).rejects.toMatchObject({
      name: 'WebhookSignatureError',
    });
    expect(stub.received).toHaveLength(1);
  });
});
