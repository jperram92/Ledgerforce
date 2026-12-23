/**
 * T-0461 AC-1 (T-0438 security review L-2, DL-1647): `prepare` runs outside the inbox row's
 * exactly-once guard and may run twice, so it must have no effect. `deliver` makes that a guarantee:
 * every `ctx.read` transaction is READ ONLY (`transaction_read_only = on` after the tenant is set).
 * Real PostgreSQL as lf_app, the real `deliver`.
 *
 * SS-PLAT-456 — a write in `prepare` is refused (SQLSTATE 25006) and nothing commits: no row of the
 *   write, no inbox row, `handle` never runs, the error reaches `onHandlerError`; `prepare` cannot
 *   switch its transaction back to read-write; reads still work and the effect still commits in
 *   `handle`. Security review L-4 (DL-1661): `commitAndContinue` is refused in a read-only
 *   transaction, and a `prepare` that ends its transaction itself (`COMMIT; BEGIN`) fails
 *   permanently and its new transaction is rolled back. Two or more raw COMMITs in one `prepare`
 *   are not caught (deliberate SQL; recorded in DL-1661).
 */
import { commitAndContinue, withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliver, HandlerRegistry, type OutboxHandler } from './deliver.ts';
import { enqueue } from './outbox.ts';
import { OUTBOX_QUEUE } from './queue.ts';
import { createOutboxHarness, type OutboxHarness } from './testing/harness.ts';

let f: LedgerFixture;
let h: OutboxHarness;
let boss: PgBoss;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046101');
  h = await createOutboxHarness(f.tdb);
  boss = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  for (const j of (await h?.owner.findJobs(OUTBOX_QUEUE, { queued: true })) ?? []) {
    await h.owner.cancel(OUTBOX_QUEUE, j.id);
  }
  await h?.close();
  await f?.close();
});

const TOPIC = 'probe.t0461.requested';

async function event(): Promise<string> {
  return withTenant(h.app, f.tenantId, (trx) =>
    enqueue(trx, boss, {
      companyId: f.companyId,
      topic: TOPIC,
      aggregateType: 'probe',
      aggregateId: f.companyId,
      payload: {},
    }),
  );
}

const inboxRows = async (eventId: string) =>
  (
    await f.admin.query<{ handler: string }>(
      `SELECT handler FROM app.outbox_inbox WHERE event_id = $1 ORDER BY handler`,
      [eventId],
    )
  ).rows.map((r) => r.handler);

describe('SS-PLAT-456 prepare is read-only [T-0461]', () => {
  it('SS-PLAT-456 a write through ctx.read is refused; no write, no inbox row, handle never runs', async () => {
    const eventId = await event();
    let handled = 0;
    const writer: OutboxHandler = {
      name: 'probe.prepare_writer',
      topics: [TOPIC],
      async prepare(ctx, e) {
        // A write outside the exactly-once guard: another handler's inbox row.
        await ctx.read((trx) =>
          sql`INSERT INTO app.outbox_inbox (event_id, handler)
              VALUES (${e.id}, 'probe.smuggled')`.execute(trx),
        );
        return 'unreachable';
      },
      async handle() {
        handled++;
      },
    };
    const errors: string[] = [];
    const err = await deliver(
      h.app,
      new HandlerRegistry().register(writer),
      { tenantId: f.tenantId, eventId },
      { onHandlerError: (name) => errors.push(name) },
    ).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: '25006' }); // read_only_sql_transaction
    expect({ handled, errors, inbox: await inboxRows(eventId) }).toEqual({
      handled: 0,
      errors: ['probe.prepare_writer'],
      inbox: [],
    });
  }, 60_000);

  it('SS-PLAT-456 prepare cannot switch its transaction back to read-write', async () => {
    const eventId = await event();
    const flipper: OutboxHandler = {
      name: 'probe.prepare_flipper',
      topics: [TOPIC],
      async prepare(ctx) {
        return ctx.read(async (trx) => {
          await sql`SET LOCAL transaction_read_only = off`.execute(trx);
          return sql<{ ro: string }>`SELECT current_setting('transaction_read_only') AS ro`.execute(
            trx,
          );
        });
      },
      async handle() {},
    };
    const err = await deliver(h.app, new HandlerRegistry().register(flipper), {
      tenantId: f.tenantId,
      eventId,
    }).catch((e: unknown) => e);
    // "transaction read-write mode must be set before any query"
    expect(err).toMatchObject({ code: '25001' });
    expect(await inboxRows(eventId)).toEqual([]);
  }, 60_000);

  it('SS-PLAT-456 reads in prepare still work, in the event tenant, and the effect commits in handle', async () => {
    const eventId = await event();
    const reader: OutboxHandler = {
      name: 'probe.prepare_reader',
      topics: [TOPIC],
      async prepare(ctx, e) {
        return ctx.read(async (trx) => {
          const { rows } = await sql<{ topic: string; ro: string; tenant: string }>`
            SELECT topic, current_setting('transaction_read_only') AS ro,
                   current_setting('app.tenant_id', true) AS tenant
              FROM app.outbox_event WHERE id = ${e.id}`.execute(trx);
          return rows[0];
        });
      },
      async handle(trx, e, prepared) {
        expect(prepared).toEqual({ topic: TOPIC, ro: 'on', tenant: f.tenantId });
        await sql`SELECT 1 FROM app.outbox_event WHERE id = ${e.id}`.execute(trx);
      },
    };
    const result = await deliver(h.app, new HandlerRegistry().register(reader), {
      tenantId: f.tenantId,
      eventId,
    });
    expect(result).toEqual({ handled: ['probe.prepare_reader'], skipped: [] });
    expect(await inboxRows(eventId)).toEqual(['probe.prepare_reader']);
  }, 60_000);

  it('SS-PLAT-456 commitAndContinue inside prepare is refused and its write never commits', async () => {
    const eventId = await event();
    const committer: OutboxHandler = {
      name: 'probe.prepare_commit_point',
      topics: [TOPIC],
      async prepare(ctx, e) {
        return ctx.read(async (trx) => {
          await commitAndContinue(trx, f.tenantId);
          await sql`INSERT INTO app.outbox_inbox (event_id, handler)
                    VALUES (${e.id}, 'probe.smuggled_cc')`.execute(trx);
        });
      },
      async handle() {},
    };
    const err = await deliver(h.app, new HandlerRegistry().register(committer), {
      tenantId: f.tenantId,
      eventId,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'ReadOnlyTransactionError' });
    expect(await inboxRows(eventId)).toEqual([]);
  }, 60_000);

  it('SS-PLAT-456 a prepare that ends its transaction (COMMIT; BEGIN) fails permanently and its write is rolled back', async () => {
    const eventId = await event();
    let handled = 0;
    const ender: OutboxHandler = {
      name: 'probe.prepare_commit_begin',
      topics: [TOPIC],
      async prepare(ctx, e) {
        return ctx.read(async (trx) => {
          await sql`COMMIT`.execute(trx);
          await sql`BEGIN`.execute(trx);
          await sql`SELECT set_config('app.tenant_id', ${f.tenantId}, true)`.execute(trx);
          await sql`INSERT INTO app.outbox_inbox (event_id, handler)
                    VALUES (${e.id}, 'probe.smuggled_cb')`.execute(trx);
        });
      },
      async handle() {
        handled++;
      },
    };
    const err = await deliver(h.app, new HandlerRegistry().register(ender), {
      tenantId: f.tenantId,
      eventId,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'PrepareTransactionEndedError', retryable: false });
    expect({ handled, inbox: await inboxRows(eventId) }).toEqual({ handled: 0, inbox: [] });
  }, 60_000);

  it('SS-PLAT-456 a prepare that only changes a session setting such as TimeZone still succeeds (re-review I-3)', async () => {
    const eventId = await event();
    const zoned: OutboxHandler = {
      name: 'probe.prepare_timezone',
      topics: [TOPIC],
      async prepare(ctx) {
        return ctx.read(async (trx) => {
          await sql`SET LOCAL TimeZone = 'Pacific/Chatham'`.execute(trx);
          return 'read';
        });
      },
      async handle() {},
    };
    expect(
      await deliver(h.app, new HandlerRegistry().register(zoned), {
        tenantId: f.tenantId,
        eventId,
      }),
    ).toEqual({ handled: ['probe.prepare_timezone'], skipped: [] });
  }, 60_000);
});
