/**
 * SS-PLAT-246 / T-0291 — the LINE_SIDE counterexample of the SS-PLAT-217 property (DL-1182,
 * seed -1579472913, `[5n,[834,1],1000,0,0,0]`), replayed deterministically against a real
 * PostgreSQL as lf_app. A cash-basis contract of 0.05 net (GST 0.01 under the total invoice
 * rule, total 0.06) is paid 0.05 then 0.01. The first receipt's GST rounds to 0.00, so the
 * completing receipt's remaining GST (0.01) would equal its whole amount and leave a zero-amount
 * CUSTOMER_PREPAYMENTS line (GP-020 line 2), which the posting engine refuses. RQ-0210 / DL-1190:
 * when the remaining GST would leave no positive net, the receipt takes the GST on its own amount
 * (GP-020 as for any part-payment) and the final invoice (GP-022) brings the ledger GST to the
 * GST on the final price. The cash-basis BAS residue this leaves (1A one cent below the ledger)
 * is recorded in DL-1191 and carded as T-0294. Amounts are decimal strings; nothing uses floating point.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { basLabels, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentOutbox } from './invoices.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let party = '';
let owner = '';
let services = '';
const outbox: DocumentOutbox = { publish: async () => {} };

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000029101');
  const profiles = await seedBillingCompany(f);
  [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Residue',
    billDate: '2026-11-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  owner = await f.addUser('owner');
  await f.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'cash',
      basFrequency: 'quarterly',
    }),
  );
  await f.inTenant((trx) =>
    trx
      .updateTable('app.company')
      .set({ tax_rounding: 'total_invoice' })
      .where('id', '=', f.companyId)
      .execute(),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-246: a cash-basis completing receipt that is all GST residue posts (DL-1182 counterexample)', () => {
  it('SS-PLAT-246 receipts 0.05 + 0.01 on a 0.05-net contract post without a zero-amount line; the final invoice reports the GST cent; liability ends at zero; BAS G1 = cash received [T-0291]', async () => {
    const k = await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: party,
        reference: 'RES-1',
        contractDate: '2026-11-01',
        knownNet: '0.05',
        confirmedBy: owner,
        idempotencyKey: 'res-contract-1',
      }),
    );
    const receive = (gross: string, key: string) =>
      f.inTenant((trx) =>
        recordSingleSupplyReceipt(trx, {
          companyId: f.companyId,
          contractId: k.contractId,
          receiptDate: '2026-11-15',
          gross,
          depositTo: { accountId: f.acct['1010'] ?? '' },
          idempotencyKey: key,
        }),
      );
    const first = await receive('0.05', 'res-1-0');
    expect(first).toMatchObject({ gross: '0.0500', net: '0.0500', tax: '0.0000' });
    const second = await receive('0.01', 'res-1-1');
    // 0.01 × 1/11 = 0.0009… → 0.00: the receipt is a part-payment of the supply, not GST only.
    expect(second).toMatchObject({ gross: '0.0100', net: '0.0100', tax: '0.0000' });

    const inv = await f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: f.companyId,
          contractId: k.contractId,
          invoiceDate: '2026-12-15',
          lines: [{ description: 'Completed 1', productProfileId: services, amount: '0.05' }],
          idempotencyKey: 'res-final-1',
          createdBy: owner,
        },
        { outbox },
      ),
    );
    expect(inv.taxTotal).toBe('0.0100');
    expect(inv.grossTotal).toBe('0.0600');
    expect(inv.receivedGross).toBe('0.0600');
    expect(inv.amountDue).toBe('0.0000');
    expect(inv.applicationEntryId).not.toBeNull();

    const entries = [first.entryId, second.entryId, inv.entryId, inv.applicationEntryId ?? ''];
    const r = await f.inTenant(
      async (trx) =>
        (
          await sql<{ unbalanced: number; gst: string; liability: string; ar_open: string }>`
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
              (SELECT coalesce(sum(credit - debit), 0) FROM l WHERE role = 'GST_COLLECTED')::numeric(19,4)::text AS gst,
              (SELECT coalesce(sum(credit - debit), 0) FROM l
                WHERE role = 'CUSTOMER_PREPAYMENTS' AND on_contract)::numeric(19,4)::text AS liability,
              (SELECT coalesce(sum(open_amount), 0) FROM app.subledger_entry
                WHERE entry_id IN (${inv.entryId}::uuid, ${inv.applicationEntryId ?? inv.entryId}::uuid))::numeric(19,4)::text AS ar_open`.execute(
            trx,
          )
        ).rows[0],
    );
    expect(r).toEqual({ unbalanced: 0, gst: '0.0100', liability: '0.0000', ar_open: '0.0000' });

    // The cash-basis BAS reports a prepaid supply from its receipts only (the final invoice and
    // the application are not cash settlements). G1 is the whole 0.06 received; 1A is the GST the
    // receipts carried (0.00). The GST-only cent the ledger holds (0.01, from the final invoice)
    // cannot ride on any receipt line without a zero-amount coded line, which the posting engine
    // refuses: a known residue of at most one cent per contract, recorded in DL-1191 and carded
    // as T-0294. Asserted exactly so that a change to it is deliberate.
    const q = await f.inTenant((trx) =>
      basLabels(trx, {
        companyId: f.companyId,
        basis: 'cash',
        from: '2026-10-01',
        to: '2026-12-31',
      }),
    );
    expect({ G1: q.G1, '1A': q['1A'] }).toEqual({ G1: '0.0600', '1A': '0.0000' });
  }, 120_000);
});
