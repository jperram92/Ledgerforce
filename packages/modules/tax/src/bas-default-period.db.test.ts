/**
 * T-0481 (release condition; DL-1744, DL-1745): the BAS screen's default period from the database,
 * as lf_app. "Today" is the date in the tenant's report time zone (`sod_settings.report_timezone`,
 * default Australia/Sydney), never UTC: at 15:00 UTC on 30 September it is already 1 October in
 * Sydney, so a quarterly company's last full period is July to September, while a tenant on Perth
 * time (23:00) or UTC still gets April to June. A company with no frequency set opens the last
 * calendar month with frequency null; another tenant's company reads as one with no settings.
 *
 * SS-PLAT-535 (db part).
 */
import { seedOlderTaxSettings } from '@ledgerforce/db/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { basDefaultPeriod } from './bas-default-period.ts';
import { recordBasLodgement } from './bas-lodgement.ts';
import { setTaxSettings } from './tax-settings.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let owner = '';
const at = (iso: string) => new Date(iso);
const zone = (tz: string) =>
  f.inTenant((trx) =>
    sql`INSERT INTO app.sod_settings (set_by, reason, report_timezone)
        VALUES (${owner}::uuid, 'Report time zone for T-0481', ${tz})`.execute(trx),
  );
const period = (fx: LedgerFixture, companyId: string, iso: string) =>
  fx.inTenant((trx) => basDefaultPeriod(trx, { companyId, now: at(iso) }));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000048101');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000048102', { tdb: f.tdb });
  owner = await f.addUser('owner');
  await f.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2025-07-01',
      gstBasis: 'accrual',
      basFrequency: 'quarterly',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-535 the default BAS period uses today in the report time zone [T-0481]', () => {
  it('SS-PLAT-535 default Sydney: 15:00 UTC on 30 September is 1 October, so July to September', async () => {
    expect(await period(f, f.companyId, '2026-09-30T15:00:00Z')).toEqual({
      from: '2026-07-01',
      to: '2026-09-30',
      frequency: 'quarterly',
      ended: true,
      partOfPeriod: false,
      settingsChangeOn: null,
      settingsStartOn: null,
      settingsFirstFrom: null,
      today: '2026-10-01',
      timeZone: 'Australia/Sydney',
    });
    // An hour earlier it is still 30 September in Sydney (UTC+10 before daylight saving).
    expect(await period(f, f.companyId, '2026-09-30T13:59:00Z')).toMatchObject({
      from: '2026-04-01',
      to: '2026-06-30',
      today: '2026-09-30',
    });
  });

  it('SS-PLAT-535 the stored report time zone decides: Perth (23:00) and UTC still have 30 September', async () => {
    await zone('Australia/Perth');
    expect(await period(f, f.companyId, '2026-09-30T15:00:00Z')).toEqual({
      from: '2026-04-01',
      to: '2026-06-30',
      frequency: 'quarterly',
      ended: true,
      partOfPeriod: false,
      settingsChangeOn: null,
      settingsStartOn: null,
      settingsFirstFrom: null,
      today: '2026-09-30',
      timeZone: 'Australia/Perth',
    });
    await zone('UTC');
    expect(await period(f, f.companyId, '2026-09-30T23:30:00Z')).toMatchObject({
      from: '2026-04-01',
      to: '2026-06-30',
      today: '2026-09-30',
      timeZone: 'UTC',
    });
    await zone('Australia/Sydney');
  });

  it('SS-PLAT-535 a frequency changed to monthly from 1 October: the quarter before, then October', async () => {
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom: '2026-10-01',
        gstBasis: 'accrual',
        basFrequency: 'monthly',
      }),
    );
    expect(await period(f, f.companyId, '2026-10-20T01:00:00Z')).toMatchObject({
      from: '2026-07-01',
      to: '2026-09-30',
      frequency: 'quarterly',
    });
    expect(await period(f, f.companyId, '2026-11-02T01:00:00Z')).toMatchObject({
      from: '2026-10-01',
      to: '2026-10-31',
      frequency: 'monthly',
    });
  });

  it('SS-PLAT-535 no frequency set, or another tenant’s company: the last calendar month, frequency null', async () => {
    const none = { from: '2026-10-01', to: '2026-10-31', frequency: null, today: '2026-11-15' };
    expect(await period(other, other.companyId, '2026-11-15T01:00:00Z')).toMatchObject(none);
    expect(await period(other, f.companyId, '2026-11-15T01:00:00Z')).toMatchObject(none);
  });
});

describe('SS-PLAT-535 accounting review 1 (DL-1759) from the database [T-0481]', () => {
  it('SS-PLAT-535 P1: quarterly from 1 October, as at 15 November: October to December, not ended, and it cannot be recorded', async () => {
    await other.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: other.companyId,
        effectiveFrom: '2026-10-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
      }),
    );
    expect(await period(other, other.companyId, '2026-11-15T01:00:00Z')).toEqual({
      from: '2026-10-01',
      to: '2026-12-31',
      frequency: 'quarterly',
      ended: false,
      partOfPeriod: false,
      settingsChangeOn: null,
      settingsStartOn: null,
      settingsFirstFrom: null,
      today: '2026-11-15',
      timeZone: 'Australia/Sydney',
    });
    // Recording refuses a period that has not ended (the lodgement day must follow it).
    await expect(
      other.inTenant((trx) =>
        recordBasLodgement(trx, {
          companyId: other.companyId,
          from: '2026-10-01',
          to: '2026-12-31',
          lodgedOn: '2026-11-15',
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_LODGEMENT' });
  });

  it('SS-PLAT-535 P2: the same settings saved again from 1 November cut nothing; a basis change does', async () => {
    await other.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: other.companyId,
        effectiveFrom: '2026-11-01',
        gstBasis: 'accrual',
        basFrequency: 'quarterly',
      }),
    );
    expect(await period(other, other.companyId, '2027-01-05T01:00:00Z')).toMatchObject({
      from: '2026-10-01',
      to: '2026-12-31',
      ended: true,
      partOfPeriod: false,
    });
    // A basis change is refused since T-0499 (DL-1809); in older data it still cuts the period.
    await seedOlderTaxSettings(other.admin, other.companyId, [['2026-11-01', 'cash', 'quarterly']]);
    expect(await period(other, other.companyId, '2027-01-05T01:00:00Z')).toMatchObject({
      from: '2026-11-01',
      to: '2026-12-31',
      partOfPeriod: true,
      settingsChangeOn: '2026-11-01',
    });
  });
});

describe('T-0516 accounting review 1 M1: the first settings start later than today', () => {
  it('opens no period and says when LedgerForce starts preparing the BAS', async () => {
    const later = await createLedgerFixture('01900000-0000-7000-8000-000000051601', { tdb: f.tdb });
    try {
      await later.inTenant((trx) =>
        setTaxSettings(trx, {
          companyId: later.companyId,
          effectiveFrom: '2027-01-01',
          gstBasis: 'accrual',
          basFrequency: 'quarterly',
        }),
      );
      expect(await period(later, later.companyId, '2026-12-28T01:00:00Z')).toMatchObject({
        frequency: null,
        settingsFirstFrom: '2027-01-01',
        today: '2026-12-28',
      });
      // Once the first period has started, the field is null again.
      expect(await period(later, later.companyId, '2027-02-10T01:00:00Z')).toMatchObject({
        frequency: 'quarterly',
        settingsFirstFrom: null,
      });
      // With settings in force today it stays null (a company that has had settings for years).
      expect(await period(f, f.companyId, '2026-11-15T01:00:00Z')).toMatchObject({
        settingsFirstFrom: null,
      });
    } finally {
      await later.close();
    }
  });
});
