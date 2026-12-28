/**
 * The resync consumer (T-0519 part 3; ADR-0152; DL-1833; RQ-0272 F4). The CDC subscriber (T-0064)
 * records in app.salesforce_resync_request what its stream could not apply: records named by a gap
 * event, an object named by an overflow event, or everything since its last commit when the stored
 * replay id was rejected. Nothing read those requests; this does, by polling:
 *  - gap event / overflow: the named object from the change's commit time, less the overlap;
 *  - replay id rejected: every mapped object from the request's `since`, less the overlap;
 *  - an object LedgerForce does not map needs no read.
 * Each read is an ordinary `pollObject` (sub-transactions under the company's inbound lock, the
 * convergence rule, a watermark that never moves backward), run to the end of the query. A request
 * is resolved, by id, only when every object it needs was read to the end in this run; a request
 * recorded during the run is left for the next one. A failed read leaves its requests open.
 * Reads of a gap event cover the whole object from that time, not only the named records: simpler,
 * and correct by the same rule as the nightly replay.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { INBOUND_FIELD_MAP, inboundMapFor } from '../inbound/inbound-map.ts';
import { pollObject, type PollContext, type PollReport } from './poller.ts';

export interface ResyncReport {
  polled: PollReport[];
  /** Ids of the requests resolved by this run. */
  resolved: string[];
  failed: { entity: string; error: string }[];
}

interface OpenRequest {
  id: string;
  reason: 'gap_event' | 'overflow' | 'replay_id_invalid';
  entity_name: string | null;
  commit_timestamp: Date | null;
  since: Date | null;
  created_at: Date;
}

export async function runResync(ctx: PollContext): Promise<ResyncReport> {
  const now = (ctx.now ?? (() => new Date()))();
  const tenant = <R>(fn: (trx: Transaction<Database>) => Promise<R>) =>
    withTenant(ctx.db, ctx.tenantId, fn);
  const { rows: open } = await tenant((trx) =>
    sql<OpenRequest>`
      SELECT id::text AS id, reason, entity_name, commit_timestamp, since, created_at
        FROM app.salesforce_resync_request
       WHERE company_id = ${ctx.companyId} AND resolved_at IS NULL
       ORDER BY created_at, id`.execute(trx),
  );
  // What each request needs read: object → earliest change time.
  const needs = new Map<string, string[]>();
  const from = new Map<string, Date>();
  for (const r of open) {
    const at = r.reason === 'replay_id_invalid' ? r.since : r.commit_timestamp;
    const start = at ?? r.created_at;
    const entities =
      r.reason === 'replay_id_invalid'
        ? INBOUND_FIELD_MAP.map((m) => m.entity)
        : r.entity_name && inboundMapFor(r.entity_name)
          ? [r.entity_name]
          : [];
    needs.set(r.id, entities);
    for (const e of entities) {
      const prior = from.get(e);
      if (!prior || start < prior) from.set(e, start);
    }
  }
  const report: ResyncReport = { polled: [], resolved: [], failed: [] };
  for (const [entity, start] of from) {
    try {
      report.polled.push(
        await pollObject({ ...ctx, now: () => now, entity, source: 'resync', from: start }),
      );
    } catch (e) {
      report.failed.push({ entity, error: (e as Error).message.slice(0, 1000) });
    }
  }
  const failed = new Set(report.failed.map((f) => f.entity));
  const done = open.filter((r) => (needs.get(r.id) ?? []).every((e) => !failed.has(e)));
  if (done.length > 0) {
    const ids = done.map((r) => r.id);
    const { rows } = await tenant((trx) =>
      sql<{ id: string }>`
        UPDATE app.salesforce_resync_request SET resolved_at = clock_timestamp()
         WHERE company_id = ${ctx.companyId} AND id = ANY(${ids}::uuid[])
           AND resolved_at IS NULL
        RETURNING id::text AS id`.execute(trx),
    );
    report.resolved = rows.map((r) => r.id);
  }
  return report;
}
