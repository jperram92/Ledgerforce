/**
 * GST-ADJ coding follows the resolved posting date (T-0360, DL-1416, DL-1430; T-0292 accounting
 * re-review 2, R2-M1; ADR-0124, GP-058), against a real PostgreSQL as lf_app.
 *
 * Under the lock-date policy `post_to_first_open_date_with_note` the posting engine moves an entry
 * dated in a locked period to the first open date. Every adjustment document chooses its
 * `credit_note_bas` coding by the date the entry posts on (as the variation does since DL-1408),
 * not by its own date; the document keeps its own date.
 *
 * Tenant: accruals, monthly BAS, `credit_note_bas = ato_adjustment` from 2026-07-01, redirect
 * policy. Every attribution or invoice is in October; October is then AR-locked and each document
 * is dated in October, so its entry posts on 2026-11-01, a later BAS period than the GST it adjusts.
 *
 * SS-PLAT-323 — a price-changing final invoice (GP-045 → GP-058c coding) moved to 1 November is coded
 * GST-ADJ and single-supply BAS preparation lists it in November with `movedFrom`.
 * SS-PLAT-324 — a cancellation, refund agreed (GP-044a → GP-058b) and undecided (GP-044c), moved to
 * 1 November is coded GST-ADJ and BAS preparation lists it in November with `movedFrom`.
 * SS-PLAT-325 — the refund after an undecided cancellation (GP-044d) moved to 1 November is coded
 * GST-ADJ.
 * SS-PLAT-326 — an ordinary AR credit note (GP-005 → GP-058a) moved to 1 November is coded GST-ADJ.
 */
import { findPeriod, setPeriodSettings, setPeriodStatus } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveCreditNote, createCreditNote } from './credit-notes.ts';
import { approveInvoice, createDraftInvoice, type DocumentOutbox } from './invoices.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from './single-supply-cancel.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

const outbox: DocumentOutbox = { publish: async () => {} };

let f: LedgerFixture;
let acme = '';
let owner = '';
let checker = '';
let admin = '';
let bank = '';
let services = '';
const role: Record<string, string> = {};
let seq = 0;

const contracts: Record<'final' | 'agreed' | 'undecided' | 'refund', string> = {
  final: '',
  agreed: '',
  undecided: '',
  refund: '',
};
let invoiceId = '';

interface StoredLine {
  code: string;
  debit: string;
  credit: string;
  tax_code: string | null;
  entry_date: string;
}

const linesOf = (entryId: string | null) =>
  f.inTenant(
    async (trx) =>
      (
        await sql<StoredLine>`
          SELECT a.code, l.debit::text, l.credit::text, tc.code AS tax_code,
                 to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date
            FROM app.journal_line l
            JOIN app.journal_entry e ON e.id = l.entry_id
            JOIN app.account a ON a.id = l.account_id
            LEFT JOIN app.tax_code tc ON tc.id = l.tax_code_id
           WHERE l.entry_id = ${entryId ?? ''}::uuid ORDER BY l.line_no`.execute(trx)
      ).rows,
  );

/** Every line of the entry is dated 2026-11-01; returns [account, debit, credit, tax code]. */
async function movedLines(entryId: string | null) {
  const rows = await linesOf(entryId);
  expect(rows.length).toBeGreaterThan(0);
  expect(new Set(rows.map((r) => r.entry_date))).toEqual(new Set(['2026-11-01']));
  return rows.map((r) => [r.code, r.debit, r.credit, r.tax_code]);
}

async function contract(): Promise<string> {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `APD-${String(n)}`,
      contractDate: '2026-10-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: `apd-contract-${String(n)}`,
    }),
  );
  // GP-040a: the first receipt attributes the contract's whole GST (1,000.00) on 2026-10-02.
  await f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-10-02',
      gross: '3300.00',
      depositTo: { accountId: bank },
      idempotencyKey: `apd-${String(n)}-r0`,
    }),
  );
  return c.contractId;
}

const prepare = (from: string, to: string) =>
  f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: f.companyId, from, to }));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000036001');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  owner = await f.addUser('owner');
  checker = await f.addUser('owner');
  admin = await f.addUser('finance_admin');
  bank = f.acct['1010'] ?? '';
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      creditNoteBas: 'ato_adjustment',
    });
    await setPeriodSettings(trx, {
      settings: {
        lockDatePolicy: 'post_to_first_open_date_with_note',
        payoutUnderArLock: 'override',
      },
      setBy: owner,
      reason: 'T-0360: adjustment documents under the redirect policy',
    });
    const roles = await sql<{ role: string; code: string }>`
      SELECT b.role, a.code FROM app.account_role_binding b JOIN app.account a ON a.id = b.account_id
       WHERE b.company_id = ${f.companyId}::uuid`.execute(trx);
    for (const r of roles.rows) role[r.role] = r.code;
  });

  // Everything the October documents adjust happens while October is open.
  contracts.final = await contract();
  contracts.agreed = await contract();
  contracts.undecided = await contract();
  contracts.refund = await contract();
  // GP-044c in October (open): the refund decision is left open; the refund comes later.
  await f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: f.companyId,
      contractId: contracts.refund,
      cancelDate: '2026-10-05',
      refund: 'undecided',
      reason: 'Project cancelled, refund under discussion',
      idempotencyKey: 'apd-cancel-before-refund',
      createdBy: owner,
    }),
  );
  invoiceId = await f.inTenant(async (trx) => {
    const d = await createDraftInvoice(
      trx,
      {
        companyId: f.companyId,
        partyId: acme,
        issueDate: '2026-10-05',
        lines: [
          {
            productProfileId: services,
            description: 'Professional services',
            quantity: '1',
            unitPrice: '1000.00',
          },
        ],
      },
      { outbox },
    );
    return (
      await approveInvoice(trx, { companyId: f.companyId, invoiceId: d.invoiceId }, { outbox })
    ).invoiceId;
  });

  // October is AR-locked: every October-dated document now posts on 2026-11-01.
  await f.inTenant(async (trx) => {
    const october = await findPeriod(trx, f.companyId, '2026-10-15');
    await setPeriodStatus(trx, {
      periodId: october?.id ?? '',
      status: 'ar_locked',
      actorId: admin,
    });
  });
}, 240_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-323: a final invoice moved by the redirect policy is coded by its posting date (R2-M1)', () => {
  it('SS-PLAT-323 a price-reducing final invoice dated in a locked October posts on 1 November coded GST-ADJ (GP-058c coding) and is listed in November BAS preparation with movedFrom [T-0360]', async () => {
    const inv = await f.inTenant((trx) =>
      finaliseSingleSupply(
        trx,
        {
          companyId: f.companyId,
          contractId: contracts.final,
          invoiceDate: '2026-10-20',
          lines: [
            { description: 'Project completed', productProfileId: services, amount: '9500.00' },
          ],
          priceChange: { variationDate: '2026-10-20', reason: 'Scope reduced at handover' },
          idempotencyKey: 'apd-final',
          createdBy: owner,
        },
        { outbox },
      ),
    );
    expect(inv.issueDate).toBe('2026-10-20');
    const lines = await movedLines(inv.entryId);
    // The price-change line and the GST collected line carry GST-ADJ (the October attribution is
    // an earlier BAS period than the November posting); every other line is uncoded.
    expect(lines.filter((l) => l[3] !== null)).toEqual([
      [expect.any(String), '500.0000', '0.0000', 'GST-ADJ'],
      [role.GST_COLLECTED, '50.0000', '0.0000', 'GST-ADJ'],
    ]);
    const nov = await prepare('2026-11-01', '2026-11-30');
    expect(nov.finalInvoices).toEqual([
      expect.objectContaining({
        contractId: contracts.final,
        invoiceId: inv.invoiceId,
        invoiceDate: '2026-10-20',
        entryDate: '2026-11-01',
        movedFrom: '2026-10-20',
        priceChangeNet: '-500.0000',
        priceChangeTax: '-50.0000',
      }),
    ]);
    expect((await prepare('2026-10-01', '2026-10-31')).finalInvoices).toEqual([]);
  });
});

describe('SS-PLAT-324: a cancellation moved by the redirect policy is coded by its posting date (R2-M1)', () => {
  it('SS-PLAT-324 cancellations dated in a locked October, refund agreed (GP-058b coding) and undecided (GP-044c lines), post on 1 November coded GST-ADJ and are listed in November BAS preparation with movedFrom [T-0360]', async () => {
    const cancel = (contractId: string, refund: 'agreed' | 'undecided', key: string) =>
      f.inTenant((trx) =>
        cancelSingleSupply(trx, {
          companyId: f.companyId,
          contractId,
          cancelDate: '2026-10-25',
          refund,
          reason: 'Project cancelled by agreement',
          idempotencyKey: key,
          createdBy: owner,
        }),
      );
    const agreed = await cancel(contracts.agreed, 'agreed', 'apd-cancel-agreed');
    expect(await movedLines(agreed.entryId)).toEqual([
      [role.CUSTOMER_PREPAYMENTS, '10000.0000', '0.0000', 'GST-ADJ'],
      [role.GST_COLLECTED, '1000.0000', '0.0000', 'GST-ADJ'],
      [role.CUSTOMER_PREPAYMENTS, '0.0000', '7000.0000', null],
      [role.GST_ATTRIBUTED_UNBILLED, '0.0000', '700.0000', null],
      [role.AR_CONTROL, '0.0000', '3300.0000', null],
    ]);
    const undecided = await cancel(contracts.undecided, 'undecided', 'apd-cancel-undecided');
    expect(await movedLines(undecided.entryId)).toEqual([
      [role.CUSTOMER_PREPAYMENTS, '7000.0000', '0.0000', 'GST-ADJ'],
      [role.GST_COLLECTED, '700.0000', '0.0000', 'GST-ADJ'],
      [role.CUSTOMER_PREPAYMENTS, '0.0000', '7000.0000', null],
      [role.GST_ATTRIBUTED_UNBILLED, '0.0000', '700.0000', null],
    ]);
    const nov = await prepare('2026-11-01', '2026-11-30');
    expect(nov.cancellations).toEqual([
      expect.objectContaining({
        contractId: contracts.agreed,
        cancelDate: '2026-10-25',
        refundDecision: 'agreed',
        decreaseNet: '10000.0000',
        decreaseTax: '1000.0000',
        entryId: agreed.entryId,
        entryDate: '2026-11-01',
        movedFrom: '2026-10-25',
      }),
      expect.objectContaining({
        contractId: contracts.undecided,
        cancelDate: '2026-10-25',
        refundDecision: 'undecided',
        decreaseNet: '7000.0000',
        decreaseTax: '700.0000',
        entryId: undecided.entryId,
        entryDate: '2026-11-01',
        movedFrom: '2026-10-25',
      }),
    ]);
    // The cancellation of 2026-10-05 posted in October while it was open: listed there, not moved.
    expect((await prepare('2026-10-01', '2026-10-31')).cancellations).toEqual([
      expect.objectContaining({
        contractId: contracts.refund,
        cancelDate: '2026-10-05',
        entryDate: '2026-10-05',
        movedFrom: null,
      }),
    ]);
  });
});

describe('SS-PLAT-325: a refund moved by the redirect policy is coded by its posting date (R2-M1)', () => {
  it('SS-PLAT-325 the refund after an undecided cancellation, dated in a locked October, posts on 1 November with its prepayment and GST collected lines coded GST-ADJ (GP-044d) [T-0360]', async () => {
    const refunded = await f.inTenant((trx) =>
      refundCancelledSingleSupply(trx, {
        companyId: f.companyId,
        contractId: contracts.refund,
        refundDate: '2026-10-20',
        payFrom: { accountId: bank },
        reason: 'Refund agreed',
        createdBy: owner,
        approvedBy: checker,
        idempotencyKey: 'apd-refund',
      }),
    );
    expect(await movedLines(refunded.entryId)).toEqual([
      [role.CUSTOMER_PREPAYMENTS, '3000.0000', '0.0000', 'GST-ADJ'],
      [role.GST_COLLECTED, '300.0000', '0.0000', 'GST-ADJ'],
      ['1010', '0.0000', '3300.0000', null],
    ]);
  });
});

describe('SS-PLAT-326: a credit note moved by the redirect policy is coded by its posting date (R2-M1)', () => {
  it('SS-PLAT-326 a credit note dated in a locked October on an October invoice posts on 1 November with its revenue and GST collected lines coded GST-ADJ (GP-058a coding); the credit note keeps its own date [T-0360]', async () => {
    const cn = await f.inTenant(async (trx) => {
      const d = await createCreditNote(trx, {
        companyId: f.companyId,
        invoiceId,
        issueDate: '2026-10-20',
        reasonCode: 'scope_reduction',
        lines: [{ invoiceLineNo: 1, amount: '200.00' }],
      });
      return approveCreditNote(trx, { companyId: f.companyId, creditNoteId: d.creditNoteId });
    });
    const stored = await f.inTenant(
      async (trx) =>
        (
          await sql<{ issue_date: string }>`
            SELECT to_char(issue_date, 'YYYY-MM-DD') AS issue_date FROM app.credit_note
             WHERE id = ${cn.creditNoteId}::uuid`.execute(trx)
        ).rows[0]?.issue_date,
    );
    expect(stored).toBe('2026-10-20');
    expect(await movedLines(cn.entryId)).toEqual([
      [expect.any(String), '200.0000', '0.0000', 'GST-ADJ'],
      [role.GST_COLLECTED, '20.0000', '0.0000', 'GST-ADJ'],
      [role.AR_CONTROL, '0.0000', '220.0000', null],
    ]);
  });
});
