/**
 * Adjustment notes as issued documents (T-0293, ADR-0140, RQ-0243, DL-1495..DL-1499), against a
 * real PostgreSQL as lf_app.
 *
 * SS-PLAT-372 — single-supply BAS preparation flags every decrease of the period whose GST exceeds
 * $75 and has no issued adjustment note (cancellation GP-044a and GP-044c, contract refund
 * GP-044d, final-invoice price reduction GP-045c, decreasing variation GP-057b); exactly $75.00 is
 * not flagged (s 29-80 "or less"); an issued note clears the flag.
 * SS-PLAT-373 — the note is numbered from the credit-note series (ar_credit_note_document), dated,
 * carries the particulars of the posted decrease and is published on the document outbox
 * (ar.adjustment_note.issued); a repeat returns the same note and burns no number.
 * SS-PLAT-374 — refusals write nothing and burn no number (no decrease, unknown source, issue date
 * before the source document); the issued row is immutable.
 *
 * Accruals basis, monthly BAS; every decrease is dated in November 2026.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADJUSTMENT_NOTE_ISSUED,
  adjustmentNoteOf,
  issueAdjustmentNote,
  type AdjustmentNoteSource,
} from './adjustment-notes.ts';
import type { DocumentEvent, DocumentOutbox } from './invoices.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from './single-supply-cancel.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let acme = '';
let owner = '';
let approver = '';
let bank = '';
let services = '';
const events: DocumentEvent[] = [];
const outbox: DocumentOutbox = {
  publish: async (_trx, e) => {
    events.push(e);
  },
};

let seq = 0;
async function contract(knownNet = '10000.00') {
  const n = ++seq;
  const c = await f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: `ADJ-${String(n)}`,
      contractDate: '2026-11-01',
      knownNet,
      confirmedBy: owner,
      idempotencyKey: `adj-contract-${String(n)}`,
    }),
  );
  // An accruals receipt attributes GST on the whole price (GST_ATTRIBUTED_UNBILLED).
  await f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-11-05',
      gross: '3300.00',
      depositTo: { accountId: bank },
      idempotencyKey: `adj-${String(n)}-r`,
    }),
  );
  return c.contractId;
}

const vary = (contractId: string, variedNet: string, date = '2026-11-20') =>
  f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId,
      variationDate: date,
      variedNet,
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `adj-vary-${contractId}-${variedNet}`,
      createdBy: owner,
    }),
  );

const cancel = (contractId: string, refund: 'agreed' | 'undecided', date = '2026-11-22') =>
  f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: f.companyId,
      contractId,
      cancelDate: date,
      refund,
      reason: 'Customer cancelled the project',
      idempotencyKey: `adj-cancel-${contractId}`,
      createdBy: owner,
    }),
  );

const issue = (
  sourceType: AdjustmentNoteSource,
  sourceId: string,
  o: { issueDate?: string; companyId?: string } = {},
) =>
  f.inTenant((trx) =>
    issueAdjustmentNote(
      trx,
      {
        companyId: o.companyId ?? f.companyId,
        sourceType,
        sourceId,
        ...(o.issueDate ? { issueDate: o.issueDate } : {}),
        issuedBy: owner,
      },
      { outbox },
    ),
  );

const november = () =>
  f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, {
      companyId: f.companyId,
      basis: 'accrual',
      from: '2026-11-01',
      to: '2026-11-30',
    }),
  );

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

const series = () =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ n: string }>`
          SELECT next_value::text AS n FROM app.number_series
           WHERE company_id = ${f.companyId}::uuid AND code = 'ar_credit_note_document'`.execute(
          trx,
        )
      ).rows[0]?.n,
  );
const noteCount = () =>
  f.inTenant(
    async (trx) =>
      (await sql<{ c: number }>`SELECT count(*)::int AS c FROM app.adjustment_note`.execute(trx))
        .rows[0]?.c,
  );

let varied = '';
let boundary = '';
let increased = '';
let agreed = '';
let undecided = '';
let finalised = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000029301');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-11-01',
  });
  services = profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '';
  owner = await f.addUser('owner');
  approver = await f.addUser('owner');
  bank = f.acct['1010'] ?? '';
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });

  // GP-057b: 10,000 → 9,000, GST −100.00 (over $75).
  const a = await contract();
  varied = (await vary(a, '9000.00')).variationId;
  // GP-057b at the boundary: 10,000 → 9,250, GST −75.00 (not over $75).
  const b = await contract();
  boundary = (await vary(b, '9250.00')).variationId;
  // GP-057a: an increase has no adjustment note.
  const c = await contract();
  increased = (await vary(c, '10500.00')).variationId;
  // GP-044a: cancelled, refund agreed: decrease 10,000 / GST 1,000.
  agreed = await contract();
  await cancel(agreed, 'agreed');
  // GP-044c then GP-044d: cancelled undecided (7,000 / 700), refund 3,000 / 300.
  undecided = await contract();
  await cancel(undecided, 'undecided');
  await f.inTenant((trx) =>
    refundCancelledSingleSupply(trx, {
      companyId: f.companyId,
      contractId: undecided,
      refundDate: '2026-11-28',
      payFrom: { accountId: bank },
      reason: 'Refund agreed after the cancellation',
      createdBy: owner,
      approvedBy: approver,
      idempotencyKey: `adj-refund-${undecided}`,
    }),
  );
  // GP-045c: final invoice at 9,000 with the price change agreed on the invoice date: GST −100.00.
  finalised = await contract();
  await f.inTenant((trx) =>
    finaliseSingleSupply(
      trx,
      {
        companyId: f.companyId,
        contractId: finalised,
        invoiceDate: '2026-11-26',
        lines: [
          { description: 'Fit-out, reduced scope', productProfileId: services, amount: '9000.00' },
        ],
        priceChange: { variationDate: '2026-11-26', reason: 'Price reduced for a late finish' },
        idempotencyKey: `adj-final-${finalised}`,
        createdBy: owner,
      },
      { outbox: { publish: async () => {} } },
    ),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-372: BAS preparation flags decreases over $75 without an issued adjustment note [T-0293]', () => {
  it('lists every November decrease with GST over $75 and no note; $75.00 and increases are not listed', async () => {
    const bas = await november();
    const flagged = bas.missingAdjustmentNotes.map((m) => [
      m.sourceType,
      m.sourceId,
      m.decreaseNet,
      m.decreaseTax,
    ]);
    expect(flagged).toEqual(
      expect.arrayContaining([
        ['single_supply_variation', varied, '1000.0000', '100.0000'],
        ['single_supply_cancellation', agreed, '10000.0000', '1000.0000'],
        ['single_supply_cancellation', undecided, '7000.0000', '700.0000'],
        ['single_supply_refund', undecided, '3000.0000', '300.0000'],
        ['single_supply_final_invoice', finalised, '1000.0000', '100.0000'],
      ]),
    );
    expect(flagged).toHaveLength(5);
    const ids = bas.missingAdjustmentNotes.map((m) => m.sourceId);
    expect(ids).not.toContain(boundary);
    expect(ids).not.toContain(increased);
    const v = bas.missingAdjustmentNotes.find((m) => m.sourceId === varied);
    expect(v).toMatchObject({ documentDate: '2026-11-20', entryDate: '2026-11-20', partyId: acme });
  });

  it('an issued note clears the flag for its decrease only; October has none', async () => {
    await issue('single_supply_variation', varied);
    await issue('single_supply_refund', undecided);
    const left = (await november()).missingAdjustmentNotes.map(
      (m) => `${m.sourceType}:${m.sourceId}`,
    );
    expect(left).not.toContain(`single_supply_variation:${varied}`);
    expect(left).not.toContain(`single_supply_refund:${undecided}`);
    expect(left).toContain(`single_supply_cancellation:${undecided}`);
    expect(left).toHaveLength(3);
    for (const [t, id] of [
      ['single_supply_cancellation', agreed],
      ['single_supply_cancellation', undecided],
      ['single_supply_final_invoice', finalised],
    ] as const) {
      await issue(t, id);
    }
    expect((await november()).missingAdjustmentNotes).toEqual([]);
    const october = await f.inTenant((trx) =>
      prepareSingleSupplyBas(trx, {
        companyId: f.companyId,
        basis: 'accrual',
        from: '2026-10-01',
        to: '2026-10-31',
      }),
    );
    expect(october.missingAdjustmentNotes).toEqual([]);
  });
});

describe('SS-PLAT-373: the adjustment note is numbered from the credit-note series, dated and published [T-0293]', () => {
  it('a within-$75 decrease may be issued: next CN number, particulars of the posted decrease, outbox event', async () => {
    const before = await series();
    events.length = 0;
    const n = await issue('single_supply_variation', boundary, { issueDate: '2026-12-02' });
    expect(n.replayed).toBe(false);
    expect(n.adjustmentNoteNo).toMatch(/^CN-\d+$/);
    expect(BigInt((await series()) ?? '0')).toBe(BigInt(before ?? '0') + 1n);
    expect(n).toMatchObject({
      issueDate: '2026-12-02',
      sourceType: 'single_supply_variation',
      sourceId: boundary,
      sourceDate: '2026-11-20',
      partyId: acme,
      reason: 'Scope reduced at the customer request',
      decreaseNet: '750.0000',
      decreaseTax: '75.0000',
      decreaseGross: '825.0000',
      withinThreshold: true,
      supplier: { legalName: 'Northwind Consulting Pty Ltd', abn: '51824753556' },
      customer: { name: 'Acme 01 Pty Ltd' },
    });
    expect(n.adjusts).toMatch(/^GST attributed on ADJ-\d+ on 2026-11-05$/);
    expect(n.entryId).not.toBeNull();
    expect(events).toEqual([
      {
        companyId: f.companyId,
        topic: ADJUSTMENT_NOTE_ISSUED,
        aggregateType: 'adjustment_note',
        aggregateId: n.adjustmentNoteId,
        payload: {
          adjustmentNoteId: n.adjustmentNoteId,
          adjustmentNoteNo: n.adjustmentNoteNo,
          partyId: acme,
          contractId: n.contractId,
          sourceType: 'single_supply_variation',
          sourceId: boundary,
          gross: '825.0000',
        },
      },
    ]);
    const read = await f.inTenant((trx) => adjustmentNoteOf(trx, f.companyId, n.adjustmentNoteId));
    expect(read).toEqual({ ...n, replayed: false });
  });

  it('defaults the issue date to the source document date; a repeat returns the same note and burns no number', async () => {
    const first = await f.inTenant(async (trx) => {
      const r = await sql<{ adjustment_note_no: string; issue_date: string }>`
        SELECT adjustment_note_no, to_char(issue_date, 'YYYY-MM-DD') AS issue_date
          FROM app.adjustment_note WHERE source_type = 'single_supply_final_invoice'
           AND source_id = ${finalised}::uuid`.execute(trx);
      return r.rows[0];
    });
    expect(first?.issue_date).toBe('2026-11-26');
    const before = await series();
    events.length = 0;
    const again = await issue('single_supply_final_invoice', finalised, {
      issueDate: '2026-12-20',
    });
    expect(again.replayed).toBe(true);
    expect(again.adjustmentNoteNo).toBe(first?.adjustment_note_no);
    expect(again.issueDate).toBe('2026-11-26');
    expect(await series()).toBe(before);
    expect(events).toEqual([]);
  });

  it('issued notes take consecutive numbers from the gapless credit-note series', async () => {
    const nos = await f.inTenant(async (trx) =>
      (
        await sql<{ no: string }>`
            SELECT adjustment_note_no AS no FROM app.adjustment_note ORDER BY created_at`.execute(
          trx,
        )
      ).rows.map((r) => BigInt(r.no.replace(/\D/g, ''))),
    );
    expect(nos).toHaveLength(6);
    nos.forEach((n, i) => expect(n).toBe((nos[0] ?? 0n) + BigInt(i)));
  });
});

describe('SS-PLAT-374: refusals write nothing and burn no number; issued notes are immutable [T-0293]', () => {
  it('refuses an increase, an unknown source and an issue date before the source document', async () => {
    const before = await series();
    const notes = await noteCount();
    expect((await refusal(issue('single_supply_variation', increased))).code).toBe('NO_DECREASE');
    expect(
      (await refusal(issue('single_supply_variation', '01900000-0000-7000-8000-00000000dead')))
        .code,
    ).toBe('UNKNOWN_SOURCE');
    expect((await refusal(issue('single_supply_refund', agreed))).code).toBe('UNKNOWN_SOURCE');
    expect((await refusal(issue('bogus' as AdjustmentNoteSource, varied))).code).toBe(
      'INVALID_ADJUSTMENT_NOTE',
    );
    const c = await contract();
    const v = (await vary(c, '8000.00', '2026-11-29')).variationId;
    expect(
      (await refusal(issue('single_supply_variation', v, { issueDate: '2026-11-28' }))).code,
    ).toBe('INVALID_ADJUSTMENT_NOTE');
    expect(
      (await refusal(issue('single_supply_variation', v, { issueDate: '2026-11-31' }))).code,
    ).toBe('INVALID_ADJUSTMENT_NOTE');
    expect(await series()).toBe(before);
    expect(await noteCount()).toBe(notes);
  });

  it('UPDATE and DELETE of an issued note raise, also for its own tenant', async () => {
    const upd = await refusal(
      f.inTenant((trx) => sql`UPDATE app.adjustment_note SET reason = 'changed'`.execute(trx)),
    );
    expect(upd.code).not.toBe('accepted');
    const del = await refusal(
      f.inTenant((trx) => sql`DELETE FROM app.adjustment_note`.execute(trx)),
    );
    expect(del.code).not.toBe('accepted');
    expect(await noteCount()).toBe(6);
  });
});
