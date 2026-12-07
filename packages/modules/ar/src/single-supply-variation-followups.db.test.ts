/**
 * Single-supply variation follow-ups from the T-0232 accounting review (T-0292; RQ-0222; ADR-0125
 * amendment A1; DL-1360..DL-1364; golden GP-060), against a real PostgreSQL as lf_app.
 *
 * SS-PLAT-300 — ordering refuses only the attribution hazard (supersedes the ordering part of
 * SS-PLAT-236). SS-PLAT-301 — a variation's GST is round(10% × varied net) − the attributed GST
 * (supersedes SS-PLAT-237's drifted sum), GP-060 line for line. SS-PLAT-302 — variations in
 * single-supply BAS preparation, "Contract variation" line memos, locked periods.
 *
 * Months: 2026-07/08 accepted orders, 2026-09 refused orders, 2026-10 locked period, 2026-11/12
 * GP-060, 2027-01 ±0.04, 2027-02 final-invoice change, 2027-03 cash basis.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findPeriod, ledgerDetail, setPeriodStatus } from '@ledgerforce/ledger';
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
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply } from './single-supply-cancel.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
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
let admin = '';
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
  memo: string | null;
}

const linesOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<StoredLine>`
          SELECT a.code, l.debit::text, l.credit::text, l.party_id::text, tc.code AS tax_code,
                 l.tax_amount::text, l.memo,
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

const entryDate = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ d: string }>`
          SELECT to_char(entry_date, 'YYYY-MM-DD') AS d FROM app.journal_entry
           WHERE id = ${entryId}::uuid`.execute(trx)
      ).rows[0]?.d,
  );

const counts = () =>
  f.inTenant(async (trx) => {
    const r = await sql<{ e: number; v: number; r: number; s: number; a: number }>`
      SELECT (SELECT count(*)::int FROM app.journal_entry) AS e,
             (SELECT count(*)::int FROM app.single_supply_variation) AS v,
             (SELECT count(*)::int FROM app.single_supply_receipt) AS r,
             (SELECT count(*)::int FROM app.single_supply_contract_status) AS s,
             (SELECT count(*)::int FROM app.single_supply_attribution) AS a`.execute(trx);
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

const contractOf = (contractId: string) =>
  f.inTenant((trx) => singleSupplyContract(trx, f.companyId, contractId));

let seq = 0;
async function contract(date: string, receipts: readonly (readonly [string, string])[] = []) {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `FUP-${String(n)}`,
      contractDate: date,
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: `fup-contract-${String(n)}`,
    }),
  );
  for (const [i, [d, gross]] of receipts.entries()) {
    await receive(c.contractId, d, gross, `fup-${String(n)}-r${String(i)}`);
  }
  return c;
}

const receive = (contractId: string, receiptDate: string, gross: string, key: string) =>
  f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId,
      receiptDate,
      gross,
      depositTo: { accountId: bank },
      idempotencyKey: key,
    }),
  );

const vary = (contractId: string, key: string, date: string, variedNet: string) =>
  f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId,
      variationDate: date,
      variedNet,
      reason: 'Scope agreed with the customer',
      idempotencyKey: key,
      createdBy: owner,
    }),
  );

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
        lines: [{ description: 'Project completed', productProfileId: services, amount: o.amount }],
        ...(o.priceChange ? { priceChange: o.priceChange } : {}),
        idempotencyKey: o.key,
        createdBy: owner,
      },
      { outbox },
    ),
  );

const cancel = (contractId: string, key: string, cancelDate: string) =>
  f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: f.companyId,
      contractId,
      cancelDate,
      refund: 'agreed',
      reason: 'Customer cancelled',
      idempotencyKey: key,
      createdBy: owner,
    }),
  );

const variationsIn = async (from: string, to: string, contractId?: string) => {
  const bas = await f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, { companyId: f.companyId, from, to }),
  );
  return bas.variations.filter((v) => !contractId || v.contractId === contractId);
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000029201');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  owner = await f.addUser('owner');
  admin = await f.addUser('finance_admin');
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
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-300: ordering refuses only the attribution hazard (DL-1360)', () => {
  it('SS-PLAT-300 a variation dated after the attribution but before a later receipt is accepted and posts on its own date [T-0292]', async () => {
    const c = await contract('2026-07-01', [
      ['2026-07-02', '3300.00'],
      ['2026-07-20', '3300.00'],
    ]);
    const v = await vary(c.contractId, 'ord-1', '2026-07-10', '10500.00');
    expect(v).toMatchObject({ changeNet: '500.0000', changeTax: '50.0000' });
    expect(await entryDate(v.entryId ?? '')).toBe('2026-07-10');
    expect(await contractOf(c.contractId)).toMatchObject({
      knownNet: '10500.0000',
      attributedTax: '1050.0000',
      unbilledTax: '450.0000',
    });
  });

  // SS-PLAT-315 supersedes SS-PLAT-300's "variation before an earlier-recorded variation is
  // accepted" (accounting review of T-0292 B1, DL-1406): the varied net is absolute, so a
  // back-dated variation would rebase on a later-dated price.
  it('SS-PLAT-315 a variation dated before the last variation is refused with nothing written; on or after it each posts its own difference (decrease with adjustment-note particulars) [T-0292]', async () => {
    const c = await contract('2026-07-01', [['2026-07-02', '3300.00']]);
    await vary(c.contractId, 'ord-2a', '2026-07-12', '10500.00');
    const before = await counts();
    expect(await refusal(vary(c.contractId, 'ord-2b', '2026-07-06', '10400.00'))).toMatchObject({
      code: 'INVALID_SINGLE_SUPPLY',
      message: expect.stringMatching(/last variation.*2026-07-12/),
    });
    expect(await counts()).toEqual(before);
    const d = await vary(c.contractId, 'ord-2c', '2026-07-14', '10400.00');
    expect(d).toMatchObject({
      variationDate: '2026-07-14',
      previousNet: '10500.0000',
      changeNet: '-100.0000',
      changeTax: '-10.0000',
      adjustmentNote: { decreaseTax: '10.0000', withinThreshold: true },
    });
    expect(await entryDate(d.entryId ?? '')).toBe('2026-07-14');
    expect(await contractOf(c.contractId)).toMatchObject({ attributedTax: '1040.0000' });
  });

  it('SS-PLAT-300 a later (GP-040b) receipt dated before a posted variation is accepted on its own date [T-0292]', async () => {
    const c = await contract('2026-07-01', [['2026-07-02', '3300.00']]);
    await vary(c.contractId, 'ord-3', '2026-07-15', '10500.00');
    const r = await receive(c.contractId, '2026-07-08', '110.00', 'ord-3-late');
    expect(r).toMatchObject({ attributes: false, net: '100.0000', tax: '10.0000' });
    expect(await entryDate(r.entryId)).toBe('2026-07-08');
    expect(await contractOf(c.contractId)).toMatchObject({
      attributedTax: '1050.0000',
      receivedGross: '3410.0000',
      unbilledTax: '740.0000',
    });
  });

  // SS-PLAT-315 supersedes SS-PLAT-300's "final invoice dated before a variation is accepted"
  // (review B2, DL-1406): the invoice would carry a price not agreed on its date.
  it('SS-PLAT-315 a final invoice dated before the last variation is refused with nothing written; on the variation date it is accepted at the varied price and clears the contract [T-0292]', async () => {
    const c = await contract('2026-08-01', [['2026-08-02', '3300.00']]);
    await vary(c.contractId, 'ord-4', '2026-08-28', '10450.00');
    const before = await counts();
    expect(
      await refusal(
        finalise(c.contractId, { key: 'ord-4-early', date: '2026-08-20', amount: '10450.00' }),
      ),
    ).toMatchObject({
      code: 'INVALID_SINGLE_SUPPLY',
      message: expect.stringMatching(/last variation.*2026-08-28/),
    });
    expect(await counts()).toEqual(before);
    const inv = await finalise(c.contractId, {
      key: 'ord-4-fin',
      date: '2026-08-28',
      amount: '10450.00',
    });
    expect(inv).toMatchObject({
      taxTotal: '1045.0000',
      grossTotal: '11495.0000',
      amountDue: '8195.0000',
      priceChange: null,
    });
    expect(await contractBalance('CUSTOMER_PREPAYMENTS', c.contractId)).toBe('0.0000');
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
  });

  // SS-PLAT-315 supersedes SS-PLAT-300's "cancellation dated before a variation is accepted"
  // (review B3, DL-1406): it would remove a later-agreed GST in an earlier period.
  it('SS-PLAT-315 a cancellation dated before the last variation is refused with nothing written; on the variation date it posts GP-044a with the varied N and T [T-0292]', async () => {
    const c = await contract('2026-08-01', [['2026-08-03', '3300.00']]);
    await vary(c.contractId, 'ord-5', '2026-08-15', '10500.00');
    const before = await counts();
    expect(await refusal(cancel(c.contractId, 'ord-5-early', '2026-08-10'))).toMatchObject({
      code: 'INVALID_SINGLE_SUPPLY',
      message: expect.stringMatching(/last variation.*2026-08-15/),
    });
    expect(await counts()).toEqual(before);
    const x = await cancel(c.contractId, 'ord-5-cancel', '2026-08-15');
    expect(await entryDate(x.entryId ?? '')).toBe('2026-08-15');
    expect(x.adjustmentNote).toMatchObject({ decreaseNet: '10500.0000', decreaseTax: '1050.0000' });
    expect(await contractBalance('CUSTOMER_PREPAYMENTS', c.contractId)).toBe('0.0000');
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
  });

  it('SS-PLAT-300 on the cash basis a receipt dated before a variation is accepted (GP-020, GST on the money received) [T-0292]', async () => {
    const c = await contract('2027-03-02');
    const v = await vary(c.contractId, 'ord-6', '2027-03-10', '11000.00');
    expect(v.entryId).toBeNull();
    const r = await receive(c.contractId, '2027-03-05', '3300.00', 'ord-6-r');
    expect(r).toMatchObject({ attributes: false, net: '3000.0000', tax: '300.0000' });
    expect(await entryDate(r.entryId)).toBe('2027-03-05');
  });

  it('SS-PLAT-300 a first, GST-attributing receipt dated before a variation that posted nothing is refused with nothing written; on or after it, it attributes the varied total [T-0292]', async () => {
    const c = await contract('2026-09-01');
    const v = await vary(c.contractId, 'haz-1', '2026-09-10', '12000.00');
    expect(v.entryId).toBeNull();
    const before = await counts();
    expect(
      await refusal(receive(c.contractId, '2026-09-05', '3300.00', 'haz-1-early')),
    ).toMatchObject({
      code: 'INVALID_SINGLE_SUPPLY',
      message: expect.stringMatching(/attribut.*variation.*2026-09-10/),
    });
    expect(await counts()).toEqual(before);
    const r = await receive(c.contractId, '2026-09-10', '3300.00', 'haz-1-ok');
    expect(r.attributes).toBe(true);
    expect(await contractOf(c.contractId)).toMatchObject({
      attributedTax: '1200.0000',
      attributionDate: '2026-09-10',
    });
  });

  it('SS-PLAT-300 a variation dated before the attribution date of an attributed contract is refused with nothing written; on the attribution date it posts [T-0292]', async () => {
    const c = await contract('2026-09-01', [['2026-09-15', '3300.00']]);
    const before = await counts();
    expect(
      await refusal(vary(c.contractId, 'haz-2-early', '2026-09-10', '10500.00')),
    ).toMatchObject({
      code: 'INVALID_SINGLE_SUPPLY',
      message: expect.stringMatching(/attribut.*2026-09-15/),
    });
    // Review M1 (DL-1407): the message names the remedy's dead ends.
    const m = (await refusal(vary(c.contractId, 'haz-2-early', '2026-09-10', '10500.00'))).message;
    expect(m).toMatch(/last in, first out/);
    expect(m).toMatch(/PERIOD_LOCKED/);
    expect(m).toMatch(/VARIATION_AFTER_ATTRIBUTION/);
    expect(m).toMatch(/T-0351/);
    expect(await counts()).toEqual(before);
    const v = await vary(c.contractId, 'haz-2-ok', '2026-09-15', '10500.00');
    expect(v).toMatchObject({ changeTax: '50.0000' });
    expect(v.entryId).not.toBeNull();
  });
});

describe('SS-PLAT-301: a variation’s GST is the corrected GST minus the GST attributed (DL-1361, GP-060)', () => {
  it('SS-PLAT-301 two +0.05 variations on 10,000.00 post GP-060a (δ 0.01) and GP-060b (δ 0.00, coded line only); the final invoice is GP-060c with GST 1,000.01 [T-0292]', async () => {
    const c = await contract('2026-11-01', [
      ['2026-11-10', '3300.00'],
      ['2026-11-25', '3300.00'],
    ]);
    const a = await vary(c.contractId, 'gp060a', '2026-11-30', '10000.05');
    expect(a).toMatchObject({ changeNet: '0.0500', changeTax: '0.0100' });
    await expectGolden(a.entryId ?? '', 'GP-060a', c.contractId);
    const b = await vary(c.contractId, 'gp060b', '2026-12-03', '10000.10');
    expect(b).toMatchObject({ changeNet: '0.0500', changeTax: '0.0000' });
    expect(b.entryId).not.toBeNull();
    await expectGolden(b.entryId ?? '', 'GP-060b', c.contractId);
    expect(await contractOf(c.contractId)).toMatchObject({
      knownNet: '10000.1000',
      attributedTax: '1000.0100',
      unbilledTax: '400.0100',
    });
    expectLabels(await labels('2026-11-01', '2026-11-30'), {
      G1: '11000.0600',
      '1A': '1000.0100',
    });
    expectLabels(await labels('2026-12-01', '2026-12-02'), {});
    const inv = await finalise(c.contractId, {
      key: 'gp060c',
      date: '2026-12-15',
      amount: '10000.10',
    });
    expect(inv).toMatchObject({
      taxTotal: '1000.0100',
      grossTotal: '11000.1100',
      amountDue: '4400.1100',
      priceChange: null,
    });
    await expectGolden(inv.entryId, 'GP-060c', c.contractId);
    expectLabels(await labels('2026-12-01', '2026-12-31'), { G1: '0.0500' });
    expect(await contractBalance('CUSTOMER_PREPAYMENTS', c.contractId)).toBe('0.0000');
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
  });

  it('SS-PLAT-301 a ±0.04 change posts its coded line with tax 0.00 and no GST lines; BAS nets to the attribution [T-0292]', async () => {
    const c = await contract('2027-01-02', [['2027-01-05', '3300.00']]);
    const up = await vary(c.contractId, 'z-up', '2027-01-10', '10000.04');
    const down = await vary(c.contractId, 'z-down', '2027-01-12', '10000.00');
    for (const [v, sign] of [
      [up, 1],
      [down, -1],
    ] as const) {
      expect(v).toMatchObject({ changeNet: sign > 0 ? '0.0400' : '-0.0400', changeTax: '0.0000' });
      const rows = await linesOf(v.entryId ?? '');
      expect(rows.map((r) => [r.code, r.debit, r.credit, r.tax_code, r.tax_amount])).toEqual(
        sign > 0
          ? [
              [codeOf['system:CUSTOMER_PREPAYMENTS'], '0.0400', '0.0000', null, null],
              [codeOf['system:CUSTOMER_PREPAYMENTS'], '0.0000', '0.0400', 'GST', '0.0000'],
            ]
          : [
              [codeOf['system:CUSTOMER_PREPAYMENTS'], '0.0400', '0.0000', 'GST', '0.0000'],
              [codeOf['system:CUSTOMER_PREPAYMENTS'], '0.0000', '0.0400', null, null],
            ],
      );
    }
    expect(await contractOf(c.contractId)).toMatchObject({ attributedTax: '1000.0000' });
    expectLabels(await labels('2027-01-01', '2027-01-31'), { G1: '11000.0000', '1A': '1000.0000' });
  });

  it('SS-PLAT-301 a price change on the final invoice (GP-045b) carries round(10% × final net) − the attributed GST [T-0292]', async () => {
    const c = await contract('2027-02-01', [['2027-02-02', '3300.00']]);
    const v = await vary(c.contractId, 'fin-chg-var', '2027-02-05', '10000.05');
    expect(v.changeTax).toBe('0.0100');
    const inv = await finalise(c.contractId, {
      key: 'fin-chg',
      date: '2027-02-20',
      amount: '10000.10',
      priceChange: { variationDate: '2027-02-20', reason: 'Extra agreed on completion' },
    });
    expect(inv).toMatchObject({
      netTotal: '10000.1000',
      taxTotal: '1000.0100',
      grossTotal: '11000.1100',
    });
    expect(await contractBalance('GST_ATTRIBUTED_UNBILLED', c.contractId)).toBe('0.0000');
    expectLabels(await labels('2027-02-01', '2027-02-28'), { G1: '11000.1100', '1A': '1000.0100' });
  });
});

describe('SS-PLAT-302: variations in BAS preparation, journal lists and locked periods (DL-1362)', () => {
  it('SS-PLAT-302 single-supply BAS preparation lists the variations dated in the period, posted or not, with the adjustment-note flag [T-0292]', async () => {
    const nov = await variationsIn('2026-11-01', '2026-11-30');
    expect(nov).toEqual([
      expect.objectContaining({
        variationDate: '2026-11-30',
        previousNet: '10000.0000',
        variedNet: '10000.0500',
        changeNet: '0.0500',
        changeTax: '0.0100',
        entryId: expect.any(String),
        adjustmentNote: false,
        reason: 'Scope agreed with the customer',
      }),
    ]);
    expect((await variationsIn('2026-12-01', '2026-12-31')).map((v) => v.changeTax)).toEqual([
      '0.0000',
    ]);
    const sep = await variationsIn('2026-09-01', '2026-09-30');
    expect(sep.map((v) => [v.variationDate, v.changeNet, v.changeTax, v.entryId === null])).toEqual(
      [
        ['2026-09-10', '2000.0000', '0.0000', true],
        ['2026-09-15', '500.0000', '50.0000', false],
      ],
    );
    expect(sep.every((v) => v.reference.startsWith('FUP-') && v.partyId === acme)).toBe(true);
    const jul = await variationsIn('2026-07-01', '2026-07-31');
    expect(
      jul
        .filter((v) => v.changeTax.startsWith('-'))
        .map((v) => [v.variationDate, v.adjustmentNote]),
    ).toEqual([['2026-07-14', true]]);
  });

  it('SS-PLAT-302 every line of a variation entry carries a "Contract variation" memo that GL detail shows [T-0292]', async () => {
    const [inc] = await variationsIn('2026-11-01', '2026-11-30');
    const [dec] = (await variationsIn('2026-07-01', '2026-07-31')).filter((v) =>
      v.changeTax.startsWith('-'),
    );
    const memos = async (entryId: string, date: string) =>
      (
        await f.inTenant((trx) =>
          ledgerDetail(trx, { companyId: f.companyId, from: date, to: date }),
        )
      ).lines
        .filter((l) => l.entryId === entryId)
        .sort((x, y) => x.lineNo - y.lineNo)
        .map((l) => l.memo);
    expect(await memos(inc?.entryId ?? '', '2026-11-30')).toEqual([
      'Contract variation: varied consideration not yet received',
      'Contract variation: GST attributed, not yet received',
      'Contract variation: price increase attributed',
      'Contract variation: GST on the price increase',
    ]);
    expect(await memos(dec?.entryId ?? '', '2026-07-14')).toEqual([
      'Contract variation: price reduction',
      'Contract variation: GST on the price reduction',
      'Contract variation: consideration never to be received',
      'Contract variation: attributed GST no longer to be received',
    ]);
  });

  it('SS-PLAT-302 in an AR-locked period a variation that posts is refused PERIOD_LOCKED with nothing written; one that posts nothing is accepted [T-0292]', async () => {
    const attributed = await contract('2026-10-01', [['2026-10-02', '3300.00']]);
    const unattributed = await contract('2026-10-01');
    await f.inTenant(async (trx) => {
      const period = await findPeriod(trx, f.companyId, '2026-10-15');
      await setPeriodStatus(trx, {
        periodId: period?.id ?? '',
        status: 'ar_locked',
        actorId: admin,
      });
    });
    const before = await counts();
    expect(
      await refusal(vary(attributed.contractId, 'lock-1', '2026-10-20', '10500.00')),
    ).toMatchObject({
      code: 'PERIOD_LOCKED',
    });
    expect(await counts()).toEqual(before);
    expect(await contractOf(attributed.contractId)).toMatchObject({ knownNet: '10000.0000' });
    const v = await vary(unattributed.contractId, 'lock-2', '2026-10-20', '10500.00');
    expect(v).toMatchObject({ entryId: null, changeTax: '0.0000' });
    expect(await contractOf(unattributed.contractId)).toMatchObject({ knownNet: '10500.0000' });
  });
});
