/**
 * Polling fallback per object and reconciliation replay (T-0066, design §5.3, RQ-0103,
 * migration 0051).
 *
 * `pollObject` reads one object's SystemModstamp delta through queryAll — from the stored
 * watermark minus the overlap window — and feeds every row to the T-0065 mapping
 * (`applyInboundChange`) as a snapshot change, so polling, reconciliation and CDC converge on one
 * state with one idempotency log. Each page is applied in its own tenant transaction together
 * with the watermark advance (the highest SystemModstamp of the page, Salesforce's clock), so a
 * failure loses at most the page in flight and the next run resumes from the last committed page.
 * HTTP calls never run inside a database transaction.
 *
 * `runPollingCycle` is the scheduler: it polls the company's objects in `polling` mode whose
 * `next_poll_at` has come, one after another; one object's failure does not stop the others.
 * `reconcileInbound` replays every mapped object whatever its mode (source `reconcile`) — the
 * inbound half of the nightly reconciliation (SS-PLAT-26; re-push of stale write-backs is T-0070).
 */
import type { BillingDeps } from '../billing/source.ts';
import { withTenant, type Database } from '@ledgerforce/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import { applyInboundChange, lockInbound } from '../inbound/apply.ts';
import { INBOUND_FIELD_MAP, type InboundChangeType } from '../inbound/inbound-map.ts';
import type { InboundIssueSink } from '../inbound/issues.ts';
import { deltaSoql, parseModstamp, pollFields, polledChange } from './delta.ts';
import { describeFields, queryAllBatches, type QuerySession } from './query-client.ts';

type Trx = Transaction<Database>;

export type SyncMode = 'cdc' | 'polling';

export interface SyncObject {
  entity: string;
  mode: SyncMode;
  pollIntervalSeconds: number;
  overlapSeconds: number;
  /** Highest SystemModstamp read and committed; null = never read. */
  watermark: Date | null;
  nextPollAt: Date | null;
  lastPolledAt: Date | null;
  lastPollSource: string | null;
  lastPollRecords: number | null;
  lastPollError: string | null;
  /** Salesforce time up to which deletions were checked for purges (T-0070); null = never. */
  deletesCheckedUntil: Date | null;
  /** The last poll stopped at its page cap; the next continues from the watermark (T-0519). */
  catchUp: boolean;
}

/** Choose CDC or polling for an object (setup); omitted settings keep their current value. */
export async function configureSyncObject(
  trx: Trx,
  companyId: string,
  entity: string,
  opts: { mode: SyncMode; pollIntervalSeconds?: number; overlapSeconds?: number },
): Promise<void> {
  const interval = opts.pollIntervalSeconds ?? null;
  const overlap = opts.overlapSeconds ?? null;
  await sql`
    INSERT INTO app.salesforce_sync_object
           (company_id, entity_name, mode, poll_interval_seconds, overlap_seconds)
    VALUES (${companyId}, ${entity}, ${opts.mode}, coalesce(${interval}::integer, 900),
            coalesce(${overlap}::integer, 300))
    ON CONFLICT (tenant_id, company_id, entity_name) DO UPDATE
       SET mode = EXCLUDED.mode,
           poll_interval_seconds = coalesce(${interval}::integer,
                                            app.salesforce_sync_object.poll_interval_seconds),
           overlap_seconds = coalesce(${overlap}::integer, app.salesforce_sync_object.overlap_seconds)`.execute(
    trx,
  );
}

export async function getSyncObject(
  trx: Trx,
  companyId: string,
  entity: string,
): Promise<SyncObject | null> {
  const { rows } = await sql<{
    mode: SyncMode;
    poll_interval_seconds: number;
    overlap_seconds: number;
    watermark: Date | null;
    next_poll_at: Date | null;
    last_polled_at: Date | null;
    last_poll_source: string | null;
    last_poll_records: number | null;
    last_poll_error: string | null;
    deletes_checked_until: Date | null;
    catch_up: boolean;
  }>`SELECT mode, poll_interval_seconds, overlap_seconds, watermark, next_poll_at, last_polled_at,
            last_poll_source, last_poll_records, last_poll_error, deletes_checked_until, catch_up
       FROM app.salesforce_sync_object
      WHERE company_id = ${companyId} AND entity_name = ${entity}`.execute(trx);
  const r = rows[0];
  if (!r) return null;
  return {
    entity,
    mode: r.mode,
    pollIntervalSeconds: r.poll_interval_seconds,
    overlapSeconds: r.overlap_seconds,
    watermark: r.watermark,
    nextPollAt: r.next_poll_at,
    lastPolledAt: r.last_polled_at,
    lastPollSource: r.last_poll_source,
    lastPollRecords: r.last_poll_records,
    lastPollError: r.last_poll_error,
    deletesCheckedUntil: r.deletes_checked_until,
    catchUp: r.catch_up,
  };
}

export interface PollContext {
  db: Kysely<Database>;
  tenantId: string;
  companyId: string;
  session: QuerySession;
  reportIssue: InboundIssueSink;
  now?: () => Date;
  /**
   * Invoice drafting for Opportunities and Orders read by polls and the first import (T-0519 part
   * 5). Without it the billing sources are mirrored only.
   */
  billing?: BillingDeps;
}

export interface PollOptions extends PollContext {
  entity: string;
  /** `poll:<Object>` by default; `reconcile` for the nightly replay. */
  source?: string;
  /** The object's queryable fields (describe); fetched when omitted (one API call). */
  fields?: ReadonlySet<string>;
  /**
   * Stop after this many pages (T-0519, ADR-0152 decision 3) once the watermark has moved; the
   * object stays due at once, in catch-up. Unbounded when omitted.
   */
  maxPages?: number;
  /** Rows per sub-transaction, at most 200 (default 200). */
  chunkRows?: number;
  /**
   * Read from this change time (less the overlap) when it lies before the ordinary start: the
   * resync consumer's lost changes (T-0519 part 3). The watermark still never moves backward.
   */
  from?: Date;
}

/** Largest sub-transaction of a poll or import page (ADR-0152 decision 3). */
export const MAX_CHUNK_ROWS = 200;

export interface PollReport {
  entity: string;
  source: string;
  since: Date;
  pages: number;
  records: number;
  applied: number;
  archived: number;
  ignored: number;
  duplicates: number;
  issues: number;
  watermark: Date | null;
  /** Stopped at the page cap with pages left: the object is due again at once (catch-up). */
  more: boolean;
}

/** Change type of the record's newest applied change (to recognise an undelete). */
async function lastAppliedChangeType(
  trx: Trx,
  companyId: string,
  entity: string,
  recordId: string,
): Promise<InboundChangeType | null> {
  const { rows } = await sql<{ change_type: InboundChangeType }>`
    SELECT change_type FROM app.salesforce_inbound_change
     WHERE company_id = ${companyId} AND entity_name = ${entity} AND record_id = ${recordId}
       AND outcome IN ('applied', 'archived')
     ORDER BY commit_timestamp DESC, processed_at DESC LIMIT 1`.execute(trx);
  return rows[0]?.change_type ?? null;
}

/**
 * Where a poll starts reading. Ordinarily the overlap window before the watermark, because a change
 * can commit up to that long after its SystemModstamp. A catch-up poll (the last one stopped at its
 * page cap) starts at the watermark itself when the watermark lies at least the overlap before the
 * start of the poll that read it (last_polled_at): any change stamped at or before it had
 * committed by then and was read. Otherwise it keeps the overlap.
 */
function pollSince(cfg: SyncObject): Date {
  if (!cfg.watermark) return new Date(0);
  const overlapMs = cfg.overlapSeconds * 1000;
  if (
    cfg.catchUp &&
    cfg.lastPolledAt &&
    cfg.watermark.getTime() + overlapMs <= cfg.lastPolledAt.getTime()
  ) {
    return cfg.watermark;
  }
  return new Date(cfg.watermark.getTime() - overlapMs);
}

export async function pollObject(o: PollOptions): Promise<PollReport> {
  const now = (o.now ?? (() => new Date()))();
  const source = o.source ?? `poll:${o.entity}`;
  const chunkRows = o.chunkRows ?? MAX_CHUNK_ROWS;
  if (!Number.isInteger(chunkRows) || chunkRows < 1 || chunkRows > MAX_CHUNK_ROWS) {
    throw new RangeError(`chunkRows must be an integer from 1 to ${String(MAX_CHUNK_ROWS)}`);
  }
  if (o.maxPages !== undefined && (!Number.isInteger(o.maxPages) || o.maxPages < 1)) {
    throw new RangeError('maxPages must be a positive integer');
  }
  const tenant = <R>(fn: (trx: Trx) => Promise<R>) => withTenant(o.db, o.tenantId, fn);
  const cfg = await tenant(async (trx) => {
    await sql`INSERT INTO app.salesforce_sync_object (company_id, entity_name)
              VALUES (${o.companyId}, ${o.entity}) ON CONFLICT DO NOTHING`.execute(trx);
    return getSyncObject(trx, o.companyId, o.entity);
  });
  if (!cfg) throw new Error(`sync object ${o.entity} could not be created`);
  const ordinarySince = pollSince(cfg);
  const fromSince = o.from ? new Date(o.from.getTime() - cfg.overlapSeconds * 1000) : null;
  const since = fromSince && fromSince < ordinarySince ? fromSince : ordinarySince;
  // A step stops at the cap only beyond this stamp, so every stop moves the watermark forward.
  const progressAfter = cfg.watermark && cfg.watermark > since ? cfg.watermark : since;
  const report: PollReport = {
    entity: o.entity,
    source,
    since,
    pages: 0,
    records: 0,
    applied: 0,
    archived: 0,
    ignored: 0,
    duplicates: 0,
    issues: 0,
    watermark: cfg.watermark,
    more: false,
  };
  const finish = (error: string | null) =>
    tenant((trx) =>
      sql`UPDATE app.salesforce_sync_object
             SET last_polled_at = ${now}, last_poll_source = ${source},
                 last_poll_records = ${report.records}, last_poll_error = ${error},
                 catch_up = ${error === null ? report.more : cfg.catchUp},
                 next_poll_at = CASE WHEN ${error === null && report.more}::boolean
                                     THEN ${now}::timestamptz
                                     ELSE ${now}::timestamptz
                                          + make_interval(secs => poll_interval_seconds) END
           WHERE company_id = ${o.companyId} AND entity_name = ${o.entity}`.execute(trx),
    );
  const applyRows = (rows: readonly Record<string, unknown>[]) =>
    tenant(async (trx) => {
      await lockInbound(trx, o.companyId);
      let high: Date | null = null;
      for (const row of rows) {
        const recordId = typeof row['Id'] === 'string' ? row['Id'] : '';
        const c = polledChange(source, o.entity, row, {
          lastAppliedChangeType: await lastAppliedChangeType(trx, o.companyId, o.entity, recordId),
        });
        const r = await applyInboundChange(
          trx,
          {
            companyId: o.companyId,
            reportIssue: o.reportIssue,
            ...(o.billing ? { billing: o.billing } : {}),
          },
          c,
        );
        if (r.outcome === 'applied') report.applied += 1;
        else if (r.outcome === 'archived') report.archived += 1;
        else if (r.outcome === 'ignored') report.ignored += 1;
        else if (r.outcome === 'duplicate') report.duplicates += 1;
        else report.issues += 1;
        const stamp = parseModstamp(row['SystemModstamp']);
        if (!high || stamp > high) high = stamp;
      }
      if (high) {
        await sql`UPDATE app.salesforce_sync_object
                     SET watermark = greatest(coalesce(watermark, ${high}), ${high})
                   WHERE company_id = ${o.companyId} AND entity_name = ${o.entity}`.execute(trx);
        if (!report.watermark || high > report.watermark) report.watermark = high;
      }
    });
  try {
    const fields = pollFields(o.entity, o.fields ?? (await describeFields(o.session, o.entity)));
    if (fields.length === 0) throw new RangeError(`${o.entity} has no inbound-mapped fields`);
    for await (const page of queryAllBatches(o.session, deltaSoql(o.entity, fields, since))) {
      // Sub-transactions of at most chunkRows rows, each committing its part of the watermark;
      // rows come in SystemModstamp order, so a crash keeps a consistent prefix.
      for (let i = 0; i < page.records.length; i += chunkRows) {
        await applyRows(page.records.slice(i, i + chunkRows));
      }
      report.pages += 1;
      report.records += page.records.length;
      if (
        !page.done &&
        o.maxPages !== undefined &&
        report.pages >= o.maxPages &&
        report.watermark !== null &&
        report.watermark > progressAfter
      ) {
        // Leaving the query cursor open is harmless: Salesforce releases it after inactivity.
        report.more = true;
        break;
      }
    }
  } catch (e) {
    await finish((e as Error).message.slice(0, 1000));
    throw e;
  }
  await finish(null);
  return report;
}

/**
 * True while the company's first import (T-0519 part 4, `import.ts`) has started and not finished:
 * ordinary polls and the nightly replay wait for it, so the import's reference order holds.
 */
async function waitingForImport(ctx: PollContext): Promise<boolean> {
  const { rows } = await withTenant(ctx.db, ctx.tenantId, (trx) =>
    sql<{ status: string }>`SELECT status FROM app.salesforce_import
                             WHERE company_id = ${ctx.companyId}`.execute(trx),
  );
  return rows[0]?.status === 'running';
}

/** The scheduler: poll every object in `polling` mode that is due (not while importing). */
export async function runPollingCycle(ctx: PollContext): Promise<{
  polled: PollReport[];
  failed: { entity: string; error: string }[];
  waitingForImport: boolean;
}> {
  const now = (ctx.now ?? (() => new Date()))();
  if (await waitingForImport(ctx)) return { polled: [], failed: [], waitingForImport: true };
  const due = await withTenant(ctx.db, ctx.tenantId, (trx) =>
    sql<{ entity_name: string }>`
      SELECT entity_name FROM app.salesforce_sync_object
       WHERE company_id = ${ctx.companyId} AND mode = 'polling'
         AND (next_poll_at IS NULL OR next_poll_at <= ${now})
       ORDER BY entity_name`.execute(trx),
  );
  const polled: PollReport[] = [];
  const failed: { entity: string; error: string }[] = [];
  for (const { entity_name: entity } of due.rows) {
    try {
      polled.push(await pollObject({ ...ctx, now: () => now, entity }));
    } catch (e) {
      failed.push({ entity, error: (e as Error).message });
    }
  }
  return { polled, failed, waitingForImport: false };
}

/**
 * Inbound replay of the nightly reconciliation: every mapped object (or `entities`), whatever its
 * mode, from its watermark. Throws an AggregateError after trying all objects if any failed.
 * Reads nothing while the company's first import runs (it reads everything anyway).
 */
export async function reconcileInbound(
  ctx: PollContext & { entities?: readonly string[] },
): Promise<PollReport[]> {
  if (await waitingForImport(ctx)) return [];
  const reports: PollReport[] = [];
  const errors: Error[] = [];
  for (const entity of ctx.entities ?? INBOUND_FIELD_MAP.map((m) => m.entity)) {
    try {
      reports.push(await pollObject({ ...ctx, entity, source: 'reconcile' }));
    } catch (e) {
      errors.push(e as Error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'inbound reconciliation failed');
  return reports;
}
