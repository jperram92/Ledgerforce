/**
 * Single-supply contract variation dated at agreement (T-0232; T-0204 AC-6 rest; ADR-0125,
 * ADR-0089; RQ-0207; golden GP-057), against a real PostgreSQL as lf_app.
 *
 * Variations and the final invoices after them are compared line for line (account, debit,
 * credit, party, tax code and amount, contract dimension) with GP-057a–d. Each scenario uses its
 * own months so the BAS of a month holds that scenario only: 2026-08/09 (57b, 57d), 2026-10
 * (cancellation after a variation), 2026-11/12 (57a, 57c), 2027-01 (variation before any
 * receipt), 2027-02 (refusals, stacked variations), 2027-03 on (cash basis).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { approvedTables, parsePostings, type GoldenJournal } from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { basLabels, BAS_LABELS, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentOutbox } from './invoices.ts';
import {
  createSingleSupplyContract,
  recordSingleSupplyReceipt,
  singleSupplyContract,
} from './single-supply.ts';
import { cancelSingleSupply } from './single-supply-cancel.ts';
import { finaliseSingleSupply, type FinalInvoiceLineInput } from './single-supply-final.ts';
import { reverseSingleSupplyReceipt } from './single-supply-reversal.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));
const golden = (id: string): GoldenJournal => {
  const t = tables.find((x) => `${x.entryId}${x.label}` === id);
  if (!t) throw new Error(`${id} not Approved`);
  return t;
};

let f: LedgerFixture;
let acme = '';
let owner = '';
let bank = '';
let services = '';
const codeOf: Record<string, string> = {};
const outbox: DocumentOutbox = { publish: async () => {} };
const money = (s: string) => {
  const neg = s.startsWith('-') || s.startsWith('−');
  const [i = '0', d = ''] = s.replace(/^[-−]/, '').replace(/,/g, '').split('.');
  return `${neg ? '-' : ''}${i}.${d.padEnd(4, '0')}`;
};

interface StoredLine {
  code: string;
  debit: string;
  credit: string;
  party_id: string | null;
  tax_code: string | null;
  tax_amount: string | null;
  contract_value: string | null;
}

const linesOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<StoredLine>`
          SELECT a.code, l.debit::text, l.credit::text, l.party_id::text, tc.code AS tax_code,
                 l.tax_amount::text,
                 (SELECT v.code FROM app.dimension_value v JOIN app.dimension d ON d.id = v.dimension_id
                   WHERE d.code = 'supply_contract' AND v.id = ANY(s.value_ids)) AS contract_value
            FROM app.journal_line l
            JOIN app.account a ON a.id = l.account_id
            JOIN app.dimension_set s ON s.id = l.dimension_set_id
            LEFT JOIN app.tax_code tc ON tc.id = l.tax_code_id
           WHERE l.entry_id = ${entryId}::uuid ORDER BY l.line_no`.execute(trx)
      ).rows,
  );

/** The entry equals the golden table line for line; contract lines carry the contract. */
async function expectGolden(entryId: string, id: string, contractId: string) {
  const t = golden(id);
  const rows = await linesOf(entryId);
  expect(rows, id).toHaveLength(t.lines.length);
  t.lines.forEach((g, i) => {
    const r = rows[i];
    const at = `${id} line ${String(i + 1)} (${g.binding})`;
    expect(r?.code, at).toBe(codeOf[g.binding]);
    expect(r?.debit, at).toBe(money(g.debit || '0'));
    expect(r?.credit, at).toBe(money(g.credit || '0'));
    expect(r?.party_id ?? null, at).toBe(g.party ? acme : null);
    const onContract = /CUSTOMER_PREPAYMENTS|GST_ATTRIBUTED_UNBILLED/.test(g.binding);
    expect(r?.contract_value ?? null, at).toBe(onContract ? contractId : null);
    if (g.taxAmount && !g.binding.startsWith('tax:')) {
      expect(r?.tax_code, at).toBe(g.taxCode);
      expect(r?.tax_amount, at).toBe(money(g.taxAmount.replace(/^[-−]/, '')));
    } else if (!g.binding.startsWith('tax:')) {
      expect(r?.tax_code ?? null, at).toBeNull();
    }
  });
}

const sourceOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ source_type: string; source_id: string; entry_date: string }>`
          SELECT source_type, source_id, to_char(entry_date, 'YYYY-MM-DD') AS entry_date
            FROM app.journal_entry WHERE id = ${entryId}::uuid`.execute(trx)
      ).rows[0],
  );

const counts = () =>
  f.inTenant(async (trx) => {
    const r = await sql<{ e: number; v: number; r: number; s: number }>`
      SELECT (SELECT count(*)::int FROM app.journal_entry) AS e,
             (SELECT count(*)::int FROM app.single_supply_variation) AS v,
             (SELECT count(*)::int FROM app.single_supply_receipt) AS r,
             (SELECT count(*)::int FROM app.single_supply_contract_status) AS s`.execute(trx);
    return r.rows[0];
  });

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

const labels = (from: string, to: string) =>
  f.inTenant((trx) => basLabels(trx, { companyId: f.companyId, basis: 'accrual', from, to }));
const expectLabels = (got: Record<string, string>, want: Record<string, string>) => {
  expect(got).toEqual(Object.fromEntries(BAS_LABELS.map((l) => [l, want[l] ?? '0.0000'])));
};

/** Balance (debit − credit) of a role's account carrying one contract's dimension value. */
const contractBalance = (role: string, contractId: string) =>
  f.inTenant(async (trx) => {
    const r = await sql<{ b: string }>`
      SELECT coalesce(sum(l.debit - l.credit), 0)::text AS b
        FROM app.journal_line l
        JOIN app.account_role_binding rb ON rb.account_id = l.account_id AND rb.role = ${role}
        JOIN app.dimension_set s ON s.id = l.dimension_set_id
        JOIN app.single_supply_contract c ON c.dimension_value_id = ANY(s.value_ids)
       WHERE c.id = ${contractId}::uuid`.execute(trx);
    return money(r.rows[0]?.b ?? '0');
  });

let seq = 0;
async function contractWithReceipts(o: {
  date: string;
  receipts: readonly (readonly [string, string])[];
  knownNet?: string;
}) {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `VAR-${String(n)}`,
      contractDate: o.date,
      knownNet: o.knownNet ?? '10000.00',
      confirmedBy: owner,
      idempotencyKey: `var-contract-${String(n)}`,
    }),
  );
  const receiptIds: string[] = [];
  for (const [i, [date, gross]] of o.receipts.entries()) {
    receiptIds.push(await receive(c.contractId, date, gross, `var-${String(n)}-r${String(i)}`));
  }
  return { ...c, receiptIds };
}

const receive = async (contractId: string, receiptDate: string, gross: string, key: string) =>
  (
    await f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId,
        receiptDate,
        gross,
        depositTo: { accountId: bank },
        idempotencyKey: key,
      }),
    )
  ).receiptId;

const vary = (
  contractId: string,
  o: { key: string; date: string; variedNet: string; reason?: string },
) =>
  f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId,
      variationDate: o.date,
      variedNet: o.variedNet,
      reason: o.reason ?? 'Scope agreed with the customer',
      idempotencyKey: o.key,
      createdBy: owner,
    }),
  );

const line = (amount: string) =>
  ({
    description: 'Project completed',
    productProfileId: services,
    amount,
  }) satisfies FinalInvoiceLineInput;

const finalise = (
  contractId: string,
  o: {
    key: string;
    date: string;
    amount: string;
    priceChange?: { variationDate: string; reason: string };
  },
) =>
  f.inTenant((trx) =>
    finaliseSingleSupply(
      trx,
      {
        companyId: f.companyId,
        contractId,
        invoiceDate: o.date,
        lines: [line(o.amount)],
        ...(o.priceChange ? { priceChange: o.priceChange } : {}),
        idempotencyKey: o.key,
        createdBy: owner,
      },
      { outbox },
    ),
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000023201');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  owner = await f.addUser('owner');
  bank = f.acct['1010'] ?? '';
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2027-03-01',
      gstBasis: 'cash',
      basFrequency: 'monthly',
    });
    const roles = await sql<{ role: string; code: string }>`
      SELECT b.role, a.code FROM app.account_role_binding b JOIN app.account a ON a.id = b.account_id
       WHERE b.company_id = ${f.companyId}::uuid`.execute(trx);
    for (const r of roles.rows) codeOf[`system:${r.role}`] = r.code;
    const rev = await sql<{ code: string }>`
      SELECT a.code FROM app.product_posting_profile p JOIN app.account a ON a.id = p.revenue_account_id
       WHERE p.id = ${services}::uuid`.execute(trx);
    codeOf['product:PROFESSIONAL_SERVICES.revenue'] = rev.rows[0]?.code ?? '?';
  });
  codeOf['tax:GST.collected'] = codeOf['system:GST_COLLECTED'] ?? '?';
  codeOf['bank:OPERATING'] = '1010';
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-234: a contract variation is posted at agreement (GP-057a/b)', () => {
  it('SS-PLAT-234 an increase agreed on 2026-11-30 posts GP-057a line for line in November (G1 +550.00, 1A +50.00), varies the contract to 10,500.00 / GST 1,050.00 and replays by key [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2026-11-01',
      receipts: [
        ['2026-11-10', '3300.00'],
        ['2026-11-25', '3300.00'],
      ],
    });
    const before = await counts();
    const v = await vary(c.contractId, {
      key: 'gp057a',
      date: '2026-11-30',
      variedNet: '10500.00',
    });
    expect(v).toMatchObject({
      contractId: c.contractId,
      replayed: false,
      variationDate: '2026-11-30',
      previousNet: '10000.0000',
      variedNet: '10500.0000',
      changeNet: '500.0000',
      changeTax: '50.0000',
      adjustmentNote: null,
    });
    expect(v.entryId).not.toBeNull();
    await expectGolden(v.entryId ?? '', 'GP-057a', c.contractId);
    expect(await sourceOf(v.entryId ?? '')).toEqual({
      source_type: 'ar_prepayment',
      source_id: c.contractId,
      entry_date: '2026-11-30',
    });
    const k = await f.inTenant((trx) => singleSupplyContract(trx, f.companyId, c.contractId));
    expect(k).toMatchObject({
      originalNet: '10000.0000',
      knownNet: '10500.0000',
      attributedTax: '1050.0000',
      unbilledTax: '450.0000',
      receivedNet: '6000.0000',
      lastVariationDate: '2026-11-30',
    });
    expect(await contractBalance('CUSTOMER_PREPAYMENTS', c.contractId)).toBe('-6000.0000');
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('450.0000');
    // 40a (11,000.00 / 1,000.00) + 57a (550.00 / 50.00) in the month of agreement.
    expectLabels(await labels('2026-11-01', '2026-11-30'), { G1: '11550.0000', '1A': '1050.0000' });

    const again = await vary(c.contractId, {
      key: 'gp057a',
      date: '2026-11-30',
      variedNet: '10500.00',
    });
    expect(again).toMatchObject({ replayed: true, variationId: v.variationId, entryId: v.entryId });
    const after = await counts();
    expect(after?.e).toBe((before?.e ?? 0) + 1);
    expect(after?.v).toBe((before?.v ?? 0) + 1);

    // SS-PLAT-235: the final invoice at the varied price repeats no GST (GP-057c).
    const inv = await finalise(c.contractId, {
      key: 'gp057c',
      date: '2026-12-15',
      amount: '10500.00',
    });
    expect(inv).toMatchObject({
      netTotal: '10500.0000',
      taxTotal: '1050.0000',
      grossTotal: '11550.0000',
      receivedGross: '6600.0000',
      amountDue: '4950.0000',
      priceChange: null,
    });
    await expectGolden(inv.entryId, 'GP-057c', c.contractId);
    expect(await contractBalance('CUSTOMER_PREPAYMENTS', c.contractId)).toBe('0.0000');
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
    expectLabels(await labels('2026-12-01', '2026-12-31'), {});
  });

  it('SS-PLAT-234 a decrease agreed on 2026-08-31 posts GP-057b (source ar_credit_note) with adjustment-note particulars within $75, reported in August (G1 −550.00, 1A −50.00); the final invoice at 9,500.00 posts GP-057d [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2026-08-01',
      receipts: [
        ['2026-08-10', '3300.00'],
        ['2026-08-25', '3300.00'],
      ],
    });
    const v = await vary(c.contractId, {
      key: 'gp057b',
      date: '2026-08-31',
      variedNet: '9500.00',
      reason: 'Reduced scope agreed',
    });
    expect(v).toMatchObject({
      changeNet: '-500.0000',
      changeTax: '-50.0000',
      variedNet: '9500.0000',
      adjustmentNote: {
        title: 'Adjustment note',
        reason: 'Reduced scope agreed',
        decreaseNet: '500.0000',
        decreaseTax: '50.0000',
        decreaseGross: '550.0000',
        adjusts: `GST attributed on ${c.reference} on 2026-08-10`,
        withinThreshold: true,
      },
    });
    await expectGolden(v.entryId ?? '', 'GP-057b', c.contractId);
    expect((await sourceOf(v.entryId ?? ''))?.source_type).toBe('ar_credit_note');
    expectLabels(await labels('2026-08-01', '2026-08-31'), { G1: '10450.0000', '1A': '950.0000' });

    const inv = await finalise(c.contractId, {
      key: 'gp057d',
      date: '2026-09-15',
      amount: '9500.00',
    });
    expect(inv).toMatchObject({
      taxTotal: '950.0000',
      grossTotal: '10450.0000',
      amountDue: '3850.0000',
      priceChange: null,
    });
    await expectGolden(inv.entryId, 'GP-057d', c.contractId);
    expectLabels(await labels('2026-09-01', '2026-09-30'), {});
  });
});

describe('SS-PLAT-235: after a variation the contract runs on the varied total', () => {
  it('SS-PLAT-235 a cancellation with the refund agreed after an increase posts GP-044a with the varied N and T and nets October to zero [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2026-10-01',
      receipts: [['2026-10-05', '3300.00']],
    });
    await vary(c.contractId, { key: 'cancel-var', date: '2026-10-10', variedNet: '10500.00' });
    const x = await f.inTenant((trx) =>
      cancelSingleSupply(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        cancelDate: '2026-10-20',
        refund: 'agreed',
        reason: 'Customer cancelled',
        idempotencyKey: 'cancel-after-var',
        createdBy: owner,
      }),
    );
    const rows = await linesOf(x.entryId ?? '');
    expect(rows.map((r) => [r.code, r.debit, r.credit, r.tax_amount])).toEqual([
      [codeOf['system:CUSTOMER_PREPAYMENTS'], '10500.0000', '0.0000', '1050.0000'],
      [codeOf['tax:GST.collected'], '1050.0000', '0.0000', null],
      [codeOf['system:CUSTOMER_PREPAYMENTS'], '0.0000', '7500.0000', null],
      [codeOf['system:GST_ATTRIBUTED_UNBILLED'], '0.0000', '750.0000', null],
      [codeOf['system:AR_CONTROL'], '0.0000', '3300.0000', null],
    ]);
    expect(x.adjustmentNote).toMatchObject({ decreaseNet: '10500.0000', decreaseTax: '1050.0000' });
    expect(await contractBalance('CUSTOMER_PREPAYMENTS', c.contractId)).toBe('0.0000');
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
    expectLabels(await labels('2026-10-01', '2026-10-31'), {});
  });

  it('SS-PLAT-235 a variation before any receipt posts nothing; the first receipt attributes GST on the varied total, receipts are limited by it, the last takes the remaining GST and the final invoice is GP-045a at the varied price [T-0232]', async () => {
    const c = await contractWithReceipts({ date: '2027-01-02', receipts: [] });
    const before = await counts();
    const v = await vary(c.contractId, {
      key: 'pre-attr',
      date: '2027-01-05',
      variedNet: '12000.00',
    });
    expect(v).toMatchObject({
      entryId: null,
      changeNet: '2000.0000',
      changeTax: '0.0000',
      adjustmentNote: null,
    });
    expect((await counts())?.e).toBe(before?.e);
    await receive(c.contractId, '2027-01-10', '3300.00', 'pre-attr-r1');
    const k = await f.inTenant((trx) => singleSupplyContract(trx, f.companyId, c.contractId));
    expect(k).toMatchObject({ knownNet: '12000.0000', attributedTax: '1200.0000' });
    expect(
      await refusal(receive(c.contractId, '2027-01-12', '9900.01', 'pre-attr-over')),
    ).toMatchObject({ code: 'ABOVE_CONTRACT_TOTAL' });
    await receive(c.contractId, '2027-01-12', '9900.00', 'pre-attr-r2');
    const full = await f.inTenant((trx) => singleSupplyContract(trx, f.companyId, c.contractId));
    expect(full).toMatchObject({ receivedTax: '1200.0000', unbilledTax: '0.0000' });
    const inv = await finalise(c.contractId, {
      key: 'pre-attr-fin',
      date: '2027-01-20',
      amount: '12000.00',
    });
    expect(inv).toMatchObject({ taxTotal: '1200.0000', amountDue: '0.0000', priceChange: null });
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
    expectLabels(await labels('2027-01-01', '2027-01-31'), { G1: '13200.0000', '1A': '1200.0000' });
  });

  it('SS-PLAT-235 on the cash basis a variation posts nothing and the GP-022a final invoice uses the varied total [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2027-03-02',
      receipts: [['2027-03-05', '3300.00']],
    });
    const v = await vary(c.contractId, {
      key: 'cash-var',
      date: '2027-03-10',
      variedNet: '11000.00',
    });
    expect(v).toMatchObject({ entryId: null, changeTax: '0.0000', adjustmentNote: null });
    const inv = await finalise(c.contractId, {
      key: 'cash-fin',
      date: '2027-03-20',
      amount: '11000.00',
    });
    expect(inv).toMatchObject({
      netTotal: '11000.0000',
      taxTotal: '1100.0000',
      grossTotal: '12100.0000',
      amountDue: '8800.0000',
      priceChange: null,
    });
  });

  it('SS-PLAT-235 variations stack: an increase then a decrease leave the contract at the last varied total with the GST of both [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2027-02-01',
      receipts: [['2027-02-02', '1100.00']],
    });
    await vary(c.contractId, { key: 'stack-1', date: '2027-02-03', variedNet: '11000.00' });
    const d = await vary(c.contractId, {
      key: 'stack-2',
      date: '2027-02-04',
      variedNet: '10200.00',
    });
    expect(d).toMatchObject({
      previousNet: '11000.0000',
      changeNet: '-800.0000',
      changeTax: '-80.0000',
    });
    const k = await f.inTenant((trx) => singleSupplyContract(trx, f.companyId, c.contractId));
    expect(k).toMatchObject({
      knownNet: '10200.0000',
      attributedTax: '1020.0000',
      unbilledTax: '920.0000',
    });
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('920.0000');
  });
});

describe('SS-PLAT-236: variations no golden covers are refused with nothing written', () => {
  it('SS-PLAT-236 refusals of the variation itself: not open, below the cash received, no change, invalid amount, reason or dates, basis change, unknown contract [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2027-02-05',
      receipts: [
        ['2027-02-06', '3300.00'],
        ['2027-02-07', '3300.00'],
      ],
    });
    await vary(c.contractId, { key: 'ref-ok', date: '2027-02-08', variedNet: '10100.00' });
    const before = await counts();
    const cases: [Parameters<typeof vary>[1], string, RegExp?][] = [
      [{ key: 'r1', date: '2027-02-09', variedNet: '5000.00' }, 'BELOW_CASH_RECEIVED'],
      [
        { key: 'r2', date: '2027-02-09', variedNet: '10100.00' },
        'INVALID_SINGLE_SUPPLY',
        /no change/,
      ],
      [{ key: 'r3', date: '2027-02-09', variedNet: '0.00' }, 'INVALID_SINGLE_SUPPLY'],
      [{ key: 'r4', date: '2027-02-09', variedNet: '10000.001' }, 'INVALID_SINGLE_SUPPLY'],
      [
        { key: 'r5', date: '2027-02-09', variedNet: '10200.00', reason: ' ' },
        'INVALID_SINGLE_SUPPLY',
      ],
      [
        { key: 'r6', date: '2027-02-07', variedNet: '10200.00' },
        'INVALID_SINGLE_SUPPLY',
        /last variation|last receipt/,
      ],
      [{ key: 'r7', date: '2027-02-04', variedNet: '10200.00' }, 'INVALID_SINGLE_SUPPLY'],
      [{ key: 'r8', date: '2027-02-30', variedNet: '10200.00' }, 'INVALID_SINGLE_SUPPLY'],
      [{ key: 'r9', date: '2027-03-05', variedNet: '10200.00' }, 'BASIS_CHANGED'],
    ];
    for (const [o, code, msg] of cases) {
      const r = await refusal(vary(c.contractId, o));
      expect(r.code, o.key).toBe(code);
      if (msg) expect(r.message, o.key).toMatch(msg);
    }
    expect(
      await refusal(
        f.inTenant((trx) =>
          recordSingleSupplyVariation(trx, {
            companyId: f.companyId,
            contractId: '00000000-0000-4000-8000-000000000000',
            variationDate: '2027-02-09',
            variedNet: '1.00',
            reason: 'x',
            idempotencyKey: 'r-unknown',
          }),
        ),
      ),
    ).toMatchObject({ code: 'UNKNOWN_CONTRACT' });
    expect(await counts()).toEqual(before);
  });

  it('SS-PLAT-236 documents dated before the last variation are refused: receipt, final invoice, cancellation; the attributing receipt cannot be reversed after a posted variation; an unrecorded variation off the invoice date is still VARIATION_NOT_ON_INVOICE_DATE [T-0232]', async () => {
    const c = await contractWithReceipts({
      date: '2027-02-10',
      receipts: [['2027-02-11', '3300.00']],
    });
    await vary(c.contractId, { key: 'order-var', date: '2027-02-15', variedNet: '10500.00' });
    const before = await counts();
    expect(await refusal(receive(c.contractId, '2027-02-14', '100.00', 'order-r'))).toMatchObject({
      code: 'INVALID_SINGLE_SUPPLY',
      message: expect.stringMatching(/variation/),
    });
    expect(
      await refusal(
        finalise(c.contractId, { key: 'order-fin', date: '2027-02-14', amount: '10500.00' }),
      ),
    ).toMatchObject({ code: 'INVALID_SINGLE_SUPPLY', message: expect.stringMatching(/variation/) });
    expect(
      await refusal(
        f.inTenant((trx) =>
          cancelSingleSupply(trx, {
            companyId: f.companyId,
            contractId: c.contractId,
            cancelDate: '2027-02-14',
            refund: 'agreed',
            reason: 'x',
            idempotencyKey: 'order-cancel',
          }),
        ),
      ),
    ).toMatchObject({ code: 'INVALID_SINGLE_SUPPLY', message: expect.stringMatching(/variation/) });
    expect(
      await refusal(
        f.inTenant((trx) =>
          reverseSingleSupplyReceipt(trx, {
            companyId: f.companyId,
            receiptId: c.receiptIds[0] ?? '',
            reversalDate: '2027-02-16',
            reason: 'Dishonoured',
            idempotencyKey: 'order-reverse',
          }),
        ),
      ),
    ).toMatchObject({ code: 'VARIATION_AFTER_ATTRIBUTION' });
    expect(
      await refusal(
        finalise(c.contractId, { key: 'order-fin2', date: '2027-02-20', amount: '10600.00' }),
      ),
    ).toMatchObject({
      code: 'VARIATION_NOT_ON_INVOICE_DATE',
      message: expect.stringMatching(/recordSingleSupplyVariation/),
    });
    expect(await counts()).toEqual(before);
  });

  it('SS-PLAT-236 a variation on a finalised or cancelled contract is refused CONTRACT_NOT_OPEN; the variation row is immutable [T-0232]', async () => {
    const fin = await contractWithReceipts({ date: '2027-02-12', receipts: [] });
    await finalise(fin.contractId, { key: 'closed-fin', date: '2027-02-13', amount: '10000.00' });
    const can = await contractWithReceipts({ date: '2027-02-12', receipts: [] });
    await f.inTenant((trx) =>
      cancelSingleSupply(trx, {
        companyId: f.companyId,
        contractId: can.contractId,
        cancelDate: '2027-02-13',
        refund: 'agreed',
        reason: 'x',
        idempotencyKey: 'closed-cancel',
      }),
    );
    for (const k of [fin, can]) {
      expect(
        await refusal(
          vary(k.contractId, {
            key: `closed-${k.reference}`,
            date: '2027-02-14',
            variedNet: '9000.00',
          }),
        ),
      ).toMatchObject({ code: 'CONTRACT_NOT_OPEN' });
    }
    const open = await contractWithReceipts({ date: '2027-02-12', receipts: [] });
    const v = await vary(open.contractId, {
      key: 'immut',
      date: '2027-02-14',
      variedNet: '9000.00',
    });
    for (const stmt of [
      sql`UPDATE app.single_supply_variation SET reason = 'changed' WHERE id = ${v.variationId}::uuid`,
      sql`DELETE FROM app.single_supply_variation WHERE id = ${v.variationId}::uuid`,
    ]) {
      await expect(f.inTenant((trx) => stmt.execute(trx))).rejects.toThrow();
    }
  });
});
