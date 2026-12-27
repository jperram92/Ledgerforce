/**
 * T-0499 accounting review 4 (DL-1837) and review 5 / security review 1 (DL-1839): data the
 * one-basis rule does not support is refused by the upgrade. The migration tax_basis_change_guard
 * first locks app.tax_settings (no change in flight can slip past, L2), then checks every company
 * of every tenant: two GST bases in its settings, or a single-supply contract stored on another
 * basis than its settings (n2). It stops with a plain message (how many companies, at most 20 ids
 * and "and N more", no names, what to do; I3, n4); no company data is changed. With supported data
 * it applies, and the census policy is switched off afterwards (L1).
 *
 * The tenants are seeded as superuser between the migrations: one active with a slug, one
 * suspended without a slug (lf_migrator's earlier policies on app.tenant see neither of the second
 * kind, so the check must see every tenant). The contract row stands for data written by an older
 * version; it is inserted past its foreign keys (session_replication_role = replica), since only
 * its company and basis matter here.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, migrate } from './migrate.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;
let before = '';
const A = '01900000-0000-7000-8000-000000049941';
const B = '01900000-0000-7000-8000-000000049942';
const CA = '01900000-0000-7000-8000-000000049943';
const CB = '01900000-0000-7000-8000-000000049944';
const CC = '01900000-0000-7000-8000-000000049945';
/** 21 more companies with two bases, so the message names 20 ids and "and 3 more". */
const EXTRA = Array.from(
  { length: 21 },
  (_, i) => `01900000-0000-7000-8000-0000000500${String(i + 10)}`,
);

const GUARD = '0122_tax_basis_change_guard.sql';
const PREVIOUS = 121;

async function migrateWith(dir?: string): Promise<string[]> {
  const m = new pg.Client({ connectionString: tdb.url('lf_migrator') });
  await m.connect();
  try {
    return (await migrate(m, dir === undefined ? {} : { dir })).applied;
  } finally {
    await m.end();
  }
}

const state = async () => ({
  versions: (
    await tdb.admin.query<{ v: number }>(
      'SELECT max(version)::int AS v FROM public.schema_migrations',
    )
  ).rows[0]?.v,
  guard: (
    await tdb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'tax_settings_basis_guard'`,
    )
  ).rows[0]?.n,
  rows: (
    await tdb.admin.query(
      `SELECT tenant_id, company_id, effective_from::text, gst_basis, bas_frequency
         FROM app.tax_settings ORDER BY 1, 2, 3`,
    )
  ).rows,
});

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
  before = mkdtempSync(join(tmpdir(), 'lf-0122-census-'));
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
    if (/^\d{4}_.*\.sql$/.test(f) && f < GUARD) {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
    }
  }
  expect((await migrateWith(before)).at(-1)).toMatch(new RegExp(`^0${String(PREVIOUS)}_`));
  await tdb.admin.query(
    `INSERT INTO app.tenant (id, name, slug) VALUES ($1, 'Census One', 'census-one')`,
    [A],
  );
  await tdb.admin.query(
    `INSERT INTO app.tenant (id, name, status) VALUES ($1, 'Census Two', 'suspended')`,
    [B],
  );
  for (const [c, t, n] of [
    [CA, A, 'One Basis Pty Ltd'],
    [CB, B, 'Two Bases Pty Ltd'],
    [CC, A, 'Contract Basis Pty Ltd'],
    ...EXTRA.map((c, i) => [c, B, `Extra ${String(i)} Pty Ltd`] as const),
  ] as const) {
    await tdb.admin.query(
      `INSERT INTO app.company (id, tenant_id, name, base_currency) VALUES ($1, $2, $3, 'AUD')`,
      [c, t, n],
    );
  }
  for (const [t, c, from, basis] of [
    [A, CA, '2026-07-01', 'accrual'],
    [A, CA, '2026-10-01', 'accrual'],
    [B, CB, '2026-07-01', 'accrual'],
    [B, CB, '2026-10-01', 'cash'],
    [A, CC, '2026-07-01', 'cash'],
    ...EXTRA.flatMap((c) => [
      [B, c, '2026-07-01', 'accrual'] as const,
      [B, c, '2026-10-01', 'cash'] as const,
    ]),
  ] as const) {
    await tdb.admin.query(
      `INSERT INTO app.tax_settings (tenant_id, company_id, effective_from, gst_basis, bas_frequency)
       VALUES ($1, $2, $3, $4, 'monthly')`,
      [t, c, from, basis],
    );
  }
  // CC: cash settings, an accruals contract (the old save let the only row be overwritten).
  const c = await tdb.admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query(
      `INSERT INTO app.single_supply_contract
         (tenant_id, company_id, party_id, reference, contract_date, known_net, tax_code_id,
          gst_basis, dimension_value_id, confirmed_by, idempotency_key)
       VALUES ($1, $2, gen_random_uuid(), 'SS-OLD-1', '2026-08-01', 1000, gen_random_uuid(),
               'accrual', gen_random_uuid(), gen_random_uuid(), 'census-contract')`,
      [A, CC],
    );
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}, 180_000);

afterAll(async () => {
  if (before) rmSync(before, { recursive: true, force: true });
  await tdb.close();
});

const refusal = () =>
  migrateWith().then(
    () => null,
    (e: unknown) => e as Error,
  );

describe('SS-PLAT-564 the one-basis migration checks every company first [T-0499 review 4, 5, security review 1; DL-1837, DL-1839]', () => {
  it('refuses companies with two bases or a contract on another basis, in any tenant: the count, 20 ids then "and N more", no names, what to do; no data changed', async () => {
    const was = await state();
    const err = await refusal();
    const m = err?.message ?? '';
    expect(m).toContain('23 companies');
    expect(m).toContain('two GST bases');
    expect(m).toContain('single-supply contract');
    const ids = [CA, CB, CC, ...EXTRA].filter((id) => m.includes(id));
    expect(ids).toEqual([CB, CC, ...EXTRA.slice(0, 18)]);
    expect(m).toContain('and 3 more');
    expect(m).not.toContain('Pty Ltd');
    expect(m).toContain('No company data was changed');
    expect(m).toContain('restore the database backup taken before the update');
    expect(m).toContain('do not record further BASs');
    expect(m).toContain('contact support');
    expect(await state()).toEqual(was);
    expect(was.versions).toBe(PREVIOUS);
    expect(was.guard).toBe(0);
  });

  it('n2: one basis everywhere, but a contract stored on another basis than its settings: still refused, naming that company', async () => {
    await tdb.admin.query(
      `UPDATE app.tax_settings SET gst_basis = 'accrual' WHERE company_id = ANY($1::uuid[])`,
      [[CB, ...EXTRA]],
    );
    const m = (await refusal())?.message ?? '';
    expect(m).toContain('1 company');
    expect(m).toContain(CC);
    expect(m).not.toContain(CB);
    expect((await state()).guard).toBe(0);
  });

  it('L2: a change of tax settings in flight makes the upgrade wait, then stop in plain words; nothing applied', async () => {
    await tdb.admin.query(
      `UPDATE app.tax_settings SET gst_basis = 'accrual' WHERE company_id = $1`,
      [CC],
    );
    const busy = await tdb.admin.connect();
    try {
      await busy.query('BEGIN');
      await busy.query(
        `UPDATE app.tax_settings SET gst_basis = 'cash' WHERE company_id = $1 AND effective_from = '2026-10-01'`,
        [CA],
      );
      const m = (await refusal())?.message ?? '';
      expect(m).toContain('tax settings are being changed');
      expect(m).toContain('Stop the old version');
      expect((await state()).guard).toBe(0);
    } finally {
      await busy.query('ROLLBACK');
      busy.release();
    }
  }, 60_000);

  it('applies once the data is supported; afterwards the census policy shows lf_migrator no tenant (L1), the helper is not executable by PUBLIC (I2)', async () => {
    const applied = await migrateWith();
    expect(applied[0]).toBe(GUARD);
    expect((await state()).guard).toBe(1);
    const policy = await tdb.admin.query<{ qual: string }>(
      `SELECT pg_get_expr(polqual, polrelid) AS qual FROM pg_policy WHERE polname = 'tenant_census'`,
    );
    expect(policy.rows).toEqual([{ qual: 'false' }]);
    const m = new pg.Client({ connectionString: tdb.url('lf_migrator') });
    await m.connect();
    try {
      const seen = await m.query<{ id: string }>('SELECT id FROM app.tenant ORDER BY id');
      expect(seen.rows.map((r) => r.id)).not.toContain(B);
    } finally {
      await m.end();
    }
    const acl = await tdb.admin.query<{ acl: string | null }>(
      `SELECT proacl::text AS acl FROM pg_proc WHERE proname = 'tax_basis_changed_on'`,
    );
    expect(acl.rows[0]?.acl ?? '').not.toMatch(/(^|[{,])=X/);
    expect(acl.rows[0]?.acl ?? '').toContain('lf_app=X');
  });

  it('L3: a settings write whose transaction switches app.tenant_id before commit is refused at commit', async () => {
    const app = new pg.Client({ connectionString: tdb.url('lf_app') });
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]);
      await app.query(
        `INSERT INTO app.tax_settings (company_id, effective_from, gst_basis, bas_frequency)
         VALUES ($1, '2027-01-01', 'cash', 'monthly')`,
        [CA],
      );
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [B]);
      const err = await app.query('COMMIT').then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toMatch(/tenant/);
    } finally {
      await app.end();
    }
    const left = await tdb.admin.query(
      `SELECT 1 FROM app.tax_settings WHERE company_id = $1 AND effective_from = '2027-01-01'`,
      [CA],
    );
    expect(left.rows).toEqual([]);
  });
});
