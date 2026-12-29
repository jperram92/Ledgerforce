/**
 * T-0538 on the real routes (SS-PLAT-586, SS-PLAT-588, ADR-0153 points 2 and 3, DL-1854):
 * - GET /ap/payment-batches/proposal?company_id&due_by[&include_not_due] lists what a batch built
 *   now would pay and what it would not and why (ap.read);
 * - PUT /ap/payment-batches/:id with `seen` pays only what was seen, and answers 422
 *   proposal_changed naming each seen item that changed;
 * - POST …/confirm refuses a date before the release or after today (NOT_CONFIRMABLE);
 * - GET /ap/payment-batches shows released_at, confirmed_on and the days a released batch has been
 *   waiting for confirmation.
 * Real PostgreSQL as lf_app, real sessions, real pg-boss outbox.
 */
import { latestToday } from '@ledgerforce/shared/guards';
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { seedPayablesCompany, type PayablesFixture } from '@ledgerforce/ap/testing';
import { enqueue, ledgerOutbox } from '@ledgerforce/outbox';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let api: Api;
let outboxHarness: OutboxHarness;
let today = '';
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  apClerk: { id: randomUUID(), roles: ['ap_clerk'] },
  releaser: { id: randomUUID(), roles: ['approver'] },
  viewer: { id: randomUUID(), roles: ['auditor'] },
};
const bill: Record<string, string> = {};

async function call(method: string, path: string, who: string, body?: unknown) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000058602');
  for (const [who, person] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [person.id, f.tenantId, `${who}@proposal.test`, who],
    );
    for (const role of person.roles) {
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, person.id, role],
      );
    }
  }
  p = await seedPayablesCompany(f);
  today =
    (
      await f.admin.query<{ d: string }>(
        `SELECT to_char(now() AT TIME ZONE app.sod_report_timezone(), 'YYYY-MM-DD') AS d`,
      )
    ).rows[0]?.d ?? '';
  const harbour = await p.addSupplier('Harbour Paper Co', 72);
  const cove = await p.addSupplier('Cove Printing', 2);
  bill['H-1'] = await p.postBill(harbour, 'H-1', '1000.00', '2026-11-05');
  bill['H-2'] = await p.postBill(harbour, 'H-2', '300.00', '2026-11-07');
  bill['C-1'] = await p.postBill(cove, 'C-1', '300.00', '2026-11-04');
  bill['H-3'] = await p.postBill(harbour, 'H-3', '500.00', '2026-12-15');
  outboxHarness = await createOutboxHarness(f.tdb);
  const boss = await outboxHarness.startRuntime();
  api = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sessions: {},
    postingOutbox: ledgerOutbox(boss),
    documentOutbox: { publish: async (trx, e) => void (await enqueue(trx, boss, e)) },
  });
  if (!api.sessions) throw new Error('sessions not configured');
  for (const who of Object.keys(people)) {
    cookies.set(
      who,
      await api.sessions.create(f.tenantId, {
        userId: people[who]?.id ?? '',
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(),
      }),
    );
  }
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (outboxHarness as OutboxHarness | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const q = () => `company_id=${f.companyId}`;
const put = (id: string, seen?: unknown) =>
  call('PUT', `/ap/payment-batches/${id}`, 'apClerk', {
    company_id: f.companyId,
    payment_date: '2026-11-12',
    due_by: '2026-11-10',
    account_id: f.acct['1010'],
    ...(seen === undefined ? {} : { seen }),
  });

describe('SS-PLAT-586 the proposal and the create on the real routes', () => {
  it('SS-PLAT-586 the proposal lists payable bills and the others with their reason, oldest due first', async () => {
    const res = await call(
      'GET',
      `/ap/payment-batches/proposal?${q()}&due_by=2026-11-10&include_not_due=true`,
      'viewer',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: { supplier_ref: string; payable: boolean; reason: string | null }[];
    };
    expect(body.items.map((i) => [i.supplier_ref, i.payable, i.reason])).toEqual([
      ['C-1', false, 'BANK_DETAILS_COOLING_OFF'],
      ['H-1', true, null],
      ['H-2', true, null],
      ['H-3', false, 'NOT_DUE'],
    ]);
    expect(body).toMatchObject({
      due_by: '2026-11-10',
      payable_count: 2,
      payable_total: '1300.0000',
      releases_required: 1,
      two_releasers_above: expect.any(String) as string,
      items: expect.arrayContaining([
        expect.objectContaining({
          kind: 'bill',
          id: bill['C-1'],
          party_name: 'Cove Printing',
          abn_missing: true,
          due_date: '2026-11-04',
          amount: '300.0000',
          payable_from: expect.any(String) as string,
        }),
      ]),
    });
    const bad = await call('GET', `/ap/payment-batches/proposal?${q()}&due_by=soon`, 'viewer');
    expect(bad.status).toBe(422);
    const anon = await call(
      'GET',
      `/ap/payment-batches/proposal?${q()}&due_by=2026-11-10`,
      'nobody',
    );
    expect(anon.status).toBe(401);
  });

  it('SS-PLAT-586 a create that saw something that changed answers 422 proposal_changed naming each item; nothing is created', async () => {
    const res = await put(randomUUID(), {
      bills: [
        { bill_id: bill['H-1'], amount: '999.00' },
        { bill_id: bill['C-1'], amount: '300.00' },
      ],
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      error: 'proposal_changed',
      changes: [
        { kind: 'bill', id: bill['H-1'], change: 'AMOUNT_CHANGED', amount: '1000.0000' },
        {
          kind: 'bill',
          id: bill['C-1'],
          change: 'NOT_PAYABLE',
          reason: 'BANK_DETAILS_COOLING_OFF',
        },
      ],
    });
    const list = await call('GET', `/ap/payment-batches?${q()}`, 'viewer');
    expect(((await list.json()) as { batches: unknown[] }).batches).toHaveLength(0);
    const malformed = await put(randomUUID(), { bills: [{ bill_id: 'x', amount: 1 }] });
    expect(malformed.status).toBe(400);
  });

  it('SS-PLAT-586 a create pays only what was seen', async () => {
    const res = await put(randomUUID(), { bills: [{ bill_id: bill['H-1'], amount: '1000.0000' }] });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { payments: { bill_id: string }[]; total: string };
    expect(body.payments.map((x) => x.bill_id)).toEqual([bill['H-1']]);
    expect(body.total).toBe('1000.0000');
  });
});

describe('SS-PLAT-588 confirming on a real date and the batches waiting for it', () => {
  it('SS-PLAT-588 the route refuses a date before the release or in the future; the list shows the dates', async () => {
    const list = async () =>
      (
        (await (await call('GET', `/ap/payment-batches?${q()}`, 'viewer')).json()) as {
          batches: Record<string, unknown>[];
        }
      ).batches[0];
    const id = (await list())?.['id'] as string;
    expect(
      (await call('POST', `/ap/payment-batches/${id}/release?${q()}`, 'releaser')).status,
    ).toBe(200);
    expect(await list()).toMatchObject({
      released_at: expect.any(String) as string,
      confirmed_on: null,
      days_awaiting_confirmation: 0,
      awaiting_confirmation_too_long: false,
    });
    const confirm = (on: string) =>
      call('POST', `/ap/payment-batches/${id}/confirm?${q()}`, 'releaser', { confirmed_on: on });
    // After today everywhere (UTC+14, DL-1864).
    const future = new Date(Date.parse(`${latestToday(new Date())}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    const r1 = await confirm(future);
    expect(r1.status).toBe(422);
    expect(await r1.json()).toMatchObject({ error: 'NOT_CONFIRMABLE' });
    const r2 = await confirm('2026-11-20');
    expect(r2.status).toBe(422);
    expect(((await r2.json()) as { message: string }).message).toMatch(/before it was released/);
    expect((await confirm(today)).status).toBe(200);
    expect(await list()).toMatchObject({
      confirmed_on: today,
      days_awaiting_confirmation: null,
      awaiting_confirmation_too_long: false,
    });
  });
});

describe('SS-PLAT-588 remittance advices on the batch page', () => {
  it('SS-PLAT-588 the batch lists its advices; a releaser asks for one to be sent again (202, once per key, audited)', async () => {
    const list = (await (await call('GET', `/ap/payment-batches?${q()}`, 'viewer')).json()) as {
      batches: { id: string }[];
    };
    const id = list.batches[0]?.id ?? '';
    const view = (await (
      await call('GET', `/ap/payment-batches/${id}?${q()}`, 'viewer')
    ).json()) as {
      remittances: unknown[];
      payments: { party_id: string }[];
    };
    expect(view.remittances).toEqual([]);
    const party = view.payments[0]?.party_id ?? '';
    const path = `/ap/payment-batches/${id}/remittances/${party}/resend?${q()}`;
    const post = (who: string, key?: string) =>
      fetch(`${api.url}${path}`, {
        method: 'POST',
        headers: {
          'sec-fetch-site': 'same-origin',
          cookie: `lf_session=${cookies.get(who) ?? ''}`,
          ...(key ? { 'idempotency-key': key } : {}),
        },
      });
    expect((await post('releaser')).status).toBe(400);
    expect((await post('apClerk', 'k-1')).status).toBe(403);
    const first = await post('releaser', 'k-1');
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ queued: true, replayed: false });
    const again = await post('releaser', 'k-1');
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ queued: true, replayed: true });
    const events = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.outbox_event
        WHERE tenant_id = $1 AND topic = 'ap.remittance.resend_requested' AND aggregate_id = $2`,
      [f.tenantId, id],
    );
    expect(events.rows[0]?.n).toBe(1);
    const audit = await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log
        WHERE tenant_id = $1 AND action = 'POST /ap/payment-batches/:id/remittances/:partyId/resend'
          AND after ? 'remittance_resend_requested'`,
      [f.tenantId],
    );
    // Every request is audited; the queued one names the supplier.
    expect(audit.rows[0]?.n).toBe(1);
  });
});
