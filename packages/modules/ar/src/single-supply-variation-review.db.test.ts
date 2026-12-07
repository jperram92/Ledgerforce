/**
 * Single-supply variation fixes from the T-0292 accounting review (`.agent/evidence/T-0292/
 * accounting-review-1.md`: M2, m1; DL-1408, DL-1414; RQ-0222 addendum A), against a real
 * PostgreSQL as lf_app.
 *
 * SS-PLAT-316 — under the lock-date policy `post_to_first_open_date_with_note` a variation dated in
 * a locked period posts in the first open period; its GST-ADJ coding is decided by that posting
 * date and BAS preparation lists it in the period of its entry with the date it moved from.
 * SS-PLAT-317 — a contract whose attributed GST drifted from round(10% × known net) (possible only
 * for data written under the pre-T-0292 per-change rule, simulated here through the posting
 * engine) is listed by BAS preparation; a variation or final invoice that would leave the residue
 * is refused GST_DRIFT with nothing written; a variation in the change's direction corrects it.
 *
 * Tenant A (reject policy, net presentation): SS-PLAT-317 in 2026-11. Tenant B (redirect policy,
 * `credit_note_bas = ato_adjustment`): SS-PLAT-316 in 2026-10/11.
 */
import { findPeriod, post, setPeriodSettings, setPeriodStatus } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentOutbox } from './invoices.ts';
import {
  createSingleSupplyContract,
  recordSingleSupplyReceipt,
  singleSupplyContract,
} from './single-supply.ts';
import { prepareSingleSupplyBas } from './single-supply-bas.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import { recordSingleSupplyVariation } from './single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

const outbox: DocumentOutbox = { publish: async () => {} };
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

interface Tenant {
  f: LedgerFixture;
  party: string;
  owner: string;
  admin: string;
  services: string;
}

async function seed(f: LedgerFixture, creditNoteBas?: 'ato_adjustment'): Promise<Tenant> {
  const profiles = await seedBillingCompany(f);
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const owner = await f.addUser('owner');
  const admin = await f.addUser('finance_admin');
  await f.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      ...(creditNoteBas ? { creditNoteBas } : {}),
    }),
  );
  return {
    f,
    party,
    owner,
    admin,
    services: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
  };
}

let a: Tenant;
let b: Tenant;
let seq = 0;

async function contract(t: Tenant, date: string, receipts: readonly [string, string][]) {
  const n = ++seq;
  const c = await t.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: t.f.companyId,
      partyId: t.party,
      reference: `REV-${String(n)}`,
      contractDate: date,
      knownNet: '10000.00',
      confirmedBy: t.owner,
      idempotencyKey: `rev-contract-${String(n)}`,
    }),
  );
  for (const [i, [d, gross]] of receipts.entries()) {
    await t.f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: t.f.companyId,
        contractId: c.contractId,
        receiptDate: d,
        gross,
        depositTo: { accountId: t.f.acct['1010'] ?? '' },
        idempotencyKey: `rev-${String(n)}-r${String(i)}`,
      }),
    );
  }
  return c;
}

const vary = (t: Tenant, contractId: string, key: string, date: string, variedNet: string) =>
  t.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: t.f.companyId,
      contractId,
      variationDate: date,
      variedNet,
      reason: 'Scope agreed with the customer',
      idempotencyKey: key,
      createdBy: t.owner,
    }),
  );

const finalise = (t: Tenant, contractId: string, key: string, date: string, amount: string) =>
  t.f.inTenant((trx) =>
    finaliseSingleSupply(
      trx,
      {
        companyId: t.f.companyId,
        contractId,
        invoiceDate: date,
        lines: [{ description: 'Project completed', productProfileId: t.services, amount }],
        idempotencyKey: key,
        createdBy: t.owner,
      },
      { outbox },
    ),
  );

const prepare = (t: Tenant, from: string, to: string) =>
  t.f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: t.f.companyId, from, to }));

const counts = (t: Tenant) =>
  t.f.inTenant(async (trx) => {
    const r = await sql<{ e: number; v: number; s: number }>`
      SELECT (SELECT count(*)::int FROM app.journal_entry) AS e,
             (SELECT count(*)::int FROM app.single_supply_variation) AS v,
             (SELECT count(*)::int FROM app.single_supply_contract_status) AS s`.execute(trx);
    return r.rows[0];
  });

const codesOf = (t: Tenant, entryId: string) =>
  t.f.inTenant(
    async (trx) =>
      (
        await sql<{ code: string | null; entry_date: string }>`
          SELECT tc.code, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date
            FROM app.journal_line l
            JOIN app.journal_entry e ON e.id = l.entry_id
            LEFT JOIN app.tax_code tc ON tc.id = l.tax_code_id
           WHERE l.entry_id = ${entryId}::uuid ORDER BY l.line_no`.execute(trx)
      ).rows,
  );

beforeAll(async () => {
  const fa = await createLedgerFixture('01900000-0000-7000-8000-000000029211');
  const fb = await createLedgerFixture('01900000-0000-7000-8000-000000029212', { tdb: fa.tdb });
  a = await seed(fa);
  b = await seed(fb, 'ato_adjustment');
  await fb.inTenant((trx) =>
    setPeriodSettings(trx, {
      settings: {
        lockDatePolicy: 'post_to_first_open_date_with_note',
        payoutUnderArLock: 'override',
      },
      setBy: b.owner,
      reason: 'T-0292 review M2: variations under the redirect policy',
    }),
  );
}, 240_000);

afterAll(async () => {
  await (b as Tenant | undefined)?.f.close();
  await (a as Tenant | undefined)?.f.close();
});

describe('SS-PLAT-316: a variation under post_to_first_open_date_with_note (review M2, DL-1408)', () => {
  it('SS-PLAT-316 a variation dated in an AR-locked month posts on the first open date, is coded GST-ADJ by that date (ato_adjustment) and is listed by BAS preparation in the period of its entry with the date it moved from [T-0292]', async () => {
    const c = await contract(b, '2026-10-01', [['2026-10-02', '3300.00']]);
    await b.f.inTenant(async (trx) => {
      const period = await findPeriod(trx, b.f.companyId, '2026-10-15');
      await setPeriodStatus(trx, {
        periodId: period?.id ?? '',
        status: 'ar_locked',
        actorId: b.admin,
      });
    });
    const v = await vary(b, c.contractId, 'm2-1', '2026-10-20', '10500.00');
    expect(v).toMatchObject({ variationDate: '2026-10-20', changeTax: '50.0000' });
    const lines = await codesOf(b, v.entryId ?? '');
    expect(lines.map((l) => l.entry_date)).toEqual(Array(4).fill('2026-11-01'));
    // The coded CUSTOMER_PREPAYMENTS line and the GST collected line carry GST-ADJ: the GST it
    // adjusts was attributed in October, an earlier BAS period than the November posting.
    expect(lines.map((l) => l.code)).toEqual([null, null, 'GST-ADJ', 'GST-ADJ']);
    const nov = await prepare(b, '2026-11-01', '2026-11-30');
    expect(nov.variations).toEqual([
      expect.objectContaining({
        variationId: v.variationId,
        variationDate: '2026-10-20',
        entryDate: '2026-11-01',
        movedFrom: '2026-10-20',
      }),
    ]);
    expect((await prepare(b, '2026-10-01', '2026-10-31')).variations).toEqual([]);
  });
});

describe('SS-PLAT-317: a drifted attributed GST is listed and never left behind (review m1, DL-1414)', () => {
  it('SS-PLAT-317 BAS preparation lists the drift; a variation or a final invoice that would leave it is refused GST_DRIFT with nothing written; a variation in the change direction corrects it and the final invoice then reports round(10% × final net) [T-0292]', async () => {
    const c = await contract(a, '2026-11-01', [
      ['2026-11-10', '3300.00'],
      ['2026-11-25', '3300.00'],
    ]);
    await vary(a, c.contractId, 'm1-ok', '2026-11-28', '10000.05');
    // Simulate a variation recorded under the superseded per-change rule (pre-T-0292 data):
    // 10,000.05 → 10,000.10 with GST 0.01 on the 0.05 change (the corrected GST is 0.00).
    const k = await a.f.inTenant((trx) => singleSupplyContract(trx, a.f.companyId, c.contractId));
    await a.f.inTenant(async (trx) => {
      const on = { partyId: k.partyId, dimensions: [k.dimensionValueId] };
      const posted = await post(trx, {
        companyId: a.f.companyId,
        idempotencyKey: 'm1-legacy',
        entryDate: '2026-11-29',
        sourceType: 'ar_prepayment',
        sourceId: c.contractId,
        memo: 'Legacy per-change variation (test data)',
        lines: [
          { account: { role: 'CUSTOMER_PREPAYMENTS' }, debit: '0.05', ...on },
          { account: { role: 'GST_ATTRIBUTED_UNBILLED' }, debit: '0.01', ...on },
          {
            account: { role: 'CUSTOMER_PREPAYMENTS' },
            credit: '0.05',
            taxCodeId: k.taxCodeId,
            taxAmount: '0.01',
            ...on,
          },
          { account: { role: 'GST_COLLECTED' }, credit: '0.01' },
        ],
      });
      await trx
        .insertInto('app.single_supply_variation')
        .values({
          company_id: a.f.companyId,
          contract_id: c.contractId,
          variation_date: '2026-11-29',
          varied_net: '10000.10',
          change_net: '0.05',
          change_tax: '0.01',
          entry_id: posted.entryId,
          reason: 'Legacy per-change variation',
          idempotency_key: 'm1-legacy',
          created_by: a.owner,
        })
        .execute();
    });
    const nov = await prepare(a, '2026-11-01', '2026-11-30');
    expect(nov.gstDrift).toEqual([
      {
        contractId: c.contractId,
        reference: c.reference,
        knownNet: '10000.1000',
        attributedTax: '1000.0200',
        correctedTax: '1000.0100',
        residue: '-0.0100',
      },
    ]);

    const before = await counts(a);
    // +0.01: the corrected GST 1,000.01 is below the attributed 1,000.02, against an increase.
    // DL-1417 (T-0361, re-review R2-m1): the refusal calls the drift a legacy data defect, tells
    // the user not to record a variation to correct it (a variation must reflect a price the
    // customer agreed) and points to gstDrift in BAS preparation and the follow-up card T-0375.
    const remedy = [
      /legacy data defect/,
      /do not record a variation to correct it/i,
      /agreed with the customer/,
      /gstDrift/,
      /T-0375/,
    ];
    const up = await refusal(vary(a, c.contractId, 'm1-up', '2026-11-30', '10000.11'));
    expect(up).toMatchObject({
      code: 'GST_DRIFT',
      message: expect.stringMatching(/1000\.02.*1000\.01/),
    });
    const fin = await refusal(finalise(a, c.contractId, 'm1-fin-drift', '2026-12-15', '10000.10'));
    expect(fin).toMatchObject({
      code: 'GST_DRIFT',
      message: expect.stringMatching(/1000\.02.*1000\.01/),
    });
    for (const message of [up.message, fin.message]) {
      for (const r of remedy) expect(message).toMatch(r);
      expect(message).not.toMatch(/record a variation (in the other direction|that corrects)/);
    }
    expect(await counts(a)).toEqual(before);

    // MECHANISM ONLY, NOT A RECOMMENDED PRACTICE (DL-1417): this proves that a later change whose
    // GST corrects the residue is accepted and clears the drift. A real variation must reflect a
    // price change the customer agreed; never record one to fix a GST rounding residue.
    // A decrease of 0.01 carries GST −0.01 and brings the contract back to round(10% × net).
    const fix = await vary(a, c.contractId, 'm1-down', '2026-11-30', '10000.09');
    expect(fix).toMatchObject({ changeNet: '-0.0100', changeTax: '-0.0100' });
    expect((await prepare(a, '2026-11-01', '2026-11-30')).gstDrift).toEqual([]);
    const inv = await finalise(a, c.contractId, 'm1-fin', '2026-12-15', '10000.09');
    expect(inv).toMatchObject({ taxTotal: '1000.0100', grossTotal: '11000.1000' });
  });
});
