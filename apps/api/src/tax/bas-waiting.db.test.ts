/**
 * SS-PLAT-565 over HTTP (T-0460, RQ-0267, DL-1791): `GET /tax/bas/single-supply` returns the
 * earlier decreases still waiting for an adjustment note as `waiting_for_notes`, with their period,
 * lodgement day, where they are claimed once held and any note recorded since, plus
 * `waiting_for_notes_total` and `waiting_notice`. Real PostgreSQL as lf_app; the lodgement is
 * recorded over HTTP; nothing posts beyond the Approved goldens (GP-040a, GP-057b).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  createSingleSupplyContract,
  issueAdjustmentNote,
  recordSingleSupplyReceipt,
  recordSingleSupplyVariation,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let api: Api;
let cookie = '';
let owner = '';
let variation = '';

function call(method: string, path: string, body?: unknown) {
  return fetch(`${api.url}${path}`, {
    method,
    headers: {
      'sec-fetch-site': 'same-origin',
      cookie: `lf_session=${cookie}`,
      ...(method === 'GET' ? {} : { 'idempotency-key': `k-${randomUUID()}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const prepare = async (q: string) => {
  const r = await call('GET', `/tax/bas/single-supply?company_id=${f.companyId}&${q}`);
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, unknown>;
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046011');
  const accountant = randomUUID();
  await f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [accountant, f.tenantId, 'accountant@waiting.test', 'accountant'],
  );
  await f.admin.query('INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)', [
    f.tenantId,
    accountant,
    'accountant',
  ]);
  owner = await f.addUser('owner');
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
    const c = await createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: 'WAIT-1',
      contractDate: '2026-10-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: 'wait-api-contract',
    });
    await recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-10-01',
      gross: '3300.00',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: 'wait-api-receipt',
    });
    // GP-057b: 10,000 → 9,000 is a decrease of net 1,000 / GST 100.
    variation = (
      await recordSingleSupplyVariation(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        variationDate: '2026-10-20',
        variedNet: '9000.00',
        reason: 'Scope reduced at the customer request',
        idempotencyKey: 'wait-api-vary',
        createdBy: owner,
      })
    ).variationId;
  });
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  cookie = await api.sessions.create(f.tenantId, {
    userId: accountant,
    amr: ['pwd', 'otp'],
    acr: null,
    authTime: new Date(Date.now() - 30 * 60 * 1000),
  });
}, 300_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-565 over HTTP: the BAS preparation returns the earlier decreases still waiting for their note [T-0460]', () => {
  it('October lodged without the note: November lists the decrease with its period and lodgement day', async () => {
    const r = await call('POST', '/tax/bas/lodgements', {
      company_id: f.companyId,
      from: '2026-10-01',
      to: '2026-10-31',
      lodged_on: '2026-11-21',
    });
    expect(r.status).toBe(201);
    const nov = await prepare('from=2026-11-01&to=2026-11-30&as_at=2026-12-05');
    expect(nov['waiting_for_notes']).toEqual([
      {
        source_type: 'single_supply_variation',
        source_id: variation,
        contract_id: expect.any(String),
        reference: 'WAIT-1',
        party_id: expect.any(String),
        document_date: '2026-10-20',
        entry_id: expect.any(String),
        entry_date: '2026-10-20',
        decrease_net: '1000.0000',
        decrease_tax: '100.0000',
        period_from: '2026-10-01',
        period_to: '2026-10-31',
        lodged_on: '2026-11-21',
        claimed_at: 'g1_1a',
        note_no: null,
        note_issued_on: null,
        // Review 1 m3 and m1 (DL-1817): the customer, and no other record claims it now.
        party_name: expect.stringMatching(/Pty Ltd$/),
        claimed_now_in: null,
        // T-0464 re-review 5 v1 (DL-1847): no record claims it, so it is carried in.
        carry: 'automatic',
      },
    ]);
    expect(nov['waiting_for_notes_total']).toEqual({
      decrease_net: '1000.0000',
      decrease_tax: '100.0000',
      decrease_gross: '1100.0000',
    });
    expect(nov['waiting_notice']).toBeNull();
    // October lists none of its own decreases as waiting.
    const oct = await prepare('from=2026-10-01&to=2026-10-31');
    expect(oct['waiting_for_notes']).toEqual([]);
  });

  it('the note issued after November is lodged: November still lists it, with the note', async () => {
    const r = await call('POST', '/tax/bas/lodgements', {
      company_id: f.companyId,
      from: '2026-11-01',
      to: '2026-11-30',
      lodged_on: '2026-12-10',
    });
    expect(r.status).toBe(201);
    const note = await f.inTenant((trx) =>
      issueAdjustmentNote(trx, {
        companyId: f.companyId,
        sourceType: 'single_supply_variation',
        sourceId: variation,
        issueDate: '2026-12-12',
        issuedBy: owner,
      }),
    );
    const nov = await prepare('from=2026-11-01&to=2026-11-30');
    expect(nov['waiting_for_notes']).toEqual([
      expect.objectContaining({
        source_id: variation,
        note_no: note.adjustmentNoteNo,
        note_issued_on: '2026-12-12',
      }),
    ]);
    const dec = await prepare('from=2026-12-01&to=2026-12-31');
    expect(dec['waiting_for_notes']).toEqual([]);
    expect((dec['carried_in'] as { source_id: string }[]).map((m) => m.source_id)).toEqual([
      variation,
    ]);
  });
});
