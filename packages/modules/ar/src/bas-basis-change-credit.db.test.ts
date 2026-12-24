/**
 * SS-PLAT-546 (GP-044 path): a GP-044a cancellation reported on the accruals basis, then a change
 * to the cash basis, then the GP-044b refund of the customer credit (T-0499, RQ-0264, ADR-0146).
 * Against a real PostgreSQL as lf_app; every journal through the posting engine. The cash query
 * attributes the 44a entry to the refund period in proportion to the credit refunded, so the
 * decrease already reported in September is counted again in November; BAS preparation lists it
 * (SS-PLAT-548), in October too while the credit is open.
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { BAS_LABELS, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote } from './adjustment-notes.ts';
import { approveCustomerRefund, createCustomerRefund, payCustomerRefund } from './refunds.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply } from './single-supply-cancel.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let acme = '';
let owner = '';
let contractId = '';
let cancelEntry = '';

const full = (want: Record<string, string>) =>
  Object.fromEntries(BAS_LABELS.map((l) => [l, want[l] ?? '0.0000']));
const prepare = (from: string, to: string) =>
  f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: f.companyId, from, to }));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049903');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  owner = await f.addUser('owner');
  const approver = await f.addUser('owner');
  const bank = f.acct['1010'] ?? '';
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-10-01',
      gstBasis: 'cash',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  contractId = (
    await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: acme,
        reference: 'BC-1',
        contractDate: '2026-07-01',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'bc-contract-1',
      }),
    )
  ).contractId;
  await f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: bank },
      idempotencyKey: 'bc-receipt-1',
    }),
  );
  cancelEntry =
    (
      await f.inTenant((trx) =>
        cancelSingleSupply(trx, {
          companyId: f.companyId,
          contractId,
          cancelDate: '2026-09-12',
          refund: 'agreed',
          reason: 'Customer cancelled the project',
          idempotencyKey: 'bc-cancel-1',
          createdBy: owner,
        }),
      )
    ).entryId ?? '';
  await f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: f.companyId,
      sourceType: 'single_supply_cancellation',
      sourceId: contractId,
      issueDate: '2026-09-12',
      issuedBy: owner,
    }),
  );
  // GP-044b: the credit refunded after the change to the cash basis.
  const refundId = randomUUID();
  await f.inTenant((trx) =>
    createCustomerRefund(trx, {
      companyId: f.companyId,
      id: refundId,
      partyId: acme,
      refundDate: '2026-11-25',
      amount: '3300.00',
      method: 'bank_batch',
      reason: 'Refund after cancellation',
      createdBy: owner,
    }),
  );
  await f.inTenant((trx) =>
    approveCustomerRefund(trx, { companyId: f.companyId, refundId, approvedBy: approver }),
  );
  await f.inTenant((trx) =>
    payCustomerRefund(trx, {
      companyId: f.companyId,
      refundId,
      paidOn: '2026-11-25',
      bankAccountId: bank,
      createdBy: owner,
    }),
  );
}, 600_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-546 GP-044a on accruals, change to cash, GP-044b refund [T-0499]', () => {
  it('July and September (accruals): the whole supply attributed at the receipt, the whole decrease at the cancellation', async () => {
    expect((await prepare('2026-07-01', '2026-07-31')).raw).toEqual(
      full({ G1: '11000.0000', '1A': '1000.0000' }),
    );
    expect((await prepare('2026-09-01', '2026-09-30')).raw).toEqual(
      full({ G1: '-11000.0000', '1A': '-1000.0000' }),
    );
  });

  it('October (cash): the open credit is listed, nothing is counted yet', async () => {
    const oct = await prepare('2026-10-01', '2026-10-31');
    expect(oct.raw).toEqual(full({}));
    expect(oct.basisChangeItems.map((i) => [i.entryId, i.gstOpenAtChange['1A']])).toEqual([
      [cancelEntry, '-1000.0000'],
    ]);
  });

  it('November (cash): the refund makes the cash query count the 44a decrease again, and it is listed', async () => {
    const nov = await prepare('2026-11-01', '2026-11-30');
    expect(nov.raw).toEqual(full({ G1: '-11000.0000', '1A': '-1000.0000' }));
    expect(
      nov.basisChangeItems.map((i) => [
        i.entryId,
        i.entryBasis,
        i.effect,
        i.openAtChange,
        i.gstOpenAtChange['1A'],
        i.settledInPeriod['1A'],
      ]),
    ).toEqual([
      [cancelEntry, 'accrual', 'reported_again', '-3300.0000', '-1000.0000', '-1000.0000'],
    ]);
  });
});
