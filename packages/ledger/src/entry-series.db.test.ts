/**
 * T-0516 (ADR-0150 decisions 1.6 and 2, DL-1820): ensureEntryNumberSeries gives a company one
 * active entry series for every source type, including a company that already exists with some
 * series of its own (those are left as they are). Afterwards every source type can take a number.
 * As lf_app under RLS.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextNumber, numberSeriesOf } from './numbering.ts';
import { ensureEntryNumberSeries } from './entry-series.ts';
import { SOURCE_TYPES } from './period-matrix.ts';
import { entrySeriesFor } from './posting-command.ts';
import { createLedgerFixture, type LedgerFixture } from './testing/journal-fixture.ts';

let f: LedgerFixture;
beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-0000000e5e01');
});
afterAll(async () => {
  await f.close();
});

describe('ensureEntryNumberSeries [T-0516]', () => {
  it('creates a series for every source type, once, and each can issue a number', async () => {
    const company = await f.addCompany('Series Pty Ltd');
    const created = await f.inTenant((trx) => ensureEntryNumberSeries(trx, company));
    expect(created.sort()).toEqual(Object.keys(SOURCE_TYPES).map(entrySeriesFor).sort());
    expect(await f.inTenant((trx) => ensureEntryNumberSeries(trx, company))).toEqual([]);
    for (const st of Object.keys(SOURCE_TYPES)) {
      const no = await f.inTenant((trx) => nextNumber(trx, company, entrySeriesFor(st)));
      expect(no).toMatch(/-000001$/);
    }
  });

  it('an existing company keeps its own series and gets only the missing ones', async () => {
    const company = await f.addCompany('Older Pty Ltd');
    await f.inTenant((trx) =>
      trx
        .insertInto('app.number_series')
        .values({ company_id: company, code: entrySeriesFor('ar_invoice'), prefix: 'OLD-' })
        .execute(),
    );
    const created = await f.inTenant((trx) => ensureEntryNumberSeries(trx, company));
    expect(created).not.toContain(entrySeriesFor('ar_invoice'));
    expect(created).toHaveLength(Object.keys(SOURCE_TYPES).length - 1);
    const [own] = await f.inTenant((trx) =>
      numberSeriesOf(trx, company, [entrySeriesFor('ar_invoice')]),
    );
    expect(own?.prefix).toBe('OLD-');
  });

  it('refuses a company of another tenant (RLS: it is not found, nothing is written)', async () => {
    const other = await createLedgerFixture('01900000-0000-7000-8000-0000000e5e02', { tdb: f.tdb });
    await expect(
      f.inTenant((trx) => ensureEntryNumberSeries(trx, other.companyId)),
    ).rejects.toMatchObject({ code: 'UNKNOWN_COMPANY' });
    const n = await f.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM app.number_series WHERE company_id = $1',
      [other.companyId],
    );
    expect(n.rows[0]?.n).toBe(0);
    await other.close();
  });
});
