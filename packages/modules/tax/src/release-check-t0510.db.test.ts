/**
 * SS-PLAT-556, release check (T-0510 accounting review 1 M1, DL-1789): which recorded or possibly
 * lodged BAS periods hold the error of a reversed cash allocation counted as more cash, with the GST
 * amount and the direction per period. Real PostgreSQL as lf_app, every journal through the posting
 * engine. Cases, on the cash basis (monthly):
 * - the reversal was in the recorded figures (recorded before the lodgement, which was before the
 *   fix): twice the GST reversed;
 * - the reversal was recorded after the lodgement (dated inside the lodged period): once;
 * - a BAS recorded after the fix: nothing;
 * - no recorded lodgement: listed as "not recorded in LedgerForce, may have been lodged with the
 *   ATO: check";
 * - direction: a failed refund of a credit note left GST underpaid; a reversed receipt overpaid;
 * - without a tenant set the check fails loudly; it never answers "nothing found".
 */
import { randomUUID } from 'node:crypto';
import {
  allocate,
  entrySeriesFor,
  post,
  reverseAllocation,
  SOURCE_TYPES,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CASH_SETTLEMENT_SOURCE_TYPES } from './bas.ts';
import { recordBasLodgement } from './bas-lodgement.ts';
import {
  RELEASE_CHECK_T0510_CASH_SOURCES,
  reversedCashAllocationCheck,
  runReleaseCheckT0510,
} from './release-check-t0510.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings } from './tax-settings.ts';

let f: LedgerFixture;
let n = 0;
interface Co {
  id: string;
  acct: Record<string, string>;
  party: string;
}

async function company(basis: 'cash' | 'accrual' = 'cash'): Promise<Co> {
  n += 1;
  const id = await f.addCompany(`Release Co ${String(n)}`);
  const { acct } = f.chart(id);
  const party = await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: id, code, prefix: `C${String(n)}-${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    await seedTaxCodes(trx, id);
    await setTaxSettings(trx, {
      companyId: id,
      effectiveFrom: '2026-07-01',
      gstBasis: basis,
      basFrequency: 'monthly',
    });
    const p = await trx
      .insertInto('app.party')
      .values({ company_id: id, legal_name: `Customer ${String(n)} Pty Ltd`, status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return p.id;
  });
  return { id, acct, party };
}

/** A credit note of 220.00 (GST 20.00) or an invoice of 1,375.00 (GST 125.00). */
const document = (co: Co, kind: 'credit' | 'invoice', date: string) =>
  f.inTenant(async (trx) => {
    const tax = (await taxCodeIdOn(trx, co.id, 'GST', date)) ?? '';
    const [gross, net, gst] =
      kind === 'credit' ? ['220.00', '200.00', '20.00'] : ['1375.00', '1250.00', '125.00'];
    const dr = kind === 'invoice';
    return (
      await post(trx, {
        companyId: co.id,
        idempotencyKey: randomUUID(),
        entryDate: date,
        sourceType: dr ? 'ar_invoice' : 'ar_credit_note',
        lines: [
          {
            account: { role: 'AR_CONTROL' },
            ...(dr ? { debit: gross } : { credit: gross }),
            partyId: co.party,
          },
          {
            account: { id: co.acct['4110'] ?? '' },
            ...(dr ? { credit: net } : { debit: net }),
            taxCodeId: tax,
            taxAmount: gst,
          },
          {
            account: { role: 'GST_COLLECTED' },
            ...(dr ? { credit: gst } : { debit: gst }),
            taxCodeId: tax,
          },
        ],
      })
    ).entryId;
  });

/** A refund (credit) or receipt (invoice) of the whole document, allocated; returns the allocation. */
const settle = (co: Co, doc: string, kind: 'credit' | 'invoice', date: string) =>
  f.inTenant(async (trx) => {
    const amount = kind === 'credit' ? '220.00' : '1375.00';
    const bank = co.acct['1010'] ?? '';
    const cash = await post(trx, {
      companyId: co.id,
      idempotencyKey: randomUUID(),
      entryDate: date,
      sourceType: kind === 'credit' ? 'ar_refund' : 'ar_receipt',
      lines:
        kind === 'credit'
          ? [
              { account: { role: 'AR_CONTROL' }, debit: amount, partyId: co.party },
              { account: { id: bank }, credit: amount },
            ]
          : [
              { account: { id: bank }, debit: amount },
              { account: { role: 'AR_CONTROL' }, credit: amount, partyId: co.party },
            ],
    });
    const [from] = await subledgerEntriesOf(trx, cash.entryId);
    const [to] = await subledgerEntriesOf(trx, doc);
    return (
      await allocate(trx, {
        companyId: co.id,
        idempotencyKey: randomUUID(),
        fromEntryId: from?.id ?? '',
        toEntryId: to?.id ?? '',
        amount,
        allocationDate: date,
      })
    ).allocationId;
  });

const unapply = (co: Co, allocationId: string, date: string) =>
  f.inTenant((trx) =>
    reverseAllocation(trx, {
      companyId: co.id,
      idempotencyKey: randomUUID(),
      allocationId,
      allocationDate: date,
    }),
  );

const lodge = (co: Co, from: string, to: string, lodgedOn: string) =>
  f.inTenant((trx) => recordBasLodgement(trx, { companyId: co.id, from, to, lodgedOn }));

const now = async () =>
  (
    await f.admin.query<{ t: string }>(
      'SELECT to_char(clock_timestamp() AT TIME ZONE \'UTC\', \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS t',
    )
  ).rows[0]?.t ?? '';

const check = (fixedAt: string) =>
  f.inTenant((trx) => reversedCashAllocationCheck(trx, { fixedAt }));

const cos: Record<string, Co> = {};
let fixedAt = '';
let lateFix = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000051003');
  // A: refund and its failure in November, November recorded, all before the fix: twice.
  cos.A = await company();
  const cnA = await document(cos.A, 'credit', '2026-11-05');
  await unapply(cos.A, await settle(cos.A, cnA, 'credit', '2026-11-18'), '2026-11-27');
  await lodge(cos.A, '2026-11-01', '2026-11-30', '2026-12-21');
  // B: November recorded with the refund, then the failure dated 27 Nov is recorded: once.
  cos.B = await company();
  const cnB = await document(cos.B, 'credit', '2026-11-05');
  const aB = await settle(cos.B, cnB, 'credit', '2026-11-18');
  await lodge(cos.B, '2026-11-01', '2026-11-30', '2026-12-21');
  await unapply(cos.B, aB, '2026-11-27');
  // D: refund October, failure November, nothing recorded: check.
  cos.D = await company();
  const cnD = await document(cos.D, 'credit', '2026-10-05');
  await unapply(cos.D, await settle(cos.D, cnD, 'credit', '2026-10-18'), '2026-11-03');
  // E: receipt October, reversed November, November recorded before the fix: overpaid, twice.
  cos.E = await company();
  const invE = await document(cos.E, 'invoice', '2026-10-05');
  await unapply(cos.E, await settle(cos.E, invE, 'invoice', '2026-10-18'), '2026-11-03');
  await lodge(cos.E, '2026-11-01', '2026-11-30', '2026-12-21');
  // An accruals company with a reversal: not a cash-basis company, not checked.
  cos.X = await company('accrual');
  const cnX = await document(cos.X, 'credit', '2026-11-05');
  await unapply(cos.X, await settle(cos.X, cnX, 'credit', '2026-11-18'), '2026-11-27');
  fixedAt = await now();
  // C: everything after the fix, November recorded after it: nothing.
  cos.C = await company();
  const cnC = await document(cos.C, 'credit', '2026-11-05');
  await unapply(cos.C, await settle(cos.C, cnC, 'credit', '2026-11-18'), '2026-11-27');
  await lodge(cos.C, '2026-11-01', '2026-11-30', '2026-12-21');
  lateFix = await now();
}, 300_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-556 release check for BASs prepared before the T-0510 fix [T-0510]', () => {
  it('the cash document types are those of the BAS query', () => {
    expect([...RELEASE_CHECK_T0510_CASH_SOURCES]).toEqual([...CASH_SETTLEMENT_SOURCE_TYPES]);
  });

  it('per period: status, GST lodged and right, the payable error and its direction', async () => {
    const r = await check(fixedAt);
    expect(r.cashCompaniesChecked).toBe(5);
    const by = (co: Co | undefined) => r.periods.filter((p) => p.companyId === co?.id);
    expect(by(cos.A)).toEqual([
      expect.objectContaining({
        from: '2026-11-01',
        to: '2026-11-30',
        status: 'recorded_with_error',
        gst1A: { lodged: '-40.0000', right: '0.0000' },
        gst1B: { lodged: '0.0000', right: '0.0000' },
        payableError: '-40.0000',
        direction: 'underpaid',
      }),
    ]);
    expect(by(cos.B)).toEqual([
      expect.objectContaining({
        status: 'reversal_recorded_after_lodgement',
        gst1A: { lodged: '-20.0000', right: '0.0000' },
        payableError: '-20.0000',
        direction: 'underpaid',
      }),
    ]);
    expect(by(cos.D)).toEqual([
      expect.objectContaining({
        from: '2026-11-01',
        lodgementId: null,
        status: 'not_recorded_check_if_lodged',
        gst1A: { lodged: '-20.0000', right: '20.0000' },
        payableError: '-40.0000',
        direction: 'underpaid',
      }),
    ]);
    expect(by(cos.E)).toEqual([
      expect.objectContaining({
        status: 'recorded_with_error',
        gst1A: { lodged: '125.0000', right: '-125.0000' },
        payableError: '250.0000',
        direction: 'overpaid',
      }),
    ]);
    expect(by(cos.C)).toEqual([]);
    expect(by(cos.X)).toEqual([]);
    expect(r.periods.every((p) => p.documents.length === 1)).toBe(true);
  });

  it('a BAS recorded after the fix gives nothing; one recorded before it is listed', async () => {
    // With the fix dated after C's lodgement, C's November was recorded before it.
    const r = await check(lateFix);
    expect(r.periods.find((p) => p.companyId === cos.C?.id)).toMatchObject({
      status: 'recorded_with_error',
      payableError: '-40.0000',
    });
  });

  it('without a tenant set it fails loudly, never "nothing found"', async () => {
    const refused = await f.db
      .transaction()
      .execute((trx) => reversedCashAllocationCheck(trx, { fixedAt }))
      .then(
        () => 'resolved',
        (e: unknown) => (e as Error).message,
      );
    expect(refused).toMatch(/tenant/);
    const viaSql = await f.db
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT set_config('app.tenant_id', '', true)`.execute(trx);
        return reversedCashAllocationCheck(trx, { fixedAt });
      })
      .then(
        () => 'resolved',
        (e: unknown) => (e as Error).message,
      );
    expect(viaSql).toMatch(/tenant/);
  });

  it('the operator runner checks each tenant named and refuses to run with none', async () => {
    const [one] = await runReleaseCheckT0510(f.db, [f.tenantId], fixedAt);
    expect(one).toMatchObject({ tenantId: f.tenantId, cashCompaniesChecked: 5 });
    expect(one?.periods).toHaveLength(4);
    await expect(runReleaseCheckT0510(f.db, [], fixedAt)).rejects.toThrow(/every tenant/);
  });
});
