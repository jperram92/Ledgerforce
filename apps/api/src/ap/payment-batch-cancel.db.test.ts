/**
 * Cancelling an unreleased payment batch over HTTP (T-0241, UC-06, RQ-0198, ADR-0116):
 *   POST /ap/payment-batches/:id/cancel?company_id=  body { reason }
 * Permission ap.payment_batch.cancel (Owner, AP Clerk, Approver — not Finance Admin), a fresh
 * step-up (it is a step-up permission), no SoD step, Idempotency-Key required (not stored),
 * audited once. A released batch is 422 NOT_CANCELLABLE; another tenant's batch is 404.
 * Real PostgreSQL as lf_app, real sessions; step-up recorded on the session as the IdP callback
 * does (the IdP round trip itself is proven in authz/mfa-step-up.db.test.ts).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createPaymentBatch } from '@ledgerforce/ap';
import { seedPayablesCompany, type PayablesFixture } from '@ledgerforce/ap/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let p: PayablesFixture;
let api: Api;
let foreignBatch = '';
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  apClerk: { id: randomUUID(), roles: ['ap_clerk'] },
  releaserA: { id: randomUUID(), roles: ['approver'] },
  releaserB: { id: randomUUID(), roles: ['approver'] },
  financeAdmin: { id: randomUUID(), roles: ['finance_admin'] },
  auditor: { id: randomUUID(), roles: ['auditor'] },
  staleApprover: { id: randomUUID(), roles: ['approver'] },
};

async function call(
  method: string,
  path: string,
  who: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const h: Record<string, string> = { ...extra };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  h['sec-fetch-site'] = 'same-origin';
  if (body !== undefined) h['content-type'] = 'application/json';
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** A session whose last (MFA) authentication was `ageMinutes` ago. */
async function login(who: string, ageMinutes: number) {
  if (!api.sessions) throw new Error('sessions not configured');
  cookies.set(
    who,
    await api.sessions.create(f.tenantId, {
      userId: people[who]?.id ?? '',
      amr: ['pwd', 'otp'],
      acr: null,
      authTime: new Date(Date.now() - ageMinutes * 60 * 1000),
    }),
  );
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000024111');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000024112');
  for (const [who, person] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [person.id, f.tenantId, `${who}@batch-cancel.test`, who],
    );
    for (const role of person.roles) {
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, person.id, role],
      );
    }
  }
  p = await seedPayablesCompany(f);
  const op = await seedPayablesCompany(other);
  const s = await op.addSupplier('Elsewhere Freight Pty Ltd', 72);
  await op.postBill(s, 'EF-1', '80.00', '2026-11-02');
  foreignBatch = randomUUID();
  await other.inTenant((trx) =>
    createPaymentBatch(trx, {
      companyId: other.companyId,
      id: foreignBatch,
      paymentDate: '2026-11-02',
      dueBy: '2026-11-02',
      accountId: other.acct['1010'] ?? '',
    }),
  );
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
  for (const who of ['apClerk', 'releaserA', 'releaserB', 'financeAdmin', 'auditor']) {
    await login(who, 1);
  }
  await login('staleApprover', 30);
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const q = () => `company_id=${f.companyId}`;
const build = async (dueBy: string) => {
  const id = randomUUID();
  const res = await call('PUT', `/ap/payment-batches/${id}`, 'apClerk', {
    company_id: f.companyId,
    payment_date: dueBy,
    due_by: dueBy,
    account_id: f.acct['1010'],
  });
  expect(res.status).toBe(201);
  return id;
};
const cancel = (
  id: string,
  who: string,
  body: unknown = { reason: 'Supplier asked to hold the payment' },
  key: string | null = randomUUID(),
) =>
  call(
    'POST',
    `/ap/payment-batches/${id}/cancel?${q()}`,
    who,
    body,
    key === null ? {} : { 'idempotency-key': key },
  );
const audited = (id: string) =>
  f.admin.query<{ n: number; before: string | null; after: string | null }>(
    `SELECT count(*)::int AS n, max(before->>'status') AS before, max(after->>'status') AS after
       FROM audit.audit_log
      WHERE tenant_id = $1 AND entity_type = 'payment_batch' AND entity_id = $2
        AND after->>'status' = 'cancelled'`,
    [f.tenantId, id],
  );

describe('SS-UC06-14: the cancel route (permission, step-up, Idempotency-Key, audit, tenant)', () => {
  it('SS-UC06-14 the AP Clerk cancels its own draft batch; a repeat replays; audited once; the batch view shows the cancellation', async () => {
    const s = await p.addSupplier('Route Draft Freight Pty Ltd', 72);
    await p.postBill(s, 'RD-1', '120.00', '2026-11-02');
    const id = await build('2026-11-02');
    const live = await call('GET', `/ap/payment-batches/${id}?${q()}`, 'auditor');
    expect(await live.json()).toMatchObject({
      status: 'draft',
      cancellation: null,
      bank_file_count: 0,
    });

    const key = randomUUID();
    const ok = await cancel(id, 'apClerk', { reason: 'Wrong payment date' }, key);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      id,
      status: 'cancelled',
      replayed: false,
      cancellation: {
        reason: 'Wrong payment date',
        status_before: 'draft',
        release_count: 0,
        cancelled_by: people.apClerk?.id,
        cancelled_at: expect.any(String),
      },
    });
    const again = await cancel(id, 'apClerk', { reason: 'Wrong payment date' }, key);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: 'cancelled', replayed: true });
    expect((await audited(id)).rows[0]).toEqual({ n: 1, before: 'draft', after: 'cancelled' });

    const read = await call('GET', `/ap/payment-batches/${id}?${q()}`, 'auditor');
    expect(await read.json()).toMatchObject({
      status: 'cancelled',
      cancellation: {
        reason: 'Wrong payment date',
        status_before: 'draft',
        cancelled_by_name: 'apClerk',
      },
    });
    // The bill goes into the next batch.
    const next = await build('2026-11-02');
    const nb = await call('GET', `/ap/payment-batches/${next}?${q()}`, 'auditor');
    expect(((await nb.json()) as { payments: unknown[] }).payments).toHaveLength(1);
  });

  it('SS-UC06-14 a releaser cancels a batch another releaser partly released; the release is kept as history', async () => {
    const s = await p.addSupplier('Route Partial Plant Pty Ltd', 72);
    await p.postBill(s, 'RP-1', '15000.00', '2026-11-04');
    const id = await build('2026-11-04');
    const r = await call('POST', `/ap/payment-batches/${id}/release?${q()}`, 'releaserA');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: 'partially_released' });
    const ok = await cancel(id, 'releaserB', { reason: 'Rejected: duplicate supplier invoice' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      status: 'cancelled',
      releases: [{ released_by: people.releaserA?.id }],
      cancellation: {
        status_before: 'partially_released',
        release_count: 1,
        cancelled_by: people.releaserB?.id,
      },
    });
    expect((await audited(id)).rows[0]).toEqual({
      n: 1,
      before: 'partially_released',
      after: 'cancelled',
    });
    // Its bill goes into the next batch (and is held there for the later tests).
    await build('2026-11-04');
  });

  it('SS-UC06-14 needs ap.payment_batch.cancel (Finance Admin and Auditor 403), a fresh step-up, an Idempotency-Key and a reason; released 422; another tenant 404', async () => {
    const s = await p.addSupplier('Route Refusals Signs Pty Ltd', 72);
    await p.postBill(s, 'RR-1', '60.00', '2026-11-06');
    const id = await build('2026-11-06');
    for (const who of ['financeAdmin', 'auditor']) {
      const denied = await cancel(id, who);
      expect(denied.status, who).toBe(403);
      expect(await denied.json()).toEqual({
        error: 'forbidden',
        permission: 'ap.payment_batch.cancel',
      });
    }
    const stale = await cancel(id, 'staleApprover');
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: 'step_up_required', max_age: 300 });
    const noKey = await cancel(id, 'apClerk', undefined, null);
    expect(noKey.status).toBe(400);
    expect(await noKey.json()).toMatchObject({ error: 'idempotency_key_required' });
    const noReason = await cancel(id, 'apClerk', {});
    expect(noReason.status).toBe(400);
    expect(await noReason.json()).toMatchObject({ error: 'invalid_payment_batch' });
    const blank = await cancel(id, 'apClerk', { reason: '   ' });
    expect(blank.status).toBe(422);
    expect(await blank.json()).toMatchObject({ error: 'INVALID_BATCH' });
    const read = await call('GET', `/ap/payment-batches/${id}?${q()}`, 'auditor');
    expect(await read.json()).toMatchObject({ status: 'draft', cancellation: null });
    expect((await audited(id)).rows[0]?.n).toBe(0);

    // Released: refused, nothing written.
    const rel = await call('POST', `/ap/payment-batches/${id}/release?${q()}`, 'releaserA');
    expect(rel.status).toBe(200);
    expect(await rel.json()).toMatchObject({ status: 'released', total: '60.0000' });
    const released = await cancel(id, 'releaserB');
    expect(released.status).toBe(422);
    expect(await released.json()).toMatchObject({ error: 'NOT_CANCELLABLE' });

    // Another tenant's batch is not found, and stays as it was.
    const foreign = await cancel(foreignBatch, 'apClerk');
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: 'not_found' });
    const still = await other.admin.query<{ status: string }>(
      'SELECT status FROM app.payment_batch WHERE id = $1',
      [foreignBatch],
    );
    expect(still.rows[0]?.status).toBe('draft');
    expect((await cancel('not-a-uuid', 'apClerk')).status).toBe(400);
  });
});
