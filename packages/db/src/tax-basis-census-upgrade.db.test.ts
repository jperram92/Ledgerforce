/**
 * T-0499 accounting review 4 (DL-1837): settings with two GST bases are not supported at all. The
 * migration tax_basis_change_guard first checks every company of every tenant, and when one holds
 * two bases it stops with a plain message (the number of companies, their ids, no names, and what
 * to do), changing nothing. With one basis everywhere it applies.
 *
 * The tenants are seeded as superuser between the migrations: one active with a slug, one
 * suspended without a slug (lf_migrator's earlier policies on app.tenant see neither of the second
 * kind, so the check must see every tenant).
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

const GUARD = '0121_tax_basis_change_guard.sql';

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
  before = mkdtempSync(join(tmpdir(), 'lf-0121-census-'));
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
    if (/^\d{4}_.*\.sql$/.test(f) && f < GUARD) {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
    }
  }
  expect((await migrateWith(before)).at(-1)).toMatch(/^0120_/);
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
  ] as const) {
    await tdb.admin.query(
      `INSERT INTO app.tax_settings (tenant_id, company_id, effective_from, gst_basis, bas_frequency)
       VALUES ($1, $2, $3, $4, 'monthly')`,
      [t, c, from, basis],
    );
  }
}, 180_000);

afterAll(async () => {
  if (before) rmSync(before, { recursive: true, force: true });
  await tdb.close();
});

describe('SS-PLAT-564 the one-basis migration checks every company first [T-0499 review 4, DL-1837]', () => {
  it('refuses while a company of any tenant holds two bases, naming how many and their ids (no names) and what to do; the database is unchanged', async () => {
    const was = await state();
    const err = await migrateWith().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain('1 company holds two GST bases');
    expect(err?.message).toContain(CB);
    expect(err?.message).not.toContain(CA);
    expect(err?.message).not.toContain('Two Bases');
    expect(err?.message).toContain('Keep the old version running');
    expect(err?.message).toContain('do not record further BASs');
    expect(err?.message).toContain('contact support');
    expect(await state()).toEqual(was);
    expect(was.versions).toBe(120);
    expect(was.guard).toBe(0);
  });

  it('applies once every company has one basis', async () => {
    await tdb.admin.query(
      `UPDATE app.tax_settings SET gst_basis = 'accrual' WHERE company_id = $1`,
      [CB],
    );
    const applied = await migrateWith();
    expect(applied[0]).toBe(GUARD);
    expect((await state()).guard).toBe(1);
  });
});
