/**
 * Bank matching of Stripe payouts against a real PostgreSQL as lf_app (T-0130, RQ-0241, DL-1487;
 * SS-PLAT-365, SS-UC08-03 style).
 *
 * Payouts are posted as GP-027 through the connector (`processStripePayout`, posting engine) with
 * the references Stripe gives them (payout id, bank trace id, statement descriptor). The statement
 * is a small CSV in the Harbour format: a line carrying the payout id, a line carrying the trace
 * id, and a line carrying only a descriptor two payouts share.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { seedBillingCompany } from '@ledgerforce/ar/testing';
import {
  processStripePayout,
  setStripeSettings,
  type StripeBalanceTransaction,
} from '@ledgerforce/connector-stripe';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import { listLineMatching, runMatching } from './matching.ts';
import { validateCsvMapping } from './parse.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
const entryOf: Record<string, string> = {};
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

/** One charge of `gross` cents with fee `fee` (of which `gst` is the tax entry), plus the payout. */
function txns(id: string, gross: number, fee: number, gst: number): StripeBalanceTransaction[] {
  return [
    {
      id: `txn_${id}C`,
      type: 'charge',
      amount: gross,
      fee,
      net: gross - fee,
      currency: 'aud',
      fee_details: [
        {
          amount: fee - gst,
          currency: 'aud',
          description: 'Stripe processing fees',
          type: 'stripe_fee',
          application: null,
        },
        { amount: gst, currency: 'aud', description: 'GST', type: 'tax', application: null },
      ],
    },
    {
      id: `txn_${id}P`,
      type: 'payout',
      amount: fee - gross,
      fee: 0,
      net: fee - gross,
      currency: 'aud',
      fee_details: [],
    },
  ];
}

async function payout(
  id: string,
  arrivalDate: string,
  [gross, fee, gst]: [number, number, number],
  refs: { statementDescriptor: string | null; traceId: string | null },
) {
  const out = await f.inTenant((trx) =>
    processStripePayout(trx, {
      companyId: f.companyId,
      payout: { id, amountCents: gross - fee, currency: 'aud', arrivalDate, ...refs },
      balanceTransactions: txns(id.slice(3), gross, fee, gst),
    }),
  );
  entryOf[id] = out.entryId;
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
  if (!r[0]) throw new Error(`no line ${description}`);
  return r[0];
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000013002');
  await seedBillingCompany(f);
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
      csvMapping: validateCsvMapping(
        JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')),
      ),
    });
  });
  // GP-027's payout (1,351.32), one with a bank trace id (490.00), two sharing a descriptor (250.00).
  await payout('po_1T0130MatchPay001', '2026-11-17', [137500, 2368, 215], {
    statementDescriptor: null,
    traceId: null,
  });
  await payout('po_1T0130MatchPay002', '2026-11-18', [50000, 1000, 91], {
    statementDescriptor: null,
    traceId: 'TRC20261118002',
  });
  for (const id of ['po_1T0130MatchPay003', 'po_1T0130MatchPay004']) {
    await payout(id, '2026-11-20', [26000, 1000, 91], {
      statementDescriptor: 'HARBOUR STRIPE',
      traceId: null,
    });
  }
  await f.inTenant((trx) =>
    importStatement(trx, {
      bankAccountId,
      content: fixture('stripe-payouts-2026-11.csv'),
      fileName: 'stripe-payouts-2026-11.csv',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-365: the bank line of a Stripe payout auto-matches its GP-027 entry [T-0130]', () => {
  it('SS-PLAT-365 AC-2 a line of 1,351.32 carrying the payout id and a line of 490.00 carrying the bank trace id are matched to their payout entries', async () => {
    const run = await f.inTenant((trx) => runMatching(trx, { bankAccountId }));
    expect(run.autoMatched).toBe(2);

    const byId = await lineBy('STRIPE PAYOUT');
    expect(byId.status).toBe('matched');
    expect((await f.inTenant((trx) => listLineMatching(trx, byId.id))).match).toMatchObject({
      journalEntryId: entryOf['po_1T0130MatchPay001'],
      sourceKind: 'journal_entry',
      sourceId: entryOf['po_1T0130MatchPay001'],
      method: 'auto_exact',
      status: 'matched',
    });

    const byTrace = await lineBy('STRIPE TRC20261118002');
    expect(byTrace.status).toBe('matched');
    expect((await f.inTenant((trx) => listLineMatching(trx, byTrace.id))).match).toMatchObject({
      journalEntryId: entryOf['po_1T0130MatchPay002'],
      method: 'auto_exact',
    });
  });

  // T-0403 (RQ-0244, DL-1539) supersedes T-0130's interim "nothing is stored": the line still stays
  // unmatched and nothing is applied, but both payouts are now kept as open suggestions.
  it('a line two payouts could both explain stays unmatched and nothing is applied; both payouts are open suggestions (T-0403); a re-run adds nothing', async () => {
    const shared = await lineBy('HARBOUR STRIPE');
    expect(shared.status).toBe('unmatched');
    const m = await f.inTenant((trx) => listLineMatching(trx, shared.id));
    expect(m.match).toBeNull();
    expect(m.suggestions.map((s) => [s.sourceKind, s.journalEntryId, s.basis, s.status])).toEqual([
      ['stripe_payout', entryOf['po_1T0130MatchPay003'], 'reference', 'open'],
      ['stripe_payout', entryOf['po_1T0130MatchPay004'], 'reference', 'open'],
    ]);
    const again = await f.inTenant((trx) => runMatching(trx, { bankAccountId }));
    expect(again).toMatchObject({ autoMatched: 0, suggested: 0 });
  });
});
