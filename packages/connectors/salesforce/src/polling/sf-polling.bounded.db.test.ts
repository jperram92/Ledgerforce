/**
 * SS-PLAT-580 — Salesforce inbound work runs in bounded steps, one company at a time (T-0519
 * part 2; ADR-0152 decision 3; DL-1833). Real PostgreSQL as lf_app; Salesforce is the local fake
 * of the documented REST query resources (no org).
 *
 *  - A poll stops after `maxPages` pages and leaves the object due at once, in catch-up. The next
 *    step continues from the watermark without the overlap window when that is safe (no change can
 *    still commit behind it), so a long first read never re-reads the same records forever.
 *  - A step never stops without moving the watermark forward: a bulk load whose records share one
 *    SystemModstamp is read past the cap until the stamp changes.
 *  - Each page is applied in sub-transactions of at most `chunkRows` rows (≤ 200), each moving the
 *    watermark. A crash keeps what committed; the retry applies the rest, each record once.
 *  - Every apply transaction takes the company's inbound lock, so two workers never interleave
 *    their reads and writes of one company's records; another company is not held up.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { auServicesSmb } from '@ledgerforce/gl';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { toSalesforceId18 } from '@ledgerforce/parties';
import { seedPostingProfiles } from '@ledgerforce/products';
import { sql, type Transaction } from 'kysely';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { inboundIssueMessage, lockInbound, type InboundIssue } from '../inbound/index.ts';
import {
  startFakeSalesforceQuery,
  type FakeSalesforceQuery,
} from '../testing/fake-salesforce-query.ts';
import { testInstanceOrigin } from '../testing/origin.ts';
import { getSyncObject, pollObject, type QuerySession } from './index.ts';

function must<T>(x: T | null | undefined): T {
  if (x === null || x === undefined) throw new Error('expected a value');
  return x;
}

const INSTANCE = testInstanceOrigin('https://bounded-dev-ed.develop.my.salesforce.com');
const TOKEN = ['00DTEST', '000000000', '!BOUNDED'].join('');
const acc = (n: number) => toSalesforceId18(`001${String(n).padStart(12, '0')}`);
const T0 = Date.parse('2026-11-02T00:00:00Z');
const at = (ms: number) => new Date(T0 + ms);
const HOUR = 3_600_000;

const open: { f: LedgerFixture; fake: FakeSalesforceQuery }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.fake.close();
    await o.f.close();
  }
});
afterAll(async () => {
  for (const o of open.splice(0)) {
    await o.fake.close();
    await o.f.close();
  }
});

async function setup(tenant: string, pageSize = 3) {
  const f = await createLedgerFixture(tenant);
  await f.inTenant((trx) =>
    seedPostingProfiles(trx, f.companyId, auServicesSmb, new Map(Object.entries(f.acct))),
  );
  const fake = await startFakeSalesforceQuery({
    instanceUrl: INSTANCE,
    acceptToken: (t) => t === TOKEN,
    pageSize,
  });
  open.push({ f, fake });
  fake.define('Account', ['Name', 'Type', 'BillingCity']);
  const session: QuerySession = { http: fake.http, instanceUrl: INSTANCE, accessToken: TOKEN };
  const issues: InboundIssue[] = [];
  let crashOn: string | null = null;
  const reportIssue = async (trx: Transaction<Database>, issue: InboundIssue) => {
    if (crashOn !== null && issue.change.recordId === crashOn) {
      crashOn = null;
      throw new Error('worker crashed');
    }
    issues.push(issue);
    const m = inboundIssueMessage(f.companyId, issue);
    const { rows } = await sql<{ id: string }>`
      INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
      VALUES (${m.companyId}, ${m.topic}, ${m.aggregateType}, ${m.aggregateId},
              ${JSON.stringify(m.payload)}::jsonb)
      RETURNING id`.execute(trx);
    return must(rows[0]).id;
  };
  const base = (now: Date) => ({
    db: f.db,
    tenantId: tenant,
    companyId: f.companyId,
    session,
    reportIssue,
    now: () => now,
    fields: new Set(['Name', 'Type', 'BillingCity']),
  });
  const sync = async () =>
    must(await f.inTenant((trx) => getSyncObject(trx, f.companyId, 'Account')));
  const applied = async (recordId?: string) =>
    Number(
      (
        await f.inTenant((trx) =>
          sql<{ n: string }>`
            SELECT count(*) AS n FROM app.salesforce_inbound_change
             WHERE entity_name = 'Account' AND outcome IN ('applied', 'archived')
               AND (${recordId ?? null}::text IS NULL OR record_id = ${recordId ?? null})`.execute(
            trx,
          ),
        )
      ).rows[0]?.n,
    );
  const parties = async () =>
    Number(
      (
        await f.inTenant((trx) =>
          sql<{ n: string }>`SELECT count(*) AS n FROM app.party
                              WHERE salesforce_account_id IS NOT NULL`.execute(trx),
        )
      ).rows[0]?.n,
    );
  return {
    f,
    fake,
    base,
    sync,
    applied,
    parties,
    issues,
    crashOnce: (id: string) => (crashOn = id),
  };
}

describe('SS-PLAT-580: Salesforce inbound work runs in bounded steps, one company at a time', () => {
  it('SS-PLAT-580: a poll stops after its page cap, stays due in catch-up and continues from the watermark without re-reading the overlap', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058001');
    for (let n = 1; n <= 10; n += 1) {
      s.fake.upsert('Account', acc(n), { Name: `Customer ${String(n)} Pty Ltd` }, at(n * 60_000));
    }
    const now1 = at(2 * HOUR);
    const r1 = await pollObject({ ...s.base(now1), entity: 'Account', maxPages: 2 });
    expect(r1).toMatchObject({ pages: 2, records: 6, applied: 6, more: true });
    const after1 = await s.sync();
    expect(after1.watermark).toEqual(at(6 * 60_000));
    expect(after1.catchUp).toBe(true);
    expect(after1.nextPollAt).toEqual(now1); // due at once

    const now2 = at(2 * HOUR + 60_000);
    const r2 = await pollObject({ ...s.base(now2), entity: 'Account', maxPages: 2 });
    // From the watermark itself (record 6 read again, a duplicate), not 300 s before it.
    expect(r2.since).toEqual(at(6 * 60_000));
    expect(r2).toMatchObject({ records: 5, applied: 4, duplicates: 1, more: false });
    const after2 = await s.sync();
    expect(after2.catchUp).toBe(false);
    expect(after2.nextPollAt).toEqual(new Date(now2.getTime() + 900_000));
    expect(await s.applied()).toBe(10);
    expect(await s.parties()).toBe(10);

    // An ordinary poll afterwards uses the overlap window again.
    const r3 = await pollObject({ ...s.base(at(3 * HOUR)), entity: 'Account', maxPages: 2 });
    expect(r3.since).toEqual(new Date(at(10 * 60_000).getTime() - 300_000));
    expect(r3.applied).toBe(0);
  }, 120_000);

  it('SS-PLAT-580: catch-up keeps the overlap window while a change could still commit behind the watermark', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058002');
    // Records stamped moments before the poll: a later commit with an earlier stamp is possible.
    for (let n = 1; n <= 8; n += 1) {
      s.fake.upsert('Account', acc(n), { Name: `Recent ${String(n)} Pty Ltd` }, at(n * 1000));
    }
    const now1 = at(20_000);
    const r1 = await pollObject({ ...s.base(now1), entity: 'Account', maxPages: 1 });
    expect(r1).toMatchObject({ records: 3, more: true });
    // A change that committed late, stamped before the watermark (3 s) but after the read.
    s.fake.upsert('Account', acc(20), { Name: 'Late Commit Pty Ltd' }, at(2500));
    const r2 = await pollObject({ ...s.base(at(30_000)), entity: 'Account', maxPages: 10 });
    expect(r2.since).toEqual(new Date(at(3000).getTime() - 300_000));
    expect(r2.more).toBe(false);
    expect(await s.applied(acc(20))).toBe(1);
    expect(await s.applied()).toBe(9);
  }, 120_000);

  it('SS-PLAT-580: a bulk load sharing one SystemModstamp is read past the cap instead of stopping without progress', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058003');
    for (let n = 1; n <= 10; n += 1) {
      s.fake.upsert('Account', acc(n), { Name: `Bulk ${String(n)} Pty Ltd` }, at(60_000));
    }
    s.fake.upsert('Account', acc(11), { Name: 'After Bulk Pty Ltd' }, at(120_000));
    const r1 = await pollObject({ ...s.base(at(2 * HOUR)), entity: 'Account', maxPages: 2 });
    expect(r1).toMatchObject({ pages: 2, records: 6, more: true });
    expect((await s.sync()).watermark).toEqual(at(60_000));
    // Catch-up starts at the shared stamp; two pages hold no newer stamp, so it reads on.
    const r2 = await pollObject({
      ...s.base(at(2 * HOUR + 60_000)),
      entity: 'Account',
      maxPages: 2,
    });
    expect(r2.watermark).toEqual(at(120_000));
    expect(r2.more).toBe(false);
    expect(await s.applied()).toBe(11);
    expect(await s.parties()).toBe(11);
  }, 120_000);

  it('SS-PLAT-580: pages are applied in sub-transactions; a crash keeps what committed and the retry applies the rest once', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058004', 5);
    for (let n = 1; n <= 5; n += 1) {
      s.fake.upsert(
        'Account',
        acc(n),
        // Record 4 lacks its required Name: an issue, and the crash happens while reporting it.
        n === 4 ? { Name: null, Type: 'Customer' } : { Name: `Chunk ${String(n)} Pty Ltd` },
        at(n * 60_000),
      );
    }
    s.crashOnce(acc(4));
    await expect(
      pollObject({ ...s.base(at(2 * HOUR)), entity: 'Account', chunkRows: 2 }),
    ).rejects.toThrow('worker crashed');
    // Rows 1–2 committed with their watermark; rows 3–4 rolled back together.
    expect(await s.applied()).toBe(2);
    expect((await s.sync()).watermark).toEqual(at(2 * 60_000));
    expect((await s.sync()).lastPollError).toBe('worker crashed');

    const r = await pollObject({ ...s.base(at(3 * HOUR)), entity: 'Account', chunkRows: 2 });
    expect(r).toMatchObject({ applied: 2, duplicates: 2, issues: 1 });
    for (const n of [1, 2, 3, 5]) expect(await s.applied(acc(n))).toBe(1);
    expect(s.issues.map((i) => i.change.recordId)).toEqual([acc(4)]);
    expect((await s.sync()).watermark).toEqual(at(5 * 60_000));
  }, 120_000);

  it('SS-PLAT-580: chunkRows above 200 is refused', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058005');
    await expect(
      pollObject({ ...s.base(at(HOUR)), entity: 'Account', chunkRows: 201 }),
    ).rejects.toThrow(RangeError);
  }, 120_000);

  it('SS-PLAT-580: two transactions of one company take turns at the inbound lock; another company is not held up', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058006');
    const tenant = '01900000-0000-7000-8000-000000058006';
    let releaseA!: () => void;
    const holdA = new Promise<void>((r) => (releaseA = r));
    let aLocked!: () => void;
    const aHasLock = new Promise<void>((r) => (aLocked = r));
    const order: string[] = [];
    const a = withTenant(s.f.db, tenant, async (trx) => {
      await lockInbound(trx, s.f.companyId);
      order.push('A locked');
      aLocked();
      await holdA;
      order.push('A done');
    });
    await aHasLock;
    const b = withTenant(s.f.db, tenant, async (trx) => {
      await lockInbound(trx, s.f.companyId.toUpperCase());
      order.push('B locked');
    });
    // B waits on an advisory lock (pg_locks shows it not granted) while A holds the company's.
    let waiting = 0;
    for (let i = 0; i < 200 && waiting === 0; i += 1) {
      const { rows } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
           AND ((classid::bigint << 32) | objid::bigint)
               = hashtextextended(${`lf.salesforce_inbound:${s.f.companyId.toLowerCase()}`}, 0)`.execute(
        s.f.db,
      );
      waiting = Number(rows[0]?.n);
    }
    expect(waiting).toBe(1);
    // Another company's lock is granted at once while A still holds this one.
    await withTenant(s.f.db, tenant, (trx) =>
      lockInbound(trx, '01900000-0000-7000-8000-0000000580ff'),
    );
    expect(order).toEqual(['A locked']);
    releaseA();
    await Promise.all([a, b]);
    expect(order).toEqual(['A locked', 'A done', 'B locked']);
  }, 120_000);
});
