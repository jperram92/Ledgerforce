/**
 * Test helpers for BAS lodgement histories (T-0457 re-review 3; ADR-0140 A7). One company per
 * history, created in a shared test database; GP-057b decreases (net 750.10, GST 75.01), adjustment
 * notes, preparations, lodgement records with and without snapshots, and confirmations. Used by
 * the hand-written re-review tests and by the model-based property test.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { issueAdjustmentNote } from '../adjustment-notes.ts';
import { confirmLodgedBasDecreases, recordLodgedBas } from '../bas-lodged-snapshot.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from '../single-supply.ts';
import { prepareSingleSupplyBas, type LodgedBasWarning } from '../single-supply-bas.ts';
import { recordSingleSupplyVariation } from '../single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './batch-fixture.ts';

export type Frequency = 'monthly' | 'quarterly' | 'annual';
export type Period = readonly [string, string];

export interface History {
  f: LedgerFixture;
  acme: string;
  owner: string;
  seq: number;
}

export interface HistoryBase {
  tdb: LedgerFixture['tdb'] | undefined;
  all: History[];
}

export const newHistoryBase = (): HistoryBase => ({ tdb: undefined, all: [] });

/** A company with the given BAS frequency settings, in tenant `...0457{n}` (n has 2 digits). */
export async function startHistory(
  b: HistoryBase,
  tenant: string,
  freqs: readonly (readonly [string, Frequency])[] = [['2026-07-01', 'monthly']],
): Promise<History> {
  const f = await createLedgerFixture(tenant, b.tdb ? { tdb: b.tdb } : {});
  b.tdb ??= f.tdb;
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const owner = await f.addUser('owner');
  await f.inTenant(async (trx) => {
    for (const [effectiveFrom, basFrequency] of freqs) {
      await setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom,
        gstBasis: 'accrual',
        basFrequency,
      });
    }
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  const x: History = { f, acme, owner, seq: 0 };
  b.all.push(x);
  return x;
}

export async function closeHistories(b: HistoryBase): Promise<void> {
  for (const x of b.all.reverse()) await x.f.close();
  b.all.length = 0;
}

/** Today in the company's report time zone. */
export const todayOf = (x: History): Promise<string> =>
  x.f.inTenant(
    async (trx) =>
      (
        await sql<{ d: string }>`
          SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS d`.execute(
          trx,
        )
      ).rows[0]?.d ?? '',
  );

/** A GP-057b decrease: GST on 9,249.90 is 924.99, so the change is GST −75.01 (net −750.10). */
export async function decrease(x: History, variationDate: string): Promise<string> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `RH-${String(n)}`,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `rh-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `rh-${String(n)}-r`,
    }),
  );
  const v = await x.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      variationDate,
      variedNet: '9249.90',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `rh-vary-${String(n)}`,
      createdBy: x.owner,
    }),
  );
  return v.variationId;
}

export const issue = (x: History, sourceId: string, issueDate: string) =>
  x.f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: x.f.companyId,
      sourceType: 'single_supply_variation',
      sourceId,
      issueDate,
      issuedBy: x.owner,
    }),
  );

export const prepare = (x: History, [from, to]: Period, asAt?: string) =>
  x.f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, {
      companyId: x.f.companyId,
      from,
      to,
      ...(asAt === undefined ? {} : { asAt }),
    }),
  );

export const lodge = (x: History, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordLodgedBas(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

/** A lodgement recorded through the tax module alone: no snapshot (as before T-0457). */
export const lodgeWithoutSnapshot = (x: History, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordBasLodgement(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

export const confirm = (x: History, lodgementId: string, claimed: readonly string[]) =>
  x.f.inTenant((trx) =>
    confirmLodgedBasDecreases(trx, {
      companyId: x.f.companyId,
      lodgementId,
      claimed: claimed.map((sourceId) => ({ sourceType: 'single_supply_variation', sourceId })),
      confirmedBy: x.owner,
    }),
  );

export const find = (ws: readonly LodgedBasWarning[], code: string) =>
  ws.filter((w) => w.code === code);
export const ids = (w: LodgedBasWarning | undefined) => (w?.decreases ?? []).map((m) => m.sourceId);
