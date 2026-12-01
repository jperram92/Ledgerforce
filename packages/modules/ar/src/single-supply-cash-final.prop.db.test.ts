/**
 * SS-PLAT-217 / T-0249 — cash-basis single-supply invariants after the final invoice (ADR-0089
 * R8, R11; GP-020 receipts applied by GP-022a/b; RQ-0192 Q5, RQ-0197), against a real PostgreSQL
 * as lf_app. Default numRuns (100), never lowered. Amounts are integer cents handled as Decimal;
 * nothing uses floating point. Expected GST is derived here independently: 10 % half-up of the
 * final price under the total-invoice rule (GP-023a), or the sum of 10 % half-up per line under
 * per-line rounding (GP-023b) — one property per company setting.
 *
 * Each run: a cash-basis contract, 1–4 receipts, the latest 0–n reversed last in, first out
 * (T-0231), and a final invoice at the contract price or a change agreed on the invoice date,
 * over one or two lines.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { Money } from '@ledgerforce/shared/money';
import { setTaxSettings } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import fc from 'fast-check';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentOutbox } from './invoices.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import { reverseSingleSupplyReceipt } from './single-supply-reversal.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let party = '';
let owner = '';
let services = '';
let subscriptions = '';
let run = 0;
let published = 0;
const outbox: DocumentOutbox = {
  publish: async () => {
    published += 1;
  },
};

const num = (c: Decimal) => Money.of(c.div(100), 'XXX').toNumericString();
const dec = (c: Decimal) => c.div(100).toString();
const toCents = (s: string | undefined) => new Decimal(s ?? '0').times(100);
/** 10 % of a cents amount, half-up, keeping the sign. */
const gstOf = (c: Decimal) => {
  const t = c.abs().plus(5).divToInt(10);
  return c.isNegative() ? t.neg() : t;
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000024901');
  const profiles = await seedBillingCompany(f);
  [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'PropCash',
    billDate: '2026-11-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  subscriptions = profiles.productProfiles.get('SUBSCRIPTION') ?? '';
  owner = await f.addUser('owner');
  await f.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'cash',
      basFrequency: 'quarterly',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

type Rounding = 'total_invoice' | 'per_line_2dp';

async function setRounding(rounding: Rounding) {
  await f.inTenant((trx) =>
    trx
      .updateTable('app.company')
      .set({ tax_rounding: rounding })
      .where('id', '=', f.companyId)
      .execute(),
  );
}

async function cashFinalProperty(rounding: Rounding) {
  await setRounding(rounding);
  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 2n, max: 10n ** 9n }),
      fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 1, max: 1000 }),
      fc.nat({ max: 4 }),
      fc.integer({ min: -999, max: 1000 }),
      fc.integer({ min: 0, max: 1000 }),
      async (netGen, weights, paidPermille, reverseGen, changePermille, splitPermille) => {
        run += 1;
        const net = new Decimal(netGen.toString());
        const total = net.plus(gstOf(net));
        // Receive a share of the contract total (at least one cent), split into receipts.
        const paid = Decimal.max(1, total.times(paidPermille).divToInt(1000));
        const receipts: Decimal[] = [];
        let left = paid;
        for (const [i, w] of weights.entries()) {
          if (left.lte(0)) break;
          const part =
            i === weights.length - 1 ? left : Decimal.max(1, left.times(w).divToInt(1000));
          const r = Decimal.min(part, left);
          receipts.push(r);
          left = left.minus(r);
        }
        if (left.gt(0)) receipts.push(left);
        const reversed = Math.min(reverseGen, receipts.length);
        const kept = receipts.slice(0, receipts.length - reversed);
        const received = kept.reduce((s, r) => s.plus(r), new Decimal(0));
        // A price change of −99.9 % … +100 % of the known net, final net ≥ 1 cent.
        const finalNet = Decimal.max(1, net.plus(net.times(changePermille).divToInt(1000)));
        const delta = finalNet.minus(net);
        const first = finalNet.times(splitPermille).divToInt(1000);
        const parts =
          first.gt(0) && first.lt(finalNet) ? [first, finalNet.minus(first)] : [finalNet];

        const k = await f.inTenant((trx) =>
          createSingleSupplyContract(trx, {
            companyId: f.companyId,
            partyId: party,
            reference: `PC-${String(run)}`,
            contractDate: '2026-11-01',
            knownNet: dec(net),
            confirmedBy: owner,
            idempotencyKey: `pc-contract-${String(run)}`,
          }),
        );
        const entries: string[] = [];
        const ids: string[] = [];
        for (const [i, r] of receipts.entries()) {
          const v = await f.inTenant((trx) =>
            recordSingleSupplyReceipt(trx, {
              companyId: f.companyId,
              contractId: k.contractId,
              receiptDate: '2026-11-15',
              gross: dec(r),
              depositTo: { accountId: f.acct['1010'] ?? '' },
              idempotencyKey: `pc-${String(run)}-${String(i)}`,
            }),
          );
          entries.push(v.entryId);
          ids.push(v.receiptId);
        }
        for (let i = receipts.length - 1; i >= kept.length; i--) {
          const v = await f.inTenant((trx) =>
            reverseSingleSupplyReceipt(trx, {
              companyId: f.companyId,
              receiptId: ids[i] ?? '',
              reversalDate: '2026-11-20',
              reason: 'Payment dishonoured',
              idempotencyKey: `pc-${String(run)}-rev-${String(i)}`,
            }),
          );
          entries.push(v.entryId);
        }
        const expectedTax =
          rounding === 'total_invoice'
            ? gstOf(finalNet)
            : parts.reduce((s, p) => s.plus(gstOf(p)), new Decimal(0));
        const gross = finalNet.plus(expectedTax);
        const before = published;
        const attempt = f.inTenant((trx) =>
          finaliseSingleSupply(
            trx,
            {
              companyId: f.companyId,
              contractId: k.contractId,
              invoiceDate: '2026-12-15',
              lines: parts.map((p, i) => ({
                description: `Completed ${String(i + 1)}`,
                productProfileId: i === 0 ? services : subscriptions,
                amount: dec(p),
              })),
              ...(delta.isZero()
                ? {}
                : {
                    priceChange: { variationDate: '2026-12-15', reason: 'Agreed at completion' },
                  }),
              idempotencyKey: `pc-final-${String(run)}`,
              createdBy: owner,
            },
            { outbox },
          ),
        );
        if (gross.lt(received)) {
          await expect(attempt).rejects.toMatchObject({ code: 'BELOW_CASH_RECEIVED' });
          expect(published).toBe(before);
          return;
        }
        const inv = await attempt;
        expect(published).toBe(before + 1);
        expect(inv.taxTotal).toBe(num(expectedTax));
        expect(inv.grossTotal).toBe(num(gross));
        expect(inv.receivedGross).toBe(num(received));
        expect(inv.amountDue).toBe(num(gross.minus(received)));
        expect(inv.priceChange?.adjustmentNote ?? null).toBeNull();
        expect(inv.applicationEntryId === null).toBe(received.isZero());
        entries.push(inv.entryId);
        if (inv.applicationEntryId) entries.push(inv.applicationEntryId);

        const r = await f.inTenant(
          async (trx) =>
            (
              await sql<{
                unbalanced: number;
                gst: string;
                liability: string;
                ar_open: string;
                line_tax: string;
              }>`
                  WITH l AS (
                    SELECT l.*, rb.role,
                           (${k.dimensionValueId}::uuid = ANY(s.value_ids)) AS on_contract
                      FROM app.journal_line l
                      JOIN app.dimension_set s ON s.id = l.dimension_set_id
                      LEFT JOIN app.account_role_binding rb ON rb.account_id = l.account_id
                     WHERE l.entry_id = ANY(${sql.val(entries)}::uuid[]))
                  SELECT
                    (SELECT count(*)::int FROM (SELECT entry_id FROM l GROUP BY entry_id
                       HAVING sum(debit) <> sum(credit)) u) AS unbalanced,
                    (SELECT coalesce(sum(credit - debit), 0) FROM l WHERE role = 'GST_COLLECTED')::text AS gst,
                    (SELECT coalesce(sum(credit - debit), 0) FROM l
                      WHERE role = 'CUSTOMER_PREPAYMENTS' AND on_contract)::text AS liability,
                    (SELECT coalesce(sum(open_amount), 0) FROM app.subledger_entry
                      WHERE entry_id IN (${inv.entryId}::uuid,
                                         ${inv.applicationEntryId ?? inv.entryId}::uuid))::text AS ar_open,
                    (SELECT coalesce(sum(tax), 0) FROM app.sales_invoice_line
                      WHERE invoice_id = ${inv.invoiceId}::uuid)::text AS line_tax`.execute(trx)
            ).rows[0],
        );
        const n4 = (s: string | undefined) => num(toCents(s));
        expect(r?.unbalanced).toBe(0);
        expect(n4(r?.gst)).toBe(num(expectedTax));
        expect(n4(r?.liability)).toBe('0.0000');
        expect(n4(r?.ar_open)).toBe(num(gross.minus(received)));
        expect(n4(r?.line_tax)).toBe(num(expectedTax));
      },
    ),
  );
}

describe('SS-PLAT-217: cash-basis single-supply invariants after the final invoice (GP-022)', () => {
  it('SS-PLAT-217 total-invoice rounding (GP-023a): every entry balances; GST reported per contract = GST on the final price; CUSTOMER_PREPAYMENTS for the contract ends at zero; AR open = total − received (non-reversed receipts); one ar.invoice.posted; a final invoice below the cash received is refused [T-0249]', async () => {
    await cashFinalProperty('total_invoice');
  }, 600_000);

  it('SS-PLAT-217 per-line rounding (GP-023b): the same invariants with GST on the final price as the sum of the rounded line GST [T-0249]', async () => {
    await cashFinalProperty('per_line_2dp');
  }, 600_000);
});
