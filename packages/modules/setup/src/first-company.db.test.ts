/**
 * SS-PLAT-574 / SS-PLAT-575 (T-0516, ADR-0150, DL-1820, DL-1821): createFirstCompany gives a tenant
 * with no company one company with everything it needs to post, in one transaction, as lf_app
 * under RLS; a second is refused, also when two requests race; the idempotency key replays.
 */
import { randomUUID } from 'node:crypto';
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { entrySeriesFor, SOURCE_TYPES } from '@ledgerforce/ledger';
import { sql, type Kysely, type Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFirstCompany,
  DOCUMENT_NUMBER_SERIES,
  firstBasPeriodChoices,
  type CreateFirstCompany,
} from './first-company.ts';

let tdb: TestDatabase;
let db: Kysely<Database>;
let db2: Kysely<Database>;

const TODAY = '2026-12-27';
const answers = (owner: string, over: Partial<CreateFirstCompany> = {}): CreateFirstCompany => ({
  legalName: 'Harbour Co Pty Ltd',
  tradingName: 'Harbour Co',
  abn: '51 824 753 556',
  fiscalYearStartMonth: 7,
  gstRegistered: true,
  gstBasis: 'accrual',
  basFrequency: 'quarterly',
  firstBasPeriodFrom: '2026-10-01',
  createdBy: owner,
  idempotencyKey: randomUUID(),
  today: TODAY,
  ...over,
});

/** A tenant with an active Owner and no company; returns [tenant, owner]. */
async function newTenant(name: string): Promise<[string, string]> {
  const tenant = randomUUID();
  const owner = randomUUID();
  await withTenant(db, tenant, async (trx) => {
    await trx.insertInto('app.tenant').values({ id: tenant, name }).execute();
    await trx
      .insertInto('app.app_user')
      .values({ id: owner, email: `owner@${tenant}.test`, display_name: 'Owner', status: 'active' })
      .execute();
    await trx.insertInto('app.user_role').values({ user_id: owner, role: 'owner' }).execute();
  });
  return [tenant, owner];
}

const count = async (tenant: string, table: string) =>
  (
    await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`,
      [tenant],
    )
  ).rows[0]?.n;

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 2);
  db2 = createDb(tdb.url('lf_app'), 2);
});
afterAll(async () => {
  await db.destroy();
  await db2.destroy();
  await tdb.close();
});

describe('firstBasPeriodChoices [T-0516, accounting review 1 M1]', () => {
  it('offers the period in progress and the next one, nothing earlier (see first-company-periods.prop.test.ts)', () => {
    expect(firstBasPeriodChoices(TODAY, 'quarterly')).toEqual([
      { from: '2026-10-01', to: '2026-12-31' },
      { from: '2027-01-01', to: '2027-03-31' },
    ]);
  });
});

describe('accounting review 1 M1 and M2: the next period, and every year the first period touches [T-0516]', () => {
  const open = (tenant: string, day: string) =>
    tdb.admin
      .query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.fiscal_period
          WHERE tenant_id = $1 AND start_date <= $2::date AND end_date >= $2::date AND status = 'open'`,
        [tenant, day],
      )
      .then((r) => r.rows[0]?.n);

  it('M2: a February year with the January quarter gets the year before as well; 15 January has an open period', async () => {
    const [tenant, owner] = await newTenant('February Co');
    await withTenant(db, tenant, (trx) =>
      createFirstCompany(
        trx,
        answers(owner, {
          fiscalYearStartMonth: 2,
          today: '2027-02-10',
          firstBasPeriodFrom: '2027-01-01',
        }),
      ),
    );
    expect(await count(tenant, 'app.fiscal_year')).toBe(2);
    for (const d of ['2026-12-31', '2027-01-15', '2027-03-31', '2028-01-31'])
      expect(await open(tenant, d), d).toBe(1);
  });

  it('M2: a January year with an annual BAS gets July 2026 to June 2027 covered', async () => {
    const [tenant, owner] = await newTenant('January Co');
    await withTenant(db, tenant, (trx) =>
      createFirstCompany(
        trx,
        answers(owner, {
          fiscalYearStartMonth: 1,
          basFrequency: 'annual',
          today: '2027-03-10',
          firstBasPeriodFrom: '2026-07-01',
        }),
      ),
    );
    for (const d of ['2026-06-30', '2026-08-15', '2027-06-30', '2027-12-31'])
      expect(await open(tenant, d), d).toBe(1);
  });

  it('M1: the next period may be chosen; wizard step 3 is complete and the settings start on its first day', async () => {
    const [tenant, owner] = await newTenant('Next Co');
    const r = await withTenant(db, tenant, (trx) =>
      createFirstCompany(trx, answers(owner, { firstBasPeriodFrom: '2027-01-01' })),
    );
    expect(r.company.firstBasPeriod).toEqual({ from: '2027-01-01', to: '2027-03-31' });
    expect(r.company.wizardStepsComplete).toEqual([1, 2, 3]);
    const rows = await tdb.admin.query(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS f FROM app.tax_settings WHERE tenant_id = $1`,
      [tenant],
    );
    expect(rows.rows).toEqual([{ f: '2027-01-01' }]);
    // The opening balance date (31 December) and today have an open period.
    expect(await open(tenant, '2026-12-31')).toBe(1);
  });
});

describe('SS-PLAT-574 createFirstCompany [T-0516]', () => {
  it('creates the company with its fiscal year, chart, tax, profiles, series and wizard steps 1-3', async () => {
    const [tenant, owner] = await newTenant('Harbour Co');
    const input = answers(owner);
    const r = await withTenant(db, tenant, (trx) => createFirstCompany(trx, input));
    expect(r.replayed).toBe(false);
    expect(r.company).toMatchObject({
      name: 'Harbour Co',
      legalName: 'Harbour Co Pty Ltd',
      abn: '51824753556',
      baseCurrency: 'AUD',
      fiscalYear: { start: '2026-07-01', end: '2027-06-30' },
      gstBasis: 'accrual',
      basFrequency: 'quarterly',
      firstBasPeriod: { from: '2026-10-01', to: '2026-12-31' },
      wizardStepsComplete: [1, 2, 3],
    });
    const id = r.company.companyId;
    const q = (text: string) =>
      tdb.admin.query<Record<string, unknown>>(text, [id]).then((x) => x.rows);
    expect(
      await q(`SELECT count(*)::int AS n FROM app.fiscal_period WHERE company_id = $1`),
    ).toEqual([{ n: 12 }]);
    expect(
      (await q(`SELECT count(*)::int AS n FROM app.account_system_role WHERE company_id = $1`))[0],
    ).toEqual({ n: 17 });
    expect(
      await q(
        `SELECT to_char(effective_from, 'YYYY-MM-DD') AS f, gst_basis, bas_frequency, set_by::text
           FROM app.tax_settings WHERE company_id = $1`,
      ),
    ).toEqual([
      { f: '2026-10-01', gst_basis: 'accrual', bas_frequency: 'quarterly', set_by: owner },
    ]);
    expect(
      ((await q(`SELECT count(*)::int AS n FROM app.tax_code WHERE company_id = $1`))[0]?.[
        'n'
      ] as number) > 0,
    ).toBe(true);
    expect(
      ((
        await q(`SELECT count(*)::int AS n FROM app.party_posting_profile WHERE company_id = $1`)
      )[0]?.['n'] as number) > 0,
    ).toBe(true);
    const series = (await q(`SELECT code FROM app.number_series WHERE company_id = $1`)).map(
      (s) => s['code'],
    );
    for (const st of Object.keys(SOURCE_TYPES)) expect(series).toContain(entrySeriesFor(st));
    for (const d of DOCUMENT_NUMBER_SERIES) expect(series).toContain(d.code);
    expect(await count(tenant, 'app.company_creation')).toBe(1);
  });

  it('the same key replays with the same answer; other answers under that key are refused', async () => {
    const [tenant, owner] = await newTenant('Replay Co');
    const input = answers(owner);
    const first = await withTenant(db, tenant, (trx) => createFirstCompany(trx, input));
    const again = await withTenant(db, tenant, (trx) => createFirstCompany(trx, input));
    expect(again).toEqual({ replayed: true, company: first.company });
    await expect(
      withTenant(db, tenant, (trx) => createFirstCompany(trx, { ...input, gstBasis: 'cash' })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await count(tenant, 'app.company')).toBe(1);
  });

  it('SS-PLAT-575 a second company is refused, and of two racing requests exactly one commits', async () => {
    const [tenant, owner] = await newTenant('Second Co');
    await withTenant(db, tenant, (trx) => createFirstCompany(trx, answers(owner)));
    await expect(
      withTenant(db, tenant, (trx) => createFirstCompany(trx, answers(owner))),
    ).rejects.toMatchObject({ code: 'COMPANY_LIMIT' });

    const [race, raceOwner] = await newTenant('Race Co');
    const results = await Promise.allSettled([
      withTenant(db, race, (trx) => createFirstCompany(trx, answers(raceOwner))),
      withTenant(db2, race, (trx) => createFirstCompany(trx, answers(raceOwner))),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((x) => x.status === 'rejected');
    expect((refused as PromiseRejectedResult).reason).toMatchObject({ code: 'COMPANY_LIMIT' });
    expect(await count(race, 'app.company')).toBe(1);
    expect(await count(race, 'app.number_series')).toBe(
      Object.keys(SOURCE_TYPES).length + DOCUMENT_NUMBER_SERIES.length,
    );
  });

  it('security review L-1: outside READ COMMITTED the count could be stale, so it refuses (fail closed)', async () => {
    const [tenant, owner] = await newTenant('Isolation Co');
    for (const level of ['repeatable read', 'serializable'] as const)
      await expect(
        db
          .transaction()
          .setIsolationLevel(level)
          .execute(async (trx) => {
            await sql`SELECT set_config('app.tenant_id', ${tenant}, true)`.execute(trx);
            return createFirstCompany(trx, answers(owner));
          }),
      ).rejects.toMatchObject({ code: 'COMPANY_LIMIT_ISOLATION' });
    expect(await count(tenant, 'app.company')).toBe(0);
  });

  it('refuses bad answers and writes nothing', async () => {
    const [tenant, owner] = await newTenant('Refused Co');
    const refused = (over: Partial<CreateFirstCompany>, code: string) =>
      expect(
        withTenant(db, tenant, (trx) => createFirstCompany(trx, answers(owner, over))),
      ).rejects.toMatchObject({ code });
    await refused({ abn: '74625118903' }, 'INVALID_ABN');
    await refused({ abn: '1234' }, 'INVALID_ABN');
    await refused({ gstRegistered: false }, 'NOT_GST_REGISTERED');
    await refused({ firstBasPeriodFrom: '2027-04-01' }, 'INVALID_FIRST_BAS_PERIOD'); // two ahead
    await refused({ firstBasPeriodFrom: '2026-07-01' }, 'INVALID_FIRST_BAS_PERIOD'); // earlier (M1)
    await refused({ firstBasPeriodFrom: '2026-04-01' }, 'INVALID_FIRST_BAS_PERIOD'); // last FY
    await refused({ firstBasPeriodFrom: '2026-11-01' }, 'INVALID_FIRST_BAS_PERIOD'); // not a quarter
    await refused({ legalName: '  ' }, 'INVALID_COMPANY');
    // Security review I-1: control and text-direction characters are refused, with a plain reason.
    await expect(
      withTenant(db, tenant, (trx) =>
        createFirstCompany(
          trx,
          answers(owner, { legalName: `Harbour ${String.fromCodePoint(0x202e)}oC` }),
        ),
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_COMPANY',
      message:
        'the legal name may not contain control characters, line breaks or text-direction characters',
    });
    await expect(
      withTenant(db, tenant, (trx) =>
        createFirstCompany(trx, answers(owner, { tradingName: 'Harbour\nCo' })),
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_COMPANY',
      message:
        'the trading name may not contain control characters, line breaks or text-direction characters',
    });
    await refused({ fiscalYearStartMonth: 13 }, 'INVALID_COMPANY');
    await refused({ gstBasis: 'both' as never }, 'INVALID_COMPANY');
    for (const t of [
      'app.company',
      'app.tax_settings',
      'app.number_series',
      'app.company_creation',
    ])
      expect(await count(tenant, t)).toBe(0);
  });

  it('a tenant cannot see or replay another tenant’s creation', async () => {
    const [a, ownerA] = await newTenant('Tenant A Co');
    const [b, ownerB] = await newTenant('Tenant B Co');
    const key = randomUUID();
    await withTenant(db, a, (trx) =>
      createFirstCompany(trx, answers(ownerA, { idempotencyKey: key })),
    );
    // The same key in tenant B is a new request there: B gets its own company.
    const rb = await withTenant(db, b, (trx: Transaction<Database>) =>
      createFirstCompany(trx, answers(ownerB, { idempotencyKey: key, legalName: 'B Pty Ltd' })),
    );
    expect(rb.replayed).toBe(false);
    expect(rb.company.legalName).toBe('B Pty Ltd');
    expect(await count(a, 'app.company')).toBe(1);
    expect(await count(b, 'app.company')).toBe(1);
  });
});
