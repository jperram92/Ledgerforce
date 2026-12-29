/**
 * SS-PLAT-568, SS-PLAT-569 over HTTP — T-0465 (RQ-0268, ADR-0140 A12, DL-1798..DL-1800): changes
 * to a lodged BAS period after lodgement, against a real PostgreSQL as lf_app.
 *
 * - `GET /tax/bas/single-supply` of a lodged period adds `lodged_period` (what was lodged, how the
 *   changes were identified, each change with its key, labels, GST, answer and count) and the GST
 *   reconciliation adds `included_changes_tax` and `changes_since_lodgement`; a later BAS not yet
 *   lodged warns LODGED_PERIOD_CHANGED and, once a change is answered `included_later` for it,
 *   lists it in `included_changes`.
 * - `POST /tax/bas/lodgements/:id/changes/answers {company_id, keys, answer, later_from?,
 *   later_to?, statement_id?, reason}` (tax.bas.prepare, Idempotency-Key, audited): 201, 200
 *   `replayed` for the same key, 400 without a key or with a malformed body, 403 for a clerk, 404
 *   for an unknown lodgement, 422 UNKNOWN_CHANGE, 409 LATER_PERIOD_LODGED.
 * - `POST /tax/bas/lodgements/:id/statements` takes `included_changes: [{source_lodgement_id,
 *   key}]`; malformed 400; a key that is not a change 422 NOT_A_CANDIDATE.
 *
 * Nothing posts beyond the Approved goldens the single-supply fixtures use (GP-040a).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let api: Api;
let owner = '';
let acme = '';
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  accountant: { id: randomUUID(), roles: ['accountant'] },
  clerk: { id: randomUUID(), roles: ['ap_clerk'] },
};

function call(
  method: string,
  path: string,
  who: string,
  init: { key?: string | null; body?: unknown } = {},
) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const cookie = cookies.get(who);
  if (cookie) h.cookie = `lf_session=${cookie}`;
  if (init.body !== undefined) h['content-type'] = 'application/json';
  const key = init.key === undefined ? `k-${randomUUID()}` : init.key;
  if (key !== null && method !== 'GET') h['idempotency-key'] = key;
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}
type Json = Record<string, unknown>;
const json = async (r: Response) => (await r.json()) as Json;
const prepare = async (from: string, to: string) =>
  json(
    await call(
      'GET',
      `/tax/bas/single-supply?company_id=${f.companyId}&from=${from}&to=${to}`,
      'accountant',
    ),
  );
const lodge = async (from: string, to: string, lodgedOn: string) => {
  const r = await call('POST', '/tax/bas/lodgements', 'accountant', {
    body: { company_id: f.companyId, from, to, lodged_on: lodgedOn },
  });
  expect(r.status).toBe(201);
  return String((await json(r))['lodgement_id']);
};
const answer = (lodgementId: string, body: Json, who = 'accountant', key?: string | null) =>
  call('POST', `/tax/bas/lodgements/${lodgementId}/changes/answers`, who, {
    body: { company_id: f.companyId, ...body },
    ...(key === undefined ? {} : { key }),
  });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046501');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@bas-changes.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  owner = await f.addUser('owner');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  await f.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    }),
  );
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  for (const [who, p] of Object.entries(people)) {
    cookies.set(
      who,
      await api.sessions.create(f.tenantId, {
        userId: p.id,
        amr: ['pwd', 'otp'],
        acr: null,
        authTime: new Date(Date.now() - 30 * 60 * 1000),
      }),
    );
  }
}, 300_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-568, SS-PLAT-569 over HTTP: a lodged BAS period that changed after it was recorded [T-0465]', () => {
  let aug = '';
  let key = '';

  it('the lodged period lists the change, the later BAS warns, and the reconciliation shows it', async () => {
    aug = await lodge('2026-08-01', '2026-08-31', '2026-09-21');
    // GP-040a: a contract receipt dated in August, posted after August was recorded as lodged.
    await f.inTenant(async (trx) => {
      const k = await createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: acme,
        reference: 'LPC-1',
        contractDate: '2026-08-05',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'lpc-contract',
      });
      await recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: k.contractId,
        receiptDate: '2026-08-05',
        gross: '3300.00',
        depositTo: { accountId: f.acct['1010'] ?? '' },
        idempotencyKey: 'lpc-receipt',
      });
    });
    const p = await prepare('2026-08-01', '2026-08-31');
    const lp = p['lodged_period'] as Json;
    expect(lp).toMatchObject({
      lodgement_id: aug,
      labels_from: 'snapshot',
      identified_by: 'inputs',
      gst_change: '1000.0000',
      revised_matches_today: null,
    });
    const changes = lp['changes'] as Json[];
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'entry',
      date: '2026-08-05',
      gst: '1000.0000',
      needs_answer: true,
      answer: null,
      count: 0,
      included_in: [],
    });
    expect((changes[0]?.['labels'] as Json)['1A']).toBe('1000.0000');
    key = String(changes[0]?.['key']);
    expect(key).toMatch(/^entry:[0-9a-f-]{36}$/);
    expect(p['gst_reconciliation']).toMatchObject({
      changes_since_lodgement: '1000.0000',
      included_changes_tax: '0.0000',
    });
    const sep = await prepare('2026-09-01', '2026-09-30');
    const w = (sep['lodged_bas_warnings'] as Json[]).filter(
      (x) => x['code'] === 'LODGED_PERIOD_CHANGED',
    );
    expect(w).toHaveLength(1);
    expect(w[0]?.['message']).toMatch(/under-paid by \$1000\.00/);
    expect(w[0]).toMatchObject({ from: '2026-08-01', to: '2026-08-31' });
    expect(sep['included_changes']).toEqual([]);
    expect(sep['lodged_period']).toBeNull();
  });

  it('answers: refusals, 201, replay 200, audited; the later BAS then includes the change', async () => {
    const body = {
      keys: [key],
      answer: 'included_later',
      later_from: '2026-09-01',
      later_to: '2026-09-30',
      reason: 'Agreed with our BAS agent',
    };
    expect((await answer(aug, body, 'accountant', null)).status).toBe(400);
    expect((await answer(aug, body, 'clerk')).status).toBe(403);
    expect((await answer(aug, { ...body, keys: 'x' })).status).toBe(400);
    expect((await answer(aug, { ...body, answer: 'ignored' })).status).toBe(400);
    const unknownLodgement = await answer(randomUUID(), body);
    expect([unknownLodgement.status, (await json(unknownLodgement))['error']]).toEqual([
      404,
      'UNKNOWN_LODGEMENT',
    ]);
    const unknown = await answer(aug, { ...body, keys: [`entry:${randomUUID()}`] });
    expect(unknown.status).toBe(422);
    expect((await json(unknown))['error']).toBe('UNKNOWN_CHANGE');
    const k = `answer-${randomUUID()}`;
    const r = await answer(aug, body, 'accountant', k);
    expect(r.status).toBe(201);
    expect(await json(r)).toEqual({ lodgement_id: aug, keys: [key], replayed: false });
    const again = await answer(aug, body, 'accountant', k);
    expect(again.status).toBe(200);
    expect((await json(again))['replayed']).toBe(true);
    const audit = await f.admin.query<{ entity_id: string; after: Json }>(
      `SELECT entity_id, after FROM audit.audit_log
        WHERE entity_type = 'bas_lodged_change_answer' AND tenant_id = $1`,
      [f.tenantId],
    );
    expect(audit.rows.map((a) => a.entity_id)).toEqual([aug]);
    expect(audit.rows[0]?.after).toMatchObject({
      keys: [key],
      answer: 'included_later',
      later_from: '2026-09-01',
      later_to: '2026-09-30',
      reason: 'Agreed with our BAS agent',
    });

    const lp = (await prepare('2026-08-01', '2026-08-31'))['lodged_period'] as Json;
    const ch = (lp['changes'] as Json[])[0];
    expect(ch?.['needs_answer']).toBe(false);
    expect(ch?.['answer']).toMatchObject({
      answer: 'included_later',
      later_from: '2026-09-01',
      later_to: '2026-09-30',
      final: false,
      left_out: false,
    });
    const sep = await prepare('2026-09-01', '2026-09-30');
    expect(sep['included_changes']).toEqual([
      expect.objectContaining({
        source_lodgement_id: aug,
        source_from: '2026-08-01',
        source_to: '2026-08-31',
        key,
        date: '2026-08-05',
        gst: '1000.0000',
      }),
    ]);
    expect(sep['gst_reconciliation']).toMatchObject({ included_changes_tax: '1000.0000' });
    expect(
      (sep['lodged_bas_warnings'] as Json[]).filter((x) => x['code'] === 'LODGED_PERIOD_CHANGED'),
    ).toEqual([]);
  });

  it('a statement takes included_changes; malformed 400, not a change 422; the answer is final once included 409', async () => {
    const sep = await lodge('2026-09-01', '2026-09-30', '2026-10-21');
    const statement = (body: Json) =>
      call('POST', `/tax/bas/lodgements/${sep}/statements`, 'accountant', {
        body: {
          company_id: f.companyId,
          kind: 'entered',
          reason: 'September as lodged',
          claimed: [],
          ...body,
        },
      });
    expect((await statement({ included_changes: 'all' })).status).toBe(400);
    expect((await statement({ included_changes: [{ key }] })).status).toBe(400);
    const nc = await statement({
      included_changes: [{ source_lodgement_id: aug, key: `entry:${randomUUID()}` }],
    });
    expect(nc.status).toBe(422);
    expect((await json(nc))['error']).toBe('NOT_A_CANDIDATE');
    const ok = await statement({ included_changes: [{ source_lodgement_id: aug, key }] });
    const okBody = await json(ok);
    expect([ok.status, okBody['error'] ?? null, okBody['message'] ?? null]).toEqual([
      201,
      null,
      null,
    ]);
    expect((okBody['corrections'] as Json[]).filter((c) => c['kind'] === 'entry')).toEqual([
      { kind: 'entry', source_lodgement_id: aug, source_id: key.slice('entry:'.length) },
    ]);
    // September is now recorded with the change: the answer is final.
    const lp = (await prepare('2026-08-01', '2026-08-31'))['lodged_period'] as Json;
    expect((lp['changes'] as Json[])[0]).toMatchObject({ count: 1, included_in: [sep] });
    const fin = await answer(aug, {
      keys: [key],
      answer: 'included_later',
      later_from: '2026-11-01',
      later_to: '2026-11-30',
      reason: 'Moved',
    });
    expect(fin.status).toBe(409);
    expect((await json(fin))['error']).toBe('ANSWER_FINAL');
  });
});
