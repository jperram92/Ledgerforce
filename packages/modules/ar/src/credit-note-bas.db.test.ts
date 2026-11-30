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
 * quarterly (kept ato_adjustment) from 2027-04-01.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { approvedTables, parsePostings, type GoldenJournal } from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveCreditNote, createCreditNote } from './credit-notes.ts';
import { approveInvoice, createDraftInvoice, type DocumentOutbox } from './invoices.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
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
 * every tax code including the GST collected line's; for an Approved GST table the base lines
 * carry GST and the GST collected line is uncoded (the code's GP-005 shape).
 */
async function expectGolden(entryId: string | null, id: string) {
  expect(entryId, id).not.toBeNull();
  const t = golden(id);
  const rows = await linesOf(entryId ?? '');
  expect(rows, id).toHaveLength(t.lines.length);
  const gp058 = id.startsWith('GP-058');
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
    for (const [effectiveFrom, gstBasis, basFrequency, creditNoteBas] of [
      ['2026-07-01', 'accrual', 'monthly', 'ato_adjustment'],
      ['2027-02-01', 'accrual', 'monthly', 'net'],
      ['2027-03-01', 'cash', 'monthly', 'ato_adjustment'],
      ['2027-04-01', 'accrual', 'quarterly', undefined],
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
