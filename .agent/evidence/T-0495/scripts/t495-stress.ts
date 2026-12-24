// T-0495 evidence driver (RQ-0259 R1/R7): create databases and migrate them as the db test harness
// does (packages/db/src/testing/test-db.ts), against LF_T495_URL, and report the /dev/shm use of the
// server's mount namespace (LF_T495_PM = postmaster PID). LF_T495_DROP=1 drops each database after
// its migrations. Run from the repository root:
//   node --experimental-strip-types .agent/evidence/T-0495/scripts/t495-stress.ts
// Started by stress.sh; not part of any test suite.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import type pgTypes from 'pg';
import { bootstrapCluster, bootstrapDatabase } from '../../../../packages/db/src/bootstrap.ts';
import { migrate } from '../../../../packages/db/src/migrate.ts';

const pg = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))(
  'pg',
) as typeof pgTypes;

const base = process.env['LF_T495_URL'] ?? 'postgres://postgres@127.0.0.1:55495';
const pm = process.env['LF_T495_PM'] ?? '';
const total = Number(process.env['LF_T495_N'] ?? '400');
const par = Number(process.env['LF_T495_PAR'] ?? '4');
const pw = 'lf_t495_only';
const shm = () => (pm ? execFileSync('nsenter', ['-t', pm, '-m', 'df', '-k', '--output=used', '/dev/shm']).toString().split('\n')[1]?.trim() : '?');

const root = new pg.Client({ connectionString: `${base}/postgres` });
await root.connect();
await bootstrapCluster(root, { migrator: pw, app: pw, backup: pw }).catch((e: unknown) => console.log('bootstrap', String(e)));
let next = 0;
let failed = 0;
const t0 = Date.now();
async function one(i: number) {
  const name = `lf_t495_${String(i).padStart(4, '0')}`;
  const c = new pg.Client({ connectionString: `${base}/postgres` });
  await c.connect();
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  const admin = new pg.Client({ connectionString: `${base}/${name}` });
  await admin.connect();
  await bootstrapDatabase(admin);
  await admin.end();
  const m = new pg.Client({ connectionString: base.replace('postgres@', `lf_migrator:${pw}@`) + `/${name}` });
  await m.connect();
  try { await migrate(m); } finally { await m.end(); }
  if (process.env['LF_T495_DROP'] === '1') {
    const d = new pg.Client({ connectionString: `${base}/postgres` });
    await d.connect();
    await d.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await d.end();
  }
}
async function worker() {
  while (next < total) {
    const i = next++;
    try { await one(i); } catch (e) { failed++; console.log(`db ${i} failed: ${String(e).slice(0, 200)}`); if (failed > 20) return; }
    if (i % 10 === 0) console.log(`db ${i} done, ${Math.round((Date.now() - t0) / 1000)} s, /dev/shm used ${shm()} kB`);
  }
}
await Promise.all(Array.from({ length: par }, worker));
console.log(`finished: ${next} started, ${failed} failed, /dev/shm used ${shm()} kB`);
await root.end();
