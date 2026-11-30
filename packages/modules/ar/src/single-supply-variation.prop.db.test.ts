/**
 * SS-PLAT-237 / T-0232 — single-supply invariants with contract variations (ADR-0089 R11,
 * ADR-0125, GP-057), against a real PostgreSQL as lf_app. Default numRuns (100), never lowered.
 * Amounts are integer cents handled as Decimal; nothing uses floating point. Expected GST is
 * derived here independently: 10 % half-up of the known total at attribution plus, for each
 * variation, 10 % half-up of the change, signed.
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
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

const noOutbox: DocumentOutbox = { publish: async () => {} };
let f: LedgerFixture;
let party = '';
let owner = '';
let profile = '';
let run = 0;

const num = (c: Decimal) => Money.of(c.div(100), 'XXX').toNumericString();
const dec = (c: Decimal) => c.div(100).toString();
const toCents = (s: string | undefined) => new Decimal(s ?? '0').times(100);
/** 10 % of a cents amount, half-up, keeping the sign. */
const gstOf = (c: Decimal) => {
  const t = c.abs().plus(5).divToInt(10);
  return c.isNegative() ? t.neg() : t;
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000023202');
  const profiles = await seedBillingCompany(f);
  [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'PropVariation',
    billDate: '2026-11-01',
  });
  profile = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  owner = await f.addUser('owner');
  await f.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-237: single-supply invariants with contract variations (ADR-0125)', () => {
  it("SS-PLAT-237 every entry balances; GST reported on the contract = attributed GST + the variations' GST = the final invoice GST; unbilled and prepayments end at zero; AR open = invoice − received; a variation below the cash received is refused [T-0232]", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 2n, max: 10n ** 9n }),
        fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.array(fc.integer({ min: -900, max: 1000 }), { minLength: 1, maxLength: 3 }),
        async (netGen, weights, paidPermille, changes) => {
          run += 1;
          const net = new Decimal(netGen.toString());
          let attributed = gstOf(net);
          const paid = Decimal.max(1, net.plus(attributed).times(paidPermille).divToInt(1000));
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

          const k = await f.inTenant((trx) =>
            createSingleSupplyContract(trx, {
              companyId: f.companyId,
              partyId: party,
              reference: `PV-${String(run)}`,
              contractDate: '2026-11-01',
              knownNet: dec(net),
              confirmedBy: owner,
              idempotencyKey: `pv-contract-${String(run)}`,
            }),
          );
          const entries: string[] = [];
          for (const [i, r] of receipts.entries()) {
            const v = await f.inTenant((trx) =>
              recordSingleSupplyReceipt(trx, {
                companyId: f.companyId,
                contractId: k.contractId,
                receiptDate: '2026-11-15',
                gross: dec(r),
                depositTo: { accountId: f.acct['1010'] ?? '' },
                idempotencyKey: `pv-${String(run)}-${String(i)}`,
              }),
            );
            entries.push(v.entryId);
          }
          let current = net;
          for (const [i, permille] of changes.entries()) {
            const varied = Decimal.max(1, current.plus(current.times(permille).divToInt(1000)));
            const delta = varied.minus(current);
            if (delta.isZero()) continue;
            const tax = gstOf(delta);
            const attempt = f.inTenant((trx) =>
              recordSingleSupplyVariation(trx, {
                companyId: f.companyId,
                contractId: k.contractId,
                variationDate: `2026-11-${String(20 + i)}`,
                variedNet: dec(varied),
                reason: 'Agreed variation',
                idempotencyKey: `pv-var-${String(run)}-${String(i)}`,
                createdBy: owner,
              }),
            );
            if (varied.plus(attributed).plus(tax).lt(paid)) {
              await expect(attempt).rejects.toMatchObject({ code: 'BELOW_CASH_RECEIVED' });
              continue;
            }
            const v = await attempt;
            expect(v.changeNet).toBe(num(delta));
            expect(v.changeTax).toBe(num(tax));
            expect(v.entryId).not.toBeNull();
            entries.push(v.entryId ?? '');
            current = varied;
            attributed = attributed.plus(tax);
          }
          const gross = current.plus(attributed);
          const inv = await f.inTenant((trx) =>
            finaliseSingleSupply(
              trx,
              {
                companyId: f.companyId,
                contractId: k.contractId,
                invoiceDate: '2026-12-15',
                lines: [
                  { description: 'Completed', productProfileId: profile, amount: dec(current) },
                ],
                idempotencyKey: `pv-final-${String(run)}`,
                createdBy: owner,
              },
              { outbox: noOutbox },
            ),
          );
          expect(inv.priceChange).toBeNull();
          expect(inv.taxTotal).toBe(num(attributed));
          expect(inv.grossTotal).toBe(num(gross));
          expect(inv.amountDue).toBe(num(gross.minus(paid)));
          entries.push(inv.entryId);

          const r = await f.inTenant(
            async (trx) =>
              (
                await sql<{
                  unbalanced: number;
                  gst: string;
                  unbilled: string;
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
                    (SELECT coalesce(sum(debit - credit), 0) FROM l
                      WHERE role = 'GST_ATTRIBUTED_UNBILLED' AND on_contract)::text AS unbilled,
                    (SELECT coalesce(sum(credit - debit), 0) FROM l
                      WHERE role = 'CUSTOMER_PREPAYMENTS' AND on_contract)::text AS liability,
                    (SELECT coalesce(sum(open_amount), 0) FROM app.subledger_entry
                      WHERE entry_id = ${inv.entryId}::uuid)::text AS ar_open,
                    (SELECT coalesce(sum(tax), 0) FROM app.sales_invoice_line
                      WHERE invoice_id = ${inv.invoiceId}::uuid)::text AS line_tax`.execute(trx)
              ).rows[0],
          );
          const n4 = (s: string | undefined) => num(toCents(s));
          expect(r?.unbalanced).toBe(0);
          expect(n4(r?.gst)).toBe(num(attributed));
          expect(n4(r?.unbilled)).toBe('0.0000');
          expect(n4(r?.liability)).toBe('0.0000');
          expect(n4(r?.ar_open)).toBe(num(gross.minus(paid)));
          expect(n4(r?.line_tax)).toBe(num(attributed));
        },
      ),
    );
  }, 900_000);
});
