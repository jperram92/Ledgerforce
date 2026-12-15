/**
 * Stored suggestions for Stripe payout bank lines against a real PostgreSQL as lf_app (T-0403,
 * RQ-0244, ADR-0141, migration 0107; SS-PLAT-395..398).
 *
 * Payouts are posted as GP-027 through the connector (`processStripePayout`, posting engine). The
 * December statement has:
 * - two lines "HARBOUR STRIPE" of 250.00 that two payouts sharing that statement descriptor both
 *   explain exactly (ambiguous both ways: basis `reference`);
 * - a line "STRIPE" of 390.00 with no reference and two payouts of 390.00 in the window (basis
 *   `amount`);
 * - a line "STRIPE PAYMENTS AU" of 120.00 with no reference and one payout of 120.00 (basis
 *   `amount`: amount alone is never an automatic match, RQ-0244 Q2).
 * Nothing here writes a ledger table: accepting matches the already posted GP-027 entry.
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
import { acceptSuggestion, listLineMatching, runMatching } from './matching.ts';
import { validateCsvMapping } from './parse.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId = '';
let otherBankAccountId = '';
let accountant = '';
const entryOf: Record<string, string> = {};
const payoutRowOf: Record<string, string> = {};
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const MAPPING = () =>
  validateCsvMapping(JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')));

const DECEMBER = Buffer.from(
  [
    'Date,Description,Reference,Debit,Credit,Balance,Transaction ID',
    '04/12/2026,HARBOUR STRIPE,,,250.00,"250.00",202612040001',
    '05/12/2026,HARBOUR STRIPE,,,250.00,"500.00",202612050002',
    '08/12/2026,STRIPE,,,390.00,"890.00",202612080003',
    '11/12/2026,STRIPE PAYMENTS AU,,,120.00,"1,010.00",202612110004',
    '',
  ].join('\n'),
);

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
  gross: number,
  statementDescriptor: string | null,
) {
  const out = await f.inTenant((trx) =>
    processStripePayout(trx, {
      companyId: f.companyId,
      payout: {
        id,
        amountCents: gross - 1000,
        currency: 'aud',
        arrivalDate,
        statementDescriptor,
        traceId: null,
      },
      balanceTransactions: txns(id.slice(3), gross, 1000, 91),
    }),
  );
  entryOf[id] = out.entryId;
  const r = await f.admin.query<{ id: string }>(
    `SELECT id::text FROM app.stripe_payout WHERE tenant_id = $1 AND stripe_payout_id = $2`,
    [f.tenantId, id],
  );
  payoutRowOf[id] = r.rows[0]?.id ?? '';
}

async function linesBy(description: string) {
  return f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string; status: string }>`
          SELECT id::text, status FROM app.bank_statement_line
           WHERE bank_account_id = ${bankAccountId} AND description = ${description}
           ORDER BY posted_on`.execute(trx)
      ).rows,
  );
}
async function lineBy(description: string) {
  const [l] = await linesBy(description);
  if (!l) throw new Error(`no line ${description}`);
  return l;
}
const suggestionsOf = async (lineId: string) =>
  (await f.inTenant((trx) => listLineMatching(trx, lineId))).suggestions;
const entries = () => f.countEntries();

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000014031');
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
  for (const id of ['po_1T0403Suggest003', 'po_1T0403Suggest004'])
    await payout(id, '2026-12-04', 26000, 'HARBOUR STRIPE');
  await payout('po_1T0403Suggest005', '2026-12-07', 40000, null);
  await payout('po_1T0403Suggest006', '2026-12-08', 40000, null);
  await payout('po_1T0403Suggest007', '2026-12-10', 13000, null);
  await f.inTenant((trx) =>
    importStatement(trx, { bankAccountId, content: DECEMBER, fileName: 'harbour-2026-12.csv' }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-395/396: ambiguous and reference-less payout lines get stored suggestions [T-0403]', () => {
  it('SS-PLAT-395 SS-PLAT-396 a matching run stores payout suggestions, matches nothing and a re-run adds nothing', async () => {
    const run = await f.inTenant((trx) => runMatching(trx, { bankAccountId }));
    // 2 lines × 2 ambiguous payouts (reference) + 2 (amount, 390.00) + 1 (amount, 120.00).
    expect(run).toEqual({ linesConsidered: 4, autoMatched: 0, suggested: 7 });
    const again = await f.inTenant((trx) => runMatching(trx, { bankAccountId }));
    expect(again).toEqual({ linesConsidered: 4, autoMatched: 0, suggested: 0 });
  });

  it('SS-PLAT-395 both "HARBOUR STRIPE" lines carry both payouts sharing the descriptor as open suggestions (basis reference)', async () => {
    for (const l of await linesBy('HARBOUR STRIPE')) {
      expect(l.status).toBe('unmatched');
      const s = await suggestionsOf(l.id);
      expect(s).toEqual(
        ['po_1T0403Suggest003', 'po_1T0403Suggest004'].map((p) => ({
          id: expect.any(String),
          kind: 'candidate',
          sourceKind: 'stripe_payout',
          sourceId: payoutRowOf[p],
          journalEntryId: entryOf[p],
          ruleId: null,
          accountId: null,
          basis: 'reference',
          status: 'open',
        })),
      );
    }
  });

  it('SS-PLAT-396 the reference-less "STRIPE" line gets both 390.00 payouts and "STRIPE PAYMENTS AU" the one 120.00 payout (basis amount)', async () => {
    const generic = await lineBy('STRIPE');
    expect(generic.status).toBe('unmatched');
    expect(
      (await suggestionsOf(generic.id)).map((s) => [s.sourceKind, s.journalEntryId, s.basis]),
    ).toEqual([
      ['stripe_payout', entryOf['po_1T0403Suggest005'], 'amount'],
      ['stripe_payout', entryOf['po_1T0403Suggest006'], 'amount'],
    ]);
    const single = await lineBy('STRIPE PAYMENTS AU');
    expect(single.status).toBe('unmatched');
    expect(
      (await suggestionsOf(single.id)).map((s) => [
        s.sourceKind,
        s.journalEntryId,
        s.basis,
        s.status,
      ]),
    ).toEqual([['stripe_payout', entryOf['po_1T0403Suggest007'], 'amount', 'open']]);
  });
});

describe('SS-PLAT-397: a person accepts a payout suggestion [T-0403]', () => {
  it('SS-PLAT-397 accepting matches the line to the GP-027 entry (method suggestion, journal_entry source), closes the others and posts nothing', async () => {
    const generic = await lineBy('STRIPE');
    const [first, second] = await suggestionsOf(generic.id);
    const before = await entries();
    const r = await f.inTenant((trx) =>
      acceptSuggestion(trx, {
        statementLineId: generic.id,
        suggestionId: second?.id ?? '',
        by: accountant,
      }),
    );
    const entry = entryOf['po_1T0403Suggest006'];
    expect(r).toMatchObject({
      journalEntryId: entry,
      sourceKind: 'journal_entry',
      sourceId: entry,
    });
    const m = await f.inTenant((trx) => listLineMatching(trx, generic.id));
    expect(m.match).toMatchObject({
      id: r.matchId,
      journalEntryId: entry,
      sourceKind: 'journal_entry',
      sourceId: entry,
      method: 'suggestion',
      matchedBy: accountant,
    });
    expect(m.suggestions.map((s) => [s.id, s.status])).toEqual([
      [first?.id, 'dismissed'],
      [second?.id, 'accepted'],
    ]);
    expect((await lineBy('STRIPE')).status).toBe('matched');
    expect(await entries()).toBe(before);
  });

  it('SS-PLAT-397 a closed payout suggestion is refused with SUGGESTION_CLOSED; a stale one (payout matched to another line) is refused', async () => {
    const generic = await lineBy('STRIPE');
    for (const s of await suggestionsOf(generic.id)) {
      await expect(
        f.inTenant((trx) =>
          acceptSuggestion(trx, {
            statementLineId: generic.id,
            suggestionId: s.id,
            by: accountant,
          }),
        ),
      ).rejects.toMatchObject({ code: 'SUGGESTION_CLOSED' });
    }
    const [a, b] = await linesBy('HARBOUR STRIPE');
    const onA = (await suggestionsOf(a?.id ?? ''))[0];
    await f.inTenant((trx) =>
      acceptSuggestion(trx, {
        statementLineId: a?.id ?? '',
        suggestionId: onA?.id ?? '',
        by: accountant,
      }),
    );
    const staleOnB = (await suggestionsOf(b?.id ?? '')).find(
      (s) => s.journalEntryId === onA?.journalEntryId,
    );
    expect(staleOnB?.status).toBe('open');
    await expect(
      f.inTenant((trx) =>
        acceptSuggestion(trx, {
          statementLineId: b?.id ?? '',
          suggestionId: staleOnB?.id ?? '',
          by: accountant,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ALREADY_MATCHED' });
    expect((await linesBy('HARBOUR STRIPE')).map((l) => l.status)).toEqual([
      'matched',
      'unmatched',
    ]);
  });
});

describe('SS-PLAT-398: the payout suggestion table is guarded, tenant-isolated and append-only for lf_app [T-0403]', () => {
  it('SS-PLAT-398 RLS is ENABLED and FORCED; the union view runs with the caller’s rights', async () => {
    const t = await f.admin.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
        WHERE oid = 'app.bank_match_entry_suggestion'::regclass`,
    );
    expect(t.rows[0]).toEqual({ rls: true, force: true });
    const v = await f.admin.query<{ opts: string[] | null }>(
      `SELECT reloptions AS opts FROM pg_class WHERE oid = 'app.bank_line_suggestion'::regclass`,
    );
    expect(v.rows[0]?.opts).toContain('security_invoker=true');
  });

  const insert = (o: {
    kind?: string;
    basis?: string;
    payout?: string;
    entry?: string;
    bank?: string;
    line?: string;
  }) =>
    f.inTenant(async (trx) => {
      const line = o.line ?? (await lineBy('STRIPE PAYMENTS AU')).id;
      await sql`
        INSERT INTO app.bank_match_entry_suggestion (company_id, bank_account_id, statement_line_id,
                                                     source_kind, source_id, journal_entry_id, basis)
        VALUES (${f.companyId}, ${o.bank ?? bankAccountId}, ${line}, ${o.kind ?? 'stripe_payout'},
                ${o.payout ?? payoutRowOf['po_1T0403Suggest005']},
                ${o.entry ?? entryOf['po_1T0403Suggest005']}, ${o.basis ?? 'amount'})`.execute(trx);
    });

  it('SS-PLAT-398 the guard refuses an unknown source kind or basis, a payout that did not post the entry and a line of another bank account', async () => {
    await expect(insert({ kind: 'customer_receipt' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_entry_suggestion_source',
    });
    await expect(insert({ basis: 'guess' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_entry_suggestion_basis',
    });
    await expect(insert({ entry: entryOf['po_1T0403Suggest007'] ?? '' })).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_entry_suggestion_source',
    });
    await expect(insert({ bank: otherBankAccountId })).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_match_entry_suggestion_line',
    });
    // The well-formed control row is accepted.
    await expect(insert({})).resolves.toBeUndefined();
  });

  it('SS-PLAT-398 lf_app cannot delete a suggestion or change what it proposes, only decide it', async () => {
    const [row] = (
      await f.admin.query<{ id: string }>(
        `SELECT id::text FROM app.bank_match_entry_suggestion WHERE tenant_id = $1 LIMIT 1`,
        [f.tenantId],
      )
    ).rows;
    await expect(
      f.inTenant((trx) =>
        sql`DELETE FROM app.bank_match_entry_suggestion WHERE id = ${row?.id}`.execute(trx),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      f.inTenant((trx) =>
        sql`UPDATE app.bank_match_entry_suggestion SET journal_entry_id = ${entryOf['po_1T0403Suggest007']} WHERE id = ${row?.id}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
