/**
 * The first import of a company's Salesforce data (T-0519 part 4; ADR-0152 decision 3; DL-1833).
 *
 * With polling as the default (ADR-0151), the import is the seven polls from a null watermark, in
 * reference order so that a record's parent exists before the record: Account, Contact, Product2,
 * Opportunity, Order, OpportunityLineItem, OrderItem. `runImportStep` runs one bounded step: at most
 * `maxPages` pages of the first object not yet done, through `pollObject` (sub-transactions of at
 * most 200 rows under the company's inbound lock; no transaction is open during a call to
 * Salesforce). One worker runs one step at a time per company, under a lease on the import row
 * (database clock); a dead holder's lease expires. Every step continues from the stored watermark,
 * so a crash at any point loses nothing and applies nothing twice (the processed-change key).
 *
 * While the import runs, ordinary polls and the nightly replay of the company wait
 * (`importRunning`). At the import's start every object is set to polling, and
 * `deletes_checked_until` is set to the start, so the first nightly run need not compare every id.
 *
 * Mirroring only: drafting invoices for what the import reads is part 5 (invoice_from, DL-1834).
 */
import { randomUUID } from 'node:crypto';
import { withTenant, type Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { pollObject, type PollContext } from './poller.ts';

type Trx = Transaction<Database>;

/** Reference order: parents before children (ADR-0152 decision 3). */
export const IMPORT_ORDER: readonly string[] = Object.freeze([
  'Account',
  'Contact',
  'Product2',
  'Opportunity',
  'Order',
  'OpportunityLineItem',
  'OrderItem',
]);

/** Pages per import step (ADR-0152: at most 5). */
export const IMPORT_STEP_MAX_PAGES = 5;
/** How long a step holds the company's import lease, at most. */
export const IMPORT_STEP_LEASE_SECONDS = 600;

export type ImportStepResult =
  | { kind: 'step'; entity: string; more: boolean; applied: number; records: number }
  | { kind: 'busy' }
  | { kind: 'done' };

export interface ImportObjectProgress {
  entity: string;
  state: 'waiting' | 'running' | 'done';
  done: boolean;
  read: number;
  applied: number;
  issues: number;
}

export interface ImportProgress {
  status: 'none' | 'running' | 'done';
  startedAt: Date | null;
  finishedAt: Date | null;
  objects: ImportObjectProgress[];
  /** Won before invoice_from at the first import: never drafted automatically (DL-1834). */
  leftOut: number;
}

const importSource = (entity: string) => `import:${entity}`;

/** True while the company's first import has started and not finished. */
export async function importRunning(trx: Trx, companyId: string): Promise<boolean> {
  const { rows } = await sql<{ status: string }>`
    SELECT status FROM app.salesforce_import WHERE company_id = ${companyId}`.execute(trx);
  return rows[0]?.status === 'running';
}

/**
 * Starts the import if it has not started (idempotent). `start` is Salesforce-side "now" for
 * `deletes_checked_until`: the poll's clock, as the reconciliation uses.
 */
async function ensureImport(trx: Trx, companyId: string, start: Date): Promise<void> {
  const { rows } = await sql<{ company_id: string }>`
    INSERT INTO app.salesforce_import (company_id) VALUES (${companyId})
    ON CONFLICT DO NOTHING RETURNING company_id`.execute(trx);
  if (rows.length === 0) return;
  for (const [i, entity] of IMPORT_ORDER.entries()) {
    await sql`INSERT INTO app.salesforce_import_object (company_id, entity_name, position)
              VALUES (${companyId}, ${entity}, ${i + 1})`.execute(trx);
    await sql`INSERT INTO app.salesforce_sync_object
                (company_id, entity_name, mode, deletes_checked_until)
              VALUES (${companyId}, ${entity}, 'polling', ${start})
              ON CONFLICT (tenant_id, company_id, entity_name) DO NOTHING`.execute(trx);
    // An object configured before the import keeps its mode; deletions before the import's
    // start need no check, because the import reads every record that exists.
    await sql`UPDATE app.salesforce_sync_object
                 SET deletes_checked_until = ${start}
               WHERE company_id = ${companyId} AND entity_name = ${entity}
                 AND (deletes_checked_until IS NULL OR deletes_checked_until < ${start})`.execute(
      trx,
    );
  }
}

/** One bounded step of the company's first import. */
export async function runImportStep(
  ctx: PollContext & { maxPages?: number; leaseSeconds?: number },
): Promise<ImportStepResult> {
  const now = (ctx.now ?? (() => new Date()))();
  const maxPages = ctx.maxPages ?? IMPORT_STEP_MAX_PAGES;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > IMPORT_STEP_MAX_PAGES) {
    throw new RangeError(`maxPages must be an integer from 1 to ${String(IMPORT_STEP_MAX_PAGES)}`);
  }
  const leaseSeconds = ctx.leaseSeconds ?? IMPORT_STEP_LEASE_SECONDS;
  const holder = randomUUID();
  const tenant = <R>(fn: (trx: Trx) => Promise<R>) => withTenant(ctx.db, ctx.tenantId, fn);

  const claim = await tenant(async (trx): Promise<ImportStepResult | { entity: string }> => {
    await ensureImport(trx, ctx.companyId, now);
    const { rows: lease } = await sql<{ status: string }>`
      UPDATE app.salesforce_import
         SET step_holder = ${holder},
             step_lease_until = clock_timestamp() + make_interval(secs => ${leaseSeconds})
       WHERE company_id = ${ctx.companyId} AND status = 'running'
         AND (step_lease_until IS NULL OR step_lease_until <= clock_timestamp())
      RETURNING status`.execute(trx);
    if (lease.length === 0) {
      return (await importRunning(trx, ctx.companyId)) ? { kind: 'busy' } : { kind: 'done' };
    }
    const { rows: next } = await sql<{ entity_name: string }>`
      UPDATE app.salesforce_import_object SET started_at = coalesce(started_at, clock_timestamp())
       WHERE company_id = ${ctx.companyId}
         AND position = (SELECT min(position) FROM app.salesforce_import_object
                          WHERE company_id = ${ctx.companyId} AND done_at IS NULL)
      RETURNING entity_name`.execute(trx);
    const entity = next[0]?.entity_name;
    if (entity === undefined) {
      // Every object is done (a step finished the last one but did not close the import).
      await sql`UPDATE app.salesforce_import
                   SET status = 'done', finished_at = clock_timestamp(),
                       step_holder = NULL, step_lease_until = NULL
                 WHERE company_id = ${ctx.companyId} AND step_holder = ${holder}`.execute(trx);
      return { kind: 'done' };
    }
    return { entity };
  });
  if ('kind' in claim) return claim;
  const { entity } = claim;

  const release = (trx: Trx) =>
    sql`UPDATE app.salesforce_import SET step_holder = NULL, step_lease_until = NULL
         WHERE company_id = ${ctx.companyId} AND step_holder = ${holder}`.execute(trx);
  let report;
  try {
    report = await pollObject({
      ...ctx,
      now: () => now,
      entity,
      source: importSource(entity),
      maxPages,
    });
  } catch (e) {
    await tenant(release);
    throw e;
  }
  await tenant(async (trx) => {
    await sql`UPDATE app.salesforce_import_object
                 SET read_count = read_count + ${report.records},
                     done_at = CASE WHEN ${report.more}::boolean THEN NULL
                                    ELSE clock_timestamp() END
               WHERE company_id = ${ctx.companyId} AND entity_name = ${entity}
                 AND done_at IS NULL`.execute(trx);
    const { rows } = await sql<{ open: string }>`
      SELECT count(*) AS open FROM app.salesforce_import_object
       WHERE company_id = ${ctx.companyId} AND done_at IS NULL`.execute(trx);
    if (Number(rows[0]?.open) === 0) {
      await sql`UPDATE app.salesforce_import SET status = 'done', finished_at = clock_timestamp()
                 WHERE company_id = ${ctx.companyId} AND status = 'running'`.execute(trx);
    }
    await release(trx);
  });
  return {
    kind: 'step',
    entity,
    more: report.more,
    applied: report.applied + report.archived,
    records: report.records,
  };
}

/** Import progress for the setup screen (T-0520): per object, counted from processed changes. */
export async function importProgress(trx: Trx, companyId: string): Promise<ImportProgress> {
  const { rows: head } = await sql<{
    status: 'running' | 'done';
    started_at: Date;
    finished_at: Date | null;
  }>`SELECT status, started_at, finished_at FROM app.salesforce_import
      WHERE company_id = ${companyId}`.execute(trx);
  const h = head[0];
  if (!h) return { status: 'none', startedAt: null, finishedAt: null, objects: [], leftOut: 0 };
  const { rows: left } = await sql<{ n: string }>`
    SELECT count(*)::text AS n FROM app.salesforce_billing_source
     WHERE company_id = ${companyId} AND import_decision = 'left_out'`.execute(trx);
  const { rows } = await sql<{
    entity_name: string;
    started_at: Date | null;
    done_at: Date | null;
    read_count: string;
    applied: string;
    issues: string;
  }>`
    SELECT o.entity_name, o.started_at, o.done_at, o.read_count::text AS read_count,
           (SELECT count(*) FROM app.salesforce_inbound_change c
             WHERE c.company_id = o.company_id AND c.entity_name = o.entity_name
               AND c.source = 'import:' || o.entity_name
               AND c.outcome IN ('applied', 'archived'))::text AS applied,
           (SELECT count(*) FROM app.salesforce_inbound_change c
             WHERE c.company_id = o.company_id AND c.entity_name = o.entity_name
               AND c.source = 'import:' || o.entity_name
               AND c.outcome = 'issue')::text AS issues
      FROM app.salesforce_import_object o
     WHERE o.company_id = ${companyId}
     ORDER BY o.position`.execute(trx);
  return {
    status: h.status,
    startedAt: h.started_at,
    finishedAt: h.finished_at,
    leftOut: Number(left[0]?.n ?? 0),
    objects: rows.map((r) => ({
      entity: r.entity_name,
      state: r.done_at ? 'done' : r.started_at ? 'running' : 'waiting',
      done: r.done_at !== null,
      read: Number(r.read_count),
      applied: Number(r.applied),
      issues: Number(r.issues),
    })),
  };
}
