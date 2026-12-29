/**
 * SS-PLAT-404 — single-supply BAS preparation and the BAS lodgement over HTTP (T-0420, T-0419,
 * ADR-0140 amendment A2 R9, RQ-0247, DL-1563), against a real PostgreSQL as lf_app.
 *
 * - `GET /tax/bas/single-supply?company_id&from&to[&as_at]` (tax.read) returns the presented labels,
 *   the lodgement (or null), `held_on`, the adjustment notes not held with their totals and the
 *   ADJUSTMENT_NOTES_NOT_HELD lodgement warning (message, as-at day, lodgement day, net / GST /
 *   GST-inclusive totals). Money is a decimal string. Bad dates 400; no tax settings 422; another
 *   tenant's company 404.
 * - `POST /tax/bas/lodgements {company_id, from, to, lodged_on, reference?}` (tax.bas.prepare,
 *   Idempotency-Key, audited) records the lodgement: 201, then 200 `replayed` for the same day,
 *   409 ALREADY_LODGED for another day, 400 INVALID_LODGEMENT for a day in the period.
 * - After the lodgement, a note issued later and dated back leaves the warning in place.
 * - SS-PLAT-447 (T-0457, ADR-0140 A4): the lodgement response carries the stored snapshot and the
 *   lodged-BAS warnings; the preparation returns `snapshot`, `confirmation_candidates` and
 *   `lodged_bas_warnings`; `POST /tax/bas/lodgements/:id/confirmation` (tax.bas.prepare,
 *   Idempotency-Key, audited) stores the preparer's confirmation for a lodgement recorded without a
 *   snapshot: 201, 200 replay, 409 ALREADY_CONFIRMED, 422 NOT_A_CANDIDATE, 404 unknown, 403.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b).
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
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let api: Api;
let variation = '';
let owner = '';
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
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const prepare = (q: string, who = 'accountant') =>
  call('GET', `/tax/bas/single-supply?company_id=${f.companyId}&${q}`, who);
const lodge = (body: Record<string, unknown>, who = 'accountant', key?: string | null) =>
  call('POST', '/tax/bas/lodgements', who, {
    body: { company_id: f.companyId, ...body },
    ...(key === undefined ? {} : { key }),
  });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000042001');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000042002', { tdb: f.tdb });
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@bas.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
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
      reference: 'BAS-1',
      contractDate: '2026-10-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: 'bas-api-contract',
    });
    await recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-10-01',
      gross: '3300.00',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: 'bas-api-receipt',
    });
    // GP-057b: 10,000 → 9,000 is a decrease of net 1,000 / GST 100.
    variation = (
      await recordSingleSupplyVariation(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        variationDate: '2026-10-20',
        variedNet: '9000.00',
        reason: 'Scope reduced at the customer request',
        idempotencyKey: 'bas-api-vary',
        createdBy: owner,
      })
    ).variationId;
  });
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
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-404: BAS preparation shows the lodgement warnings; a lodgement is recorded over HTTP [T-0420]', () => {
  it('GET returns the labels, the notes not held, their totals and the lodgement warning', async () => {
    const r = await prepare('from=2026-10-01&to=2026-10-31&as_at=2026-11-15');
    expect(r.status).toBe(200);
    const b = await json(r);
    expect(b).toMatchObject({
      company_id: f.companyId,
      from: '2026-10-01',
      to: '2026-10-31',
      basis: 'accrual',
      as_at: '2026-11-15',
      held_on: '2026-11-15',
      lodgement: null,
      missing_adjustment_notes_total: {
        decrease_net: '1000.0000',
        decrease_tax: '100.0000',
        decrease_gross: '1100.0000',
      },
    });
    expect(typeof (b['labels'] as Record<string, unknown>)['1A']).toBe('string');
    expect(b['missing_adjustment_notes']).toEqual([
      expect.objectContaining({
        source_type: 'single_supply_variation',
        source_id: variation,
        reference: 'BAS-1',
        document_date: '2026-10-20',
        entry_date: '2026-10-20',
        decrease_net: '1000.0000',
        decrease_tax: '100.0000',
      }),
    ]);
    const warnings = b['lodgement_warnings'] as Record<string, unknown>[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: 'ADJUSTMENT_NOTES_NOT_HELD',
      count: 1,
      as_at: '2026-11-15',
      lodged_on: null,
      decrease_net: '1000.0000',
      decrease_tax: '100.0000',
      decrease_gross: '1100.0000',
    });
    expect(String(warnings[0]?.['message'])).toContain('GST $100.00');
  });

  it('refuses bad dates 400, a period without tax settings 422, without permission 403 and another tenant 404', async () => {
    expect((await prepare('from=2026-10-01&to=2026-10-32')).status).toBe(400);
    expect((await prepare('from=2026-10-01&to=2026-10-31&as_at=x')).status).toBe(400);
    const none = await prepare('from=2026-01-01&to=2026-01-31');
    expect(none.status).toBe(422);
    expect((await json(none))['error']).toBe('NO_TAX_SETTINGS');
    expect((await prepare('from=2026-10-01&to=2026-10-31', 'clerk')).status).toBe(403);
    const foreign = await call(
      'GET',
      `/tax/bas/single-supply?company_id=${other.companyId}&from=2026-10-01&to=2026-10-31`,
      'accountant',
    );
    expect(foreign.status).toBe(404);
  });

  it('records the lodgement (201, audited), replays it (200) and refuses another day 409 and a day in the period 400', async () => {
    expect(
      (
        await lodge(
          { from: '2026-10-01', to: '2026-10-31', lodged_on: '2026-11-21' },
          'accountant',
          null,
        )
      ).status,
    ).toBe(400);
    expect(
      (await lodge({ from: '2026-10-01', to: '2026-10-31', lodged_on: '2026-11-21' }, 'clerk'))
        .status,
    ).toBe(403);
    const r = await lodge({
      from: '2026-10-01',
      to: '2026-10-31',
      lodged_on: '2026-11-21',
      reference: 'ATO receipt 4711',
    });
    expect(r.status).toBe(201);
    const l = await json(r);
    expect(l).toMatchObject({
      from: '2026-10-01',
      to: '2026-10-31',
      lodged_on: '2026-11-21',
      reference: 'ATO receipt 4711',
      recorded_by: people['accountant']?.id,
      replayed: false,
    });
    const again = await lodge({ from: '2026-10-01', to: '2026-10-31', lodged_on: '2026-11-21' });
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ lodgement_id: l['lodgement_id'], replayed: true });
    const another = await lodge({ from: '2026-10-01', to: '2026-10-31', lodged_on: '2026-11-22' });
    expect(another.status).toBe(409);
    expect((await json(another))['error']).toBe('ALREADY_LODGED');
    const inside = await lodge({ from: '2026-11-01', to: '2026-11-30', lodged_on: '2026-11-15' });
    expect(inside.status).toBe(400);
    expect((await json(inside))['error']).toBe('INVALID_LODGEMENT');
    const audit = await f.admin.query<{ entity_id: string }>(
      `SELECT entity_id FROM audit.audit_log WHERE entity_type = 'bas_lodgement' AND tenant_id = $1`,
      [f.tenantId],
    );
    expect(audit.rows.map((a) => a.entity_id)).toEqual([l['lodgement_id']]);
  });

  it('after the lodgement, a note issued later and dated back leaves the warning, naming the lodgement', async () => {
    await f.inTenant((trx) =>
      issueAdjustmentNote(trx, {
        companyId: f.companyId,
        sourceType: 'single_supply_variation',
        sourceId: variation,
        issueDate: '2026-10-25',
        issuedBy: owner,
      }),
    );
    const b = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    expect(b).toMatchObject({
      held_on: '2026-11-21',
      lodgement: { lodged_on: '2026-11-21', reference: 'ATO receipt 4711' },
    });
    const warnings = b['lodgement_warnings'] as Record<string, unknown>[];
    expect(warnings[0]).toMatchObject({ lodged_on: '2026-11-21', as_at: '2026-11-21' });
    expect(String(warnings[0]?.['message'])).toContain('when this BAS was lodged on 2026-11-21');
  });
});

describe('T-0427: the route returns the R6 carry-in and the GST reconciliation', () => {
  it('SS-PLAT-437 November (not lodged) carries in the October decrease, with its source period and the reconciliation', async () => {
    const b = await json(await prepare('from=2026-11-01&to=2026-11-30'));
    expect(b['carried_in']).toEqual([
      expect.objectContaining({
        source_type: 'single_supply_variation',
        source_id: variation,
        reference: 'BAS-1',
        entry_date: '2026-10-20',
        decrease_net: '1000.0000',
        decrease_tax: '100.0000',
        source_from: '2026-10-01',
        source_to: '2026-10-31',
        source_lodged_on: '2026-11-21',
      }),
    ]);
    expect(b['carried_in_total']).toEqual({
      decrease_net: '1000.0000',
      decrease_tax: '100.0000',
      decrease_gross: '1100.0000',
    });
    expect(b['labels']).toMatchObject({ G18: '1100.0000', '1B': '100.0000', G1: '0.0000' });
    expect(b['gst_reconciliation']).toMatchObject({
      gst_control: '0.0000',
      excluded_tax: '0.0000',
      carried_in_tax: '100.0000',
      control_after_moves: '-100.0000',
      reported_1a: '-100.0000',
      adjustment_1b: '0.0000',
      unexplained: '0.0000',
    });
    expect((b['gst_reconciliation'] as Record<string, unknown>)['moved']).toEqual([
      expect.objectContaining({
        direction: 'carried_in',
        source_id: variation,
        source_from: '2026-10-01',
        decrease_tax: '100.0000',
      }),
    ]);
  });

  it('SS-PLAT-439 October (lodged) lists the decrease as excluded in its reconciliation', async () => {
    const b = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    expect(b['carried_in']).toEqual([]);
    expect(b['gst_reconciliation']).toMatchObject({
      excluded_tax: '100.0000',
      unexplained: '0.0000',
    });
    expect((b['gst_reconciliation'] as Record<string, unknown>)['moved']).toEqual([
      expect.objectContaining({ direction: 'excluded', source_id: variation, source_from: null }),
    ]);
  });
});

describe('SS-PLAT-447: the routes return the lodged snapshot and warnings, and record a confirmation [T-0457]', () => {
  it('a late, backdated lodgement returns its snapshot and LODGEMENT_RECORDED_LATE naming October', async () => {
    const r = await lodge({ from: '2026-09-01', to: '2026-09-30', lodged_on: '2026-10-21' });
    expect(r.status).toBe(201);
    const b = await json(r);
    expect(b['snapshot']).toMatchObject({ origin: 'at_lodgement', decreases: [] });
    expect((b['snapshot'] as Record<string, unknown>)['labels']).toMatchObject({ G1: '0.0000' });
    expect(b['warnings']).toEqual([
      expect.objectContaining({
        code: 'LODGEMENT_RECORDED_LATE',
        from: '2026-10-01',
        to: '2026-10-31',
        decreases: [],
        decrease_tax: '0.0000',
      }),
    ]);
  });

  it('GET October returns what it lodged: the decrease left out, no confirmation needed', async () => {
    const b = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    expect(b['snapshot']).toMatchObject({
      origin: 'at_lodgement',
      decreases: [
        expect.objectContaining({
          source_id: variation,
          treatment: 'excluded',
          decrease_tax: '100.0000',
        }),
      ],
    });
    expect(b['confirmation_candidates']).toEqual([]);
    expect(Array.isArray(b['lodged_bas_warnings'])).toBe(true);
  });

  it('confirms a lodgement recorded without a snapshot: 422, 201 (audited), 200 replay, 409, 404, 403, 400', async () => {
    const legacy = await f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: f.companyId,
        from: '2026-08-01',
        to: '2026-08-31',
        lodgedOn: '2026-09-21',
      }),
    );
    const aug = await json(await prepare('from=2026-08-01&to=2026-08-31'));
    expect(aug['snapshot']).toBeNull();
    const path = `/tax/bas/lodgements/${legacy.lodgementId}/confirmation`;
    const confirm = (claimed: unknown[], who = 'accountant', key?: string | null) =>
      call('POST', path, who, {
        body: { company_id: f.companyId, claimed },
        ...(key === undefined ? {} : { key }),
      });
    const bogus = await confirm([{ source_type: 'single_supply_variation', source_id: variation }]);
    expect(bogus.status).toBe(422);
    expect((await json(bogus))['error']).toBe('NOT_A_CANDIDATE');
    expect((await confirm([], 'clerk')).status).toBe(403);
    expect((await confirm([], 'accountant', null)).status).toBe(400);
    const ok = await confirm([]);
    expect(ok.status).toBe(201);
    const snap = await json(ok);
    expect(snap).toMatchObject({
      lodgement_id: legacy.lodgementId,
      origin: 'preparer_confirmed',
      labels: null,
      decreases: [],
      recorded_by: people['accountant']?.id,
      replayed: false,
    });
    const again = await confirm([]);
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ snapshot_id: snap['snapshot_id'], replayed: true });
    const other = await confirm([{ source_type: 'single_supply_variation', source_id: variation }]);
    expect(other.status).toBe(409);
    expect((await json(other))['error']).toBe('ALREADY_CONFIRMED');
    const unknown = await call(
      'POST',
      `/tax/bas/lodgements/${randomUUID()}/confirmation`,
      'accountant',
      {
        body: { company_id: f.companyId, claimed: [] },
      },
    );
    expect(unknown.status).toBe(404);
    const audit = await f.admin.query<{ entity_id: string }>(
      `SELECT entity_id FROM audit.audit_log WHERE entity_type = 'bas_lodgement_snapshot' AND tenant_id = $1`,
      [f.tenantId],
    );
    expect(audit.rows.map((a) => a.entity_id)).toEqual([snap['snapshot_id']]);
  });
});

describe('SS-PLAT-474: the review warnings reach the API; a confirmation is idempotent [T-0457]', () => {
  it('December names November: the carried October decrease and a November decrease with no lodgement record', async () => {
    const nov = await f.inTenant(async (trx) => {
      const party = (
        await sql<{ party_id: string }>`
          SELECT party_id::text FROM app.single_supply_contract WHERE reference = 'BAS-1'`.execute(
          trx,
        )
      ).rows[0]?.party_id;
      const c = await createSingleSupplyContract(trx, {
        companyId: f.companyId,
        partyId: party ?? '',
        reference: 'BAS-2',
        contractDate: '2026-10-01',
        knownNet: '10000.00',
        confirmedBy: owner,
        idempotencyKey: 'bas-api-contract-2',
      });
      await recordSingleSupplyReceipt(trx, {
        companyId: f.companyId,
        contractId: c.contractId,
        receiptDate: '2026-10-01',
        gross: '3300.00',
        depositTo: { accountId: f.acct['1010'] ?? '' },
        idempotencyKey: 'bas-api-receipt-2',
      });
      return (
        await recordSingleSupplyVariation(trx, {
          companyId: f.companyId,
          contractId: c.contractId,
          variationDate: '2026-11-10',
          variedNet: '9000.00',
          reason: 'Scope reduced at the customer request',
          idempotencyKey: 'bas-api-vary-2',
          createdBy: owner,
        })
      ).variationId;
    });
    const r = await prepare('from=2026-12-01&to=2026-12-31');
    expect(r.status).toBe(200);
    const ws = (await json(r))['lodged_bas_warnings'] as Record<string, unknown>[];
    const novP = [{ from: '2026-11-01', to: '2026-11-30' }];
    expect(ws).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'CARRIED_PAST_UNRECORDED_PERIOD',
          periods: novP,
          decreases: [expect.objectContaining({ source_id: variation })],
        }),
        expect.objectContaining({
          code: 'EARLIER_PERIOD_NOT_LODGED',
          periods: novP,
          decreases: [expect.objectContaining({ source_id: nov })],
        }),
      ]),
    );

    // Re-review R1 (SS-PLAT-476): a BAS range that does not line up with the setting names the
    // uncovered days exactly, through the API; r2's list reaches it too.
    const odd = await prepare('from=2026-12-10&to=2026-12-31');
    expect(odd.status).toBe(200);
    const body = await json(odd);
    expect(body['claimed_before_note_held']).toEqual([]);
    expect(body['lodged_bas_warnings']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'CARRIED_PAST_UNRECORDED_PERIOD',
          periods: [...novP, { from: '2026-12-01', to: '2026-12-09' }],
        }),
      ]),
    );
  });

  it('two identical concurrent confirmations give 201 and 200; a list with a repeated item replays; an unknown source type is 400 and not echoed', async () => {
    const legacy = await f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: f.companyId,
        from: '2026-07-01',
        to: '2026-07-31',
        lodgedOn: '2026-08-21',
      }),
    );
    const path = `/tax/bas/lodgements/${legacy.lodgementId}/confirmation`;
    const confirm = (claimed: unknown[]) =>
      call('POST', path, 'accountant', { body: { company_id: f.companyId, claimed } });
    const statuses = (await Promise.all([confirm([]), confirm([])])).map((x) => x.status).sort();
    expect(statuses).toEqual([200, 201]);
    const odd = 'x'.repeat(40);
    const bad = await confirm([{ source_type: odd, source_id: variation }]);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await json(bad))).not.toContain(odd);
  });

  it('a retried list with a repeated item replays instead of 409', async () => {
    const legacy = await f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: f.companyId,
        from: '2026-11-01',
        to: '2026-11-30',
        lodgedOn: '2026-12-01',
      }),
    );
    const path = `/tax/bas/lodgements/${legacy.lodgementId}/confirmation`;
    const candidates = (
      (await json(await prepare('from=2026-11-01&to=2026-11-30')))['confirmation_candidates'] as {
        source_type: string;
        source_id: string;
        kind: string;
      }[]
    ).filter((m) => m.kind === 'own_period');
    expect(candidates).toHaveLength(1);
    const item = { source_type: candidates[0]?.source_type, source_id: candidates[0]?.source_id };
    const confirm = () =>
      call('POST', path, 'accountant', {
        body: { company_id: f.companyId, claimed: [item, item] },
      });
    expect((await confirm()).status).toBe(201);
    const again = await confirm();
    expect(again.status).toBe(200);
    expect((await json(again))['replayed']).toBe(true);
  });
});

describe('SS-PLAT-534: a lodgement statement is recorded over HTTP [T-0464]', () => {
  it('records an entered statement for October (201, audited), replays it (200) and refuses 422, 403, 400, 404', async () => {
    const oct = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    const snap = oct['snapshot'] as Record<string, unknown>;
    const lodgementId = String(snap['lodgement_id']);
    // The GET lists what the statement form can claim for a lodged BAS.
    expect(oct['statement_candidates']).toEqual([
      expect.objectContaining({
        source_id: variation,
        reference: 'BAS-1',
        decrease_tax: '100.0000',
        // T-0488 DL-1755: named by note only when another decrease shares reference and date.
        shares_reference_and_date: false,
      }),
    ]);
    const path = `/tax/bas/lodgements/${lodgementId}/statements`;
    const body = {
      company_id: f.companyId,
      kind: 'entered',
      reason: 'The BAS as lodged claimed the decrease',
      labels: { '1A': '200.00' },
      claimed: [{ source_type: 'single_supply_variation', source_id: variation }],
    };
    const post = (b: Record<string, unknown>, who = 'accountant', key?: string | null) =>
      call('POST', path, who, { body: b, ...(key === undefined ? {} : { key }) });
    expect((await post(body, 'clerk')).status).toBe(403);
    expect((await post(body, 'accountant', null)).status).toBe(400);
    expect((await post({ ...body, kind: 'rewrite' })).status).toBe(400);
    expect((await post({ ...body, claimed: 'all' })).status).toBe(400);
    const noReason = await post({ ...body, reason: '' });
    expect(noReason.status).toBe(422);
    expect((await json(noReason))['error']).toBe('INVALID_STATEMENT');
    const unknown = await call(
      'POST',
      `/tax/bas/lodgements/${randomUUID()}/statements`,
      'accountant',
      {
        body,
      },
    );
    expect(unknown.status).toBe(404);
    const ok = await post(body);
    expect(ok.status).toBe(201);
    const s = await json(ok);
    expect(s).toMatchObject({
      lodgement_id: lodgementId,
      origin: 'entered',
      version: 1,
      reason: 'The BAS as lodged claimed the decrease',
      recorded_by: people['accountant']?.id,
      replayed: false,
    });
    expect((s['labels'] as Record<string, string>)['1A']).toBe('200.0000');
    expect(s['history']).toEqual([
      expect.objectContaining({ version: 0, origin: 'at_lodgement', superseded: true }),
      expect.objectContaining({ version: 1, origin: 'entered', superseded: false }),
    ]);
    const again = await post(body);
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ snapshot_id: s['snapshot_id'], replayed: true });
    const audit = await f.admin.query<{ entity_id: string }>(
      `SELECT entity_id FROM audit.audit_log WHERE entity_type = 'bas_lodgement_statement' AND tenant_id = $1`,
      [f.tenantId],
    );
    expect(audit.rows.map((a) => a.entity_id)).toEqual([s['snapshot_id']]);
    // The GET of October now shows the entered record.
    const after = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    expect(after['snapshot']).toMatchObject({ origin: 'entered', version: 1 });
  });
  it('SS-PLAT-560: the form body (14 labels as presented, G7 and G18) is recorded, answered and audited; a revision needs the ATO confirmation [T-0464 review 1 B1, M3, M5, M6]', async () => {
    const oct = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    const lodgementId = String((oct['snapshot'] as Record<string, unknown>)['lodgement_id']);
    const path = `/tax/bas/lodgements/${lodgementId}/statements`;
    const post = (b: Record<string, unknown>) => call('POST', path, 'accountant', { body: b });
    const decrease = { source_type: 'single_supply_variation', source_id: variation };
    // What the statement form sends: every label of the page, as presented on the BAS.
    const labels = {
      G1: '9900.00',
      G2: '0.00',
      G3: '0.00',
      G4: '0.00',
      G7: '0.00',
      G10: '0.00',
      G11: '0.00',
      G13: '0.00',
      G14: '0.00',
      G18: '0.00',
      '1A': '900.00',
      '1B': '0.00',
      W1: '0.00',
      W2: '0.00',
    };
    const ok = await post({
      company_id: f.companyId,
      kind: 'correction',
      reason: 'G1 mistyped',
      labels,
      claimed: [decrease],
      checked: [decrease],
    });
    expect(ok.status).toBe(201);
    const s = await json(ok);
    expect(s).toMatchObject({ origin: 'correction', label_form: 'presented' });
    expect(s['labels']).toMatchObject({ G7: '0.0000', G18: '0.0000', '1A': '900.0000' });
    expect(s['decreases']).toEqual([expect.objectContaining({ ...decrease, checked: true })]);
    const versions = s['history'] as Record<string, unknown>[];
    expect(versions.map((v) => v['label_form'])).toEqual(['raw', 'presented', 'presented']);
    const audit = await f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log WHERE entity_type = 'bas_lodgement_statement' AND tenant_id = $1 AND entity_id = $2`,
      [f.tenantId, s['snapshot_id']],
    );
    expect(audit.rows[0]?.after).toMatchObject({
      labels: expect.objectContaining({ G7: '0.0000' }),
      label_form: 'presented',
      checked: [decrease],
    });
    // A negative figure is not on a BAS.
    const negative = await post({
      company_id: f.companyId,
      kind: 'correction',
      reason: 'negative',
      labels: { ...labels, '1B': '-75.01' },
      claimed: [],
    });
    expect(negative.status).toBe(422);
    const revision = {
      company_id: f.companyId,
      kind: 'revision',
      revised_on: '2026-12-01',
      reason: 'Revised with the ATO',
      claimed: [],
    };
    const unconfirmed = await post(revision);
    expect(unconfirmed.status).toBe(422);
    expect((await json(unconfirmed))['message']).toMatch(/sends nothing to the ATO/);
    const revised = await post({ ...revision, lodged_with_ato: true, ato_reference: 'R-77' });
    expect(revised.status).toBe(201);
    expect(await json(revised)).toMatchObject({
      origin: 'revision',
      lodged_with_ato: true,
      ato_reference: 'R-77',
    });
  });
  it('SS-PLAT-561/562: corrections of an earlier BAS and a revision confirmed as the latest are recorded and audited [T-0464 re-review 2 R1, R2, R4]', async () => {
    const oct = await json(await prepare('from=2026-10-01&to=2026-10-31'));
    const lodgementId = String((oct['snapshot'] as Record<string, unknown>)['lodgement_id']);
    const sep = await json(await prepare('from=2026-09-01&to=2026-09-30'));
    const sepId = String((sep['lodgement'] as Record<string, unknown>)['lodgement_id']);
    // The form lists the earlier lodged BASs it can correct, latest first.
    expect((oct['correction_sources'] as Record<string, unknown>[])[0]).toMatchObject({
      lodgement_id: sepId,
      from: '2026-09-01',
      to: '2026-09-30',
    });
    const path = `/tax/bas/lodgements/${lodgementId}/statements`;
    const post = (b: Record<string, unknown>) =>
      call('POST', path, 'accountant', {
        body: { company_id: f.companyId, claimed: [], ...b },
      });
    const correction = { kind: 'labels', source_lodgement_id: sepId, amount: '-10.00' };
    expect((await post({ kind: 'entered', reason: 'x', corrections: 'all' })).status).toBe(400);
    expect(
      (await post({ kind: 'entered', reason: 'x', corrections: [{ kind: 'rewrite' }] })).status,
    ).toBe(400);
    const self = await post({
      kind: 'entered',
      reason: 'x',
      corrections: [{ ...correction, source_lodgement_id: lodgementId }],
    });
    expect(self.status).toBe(422);
    expect((await json(self))['error']).toBe('INVALID_STATEMENT');
    const ok = await post({
      kind: 'entered',
      reason: 'September over-reported 1A by $10.00',
      labels: { '1A': '190.00' },
      corrections: [correction],
    });
    expect(ok.status).toBe(201);
    const s = await json(ok);
    expect(s['corrections']).toEqual([
      { kind: 'labels', source_lodgement_id: sepId, amount: '-10.0000' },
    ]);
    const audit = await f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log WHERE entity_type = 'bas_lodgement_statement' AND tenant_id = $1 AND entity_id = $2`,
      [f.tenantId, s['snapshot_id']],
    );
    expect(audit.rows[0]?.after).toMatchObject({
      corrections: [{ kind: 'labels', source_lodgement_id: sepId, amount: '-10.0000' }],
    });
    expect((await post({ kind: 'entered', reason: 'x', latest_confirmed: true })).status).toBe(422);
    expect((await post({ kind: 'entered', reason: 'x', latest_confirmed: 'yes' })).status).toBe(
      400,
    );
    const latest = await post({
      kind: 'revision',
      revised_on: '2026-11-30',
      reason: 'The ATO holds this revision as the latest',
      lodged_with_ato: true,
      latest_confirmed: true,
    });
    expect(latest.status).toBe(201);
    const r = await json(latest);
    expect(r).toMatchObject({ origin: 'revision', latest_confirmed: true });
    expect((r['history'] as Record<string, unknown>[]).at(-1)).toMatchObject({
      latest_confirmed: true,
    });
  });
});
