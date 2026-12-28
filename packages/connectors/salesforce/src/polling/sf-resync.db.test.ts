/**
 * SS-PLAT-580 (resync consumer): the work the CDC subscriber leaves in
 * app.salesforce_resync_request is done by polling (T-0519 part 3; ADR-0152; DL-1833; RQ-0272 F4).
 * Real PostgreSQL as lf_app; Salesforce is the local fake of the documented REST query resources.
 *
 *  - gap event / overflow: the named object is read again from the change's commit time (less the
 *    overlap), so a change the stream lost is applied even when the watermark is past it;
 *  - replay id rejected: every mapped object is read again from the request's `since`;
 *  - a request is resolved only when every object it needs was read to the end; a failed read
 *    leaves it open for the next run; an object LedgerForce does not map needs no read;
 *  - a second run with nothing open reads nothing; another company's requests are untouched.
 */
import { withTenant, type Database } from '@ledgerforce/db';
import { auServicesSmb } from '@ledgerforce/gl';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { toSalesforceId18 } from '@ledgerforce/parties';
import { seedPostingProfiles } from '@ledgerforce/products';
import { sql, type Transaction } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { inboundIssueMessage, type InboundIssue } from '../inbound/index.ts';
import { recordResyncRequest } from '../pubsub/replay-store.ts';
import {
  startFakeSalesforceQuery,
  type FakeSalesforceQuery,
} from '../testing/fake-salesforce-query.ts';
import { testInstanceOrigin } from '../testing/origin.ts';
import { configureSyncObject, getSyncObject, pollObject, runResync } from './index.ts';
import type { QuerySession } from './query-client.ts';

function must<T>(x: T | null | undefined): T {
  if (x === null || x === undefined) throw new Error('expected a value');
  return x;
}

const INSTANCE = testInstanceOrigin('https://resync-dev-ed.develop.my.salesforce.com');
const TOKEN = ['00DTEST', '000000000', '!RESYNC'].join('');
const CHANNEL = '/data/ChangeEvents';
const acc = (n: number) => toSalesforceId18(`001${String(n).padStart(12, '0')}`);
const prd = (n: number) => toSalesforceId18(`01t${String(n).padStart(12, '0')}`);
const T0 = Date.parse('2026-11-02T00:00:00Z');
const at = (ms: number) => new Date(T0 + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const MAPPED = [
  'Account',
  'Contact',
  'Opportunity',
  'OpportunityLineItem',
  'Order',
  'OrderItem',
  'Product2',
];

const open: { f: LedgerFixture; fake: FakeSalesforceQuery }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.fake.close();
    await o.f.close();
  }
});

async function setup(tenant: string, failFor?: string) {
  const f = await createLedgerFixture(tenant);
  await f.inTenant((trx) =>
    seedPostingProfiles(trx, f.companyId, auServicesSmb, new Map(Object.entries(f.acct))),
  );
  const fake = await startFakeSalesforceQuery({
    instanceUrl: INSTANCE,
    acceptToken: (t) => t === TOKEN,
    pageSize: 3,
  });
  open.push({ f, fake });
  fake.define('Account', ['Name', 'Type', 'BillingCity']);
  fake.define('Contact', ['AccountId', 'FirstName', 'LastName', 'Email']);
  fake.define('Product2', ['Name', 'ProductCode', 'Description', 'Family', 'IsActive']);
  fake.define('Opportunity', ['Name', 'AccountId', 'StageName', 'IsWon', 'CloseDate', 'Amount']);
  fake.define('Order', ['AccountId', 'Status', 'StatusCode', 'EffectiveDate', 'TotalAmount']);
  fake.define('OpportunityLineItem', [
    'OpportunityId',
    'Product2Id',
    'Quantity',
    'UnitPrice',
    'TotalPrice',
  ]);
  fake.define('OrderItem', ['OrderId', 'Product2Id', 'Quantity', 'UnitPrice', 'TotalPrice']);
  // A read of `failFor` fails as a network error would (its requests stay open).
  const http: QuerySession['http'] = (url, init) =>
    failFor && decodeURIComponent(url).includes(`FROM ${failFor} `)
      ? Promise.reject(new Error('connection reset'))
      : fake.http(url, init);
  const session: QuerySession = { http, instanceUrl: INSTANCE, accessToken: TOKEN };
  const reportIssue = async (trx: Transaction<Database>, issue: InboundIssue) => {
    const m = inboundIssueMessage(f.companyId, issue);
    const { rows } = await sql<{ id: string }>`
      INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
      VALUES (${m.companyId}, ${m.topic}, ${m.aggregateType}, ${m.aggregateId},
              ${JSON.stringify(m.payload)}::jsonb)
      RETURNING id`.execute(trx);
    return must(rows[0]).id;
  };
  const ctx = (now: Date) => ({
    db: f.db,
    tenantId: tenant,
    companyId: f.companyId,
    session,
    reportIssue,
    now: () => now,
  });
  await f.inTenant(async (trx) => {
    await sql`INSERT INTO app.salesforce_replay_cursor (company_id, channel)
              VALUES (${f.companyId}, ${CHANNEL})`.execute(trx);
    for (const e of ['Account', 'Product2']) {
      await configureSyncObject(trx, f.companyId, e, { mode: 'cdc' });
    }
  });
  const request = (r: Parameters<typeof recordResyncRequest>[3]) =>
    f.inTenant((trx) => recordResyncRequest(trx, f.companyId, CHANNEL, r));
  const openRequests = async () =>
    (
      await f.inTenant((trx) =>
        sql<{ reason: string; entity_name: string | null }>`
          SELECT reason, entity_name FROM app.salesforce_resync_request
           WHERE company_id = ${f.companyId} AND resolved_at IS NULL
           ORDER BY created_at`.execute(trx),
      )
    ).rows;
  const party = async (id: string) =>
    (
      await f.inTenant((trx) =>
        sql<{ legal_name: string }>`SELECT legal_name FROM app.party
                                    WHERE salesforce_account_id = ${id}`.execute(trx),
      )
    ).rows;
  const product = async (id: string) =>
    (
      await f.inTenant((trx) =>
        sql<{ name: string }>`SELECT name FROM app.product
                              WHERE salesforce_product2_id = ${id}`.execute(trx),
      )
    ).rows;
  return { f, fake, ctx, request, openRequests, party, product };
}

describe('SS-PLAT-580: the resync consumer reads again what the change stream lost', () => {
  it('SS-PLAT-580: an overflow request reads its object again from the change time, applies the lost change behind the watermark and is resolved', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058011');
    s.fake.upsert('Account', acc(1), { Name: 'Seen Pty Ltd' }, at(HOUR));
    await pollObject({ ...s.ctx(at(2 * HOUR)), entity: 'Account' });
    // The stream lost this change (overflow), and the watermark is already past it.
    s.fake.upsert('Account', acc(2), { Name: 'Lost Pty Ltd' }, at(30 * MIN));
    await s.request({ reason: 'overflow', entityName: 'Account', commitTimestamp: at(30 * MIN) });
    const ordinary = await pollObject({ ...s.ctx(at(3 * HOUR)), entity: 'Account' });
    expect(ordinary.applied).toBe(0);
    expect(await s.party(acc(2))).toEqual([]);

    const r = await runResync(s.ctx(at(3 * HOUR + MIN)));
    expect(r.polled.map((p) => [p.entity, p.source, p.since])).toEqual([
      ['Account', 'resync', new Date(at(30 * MIN).getTime() - 300_000)],
    ]);
    expect(await s.party(acc(2))).toEqual([{ legal_name: 'Lost Pty Ltd' }]);
    expect(r.resolved).toHaveLength(1);
    expect(r.failed).toEqual([]);
    expect(await s.openRequests()).toEqual([]);
    // The watermark never moves backward.
    const sync = must(await s.f.inTenant((trx) => getSyncObject(trx, s.f.companyId, 'Account')));
    expect(sync.watermark).toEqual(at(HOUR));
    // Nothing open: the next run reads nothing.
    const before = s.fake.requests.length;
    const again = await runResync(s.ctx(at(4 * HOUR)));
    expect(again).toMatchObject({ polled: [], resolved: [], failed: [] });
    expect(s.fake.requests.length).toBe(before);
  }, 120_000);

  it('SS-PLAT-580: a rejected replay id reads every mapped object again from its since; a gap event for an object LedgerForce does not map needs no read', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058012');
    s.fake.upsert('Account', acc(1), { Name: 'Later Pty Ltd' }, at(5 * HOUR));
    await pollObject({ ...s.ctx(at(6 * HOUR)), entity: 'Account' });
    s.fake.upsert('Account', acc(2), { Name: 'Missed Pty Ltd' }, at(HOUR));
    s.fake.upsert(
      'Product2',
      prd(1),
      { Name: 'Onboarding workshop', ProductCode: 'ONB-1', Family: 'Training', IsActive: true },
      at(HOUR + MIN),
    );
    await s.request({ reason: 'replay_id_invalid', since: at(50 * MIN), errorCode: 'INVALID' });
    await s.request({
      reason: 'gap_event',
      entityName: 'Task',
      recordIds: [acc(9)],
      commitTimestamp: at(HOUR),
    });
    const r = await runResync(s.ctx(at(7 * HOUR)));
    expect(r.polled.map((p) => p.entity).sort()).toEqual([...MAPPED].sort());
    for (const p of r.polled) {
      expect(p.since.getTime(), p.entity).toBeLessThanOrEqual(at(50 * MIN).getTime() - 300_000);
    }
    expect(await s.party(acc(2))).toEqual([{ legal_name: 'Missed Pty Ltd' }]);
    expect(await s.product(prd(1))).toEqual([{ name: 'Onboarding workshop' }]);
    expect(r.resolved).toHaveLength(2);
    expect(await s.openRequests()).toEqual([]);
  }, 120_000);

  it('SS-PLAT-580: a failed read leaves its requests open for the next run; the others are resolved', async () => {
    const s = await setup('01900000-0000-7000-8000-000000058013', 'Product2');
    s.fake.upsert('Account', acc(3), { Name: 'Kept Pty Ltd' }, at(HOUR));
    await s.request({ reason: 'overflow', entityName: 'Account', commitTimestamp: at(HOUR) });
    await s.request({ reason: 'overflow', entityName: 'Product2', commitTimestamp: at(HOUR) });
    await s.request({ reason: 'replay_id_invalid', since: at(HOUR), errorCode: 'INVALID' });
    const r = await runResync(s.ctx(at(2 * HOUR)));
    expect(r.failed.map((x) => x.entity)).toEqual(['Product2']);
    // The client classifies a network error; its wording is part 7's (Sync issue words).
    expect(r.failed[0]?.error).toContain('could not be reached');
    expect(r.resolved).toHaveLength(1);
    expect(await s.party(acc(3))).toEqual([{ legal_name: 'Kept Pty Ltd' }]);
    expect(await s.openRequests()).toEqual([
      { reason: 'overflow', entity_name: 'Product2' },
      { reason: 'replay_id_invalid', entity_name: null },
    ]);
  }, 120_000);

  it('SS-PLAT-580: requests of another company of the tenant are neither read nor resolved', async () => {
    const tenant = '01900000-0000-7000-8000-000000058014';
    const s = await setup(tenant);
    await withTenant(s.f.db, tenant, async (trx) => {
      await sql`INSERT INTO app.salesforce_replay_cursor (company_id, channel)
                VALUES (${s.f.otherCompanyId}, ${CHANNEL})`.execute(trx);
      await recordResyncRequest(trx, s.f.otherCompanyId, CHANNEL, {
        reason: 'overflow',
        entityName: 'Account',
        commitTimestamp: at(HOUR),
      });
    });
    const before = s.fake.requests.length;
    const r = await runResync(s.ctx(at(2 * HOUR)));
    expect(r).toMatchObject({ polled: [], resolved: [], failed: [] });
    expect(s.fake.requests.length).toBe(before);
    const other = await withTenant(s.f.db, tenant, (trx) =>
      sql<{ n: string }>`SELECT count(*) AS n FROM app.salesforce_resync_request
                          WHERE company_id = ${s.f.otherCompanyId}
                            AND resolved_at IS NULL`.execute(trx),
    );
    expect(Number(other.rows[0]?.n)).toBe(1);
  }, 120_000);
});
