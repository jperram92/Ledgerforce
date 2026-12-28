/**
 * SS-PLAT-550 (db part) — the oldest BAS period not recorded as lodged in LedgerForce, from the
 * database as lf_app (T-0503, DL-1767): today in the tenant's report time zone, the company's
 * settings rows and its recorded lodgements. Another tenant's company reads as one with no
 * settings: none.
 *
 * Accounting review 1 M1 (DL-1826): a partly recorded period names its uncovered days, and those
 * days prepare and record as they are (no refusal), after which the answer moves on.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { basOldestUnrecordedPeriod } from './bas-default-period.ts';
import { recordBasLodgement } from './bas-lodgement.ts';
import { prepareBas } from './bas-preparation.ts';
import { setTaxSettings } from './tax-settings.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let part: LedgerFixture;
const oldest = (fx: LedgerFixture, companyId: string, iso: string) =>
  fx.inTenant((trx) => basOldestUnrecordedPeriod(trx, { companyId, now: new Date(iso) }));
const lodge = (from: string, to: string, lodgedOn: string) =>
  f.inTenant((trx) => recordBasLodgement(trx, { companyId: f.companyId, from, to, lodgedOn }));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000050301');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000050302', { tdb: f.tdb });
  part = await createLedgerFixture('01900000-0000-7000-8000-000000050303', { tdb: f.tdb });
  await part.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: part.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'quarterly',
    }),
  );
  for (const [effectiveFrom, basFrequency] of [
    ['2025-08-01', 'quarterly'],
    // Saved again with the same values: cuts nothing.
    ['2025-10-01', 'quarterly'],
  ] as const) {
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom,
        gstBasis: 'accrual',
        basFrequency,
      }),
    );
  }
}, 180_000);

afterAll(async () => {
  await (part as LedgerFixture | undefined)?.close();
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-550 the oldest BAS period not recorded as lodged, from the database [T-0503]', () => {
  it('SS-PLAT-550 nothing recorded: the first period, from the first settings row', async () => {
    expect(await oldest(f, f.companyId, '2026-01-10T00:00:00Z')).toEqual({
      period: {
        from: '2025-08-01',
        to: '2025-09-30',
        frequency: 'quarterly',
        period: { from: '2025-08-01', to: '2025-09-30' },
        recordedInPeriod: [],
        partOfPeriod: true,
        settingsChangeOn: null,
        settingsStartOn: '2025-08-01',
        recordedBefore: false,
      },
      today: '2026-01-10',
      timeZone: 'Australia/Sydney',
    });
  });

  it('SS-PLAT-550 recorded lodgements are skipped; today is the date in the report time zone', async () => {
    await lodge('2025-08-01', '2025-09-30', '2025-10-20');
    // 31 Dec at 14:00 UTC is 1 Jan in Sydney: October to December has ended.
    expect(await oldest(f, f.companyId, '2025-12-31T14:00:00Z')).toEqual({
      period: {
        from: '2025-10-01',
        to: '2025-12-31',
        frequency: 'quarterly',
        period: { from: '2025-10-01', to: '2025-12-31' },
        recordedInPeriod: [],
        partOfPeriod: false,
        settingsChangeOn: null,
        settingsStartOn: null,
        recordedBefore: true,
      },
      today: '2026-01-01',
      timeZone: 'Australia/Sydney',
    });
    expect((await oldest(f, f.companyId, '2025-12-31T12:00:00Z')).period).toBeNull();
  });

  it('SS-PLAT-550 none once every ended period is recorded', async () => {
    await lodge('2025-10-01', '2025-12-31', '2026-01-20');
    expect((await oldest(f, f.companyId, '2026-02-10T00:00:00Z')).period).toBeNull();
    expect((await oldest(f, f.companyId, '2026-04-10T00:00:00Z')).period).toEqual({
      from: '2026-01-01',
      to: '2026-03-31',
      frequency: 'quarterly',
      period: { from: '2026-01-01', to: '2026-03-31' },
      recordedInPeriod: [],
      partOfPeriod: false,
      settingsChangeOn: null,
      settingsStartOn: null,
      recordedBefore: true,
    });
  });

  it('SS-PLAT-550 review M1: only July of the quarter recorded — August to September is named, prepares and records without refusal, and the answer then moves on', async () => {
    const now = '2026-12-27T00:00:00Z';
    await part.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: part.companyId,
        from: '2026-07-01',
        to: '2026-07-31',
        lodgedOn: '2026-08-20',
      }),
    );
    expect((await oldest(part, part.companyId, now)).period).toEqual({
      from: '2026-08-01',
      to: '2026-09-30',
      frequency: 'quarterly',
      period: { from: '2026-07-01', to: '2026-09-30' },
      recordedInPeriod: [{ from: '2026-07-01', to: '2026-07-31' }],
      partOfPeriod: false,
      settingsChangeOn: null,
      settingsStartOn: null,
      recordedBefore: true,
    });
    const prepared = await part.inTenant((trx) =>
      prepareBas(trx, { companyId: part.companyId, from: '2026-08-01', to: '2026-09-30' }),
    );
    expect([prepared.from, prepared.to]).toEqual(['2026-08-01', '2026-09-30']);
    await part.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: part.companyId,
        from: '2026-08-01',
        to: '2026-09-30',
        lodgedOn: '2026-10-28',
      }),
    );
    // October to December has not ended on 27 December: nothing older is uncovered.
    expect((await oldest(part, part.companyId, now)).period).toBeNull();
  });

  it('SS-PLAT-550 another tenant’s company reads as none', async () => {
    expect((await oldest(other, f.companyId, '2026-04-10T00:00:00Z')).period).toBeNull();
  });
});
