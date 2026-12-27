/**
 * SS-PLAT-232: single-supply BAS preparation (T-0218: T-0204 AC-4, AC-7, AC-9 presentation;
 * ADR-0089 addendum A R10; Approved GP-040a, GP-044a, GP-020; RQ-0206; DL-1140..DL-1143), against
 * a real PostgreSQL as lf_app, through the production posting paths of T-0203/T-0217/T-0231.
 *
 * Tax settings: accruals monthly from 2026-07-01, cash monthly from 2027-03-01, accruals
 * quarterly from 2027-04-01. Contracts (known net 10,000.00, GST 1,000.00):
 * - C1 received 3,300.00 on 2026-11-10 (GP-040a), cancelled 2026-12-05 with the refund agreed
 *   (GP-044a) — December holds GP-044a alone.
 * - C2 received 3,300.00 on 2026-10-15: 700.00 unbilled from then on.
 * - C3 received 3,300.00 on 2026-11-20: 700.00 unbilled from then on.
 * - C4 received 3,300.00 on 2026-11-25, reversed 2027-01-10 (after November's BAS: error
 *   correction).
 * - C5 dated 2027-03-05 on the cash basis, open, no receipt.
 * Plus GP-020 prepayments on 2026-11-12 (progressive_periodic) and 2026-11-13 (security deposit).
 */
import { seedOlderTaxSettings } from '@ledgerforce/db/testing';
import { closeBasRecordingFence, generateFiscalYear } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { BAS_LABELS, PRESENTED_BAS_LABELS, seedTaxCodes, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAdjustmentNote } from './adjustment-notes.ts';
import { recordPrepayment } from './prepayments.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { cancelSingleSupply } from './single-supply-cancel.ts';
import { reverseSingleSupplyReceipt } from './single-supply-reversal.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let acme = '';
let owner = '';
const c: Record<string, string> = {};
const receipts: Record<string, { receiptId: string; entryId: string }> = {};
const prepay: Record<string, string> = {};
let reversal = { reversalId: '', entryId: '' };
let otherContract = '';

const full = <L extends string>(labels: readonly L[], want: Partial<Record<L, string>>) =>
  Object.fromEntries(labels.map((l) => [l, want[l] ?? '0.0000']));

async function seedTenant(
  x: LedgerFixture,
  settings: readonly (readonly [string, 'accrual' | 'cash', 'monthly' | 'quarterly'])[],
) {
  const profiles = await seedBillingCompany(x);
  const [party = ''] = await seedBillableCustomers(x, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-10-01',
  });
  const user = await x.addUser('owner');
  await x.inTenant(async (trx) => {
    for (const startYear of [2027, 2028]) {
      await generateFiscalYear(trx, { companyId: x.companyId, convention: 'AU', startYear });
    }
    // Both bases in one company: older data since T-0499 (DL-1809), seeded past the guard.
    await seedOlderTaxSettings(x.admin, x.companyId, settings);
  });
  return { party, user };
}

let seq = 0;
const contract = (x: LedgerFixture, party: string, user: string, ref: string, date: string) =>
  x.inTenant(
    async (trx) =>
      (
        await createSingleSupplyContract(trx, {
          companyId: x.companyId,
          partyId: party,
          reference: ref,
          contractDate: date,
          knownNet: '10000.00',
          confirmedBy: user,
          idempotencyKey: `bas-contract-${ref}`,
        })
      ).contractId,
  );
const receive = (x: LedgerFixture, contractId: string, date: string) =>
  x.inTenant(async (trx) => {
    const r = await recordSingleSupplyReceipt(trx, {
      companyId: x.companyId,
      contractId,
      receiptDate: date,
      gross: '3300.00',
      depositTo: { accountId: x.acct['1010'] ?? '' },
      idempotencyKey: `bas-receipt-${String(++seq)}`,
    });
    return { receiptId: r.receiptId, entryId: r.entryId };
  });

const prepare = (from: string, to: string, x: LedgerFixture = f, companyId = x.companyId) =>
  x.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId, from, to }));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000021811');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000021812', { tdb: f.tdb });
  const settings = [
    ['2026-07-01', 'accrual', 'monthly'],
    ['2027-03-01', 'cash', 'monthly'],
    ['2027-04-01', 'accrual', 'quarterly'],
  ] as const;
  ({ party: acme, user: owner } = await seedTenant(f, settings));
  const o = await seedTenant(other, settings);

  c.C1 = await contract(f, acme, owner, 'C1', '2026-11-01');
  c.C2 = await contract(f, acme, owner, 'C2', '2026-10-01');
  c.C3 = await contract(f, acme, owner, 'C3', '2026-11-01');
  c.C4 = await contract(f, acme, owner, 'C4', '2026-11-01');
  receipts.C2 = await receive(f, c.C2, '2026-10-15');
  receipts.C1 = await receive(f, c.C1, '2026-11-10');
  receipts.C3 = await receive(f, c.C3, '2026-11-20');
  receipts.C4 = await receive(f, c.C4, '2026-11-25');
  for (const [key, date, supplyType] of [
    ['progressive', '2026-11-12', 'progressive_periodic'],
    ['bond', '2026-11-13', 'security_deposit'],
  ] as const) {
    prepay[key] = await f.inTenant(
      async (trx) =>
        (
          await recordPrepayment(trx, {
            companyId: f.companyId,
            partyId: acme,
            receiptDate: date,
            gross: '3300.00',
            supplyType,
            depositTo: { accountId: f.acct['1010'] ?? '' },
            idempotencyKey: `bas-prepay-${key}`,
          })
        ).prepaymentId,
    );
  }
  await f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: f.companyId,
      contractId: c.C1 ?? '',
      cancelDate: '2026-12-05',
      refund: 'agreed',
      reason: 'Customer cancelled the project',
      idempotencyKey: 'bas-cancel-c1',
      createdBy: owner,
    }),
  );
  reversal = await f.inTenant(async (trx) => {
    const v = await reverseSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      receiptId: receipts.C4?.receiptId ?? '',
      reversalDate: '2027-01-10',
      reason: 'Receipt posted in error (payment dishonoured)',
      idempotencyKey: 'bas-reverse-c4',
      createdBy: owner,
    });
    return { reversalId: v.reversalId, entryId: v.entryId };
  });
  c.C5 = await contract(f, acme, owner, 'C5', '2027-03-05');

  // Another tenant: an aged, unbilled contract of its own.
  otherContract = await contract(other, o.party, o.user, 'X1', '2026-10-01');
  await receive(other, otherContract, '2026-10-15');
}, 300_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-232: single-supply BAS preparation', () => {
  it('SS-PLAT-232 AC-7 GP-044a alone in December: raw G1 −11,000.00 / 1A −1,000.00, presented as a decreasing adjustment G18 11,000.00 / 1B 1,000.00, never a negative label [T-0218]', async () => {
    // T-0427 (ADR-0140 R6, DL-1618): without an adjustment note held, the GST 1,000.00 decrease is
    // left out of December's labels; the ledger (raw) still has it.
    const unheld = await prepare('2026-12-01', '2026-12-31');
    expect(unheld.raw).toEqual(full(BAS_LABELS, { G1: '-11000.0000', '1A': '-1000.0000' }));
    expect(unheld.missingAdjustmentNotes.map((m) => m.sourceId)).toEqual([c.C1]);
    expect(unheld.labels).toEqual(full(PRESENTED_BAS_LABELS, {}));
    expect(unheld.moves).toEqual([]);
    // With the note issued (held as at today), the presentation of T-0218 applies.
    await f.inTenant(async (trx) => {
      await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
                 WHERE id = ${f.companyId}::uuid`.execute(trx);
      await issueAdjustmentNote(trx, {
        companyId: f.companyId,
        sourceType: 'single_supply_cancellation',
        sourceId: c.C1 ?? '',
        issueDate: '2026-12-05',
        issuedBy: owner,
      });
    });
    const p = await prepare('2026-12-01', '2026-12-31');
    expect(p.basis).toBe('accrual');
    expect(p.missingAdjustmentNotes).toEqual([]);
    expect(p.raw).toEqual(full(BAS_LABELS, { G1: '-11000.0000', '1A': '-1000.0000' }));
    expect(p.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '11000.0000', '1B': '1000.0000' }));
    expect(p.moves).toEqual([
      { from: 'G1', to: 'G18', amount: '11000.0000' },
      { from: '1A', to: '1B', amount: '1000.0000' },
    ]);
    expect(p.prepayments).toEqual([]);
    expect(p.errorCorrections).toEqual([]);
  });

  it('SS-PLAT-232 AC-4 November lists every contributing prepayment with its supply pattern (GP-020 progressive and security deposit, three single-supply receipts, the later-reversed one marked) [T-0218]', async () => {
    const p = await prepare('2026-11-01', '2026-11-30');
    expect(p.moves).toEqual([]);
    expect(
      p.prepayments.map((x) => [
        x.receiptDate,
        x.pattern,
        x.source,
        x.contractReference,
        x.reversalDate,
      ]),
    ).toEqual([
      ['2026-11-10', 'single_supply', 'single_supply_receipt', 'C1', null],
      ['2026-11-12', 'progressive_periodic', 'customer_prepayment', null, null],
      ['2026-11-13', 'security_deposit', 'customer_prepayment', null, null],
      ['2026-11-20', 'single_supply', 'single_supply_receipt', 'C3', null],
      ['2026-11-25', 'single_supply', 'single_supply_receipt', 'C4', '2027-01-10'],
    ]);
    const c1 = p.prepayments[0];
    expect(c1).toMatchObject({
      id: receipts.C1?.receiptId,
      entryId: receipts.C1?.entryId,
      partyId: acme,
      contractId: c.C1,
      contractBasis: 'accrual',
      gross: '3300.0000',
      net: '3000.0000',
      tax: '300.0000',
    });
    expect(p.prepayments[1]).toMatchObject({
      id: prepay.progressive,
      contractId: null,
      contractBasis: null,
    });
    // Nothing in November is 90 days old yet (C2 attributed 2026-10-15: 46 days).
    expect(p.agedUnbilled).toEqual([]);
  });

  it('SS-PLAT-232 AC-4 aged unbilled report: in January only C2 (700.00 unbilled since 2026-10-15, 108 days); C3 is 72 days old, C1 and C4 are cleared [T-0218]', async () => {
    const p = await prepare('2027-01-01', '2027-01-31');
    expect(p.agedUnbilled).toEqual([
      {
        contractId: c.C2,
        reference: 'C2',
        partyId: acme,
        attributionDate: '2026-10-15',
        ageDays: 108,
        balance: '700.0000',
      },
    ]);
  });

  it("SS-PLAT-232 AC-9 January presents C4's reversal as an error correction of November's BAS and its GP-040a mirror at G18/1B [T-0218]", async () => {
    const p = await prepare('2027-01-01', '2027-01-31');
    expect(p.errorCorrections).toEqual([
      {
        reversalId: reversal.reversalId,
        receiptId: receipts.C4?.receiptId,
        contractId: c.C4,
        reference: 'C4',
        receiptDate: '2026-11-25',
        reversalDate: '2027-01-10',
        basPeriodEnd: '2026-11-30',
        reversedEntryId: receipts.C4?.entryId,
        entryId: reversal.entryId,
      },
    ]);
    expect(p.raw).toEqual(full(BAS_LABELS, { G1: '-11000.0000', '1A': '-1000.0000' }));
    expect(p.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '11000.0000', '1B': '1000.0000' }));
  });

  // Superseded by T-0499 (DL-1809): the basis flag of Apr–Jun 2027 (C5 recorded on the cash
  // basis in an accruals period) can only arise in settings that hold two bases, and a BAS after
  // their first change is no longer prepared: the period is refused with the reason instead.
  it('SS-PLAT-232 AC-4 basis flag: in Apr–Jun 2027, after the older settings change basis, preparation is refused BASIS_CHANGED (T-0499); before the change nothing is flagged [T-0218]', async () => {
    const e = await prepare('2027-04-01', '2027-06-30').then(
      () => ({ code: 'accepted', message: '' }),
      (x: unknown) => x as { code: string; message: string },
    );
    expect(e.code).toBe('BASIS_CHANGED');
    expect(e.message).toContain('1 Mar 2027');
    // January: C5 does not exist yet.
    expect((await prepare('2027-01-01', '2027-01-31')).basisFlags).toEqual([]);
    // The aged report this test also checked, kept on the last month before the change: C2
    // (since 2026-10-15) and C3 (since 2026-11-20) are both over 90 days old at 28 February.
    const feb = await prepare('2027-02-01', '2027-02-28');
    expect(feb.agedUnbilled.map((x) => [x.reference, x.ageDays, x.balance])).toEqual([
      ['C2', 136, '700.0000'],
      ['C3', 100, '700.0000'],
    ]);
  });

  it('SS-PLAT-232 AC-4 the basis guard applies: a period across the cash change is refused BASIS_CHANGED_IN_PERIOD [T-0218]', async () => {
    const e = await prepare('2027-02-01', '2027-03-31').then(
      () => ({ code: 'accepted' }),
      (x: unknown) => x as { code: string },
    );
    expect(e.code).toBe('BASIS_CHANGED_IN_PERIOD');
  });

  it("SS-PLAT-232 AC-4 cross-tenant safe: each tenant sees only its own contracts and prepayments; naming the other tenant's company is refused NO_TAX_SETTINGS [T-0218]", async () => {
    const mine = await prepare('2026-10-01', '2027-01-31');
    expect(mine.agedUnbilled.map((x) => x.reference)).toEqual(['C2']);
    expect(mine.prepayments.every((x) => x.contractId !== otherContract)).toBe(true);
    const theirs = await prepare('2026-10-01', '2027-01-31', other);
    expect(theirs.agedUnbilled.map((x) => [x.contractId, x.reference])).toEqual([
      [otherContract, 'X1'],
    ]);
    expect(theirs.prepayments.map((x) => x.contractReference)).toEqual(['X1']);
    expect(theirs.errorCorrections).toEqual([]);
    const leak = await prepare('2026-10-01', '2027-01-31', other, f.companyId).then(
      () => ({ code: 'accepted' }),
      (x: unknown) => x as { code: string },
    );
    expect(leak.code).toBe('NO_TAX_SETTINGS');
  });
});

/** Resolves on its own, or 'pending' if not settled within `ms`. */
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);

/** A company of the tenant on accruals from 2026-07-01, with the tax codes and one customer. */
async function accrualsCompany(name: string): Promise<{ co: string; party: string }> {
  const co = await f.addCompany(name);
  const party = await f.inTenant(async (trx) => {
    await seedTaxCodes(trx, co);
    await setTaxSettings(trx, {
      companyId: co,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    const p = await trx
      .insertInto('app.party')
      .values({ company_id: co, legal_name: `${name} Customer Pty Ltd`, status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return p.id;
  });
  return { co, party };
}

describe('SS-PLAT-232 a contract on another basis than the company’s (T-0499 review 3 R3)', () => {
  it('SS-PLAT-232 AC-4 basis flag, on older data: a company on the cash basis throughout whose August contract was made on accruals is flagged in August, not refused [T-0218, T-0499]', async () => {
    const { co, party } = await accrualsCompany('Flag Older Co');
    const contractId = await f.inTenant(
      async (trx) =>
        (
          await createSingleSupplyContract(trx, {
            companyId: co,
            partyId: party,
            reference: 'FLAG-1',
            contractDate: '2026-08-01',
            knownNet: '10000.00',
            confirmedBy: owner,
            idempotencyKey: 'flag-older-contract',
          })
        ).contractId,
    );
    // Older data: the settings rewritten to cash, past the guard, with the contract left on accruals.
    await seedOlderTaxSettings(f.admin, co, [['2026-07-01', 'cash', 'monthly']]);
    const p = await prepare('2026-08-01', '2026-08-31', f, co);
    expect(p.basis).toBe('cash');
    expect(p.basisFlags).toEqual([
      { contractId, reference: 'FLAG-1', contractBasis: 'accrual', periodBasis: 'cash' },
    ]);
  });

  it('contract creation holds the BAS recording fence before it reads the basis, so it waits for a basis correction in flight [T-0499 R3]', async () => {
    const { co, party } = await accrualsCompany('Fence Contract Co');
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let closed: () => void = () => {};
    const isClosed = new Promise<void>((r) => {
      closed = r;
    });
    const closer = f.inTenant(async (trx) => {
      await closeBasRecordingFence(trx, co);
      closed();
      await held;
    });
    await isClosed;
    const creation = f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: co,
        partyId: party,
        reference: 'FENCE-1',
        contractDate: '2026-08-01',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'fence-contract',
      }),
    );
    expect(await within(creation, 400)).toBe('pending');
    release();
    await closer;
    expect((await creation).contractId).toBeTruthy();
  });
});
