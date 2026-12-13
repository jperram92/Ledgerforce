import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkMigrationPolicy,
  loadMigrations,
  MigrationPolicyError,
  MigrationSequenceError,
  DEFAULT_MIGRATIONS_DIR,
} from './migrate.ts';

// T-0358: every folder dirWith() makes is removed after the test (DL-1420).
const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function dirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lf-mig-'));
  made.push(dir);
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  return dir;
}

describe('checkMigrationPolicy (no-delete, forward-only — DL-0004)', () => {
  it.each([
    ['DROP TABLE', 'DROP TABLE app.company;'],
    ['DROP TABLE IF EXISTS', 'drop table if exists app.x;'],
    ['DROP COLUMN', 'ALTER TABLE app.company DROP COLUMN name;'],
    ['implicit DROP COLUMN', 'alter table app.company drop name;'],
    ['DROP COLUMN IF EXISTS', 'ALTER TABLE app.company DROP COLUMN IF EXISTS name;'],
    ['RENAME COLUMN', 'ALTER TABLE app.company RENAME COLUMN name TO legal_name;'],
    ['RENAME TABLE', 'ALTER TABLE app.company RENAME TO firm;'],
    ['RENAME schema', 'ALTER SCHEMA app RENAME TO app2;'],
    ['DROP SCHEMA', 'DROP SCHEMA app CASCADE;'],
    ['TRUNCATE', 'TRUNCATE app.company;'],
    ['DELETE FROM', 'DELETE FROM app.company WHERE true;'],
    ['DROP CONSTRAINT', 'ALTER TABLE app.company DROP CONSTRAINT company_name_check;'],
    ['DROP POLICY', 'DROP POLICY IF EXISTS p ON app.company;'],
    ['DROP TRIGGER', 'DROP TRIGGER IF EXISTS t ON app.company;'],
    ['DROP INDEX', 'DROP INDEX app.company_tenant_idx;'],
    ['DROP FUNCTION', 'DROP FUNCTION app.uuid_generate_v7();'],
    ['DISABLE TRIGGER', 'ALTER TABLE audit.audit_log DISABLE TRIGGER ALL;'],
    ['NO FORCE RLS', 'ALTER TABLE app.company NO FORCE ROW LEVEL SECURITY;'],
    ['DISABLE RLS', 'ALTER TABLE app.company DISABLE ROW LEVEL SECURITY;'],
    ['BYPASSRLS', 'ALTER ROLE lf_app BYPASSRLS;'],
    ['data-losing type change', 'ALTER TABLE app.company ALTER COLUMN name TYPE varchar(10);'],
    [
      'inside a function body',
      'CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ DROP TABLE t $$;',
    ],
  ])('rejects %s', (_label, sql) => {
    expect(() => checkMigrationPolicy(sql, '0009_bad.sql')).toThrow(MigrationPolicyError);
  });

  it.each([
    ['DROP DEFAULT', 'ALTER TABLE app.company ALTER COLUMN name DROP DEFAULT;'],
    ['DROP NOT NULL', 'ALTER TABLE app.company ALTER COLUMN name DROP NOT NULL;'],
    [
      'CREATE OR REPLACE FUNCTION',
      'CREATE OR REPLACE FUNCTION app.f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;',
    ],
    [
      'ENABLE/FORCE RLS',
      'ALTER TABLE app.x ENABLE ROW LEVEL SECURITY; ALTER TABLE app.x FORCE ROW LEVEL SECURITY;',
    ],
    [
      'trigger events',
      'CREATE TRIGGER t BEFORE UPDATE OR DELETE OR TRUNCATE ON app.x FOR EACH STATEMENT EXECUTE FUNCTION f();',
    ],
    ['words in comments', '-- never DROP TABLE or RENAME anything\n/* DROP COLUMN */ SELECT 1;'],
    ['words in string literals', "COMMENT ON TABLE app.company IS 'do not DROP TABLE or RENAME';"],
    [
      'identifiers containing the words',
      'CREATE TABLE app.renamed_items (dropped_at timestamptz);',
    ],
  ])('allows %s', (_label, sql) => {
    expect(() => checkMigrationPolicy(sql, '0009_ok.sql')).not.toThrow();
  });
});

describe('loadMigrations', () => {
  it('loads NNNN_name.sql files in order with sha256 checksums', async () => {
    const dir = await dirWith({
      '0002_b.sql': 'SELECT 2;',
      '0001_a.sql': 'SELECT 1;',
      'README.md': 'ignored',
    });
    const ms = await loadMigrations(dir);
    expect(ms.map((m) => [m.version, m.name])).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
    expect(ms[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects gaps in numbering', async () => {
    const dir = await dirWith({ '0001_a.sql': 'SELECT 1;', '0003_c.sql': 'SELECT 3;' });
    await expect(loadMigrations(dir)).rejects.toThrow(MigrationSequenceError);
  });

  it('rejects duplicate version numbers', async () => {
    const dir = await dirWith({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 1;' });
    await expect(loadMigrations(dir)).rejects.toThrow(MigrationSequenceError);
  });

  it('rejects badly named .sql files', async () => {
    const dir = await dirWith({ '0001_a.sql': 'SELECT 1;', '2_Bad Name.sql': 'SELECT 1;' });
    await expect(loadMigrations(dir)).rejects.toThrow(MigrationSequenceError);
  });

  it('applies the policy check while loading', async () => {
    const dir = await dirWith({ '0001_a.sql': 'DROP TABLE x;' });
    await expect(loadMigrations(dir)).rejects.toThrow(MigrationPolicyError);
  });

  it('the shipped migrations directory passes all checks', async () => {
    const ms = await loadMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(ms.length).toBeGreaterThanOrEqual(3);
  });
});
