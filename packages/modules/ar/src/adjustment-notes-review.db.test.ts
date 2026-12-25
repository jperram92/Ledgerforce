/**
 * Adjustment notes: accounting review 1 of T-0293, majors M1–M3 and minor m2 (T-0414, DL-1526..
 * DL-1529, ADR-0140, RQ-0243), against a real PostgreSQL as lf_app.
 *
 * SS-PLAT-386 — single-supply BAS preparation flags a decrease with GST of $75.01 (not $74.99), and
 * a decrease the lock-date policy moved into the period (listed by its entry date, with its
 * document date); it returns the net, GST and GST-inclusive totals of the flagged decreases and a
 * lodgement warning naming them (M1, m2).
 * SS-PLAT-387 — an issue date later than today in the company's time zone is refused and burns no
 * number; a note counts as held for a BAS only when its issue date is on or before the preparation
 * (as-at) date, which defaults to today and is returned (M2, m2).
 * SS-PLAT-388 — a note is refused SUPPLIER_ABN_REQUIRED while the company has no ABN; nothing is
 * written and no number is burned (M3, m2).
 * SS-PLAT-389 — cash basis: a cancellation posts nothing and is not flagged; the GP-044d refund's
 * decrease is flagged until its note is issued (m2).
 *
 * Nothing here posts beyond the Approved goldens the fixtures use (GP-040a, GP-044a/c/d, GP-057b).
 */
import { findPeriod, setPeriodSettings, setPeriodStatus } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote, type AdjustmentNoteSource } from './adjustment-notes.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from './single-supply-cancel.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

interface Tenant {
  f: LedgerFixture;
  acme: string;
  owner: string;
  approver: string;
  admin: string;
  bank: string;
  seq: number;
}

async function tenant(id: string, basis: 'accrual' | 'cash'): Promise<Tenant> {
  const f = await createLedgerFixture(id);
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const t: Tenant = {
    f,
    acme,
    owner: await f.addUser('owner'),
    approver: await f.addUser('owner'),
    admin: await f.addUser('finance_admin'),
    bank: f.acct['1010'] ?? '',
    seq: 0,
  };
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: basis,
      basFrequency: 'monthly',
    });
    await setPeriodSettings(trx, {
      settings: {
        lockDatePolicy: 'post_to_first_open_date_with_note',
        payoutUnderArLock: 'override',
      },
      setBy: t.owner,
      reason: 'T-0414: a decrease dated in a locked period posts on the first open date',
    });
  });
  return t;
}

async function contract(t: Tenant, date: string, receiptDate: string): Promise<string> {
  const n = ++t.seq;
  const c = await t.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: t.f.companyId,
      partyId: t.acme,
      reference: `REV-${String(n)}`,
      contractDate: date,
      knownNet: '10000.00',
      confirmedBy: t.owner,
      idempotencyKey: `rev-contract-${String(n)}`,
    }),
  );
  await t.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: t.f.companyId,
      contractId: c.contractId,
      receiptDate,
      gross: '3300.00',
      depositTo: { accountId: t.bank },
      idempotencyKey: `rev-${String(n)}-r`,
    }),
  );
  return c.contractId;
}

const vary = async (t: Tenant, contractId: string, variedNet: string) =>
  (
    await t.f.inTenant((trx) =>
      recordSingleSupplyVariation(trx, {
        companyId: t.f.companyId,
        contractId,
        variationDate: '2026-11-20',
        variedNet,
        reason: 'Scope reduced at the customer request',
        idempotencyKey: `rev-vary-${contractId}`,
        createdBy: t.owner,
      }),
    )
  ).variationId;

const cancel = (t: Tenant, contractId: string, refund: 'agreed' | 'undecided', date: string) =>
  t.f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: t.f.companyId,
      contractId,
      cancelDate: date,
      refund,
      reason: 'Customer cancelled the project',
      idempotencyKey: `rev-cancel-${contractId}`,
      createdBy: t.owner,
    }),
  );

const issue = (t: Tenant, sourceType: AdjustmentNoteSource, sourceId: string, issueDate?: string) =>
  t.f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: t.f.companyId,
      sourceType,
      sourceId,
      ...(issueDate ? { issueDate } : {}),
      issuedBy: t.owner,
    }),
  );

const prepare = (t: Tenant, from: string, to: string, asAt?: string) =>
  t.f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, {
      companyId: t.f.companyId,
      from,
      to,
      ...(asAt ? { asAt } : {}),
    }),
  );

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

const series = (t: Tenant) =>
  t.f.inTenant(
    async (trx) =>
      (
        await sql<{ n: string }>`
          SELECT next_value::text AS n FROM app.number_series
           WHERE company_id = ${t.f.companyId}::uuid AND code = 'ar_credit_note_document'`.execute(
          trx,
        )
      ).rows[0]?.n,
  );

const noteCount = (t: Tenant) =>
  t.f.inTenant(
    async (trx) =>
      (await sql<{ c: number }>`SELECT count(*)::int AS c FROM app.adjustment_note`.execute(trx))
        .rows[0]?.c,
  );

/** Today and tomorrow in the tenant's report time zone, as the database sees them. */
const days = (t: Tenant) =>
  t.f.inTenant(
    async (trx) =>
      (
        await sql<{ today: string; tomorrow: string }>`
          SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS today,
                 to_char((now() AT TIME ZONE app.sod_report_timezone())::date + 1, 'YYYY-MM-DD')
                   AS tomorrow`.execute(trx)
      ).rows[0] ?? { today: '', tomorrow: '' },
  );

let a: Tenant; // accruals, ABN held
let cash: Tenant; // cash basis, no ABN until SS-PLAT-388 sets one
let cent = ''; // GP-057b, GST −75.01
let under = ''; // GP-057b, GST −74.99
let moved = ''; // GP-044a dated 2026-10-20 in AR-locked October, posted 2026-11-01
let cashContract = '';

beforeAll(async () => {
  a = await tenant('01900000-0000-7000-8000-000000041401', 'accrual');
  await a.f.inTenant((trx) =>
    sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
           WHERE id = ${a.f.companyId}::uuid`.execute(trx),
  );
  // GP-057b: 10,000 → 9,249.90 is a GST decrease of 75.01 (over $75); → 9,250.10 is 74.99.
  cent = await vary(a, await contract(a, '2026-11-01', '2026-11-05'), '9249.90');
  under = await vary(a, await contract(a, '2026-11-01', '2026-11-05'), '9250.10');
  // GP-044a dated in October after October is AR-locked: the entry posts on 2026-11-01.
  moved = await contract(a, '2026-10-01', '2026-10-02');
  await a.f.inTenant(async (trx) => {
    const october = await findPeriod(trx, a.f.companyId, '2026-10-15');
    await setPeriodStatus(trx, {
      periodId: october?.id ?? '',
      status: 'ar_locked',
      actorId: a.admin,
    });
  });
  await cancel(a, moved, 'agreed', '2026-10-20');

  cash = await tenant('01900000-0000-7000-8000-000000041402', 'cash');
  // Cash basis: GST 300 reported on the receipt; the cancellation posts nothing; the GP-044d
  // refund of the 3,300 held is a decrease of net 3,000 / GST 300.
  cashContract = await contract(cash, '2026-11-01', '2026-11-05');
  await cancel(cash, cashContract, 'undecided', '2026-11-22');
  await cash.f.inTenant((trx) =>
    refundCancelledSingleSupply(trx, {
      companyId: cash.f.companyId,
      contractId: cashContract,
      refundDate: '2026-11-28',
      payFrom: { accountId: cash.bank },
      reason: 'Refund agreed after the cancellation',
      createdBy: cash.owner,
      approvedBy: cash.approver,
      idempotencyKey: `rev-refund-${cashContract}`,
    }),
  );
}, 300_000);

afterAll(async () => {
  await (a as Tenant | undefined)?.f.close();
  await (cash as Tenant | undefined)?.f.close();
});

describe('SS-PLAT-386: $75.01, lock-date moved decreases and the amounts to add back or defer [T-0414]', () => {
  it('flags $75.01 but not $74.99, and the moved decrease in November by its entry date', async () => {
    const nov = await prepare(a, '2026-11-01', '2026-11-30');
    const flagged = nov.missingAdjustmentNotes.map((m) => [
      m.sourceType,
      m.sourceId,
      m.decreaseNet,
      m.decreaseTax,
      m.documentDate,
      m.entryDate,
    ]);
    expect(flagged).toEqual([
      ['single_supply_cancellation', moved, '10000.0000', '1000.0000', '2026-10-20', '2026-11-01'],
      ['single_supply_variation', cent, '750.1000', '75.0100', '2026-11-20', '2026-11-20'],
    ]);
    expect(flagged.map((x) => x[1])).not.toContain(under);
    const oct = await prepare(a, '2026-10-01', '2026-10-31');
    expect(oct.missingAdjustmentNotes).toEqual([]);
    expect(oct.lodgementWarnings).toEqual([]);
  });

  it('returns the net, GST and GST-inclusive totals to add back or defer, and a lodgement warning', async () => {
    const nov = await prepare(a, '2026-11-01', '2026-11-30');
    expect(nov.missingAdjustmentNotesTotal).toEqual({
      decreaseNet: '10750.1000',
      decreaseTax: '1075.0100',
      decreaseGross: '11825.1100',
    });
    expect(nov.lodgementWarnings).toHaveLength(1);
    const w = nov.lodgementWarnings[0];
    expect(w).toMatchObject({
      code: 'ADJUSTMENT_NOTES_NOT_HELD',
      count: 2,
      asAt: nov.asAt,
      decreaseNet: '10750.1000',
      decreaseTax: '1075.0100',
      decreaseGross: '11825.1100',
    });
    expect(w?.message).toContain('$1075.01');
    expect(w?.message).toContain('$10750.10');
    expect(w?.message).toContain('$11825.11');
    expect(w?.message).toContain(nov.asAt);
  });

  it('T-0407: the warning binds the supplier and names the first BAS lodged while the note is held (RQ-0245, DL-1545)', async () => {
    const nov = await prepare(a, '2026-11-01', '2026-11-30');
    const message = nov.lodgementWarnings[0]?.message ?? '';
    // s 29-20(3) as read by GSTR 2013/2: a supplier or recipient must hold the note when it gives
    // the GST return; otherwise the decrease belongs to the first return given while it is held.
    expect(message).toContain('the supplier must hold the note when it lodges the BAS');
    expect(message).toContain('claim them in the first BAS you lodge while you hold the note');
    // T-0488 re-review 1 (DL-1742): LedgerForce carries them in; not added by hand as well.
    expect(message).toContain(
      "LedgerForce carries them into that BAS's preparation, so do not add them by hand.",
    );
    expect(message).not.toContain('the BAS for the period in which the note is held');
  });
});

describe('SS-PLAT-387: no future issue date; a note is held for a BAS only from its issue date [T-0414]', () => {
  it('refuses an issue date later than today in the company time zone; burns no number', async () => {
    const { today, tomorrow } = await days(a);
    const before = await series(a);
    const notes = await noteCount(a);
    for (const d of [tomorrow, '2099-12-31']) {
      const r = await refusal(issue(a, 'single_supply_variation', cent, d));
      expect(r.code).toBe('INVALID_ADJUSTMENT_NOTE');
      expect(r.message).toContain(`later than today ${today}`);
    }
    expect(await series(a)).toBe(before);
    expect(await noteCount(a)).toBe(notes);
    // Today itself is accepted.
    const n = await issue(a, 'single_supply_variation', under, today);
    expect(n.issueDate).toBe(today);
  });

  it('counts a note only when issued on or before the preparation date; the default is today', async () => {
    await issue(a, 'single_supply_variation', cent, '2026-11-29');
    const sourcesAt = async (asAt?: string) => {
      const bas = await prepare(a, '2026-11-01', '2026-11-30', asAt);
      return { asAt: bas.asAt, ids: bas.missingAdjustmentNotes.map((m) => m.sourceId) };
    };
    expect(await sourcesAt('2026-11-28')).toEqual({ asAt: '2026-11-28', ids: [moved, cent] });
    expect(await sourcesAt('2026-11-29')).toEqual({ asAt: '2026-11-29', ids: [moved] });
    const { today } = await days(a);
    expect(await sourcesAt()).toEqual({ asAt: today, ids: [moved] });
    // The moved decrease: a note dated after its document but before its entry date clears it.
    await issue(a, 'single_supply_cancellation', moved, '2026-10-25');
    const nov = await prepare(a, '2026-11-01', '2026-11-30');
    expect(nov.missingAdjustmentNotes).toEqual([]);
    expect(nov.missingAdjustmentNotesTotal).toEqual({
      decreaseNet: '0.0000',
      decreaseTax: '0.0000',
      decreaseGross: '0.0000',
    });
    expect(nov.lodgementWarnings).toEqual([]);
  });

  it('refuses an invalid as-at date', async () => {
    expect((await refusal(prepare(a, '2026-11-01', '2026-11-30', '2026-11-31'))).code).toBe(
      'INVALID_PERIOD',
    );
  });
});

describe('SS-PLAT-388: no adjustment note without the supplier ABN [T-0414]', () => {
  it('refuses SUPPLIER_ABN_REQUIRED, writes nothing and burns no number', async () => {
    const before = await series(cash);
    const r = await refusal(issue(cash, 'single_supply_refund', cashContract));
    expect(r.code).toBe('SUPPLIER_ABN_REQUIRED');
    expect(await series(cash)).toBe(before);
    expect(await noteCount(cash)).toBe(0);
  });
});

describe('SS-PLAT-389: cash basis — the GP-044d refund is flagged until its note is issued [T-0414]', () => {
  it('flags the refund (not the cancellation, which posted nothing); the note clears it', async () => {
    const nov = await prepare(cash, '2026-11-01', '2026-11-30');
    expect(nov.basis).toBe('cash');
    expect(
      nov.missingAdjustmentNotes.map((m) => [m.sourceType, m.decreaseNet, m.decreaseTax]),
    ).toEqual([['single_supply_refund', '3000.0000', '300.0000']]);
    expect(nov.missingAdjustmentNotesTotal).toEqual({
      decreaseNet: '3000.0000',
      decreaseTax: '300.0000',
      decreaseGross: '3300.0000',
    });
    expect(nov.lodgementWarnings.map((w) => w.code)).toEqual(['ADJUSTMENT_NOTES_NOT_HELD']);
    await cash.f.inTenant((trx) =>
      sql`UPDATE app.company SET abn = '51824753556' WHERE id = ${cash.f.companyId}::uuid`.execute(
        trx,
      ),
    );
    const n = await issue(cash, 'single_supply_refund', cashContract);
    expect(n).toMatchObject({ issueDate: '2026-11-28', decreaseTax: '300.0000' });
    const after = await prepare(cash, '2026-11-01', '2026-11-30');
    expect(after.missingAdjustmentNotes).toEqual([]);
    expect(after.lodgementWarnings).toEqual([]);
  });
});
