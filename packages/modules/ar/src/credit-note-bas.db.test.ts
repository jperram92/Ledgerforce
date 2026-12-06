/**
 * SS-PLAT-252: under `credit_note_bas = ato_adjustment` the adjustment documents post GP-058 (base
 * and GST collected lines coded GST-ADJ) when the GST they adjust was attributed in an earlier BAS
 * period; otherwise the Approved GST coding (T-0283, ADR-0124, RQ-0212, DL-1201…DL-1204), against
 * a real PostgreSQL as lf_app through the production paths: credit notes (GP-029/GP-058a),
 * single-supply cancellation and refund (GP-044a/c/d, GP-058b), final-invoice price change
 * (GP-045b/c, GP-058c) and contract variation (GP-057a/b, GP-058d).
 *
 * Tax settings (inside the fixture's FY2027): accruals monthly ato_adjustment from 2026-07-01;
 * accruals monthly net from 2027-02-01; cash monthly ato_adjustment from 2027-03-01; accruals
 * quarterly (kept ato_adjustment) from 2027-04-01; cash monthly ato_adjustment from 2027-07-01 in
 * the fixture's added FY2028 (T-0312).
 *
 * SS-PLAT-258 (T-0301, RQ-0213, GP-059): a credit note on the final invoice of an attributed
 * single supply is dated by the earlier of the invoice entry date and the contract's attribution.
 * T-0312 (DL-1295, review finding 4): a GP-022a final invoice — accruals with its attributing
 * receipt reversed, or the cash basis — attributes its own GST, so its credit keeps GP-005.
 *
 * SS-PLAT-272 (T-0312, DL-1296, GP-059 Documents): the credit note names the contract's GST
 * attribution it adjusts (contract reference and attribution date) when the credited invoice
 * finalises an attributed accruals contract; every other credit note names none.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { approvedTables, parsePostings, type GoldenJournal } from '@ledgerforce/ledger/golden';
import { generateFiscalYear } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveCreditNote, createCreditNote, getCreditNote } from './credit-notes.ts';
import { approveInvoice, createDraftInvoice, type DocumentOutbox } from './invoices.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { reverseSingleSupplyReceipt } from './single-supply-reversal.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from './single-supply-cancel.ts';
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
let checker = '';
let bank = '';
let services = '';
let subscriptions = '';
const outbox: DocumentOutbox = { publish: async () => {} };
const codeOf: Record<string, string> = {};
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
}

const linesOf = (entryId: string) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<StoredLine>`
          SELECT a.code, l.debit::text, l.credit::text, l.party_id::text, tc.code AS tax_code,
                 l.tax_amount::text
            FROM app.journal_line l
            JOIN app.account a ON a.id = l.account_id
            LEFT JOIN app.tax_code tc ON tc.id = l.tax_code_id
           WHERE l.entry_id = ${entryId}::uuid ORDER BY l.line_no`.execute(trx)
      ).rows,
  );

/**
 * The entry equals the golden table line for line — account, amounts, party — and, for GP-058,
 * every tax code including the GST collected line's (GP-059 too); for an Approved GST table the base lines
 * carry GST and the GST collected line is uncoded (the code's GP-005 shape).
 */
async function expectGolden(entryId: string | null, id: string) {
  expect(entryId, id).not.toBeNull();
  const t = golden(id);
  const rows = await linesOf(entryId ?? '');
  expect(rows, id).toHaveLength(t.lines.length);
  // GP-058 and GP-059 (T-0301) state the GST collected line's code (GST-ADJ).
  const gp058 = id.startsWith('GP-058') || id === 'GP-059';
  t.lines.forEach((g, i) => {
    const r = rows[i];
    const at = `${id} line ${String(i + 1)} (${g.binding})`;
    expect(r?.code, at).toBe(codeOf[g.binding]);
    expect(r?.debit, at).toBe(money(g.debit || '0'));
    expect(r?.credit, at).toBe(money(g.credit || '0'));
    expect(r?.party_id ?? null, at).toBe(g.party ? acme : null);
    const taxLine = g.binding.startsWith('tax:');
    if (taxLine) expect(r?.tax_code ?? null, at).toBe(gp058 ? g.taxCode : null);
    else expect(r?.tax_code ?? null, at).toBe(g.taxAmount ? g.taxCode : null);
    if (g.taxAmount && !taxLine) {
      expect(r?.tax_amount, at).toBe(money(g.taxAmount.replace(/^[-−]/, '')));
    }
  });
}

async function gp001Invoice(date: string) {
  return f.inTenant(async (trx) => {
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: acme,
        issueDate: date,
        lines: [
          {
            productProfileId: services,
            description: 'Professional services',
            quantity: '1',
            unitPrice: '1000.00',
          },
          {
            productProfileId: subscriptions,
            description: 'Subscription',
            quantity: '1',
            unitPrice: '250.00',
          },
        ],
      },
      { outbox },
    );
    return approveInvoice(trx, { companyId: f.companyId, invoiceId: d.invoiceId }, { outbox });
  });
}

async function creditNote(invoiceDate: string, issueDate: string) {
  const inv = await gp001Invoice(invoiceDate);
  return f.inTenant(async (trx) => {
    const d = await createCreditNote(trx, {
      companyId: f.companyId,
      invoiceId: inv.invoiceId,
      issueDate,
      reasonCode: 'scope_reduction',
      lines: [{ invoiceLineNo: 1, amount: '200.00' }],
    });
    return approveCreditNote(trx, { companyId: f.companyId, creditNoteId: d.creditNoteId });
  });
}

let seq = 0;
async function contract(receipts: readonly (readonly [string, string])[], date = '2026-11-01') {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `CNB-${String(n)}`,
      contractDate: date,
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: `cnb-contract-${String(n)}`,
    }),
  );
  for (const [i, [d, gross]] of receipts.entries()) {
    await f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        receiptDate: d,
        gross,
        depositTo: { accountId: bank },
        idempotencyKey: `cnb-${String(n)}-r${String(i)}`,
      }),
    );
  }
  return c.contractId;
}

const GP040: readonly (readonly [string, string])[] = [
  ['2026-11-10', '3300.00'],
  ['2026-11-25', '3300.00'],
];

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000028303');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-11-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  subscriptions = profiles.productProfiles.get('SUBSCRIPTION') ?? '';
  owner = await f.addUser('owner');
  checker = await f.addUser('owner');
  bank = f.acct['1010'] ?? '';
  await f.inTenant(async (trx) => {
    // T-0312: FY2028 for the cash-basis contract of SS-PLAT-258 (July–September 2027).
    await generateFiscalYear(trx, { companyId: f.companyId, convention: 'AU', startYear: 2027 });
    for (const [effectiveFrom, gstBasis, basFrequency, creditNoteBas] of [
      ['2026-07-01', 'accrual', 'monthly', 'ato_adjustment'],
      ['2027-02-01', 'accrual', 'monthly', 'net'],
      ['2027-03-01', 'cash', 'monthly', 'ato_adjustment'],
      ['2027-04-01', 'accrual', 'quarterly', undefined],
      // T-0312: a cash-basis monthly ato_adjustment period for the SS-PLAT-258 cash contract.
      ['2027-07-01', 'cash', 'monthly', 'ato_adjustment'],
    ] as const) {
      await setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom,
        gstBasis,
        basFrequency,
        ...(creditNoteBas ? { creditNoteBas } : {}),
      });
    }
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

describe('SS-PLAT-252: later-period adjustments post GP-058 under credit_note_bas = ato_adjustment', () => {
  it('SS-PLAT-252 a credit note in a later month than its invoice posts GP-058a (revenue and GST collected GST-ADJ); in the same month it posts the GP-005 coding [T-0283]', async () => {
    const later = await creditNote('2026-11-05', '2027-01-20');
    await expectGolden(later.entryId, 'GP-058a');
    const same = await creditNote('2027-01-05', '2027-01-20');
    await expectGolden(same.entryId, 'GP-005');
  });

  it('SS-PLAT-252 a quarterly lodger crediting inside the quarter, a net company and a cash-basis company keep the GP-005 coding [T-0283]', async () => {
    await expectGolden((await creditNote('2027-04-05', '2027-05-20')).entryId, 'GP-005');
    await expectGolden((await creditNote('2027-01-05', '2027-02-20')).entryId, 'GP-005');
    await expectGolden((await creditNote('2027-02-05', '2027-03-20')).entryId, 'GP-005');
  });

  it('SS-PLAT-252 a cancellation with the refund agreed in a later month than the attribution posts GP-058b; in the attribution month it posts GP-044a [T-0283]', async () => {
    // GP-044a follows GP-040a only (3,300.00 received).
    const later = await contract(GP040.slice(0, 1));
    const cancelled = await f.inTenant((trx) =>
      cancelSingleSupply(trx, {
        companyId: f.companyId,
        contractId: later,
        cancelDate: '2026-12-05',
        refund: 'agreed',
        reason: 'Project cancelled by agreement',
        idempotencyKey: 'cnb-cancel-later',
        createdBy: owner,
      }),
    );
    await expectGolden(cancelled.entryId, 'GP-058b');
    const same = await contract(GP040.slice(0, 1));
    const sameMonth = await f.inTenant((trx) =>
      cancelSingleSupply(trx, {
        companyId: f.companyId,
        contractId: same,
        cancelDate: '2026-11-28',
        refund: 'agreed',
        reason: 'Project cancelled by agreement',
        idempotencyKey: 'cnb-cancel-same',
        createdBy: owner,
      }),
    );
    await expectGolden(sameMonth.entryId, 'GP-044a');
  });

  it('SS-PLAT-252 an undecided cancellation and the later refund (GP-044c/d) code their coded and GST collected lines GST-ADJ [T-0283]', async () => {
    const c = await contract([['2026-11-10', '3300.00']]);
    const cancelled = await f.inTenant((trx) =>
      cancelSingleSupply(trx, {
        companyId: f.companyId,
        contractId: c,
        cancelDate: '2026-12-05',
        refund: 'undecided',
        reason: 'Project cancelled, refund under discussion',
        idempotencyKey: 'cnb-cancel-undecided',
        createdBy: owner,
      }),
    );
    const refunded = await f.inTenant((trx) =>
      refundCancelledSingleSupply(trx, {
        companyId: f.companyId,
        contractId: c,
        refundDate: '2027-01-20',
        payFrom: { accountId: bank },
        reason: 'Refund agreed',
        createdBy: owner,
        approvedBy: checker,
        idempotencyKey: 'cnb-refund',
      }),
    );
    const codes = async (entryId: string | null) =>
      (await linesOf(entryId ?? '')).map((r) => [r.code, r.debit, r.credit, r.tax_code]);
    const prepay = codeOf['system:CUSTOMER_PREPAYMENTS'];
    const gst = codeOf['system:GST_COLLECTED'];
    expect(await codes(cancelled.entryId)).toEqual([
      [prepay, '7000.0000', '0.0000', 'GST-ADJ'],
      [gst, '700.0000', '0.0000', 'GST-ADJ'],
      [prepay, '0.0000', '7000.0000', null],
      [codeOf['system:GST_ATTRIBUTED_UNBILLED'], '0.0000', '700.0000', null],
    ]);
    expect(await codes(refunded.entryId)).toEqual([
      [prepay, '3000.0000', '0.0000', 'GST-ADJ'],
      [gst, '300.0000', '0.0000', 'GST-ADJ'],
      ['1010', '0.0000', '3300.0000', null],
    ]);
  });

  it('SS-PLAT-252 a final invoice reducing the price in a later month posts GP-058c; an increase codes its change and GST lines GST-ADJ (GP-045b lines 4 and 6) [T-0283]', async () => {
    const down = await contract(GP040);
    const reduced = await f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: f.companyId,
          contractId: down,
          invoiceDate: '2026-12-15',
          lines: [
            { description: 'Project completed', productProfileId: services, amount: '9500.00' },
          ],
          priceChange: { variationDate: '2026-12-15', reason: 'Scope reduced at handover' },
          idempotencyKey: 'cnb-final-down',
          createdBy: owner,
        },
        { outbox },
      ),
    );
    await expectGolden(reduced.entryId, 'GP-058c');
    const up = await contract(GP040);
    const increased = await f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: f.companyId,
          contractId: up,
          invoiceDate: '2026-12-15',
          lines: [
            { description: 'Project completed', productProfileId: services, amount: '10500.00' },
          ],
          priceChange: {
            variationDate: '2026-12-15',
            reason: 'Additional scope agreed at handover',
          },
          idempotencyKey: 'cnb-final-up',
          createdBy: owner,
        },
        { outbox },
      ),
    );
    const rows = await linesOf(increased.entryId);
    expect(rows.map((r) => r.tax_code)).toEqual([
      null,
      null,
      null,
      'GST-ADJ',
      null,
      'GST-ADJ',
      null,
    ]);
    expect(rows[3]).toMatchObject({ credit: '500.0000', tax_amount: '50.0000' });
  });

  it('SS-PLAT-252 a variation increasing the price in a later month posts GP-058d; a decrease codes GST-ADJ too; in the attribution month GP-057a keeps GST [T-0283]', async () => {
    const vary = (contractId: string, variationDate: string, variedNet: string, key: string) =>
      f.inTenant((trx) =>
        recordSingleSupplyVariation(trx, {
          companyId: f.companyId,
          contractId,
          variationDate,
          variedNet,
          reason: 'Scope changed by agreement',
          idempotencyKey: key,
          createdBy: owner,
        }),
      );
    await expectGolden(
      (await vary(await contract(GP040), '2026-12-03', '10500.00', 'v-up')).entryId,
      'GP-058d',
    );
    const down = await vary(await contract(GP040), '2026-12-03', '9500.00', 'v-down');
    expect((await linesOf(down.entryId ?? '')).map((r) => r.tax_code)).toEqual([
      'GST-ADJ',
      'GST-ADJ',
      null,
      null,
    ]);
    await expectGolden(
      (await vary(await contract(GP040), '2026-11-30', '10500.00', 'v-same')).entryId,
      'GP-057a',
    );
  });
});

describe('SS-PLAT-258: a credit note on a single-supply final invoice is dated by the contract attribution', () => {
  async function finalInvoice(contractId: string, invoiceDate: string, key: string) {
    return f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: f.companyId,
          contractId,
          invoiceDate,
          lines: [
            { description: 'Project completed', productProfileId: services, amount: '10000.00' },
          ],
          idempotencyKey: key,
          createdBy: owner,
        },
        { outbox },
      ),
    );
  }
  const creditOn = (invoiceId: string, issueDate: string) =>
    f.inTenant(async (trx) => {
      const d = await createCreditNote(trx, {
        companyId: f.companyId,
        invoiceId,
        issueDate,
        reasonCode: 'price_concession',
        lines: [{ invoiceLineNo: 1, amount: '500.00' }],
      });
      return approveCreditNote(trx, { companyId: f.companyId, creditNoteId: d.creditNoteId });
    });

  it('SS-PLAT-258 GST attributed in November, final invoice 15 Dec, credit note 20 Dec posts GP-059 (revenue and GST collected GST-ADJ, 1B) [T-0301]', async () => {
    const c = await contract(GP040);
    const inv = await finalInvoice(c, '2026-12-15', 'cnb-final-credit');
    await expectGolden(inv.entryId, 'GP-045a');
    const cn = await creditOn(inv.invoiceId, '2026-12-20');
    await expectGolden(cn.entryId, 'GP-059');
  });

  it('SS-PLAT-258 a quarterly lodger whose attribution, final invoice and credit note share a quarter keeps the GP-005 coding [T-0301]', async () => {
    const c = await contract(
      [
        ['2027-04-10', '3300.00'],
        ['2027-04-25', '3300.00'],
      ],
      '2027-04-01',
    );
    const inv = await finalInvoice(c, '2027-05-15', 'cnb-final-credit-q');
    const cn = await creditOn(inv.invoiceId, '2027-05-20');
    const rows = await linesOf(cn.entryId ?? '');
    expect(rows.map((r) => [r.debit, r.credit, r.tax_code])).toEqual([
      ['500.0000', '0.0000', 'GST'],
      ['50.0000', '0.0000', null],
      ['0.0000', '550.0000', null],
    ]);
  });
  /** GP-005 coding of a 500.00 credit on line 1 (revenue coded GST; GST collected uncoded). */
  const GP005_500 = [
    ['500.0000', '0.0000', 'GST'],
    ['50.0000', '0.0000', null],
    ['0.0000', '550.0000', null],
  ];
  const coding = async (entryId: string | null) =>
    (await linesOf(entryId ?? '')).map((r) => [r.debit, r.credit, r.tax_code]);

  it('SS-PLAT-258 an accruals contract whose November attributing receipt was reversed in November gets a GP-022a final invoice on 15 Dec; its credit note of 20 Dec keeps the GP-005 coding, not GP-059 [T-0312]', async () => {
    const c = await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: acme,
        reference: 'CNB-REV',
        contractDate: '2026-11-01',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'cnb-rev-contract',
      }),
    );
    const receipt = await f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        receiptDate: '2026-11-10',
        gross: '3300.00',
        depositTo: { accountId: bank },
        idempotencyKey: 'cnb-rev-r0',
      }),
    );
    const reversal = await f.inTenant((trx) =>
      reverseSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        receiptId: receipt.receiptId,
        reversalDate: '2026-11-20',
        reason: 'Payment dishonoured',
        idempotencyKey: 'cnb-rev-reversal',
        createdBy: owner,
      }),
    );
    expect(reversal.unattributes).toBe(true);
    const inv = await finalInvoice(c.contractId, '2026-12-15', 'cnb-final-rev');
    const cn = await creditOn(inv.invoiceId, '2026-12-20');
    // The stale November attribution must not date the December credit (review finding 4).
    expect(await coding(cn.entryId)).toEqual(GP005_500);
    // GP-022a: the final invoice attributes its own GST (revenue coded GST, tax 1,000.00).
    const invRows = await linesOf(inv.entryId);
    expect(
      invRows.filter((r) => r.tax_code !== null).map((r) => [r.tax_code, r.tax_amount]),
    ).toEqual([['GST', '1000.0000']]);
  });

  it('SS-PLAT-258 a cash-basis contract (receipts July, GP-022a final invoice 15 Aug) keeps the GP-005 coding for a credit note in the invoice month and in a later month [T-0312]', async () => {
    const c = await contract(
      [
        ['2027-07-10', '3300.00'],
        ['2027-07-25', '3300.00'],
      ],
      '2027-07-01',
    );
    const inv = await finalInvoice(c, '2027-08-15', 'cnb-final-cash');
    const same = await creditOn(inv.invoiceId, '2027-08-20');
    expect(await coding(same.entryId)).toEqual(GP005_500);
    const later = await creditOn(inv.invoiceId, '2027-09-20');
    expect(await coding(later.entryId)).toEqual(GP005_500);
  });
});

describe('SS-PLAT-272: the credit note names the contract GST attribution it adjusts (GP-059 Documents)', () => {
  const finalise = (contractId: string, invoiceDate: string, key: string) =>
    f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: f.companyId,
          contractId,
          invoiceDate,
          lines: [
            { description: 'Project completed', productProfileId: services, amount: '10000.00' },
          ],
          idempotencyKey: key,
          createdBy: owner,
        },
        { outbox },
      ),
    );
  const draftOn = (invoiceId: string, issueDate: string) =>
    f.inTenant((trx) =>
      createCreditNote(trx, {
        companyId: f.companyId,
        invoiceId,
        issueDate,
        reasonCode: 'price_concession',
        lines: [{ invoiceLineNo: 1, amount: '500.00' }],
      }),
    );

  it('SS-PLAT-272 a credit note on the GP-045a final invoice of a contract attributed on 2026-11-10 names the contract and 2026-11-10, as a draft and once posted [T-0312]', async () => {
    const c = await contract(GP040);
    const reference = (
      await f.inTenant((trx) =>
        sql<{ reference: string }>`
            SELECT reference FROM app.single_supply_contract WHERE id = ${c}::uuid`.execute(trx),
      )
    ).rows[0]?.reference;
    const inv = await finalise(c, '2026-12-15', 'cnb-doc-final');
    const draft = await draftOn(inv.invoiceId, '2026-12-20');
    const expected = { contractReference: reference, attributionDate: '2026-11-10' };
    expect(draft.contractAttribution).toEqual(expected);
    const posted = await f.inTenant((trx) =>
      approveCreditNote(trx, { companyId: f.companyId, creditNoteId: draft.creditNoteId }),
    );
    expect(posted.contractAttribution).toEqual(expected);
    const read = await f.inTenant((trx) => getCreditNote(trx, f.companyId, draft.creditNoteId));
    expect(read.contractAttribution).toEqual(expected);
  });

  it('SS-PLAT-272 an ordinary invoice and a GP-022a final invoice (attributing receipt reversed) name no contract attribution [T-0312]', async () => {
    const ordinary = await creditNote('2026-12-05', '2026-12-20');
    expect(ordinary.contractAttribution).toBeNull();
    const c = await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: acme,
        reference: 'CNB-DOC-REV',
        contractDate: '2026-11-01',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'cnb-doc-rev-contract',
      }),
    );
    const receipt = await f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        receiptDate: '2026-11-10',
        gross: '3300.00',
        depositTo: { accountId: bank },
        idempotencyKey: 'cnb-doc-rev-r0',
      }),
    );
    await f.inTenant((trx) =>
      reverseSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        receiptId: receipt.receiptId,
        reversalDate: '2026-11-20',
        reason: 'Payment dishonoured',
        idempotencyKey: 'cnb-doc-rev-reversal',
        createdBy: owner,
      }),
    );
    const inv = await finalise(c.contractId, '2026-12-15', 'cnb-doc-final-rev');
    expect((await draftOn(inv.invoiceId, '2026-12-20')).contractAttribution).toBeNull();
  });
});

describe('SS-PLAT-259: a cancellation whose GST rounds to 0.00 keeps the taxable coding (DL-1207)', () => {
  async function tinyContract(key: string) {
    const c = await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: acme,
        reference: `CNB-TINY-${key}`,
        contractDate: '2026-11-01',
        knownNet: '0.04',
        confirmedBy: owner,
        idempotencyKey: `cnb-tiny-${key}`,
      }),
    );
    await f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        receiptDate: '2026-11-10',
        gross: '0.02',
        depositTo: { accountId: bank },
        idempotencyKey: `cnb-tiny-${key}-r0`,
      }),
    );
    return c.contractId;
  }
  const cancel = (contractId: string, refund: 'agreed' | 'undecided', key: string) =>
    f.inTenant((trx) =>
      cancelSingleSupply(trx, {
        companyId: f.companyId,
        contractId,
        cancelDate: '2026-12-05',
        refund,
        reason: 'Project cancelled',
        idempotencyKey: key,
        createdBy: owner,
      }),
    );

  for (const refund of ['agreed', 'undecided'] as const) {
    it(`SS-PLAT-259 a few-cent contract cancelled in a later month (refund ${refund}) codes its base line GST with tax 0.00, never GST-ADJ [T-0301]`, async () => {
      const c = await tinyContract(refund);
      const cancelled = await cancel(c, refund, `cnb-tiny-cancel-${refund}`);
      const rows = await linesOf(cancelled.entryId ?? '');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0]).toMatchObject({
        code: codeOf['system:CUSTOMER_PREPAYMENTS'],
        tax_code: 'GST',
        tax_amount: '0.0000',
      });
      expect(rows.map((r) => r.tax_code)).not.toContain('GST-ADJ');
    });
  }
});
