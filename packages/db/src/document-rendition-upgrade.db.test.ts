/**
 * T-0470 (security review "Not checked"; DL-1694): migration 0118 applied to a database that already
 * holds stored renditions. Migrations run up to 0117, two renditions are stored the way the code of
 * that time stored them, then 0118 is applied as lf_migrator. The rows are unchanged byte for byte,
 * read as "printed account unknown" (both marker columns and the snapshot NULL), every new
 * constraint is validated, and a reissue of an upgraded row is accepted only as version 2 naming it.
 *
 * SS-PLAT-495 (upgrade) — existing renditions survive 0118 unchanged and read as unknown.
 * SS-PLAT-511 (upgrade, T-0487) — once the review migration is applied, such a row is reissued only
 *   after a person's review.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, migrate } from './migrate.ts';
import { createTestDatabase, type TestDatabase } from './testing/test-db.ts';

let tdb: TestDatabase;
let partial = '';
let through0118 = '';
const T = '01900000-0000-7000-8000-000000495901';
const C = '01900000-0000-7000-8000-000000495902';
const DOCS = [randomUUID(), randomUUID()];

async function migrateWith(dir: string): Promise<string[]> {
  const m = new pg.Client({ connectionString: tdb.url('lf_migrator') });
  await m.connect();
  try {
    return (await migrate(m, { dir })).applied;
  } finally {
    await m.end();
  }
}

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: false });
  partial = mkdtempSync(join(tmpdir(), 'lf-0118-upgrade-'));
  // T-0487: later migrations exist, so "0118 applied" is the sequence up to 0118, not the whole one.
  through0118 = mkdtempSync(join(tmpdir(), 'lf-0118-upgrade-to-'));
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
    if (/^\d{4}_.*\.sql$/.test(f) && f < '0118') {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(partial, f));
    }
    if (/^\d{4}_.*\.sql$/.test(f) && f < '0119') {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(through0118, f));
    }
  }
}, 120_000);

afterAll(async () => {
  if (partial) rmSync(partial, { recursive: true, force: true });
  if (through0118) rmSync(through0118, { recursive: true, force: true });
  await tdb.close();
});

describe('SS-PLAT-495 migration 0118 on a database with stored renditions [T-0470]', () => {
  it('SS-PLAT-495 rows stored before 0118 are unchanged and read as unknown; a reissue must name them', async () => {
    const before = await migrateWith(partial);
    expect(before.at(-1)).toMatch(/^0117_/);
    await tdb.admin.query(`INSERT INTO app.tenant (id, name) VALUES ($1, 'Upgrade')`, [T]);
    await tdb.admin.query(
      `INSERT INTO app.company (id, tenant_id, name, base_currency) VALUES ($1, $2, 'Upgrade Co', 'AUD')`,
      [C, T],
    );
    const ids: string[] = [];
    for (const doc of DOCS) {
      const content = Buffer.from(`%PDF-1.7\n${doc}\n%%EOF`);
      const r = await tdb.admin.query<{ id: string }>(
        `INSERT INTO app.document_rendition
           (tenant_id, company_id, document_type, document_id, file_name, content_type, size_bytes,
            sha256, content)
         VALUES ($1, $2, 'customer_invoice', $3, 'INV-1.pdf', 'application/pdf', $4, $5, $6)
         RETURNING id`,
        [T, C, doc, content.length, createHash('sha256').update(content).digest('hex'), content],
      );
      ids.push(r.rows[0]?.id ?? '');
    }
    const snapshot = async () =>
      (
        await tdb.admin.query<{ id: string; sha256: string; created_at: Date }>(
          `SELECT id, sha256, created_at FROM app.document_rendition ORDER BY id`,
        )
      ).rows;
    const rowsBefore = await snapshot();

    expect(await migrateWith(through0118)).toEqual([expect.stringMatching(/^0118_/)]);
    expect(await snapshot()).toEqual(rowsBefore);
    const after = (
      await tdb.admin.query<Record<string, unknown>>(
        `SELECT remittance_printed, remittance_bank_account_id, document_snapshot
           FROM app.document_rendition`,
      )
    ).rows;
    expect(after).toEqual([
      { remittance_printed: null, remittance_bank_account_id: null, document_snapshot: null },
      { remittance_printed: null, remittance_bank_account_id: null, document_snapshot: null },
    ]);
    // Every constraint of the table is validated (none left NOT VALID on old rows).
    const notValid = await tdb.admin.query(
      `SELECT conname FROM pg_constraint
        WHERE conrelid IN ('app.document_rendition'::regclass, 'app.document_rendition_reissue'::regclass)
          AND NOT convalidated`,
    );
    expect(notValid.rows).toEqual([]);

    // A reissue of an upgraded row is version 2 naming it; nothing else is accepted.
    const reissue = (version: number, supersedes: string) => {
      const content = Buffer.from(`%PDF-1.7\nv${String(version)} ${supersedes}\n%%EOF`);
      return tdb.admin.query(
        `INSERT INTO app.document_rendition_reissue
           (tenant_id, company_id, document_type, document_id, version, supersedes_id, reason,
            file_name, content_type, size_bytes, sha256, content, remittance_printed, document_snapshot)
         VALUES ($1, $2, 'customer_invoice', $3, $4, $5, 'remittance_unknown', 'INV-1.pdf',
                 'application/pdf', $6, $7, $8, 'none', '{}'::jsonb)`,
        [
          T,
          C,
          DOCS[0],
          version,
          supersedes,
          content.length,
          createHash('sha256').update(content).digest('hex'),
          content,
        ],
      );
    };
    await expect(reissue(2, ids[1] ?? '')).rejects.toMatchObject({ code: '23514' });
    await expect(reissue(2, ids[0] ?? '')).resolves.toBeDefined();
  }, 120_000);

  it('SS-PLAT-511 (upgrade) after the review migration, an upgraded row is reissued only after a review [T-0487]', async () => {
    const later = await migrateWith(DEFAULT_MIGRATIONS_DIR);
    expect(later[0]).toMatch(/^0119_/);
    // T-0464: the lodgement statements (0123, after T-0487's 0119, T-0496's 0120 and T-0499's 0122)
    // follow it.
    expect(later).toContainEqual(expect.stringMatching(/^0123_ar_bas_lodgement_statement/));
    const content = Buffer.from(`%PDF-1.7\nv2 of ${DOCS[1] ?? ''}\n%%EOF`);
    await expect(
      tdb.admin.query(
        `INSERT INTO app.document_rendition_reissue
           (tenant_id, company_id, document_type, document_id, version, supersedes_id, reason,
            file_name, content_type, size_bytes, sha256, content, remittance_printed, document_snapshot)
         VALUES ($1, $2, 'customer_invoice', $3, 2, $4, 'remittance_unknown', 'INV-2.pdf',
                 'application/pdf', $5, $6, $7, 'none', '{}'::jsonb)`,
        [
          T,
          C,
          DOCS[1],
          (
            await tdb.admin.query<{ id: string }>(
              `SELECT id FROM app.document_rendition WHERE document_id = $1`,
              [DOCS[1]],
            )
          ).rows[0]?.id,
          content.length,
          createHash('sha256').update(content).digest('hex'),
          content,
        ],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  }, 120_000);
});
