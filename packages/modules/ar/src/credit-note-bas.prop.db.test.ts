/**
 * SS-PLAT-253: GST payable is identical under both credit-note BAS presentations (T-0283,
 * ADR-0124, GP-029/GP-058a), property over random invoice and credit amounts through the
 * production path (createDraftInvoice/approveInvoice, createCreditNote/approveCreditNote), against
 * a real PostgreSQL as lf_app. Default numRuns (100), never lowered.
 *
 * Tax settings: accruals monthly net from 2026-07-01, ato_adjustment from 2027-02-01. Each run
 * posts two equal invoices on 2026-11-05 and credits one on 2027-01-20 (net) and the other on
 * 2027-02-20 (ato_adjustment); the change of each day's labels is compared.
 *
 * T-0301 (review minor 6, DL-1259): a second property credits two-line invoices (professional
 * services and subscription) on both lines, so a line whose GST rounds to 0.00 keeps its code
 * (DL-1207) while the other is coded GST-ADJ.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { Money } from '@ledgerforce/shared/money';
import { basLabels, setTaxSettings } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import fc from 'fast-check';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveCreditNote, createCreditNote } from './credit-notes.ts';
import { approveInvoice, createDraftInvoice, type DocumentOutbox } from './invoices.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let acme = '';
let services = '';
let subscriptions = '';
const outbox: DocumentOutbox = { publish: async () => {} };

/** NUMERIC(19,4) text of a Decimal (no float formatting). */
const text = (d: Decimal) => Money.of(d, 'AUD').toNumericString();
/** An integer number of cents as a 2-decimal amount string (string operations only). */
const cents = (n: number) => {
  const s = String(n).padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
};

const day = (d: string) =>
  f.inTenant((trx) => basLabels(trx, { companyId: f.companyId, basis: 'accrual', from: d, to: d }));

async function invoiceAndCredit(price: string, credit: string, creditDate: string) {
  return f.inTenant(async (trx) => {
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: acme,
        issueDate: '2026-11-05',
        lines: [
          { productProfileId: services, description: 'Services', quantity: '1', unitPrice: price },
        ],
      },
      { outbox },
    );
    const inv = await approveInvoice(
      trx,
      { companyId: f.companyId, invoiceId: d.invoiceId },
      { outbox },
    );
    const cn = await createCreditNote(trx, {
      companyId: f.companyId,
      invoiceId: inv.invoiceId,
      issueDate: creditDate,
      reasonCode: 'price_concession',
      lines: [{ invoiceLineNo: 1, amount: credit }],
    });
    return approveCreditNote(trx, { companyId: f.companyId, creditNoteId: cn.creditNoteId });
  });
}

const delta = (after: Record<string, string>, before: Record<string, string>, l: string) =>
  new Decimal(after[l] ?? '0').minus(before[l] ?? '0');

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000028305');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-11-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  subscriptions = profiles.productProfiles.get('SUBSCRIPTION') ?? '';
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      creditNoteBas: 'net',
    });
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2027-02-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      creditNoteBas: 'ato_adjustment',
    });
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-253: GST payable is identical under net and ato_adjustment', () => {
  it('SS-PLAT-253 for random invoice and credit amounts 1A − 1B moves by −GST under both settings; ato_adjustment leaves G1 and 1A and puts the GST at 1B (a zero-GST credit keeps GP-005, DL-1207) [T-0283]', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .integer({ min: 1, max: 5_000_000 })
          .chain((price) => fc.tuple(fc.constant(price), fc.integer({ min: 1, max: price }))),
        async ([price, credit]) => {
          const p = cents(price);
          const c = cents(credit);
          const netBefore = await day('2027-01-20');
          const netNote = await invoiceAndCredit(p, c, '2027-01-20');
          const netAfter = await day('2027-01-20');
          const atoBefore = await day('2027-02-20');
          const atoNote = await invoiceAndCredit(p, c, '2027-02-20');
          const atoAfter = await day('2027-02-20');

          const tax = new Decimal(netNote.tax);
          expect(atoNote.tax).toBe(netNote.tax);
          const payable = (a: Record<string, string>, b: Record<string, string>) =>
            delta(a, b, '1A').minus(delta(a, b, '1B'));
          expect(text(payable(netAfter, netBefore))).toBe(text(tax.negated()));
          expect(text(payable(atoAfter, atoBefore))).toBe(text(tax.negated()));
          // net: G1 −gross, 1A −GST; ato_adjustment: G1 and 1A unchanged, 1B +GST. A credit whose
          // GST rounds to 0.00 adjusts no GST, so it keeps the GP-005 coding (DL-1207): G1 −gross.
          expect(text(delta(netAfter, netBefore, 'G1'))).toBe(
            text(new Decimal(netNote.gross).negated()),
          );
          expect(text(delta(atoAfter, atoBefore, 'G1'))).toBe(
            tax.isZero() ? text(new Decimal(atoNote.gross).negated()) : '0.0000',
          );
          expect(text(delta(atoAfter, atoBefore, '1A'))).toBe('0.0000');
          expect(text(delta(atoAfter, atoBefore, '1B'))).toBe(text(tax));
        },
      ),
    );
  }, 600_000);
});

/** Two-line invoice on 2026-11-05 credited on both lines on `creditDate`. */
async function twoLineInvoiceAndCredit(
  prices: readonly [string, string],
  credits: readonly [string, string],
  creditDate: string,
) {
  return f.inTenant(async (trx) => {
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: acme,
        issueDate: '2026-11-05',
        lines: [
          {
            productProfileId: services,
            description: 'Services',
            quantity: '1',
            unitPrice: prices[0],
          },
          {
            productProfileId: subscriptions,
            description: 'Subscription',
            quantity: '1',
            unitPrice: prices[1],
          },
        ],
      },
      { outbox },
    );
    const inv = await approveInvoice(
      trx,
      { companyId: f.companyId, invoiceId: d.invoiceId },
      { outbox },
    );
    const cn = await createCreditNote(trx, {
      companyId: f.companyId,
      invoiceId: inv.invoiceId,
      issueDate: creditDate,
      reasonCode: 'price_concession',
      lines: [
        { invoiceLineNo: 1, amount: credits[0] },
        { invoiceLineNo: 2, amount: credits[1] },
      ],
    });
    const posted = await approveCreditNote(trx, {
      companyId: f.companyId,
      creditNoteId: cn.creditNoteId,
    });
    // Gross of the credit-note lines whose GST rounds to 0.00: they keep their code (DL-1207).
    const zeroTaxGross = (
      await sql<{ g: string }>`
        SELECT coalesce(sum(gross), 0)::text AS g FROM app.credit_note_line
         WHERE credit_note_id = ${cn.creditNoteId}::uuid AND tax = 0`.execute(trx)
    ).rows[0]?.g;
    return { ...posted, zeroTaxGross: zeroTaxGross ?? '0' };
  });
}

describe('SS-PLAT-253: two-line credit notes (T-0301)', () => {
  it('SS-PLAT-253 for random two-line invoices credited on both lines 1A − 1B moves by −GST under both settings; ato_adjustment keeps G1 only for lines whose GST rounds to 0.00 and puts the GST at 1B [T-0301]', async () => {
    const priceAndCredit = fc
      .integer({ min: 1, max: 2_000_000 })
      .chain((price) => fc.tuple(fc.constant(price), fc.integer({ min: 1, max: price })));
    await fc.assert(
      fc.asyncProperty(priceAndCredit, priceAndCredit, async ([p1, c1], [p2, c2]) => {
        const prices = [cents(p1), cents(p2)] as const;
        const credits = [cents(c1), cents(c2)] as const;
        const netBefore = await day('2027-01-20');
        const netNote = await twoLineInvoiceAndCredit(prices, credits, '2027-01-20');
        const netAfter = await day('2027-01-20');
        const atoBefore = await day('2027-02-20');
        const atoNote = await twoLineInvoiceAndCredit(prices, credits, '2027-02-20');
        const atoAfter = await day('2027-02-20');

        const tax = new Decimal(atoNote.tax);
        expect(atoNote.tax).toBe(netNote.tax);
        const payable = (a: Record<string, string>, b: Record<string, string>) =>
          delta(a, b, '1A').minus(delta(a, b, '1B'));
        expect(text(payable(netAfter, netBefore))).toBe(text(tax.negated()));
        expect(text(payable(atoAfter, atoBefore))).toBe(text(tax.negated()));
        expect(text(delta(netAfter, netBefore, 'G1'))).toBe(
          text(new Decimal(netNote.gross).negated()),
        );
        // ato_adjustment: every line with GST is GST-ADJ (G1 unchanged by it, 1B +GST); a line
        // whose GST is 0.00 stays taxable and still reduces G1 by its gross.
        expect(text(delta(atoAfter, atoBefore, 'G1'))).toBe(
          text(new Decimal(atoNote.zeroTaxGross).negated()),
        );
        expect(text(delta(atoAfter, atoBefore, '1A'))).toBe('0.0000');
        expect(text(delta(atoAfter, atoBefore, '1B'))).toBe(text(tax));
      }),
    );
  }, 900_000);
});
