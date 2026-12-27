/**
 * SS-PLAT-563 and SS-PLAT-564 (API, T-0499, DL-1809 superseding DL-1786) against a real PostgreSQL
 * as lf_app:
 * - `PUT /setup/tax` answers 422 BASIS_CHANGE_REFUSED, with the plain reason, for any save that
 *   would leave two GST bases (a new company with nothing in it included), and for an undo or a
 *   correction over a recorded BAS or a contract made on the replaced basis; never a 500. Nothing
 *   is written or audited.
 * - Settings that already hold two bases (older data): `POST /tax/bas/lodgements` answers 409 and
 *   `GET /tax/bas/single-supply` 422 BASIS_CHANGED for a period that ends on or after the change; a
 *   period before it is recorded (201). An allowed undo (200) makes the later periods work again.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createSingleSupplyContract } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, seedTaxCodes } from '@ledgerforce/tax';
import { seedOlderTaxSettings } from '@ledgerforce/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

let f: LedgerFixture;
let api: Api;
const cookies = new Map<string, string>();
const people: Record<string, { id: string; roles: string[] }> = {
  fa: { id: randomUUID(), roles: ['finance_admin'] },
  accountant: { id: randomUUID(), roles: ['accountant'] },
};

function call(method: string, path: string, who: string, body?: unknown) {
  const h: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  const cookie = cookies.get(who);
  if (cookie) h.cookie = `lf_session=${cookie}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (method !== 'GET') h['idempotency-key'] = ['k', randomUUID()].join('-');
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const rows = async () =>
  (
    await f.admin.query<{ effective_from: string; gst_basis: string; bas_frequency: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis, bas_frequency
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [f.companyId],
    )
  ).rows.map((r) => [r.effective_from, r.gst_basis, r.bas_frequency]);
const audits = async () =>
  Number(
    (
      await f.admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit.audit_log
          WHERE entity_type = 'tax_settings' AND tenant_id = $1`,
        [f.tenantId],
      )
    ).rows[0]?.n,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049913');
  for (const [who, p] of Object.entries(people)) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
      [p.id, f.tenantId, `${who}@basis.test`, who],
    );
    for (const role of p.roles)
      await f.admin.query(
        'INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)',
        [f.tenantId, p.id, role],
      );
  }
  const owner = await f.addUser('owner');
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Basis',
    billDate: '2026-07-01',
  });
  // Older data: a change of basis written before one basis per company.
  await seedOlderTaxSettings(f.admin, f.companyId, [
    ['2026-07-01', 'accrual', 'monthly'],
    ['2026-10-01', 'cash', 'monthly'],
  ]);
  // On the cash basis in force on its date.
  await f.inTenant(async (trx) => {
    await createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference: 'BASIS-1',
      contractDate: '2026-11-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: 'basis-api-contract',
    });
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
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const put = (companyId: string, effectiveFrom: string, basis: string, freq = 'monthly') =>
  call('PUT', '/setup/tax', 'fa', {
    company_id: companyId,
    effective_from: effectiveFrom,
    gst_basis: basis,
    bas_frequency: freq,
  });
const lodgeVia = (companyId: string, from: string, to: string, lodgedOn: string) =>
  call('POST', '/tax/bas/lodgements', 'accountant', {
    company_id: companyId,
    from,
    to,
    lodged_on: lodgedOn,
  });
const refusedPlainly = async (r: Response, status = 422) => {
  expect(r.status).toBe(status);
  const body = await json(r);
  expect(body['error']).toBe(status === 409 ? 'BASIS_CHANGED' : 'BASIS_CHANGE_REFUSED');
  expect(String(body['message'])).toContain(
    'cannot yet move documents between the cash and accruals methods',
  );
  return String(body['message']);
};

describe('SS-PLAT-563 PUT /setup/tax keeps one GST basis per company [T-0499]', () => {
  it('B1: a new company with nothing in it cannot save a second basis (422, plain reason, nothing written or audited)', async () => {
    const co = await f.addCompany('Basis New Co');
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    const before = await audits();
    const m = await refusedPlainly(await put(co, '2026-10-01', 'cash'));
    expect(m).toContain('one GST basis');
    expect(await audits()).toBe(before);
    expect((await put(co, '2026-10-01', 'accrual', 'quarterly')).status).toBe(200);
  });

  it('B2: the reviewer’s case — the September BAS recorded on accruals, cash from 1 September is refused (422), not saved', async () => {
    const co = await f.addCompany('Basis Recorded Co');
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    expect((await lodgeVia(co, '2026-09-01', '2026-09-30', '2026-10-21')).status).toBe(201);
    await refusedPlainly(await put(co, '2026-09-01', 'cash'));
    const m = await refusedPlainly(await put(co, '2026-07-01', 'cash'));
    expect(m).toContain('do not record further BASs in LedgerForce');
    expect(m).toContain('registered tax or BAS agent');
  });
});

describe('SS-PLAT-564 settings that already hold two bases (older data) over the API [T-0499]', () => {
  it('September records (201); October answers 409 and its preparation 422 BASIS_CHANGED naming the day; any save keeping two bases is refused', async () => {
    expect((await lodgeVia(f.companyId, '2026-09-01', '2026-09-30', '2026-10-21')).status).toBe(
      201,
    );
    const m = await refusedPlainly(
      await lodgeVia(f.companyId, '2026-10-01', '2026-10-31', '2026-11-21'),
      409,
    );
    expect(m).toContain('1 Oct 2026');
    const prep = await call(
      'GET',
      `/tax/bas/single-supply?company_id=${f.companyId}&from=2026-10-01&to=2026-10-31`,
      'accountant',
    );
    expect(prep.status).toBe(422);
    const pb = await json(prep);
    expect(pb['error']).toBe('BASIS_CHANGED');
    expect(String(pb['message'])).toContain('1 Oct 2026');
    await refusedPlainly(await put(f.companyId, '2027-01-01', 'cash', 'quarterly'));
  });

  it('M1 (review 3 R2): the first-date save over a contract or a recorded BAS made on the replaced basis answers 422 in plain words, never 500; nothing written', async () => {
    const before = await audits();
    // The contract was made on the cash basis: accruals from the first settings date is refused
    // (review 3 R2: the one save that changes a basis); October alone is refused too.
    const toAccrual = await refusedPlainly(await put(f.companyId, '2026-07-01', 'accrual'));
    expect(toAccrual).toContain('cannot be changed to accruals from 1 Jul 2026');
    const one = await refusedPlainly(await put(f.companyId, '2026-10-01', 'accrual'));
    expect(one).toContain('from the first settings date, 1 Jul 2026');
    // The September BAS was recorded on accruals: cash from the first date is refused.
    await refusedPlainly(await put(f.companyId, '2026-07-01', 'cash'));
    expect(await audits()).toBe(before);
    expect(await rows()).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
    ]);
  });

  it('M1 (review 3 R2): an allowed first-date save answers 200, and October then records', async () => {
    const co = await f.addCompany('Basis Undo Co');
    await seedOlderTaxSettings(f.admin, co, [
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
    ]);
    expect((await lodgeVia(co, '2026-08-01', '2026-08-31', '2026-09-21')).status).toBe(201);
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    expect((await lodgeVia(co, '2026-10-01', '2026-10-31', '2026-11-21')).status).toBe(201);
  });
});

/** A new company with the standard tax codes and one customer. */
async function companyWithCustomer(name: string): Promise<{ co: string; party: string }> {
  const co = await f.addCompany(name);
  const party = await f.inTenant(async (trx) => {
    await seedTaxCodes(trx, co);
    const p = await trx
      .insertInto('app.party')
      .values({ company_id: co, legal_name: `${name} Customer Pty Ltd`, status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return p.id;
  });
  return { co, party };
}
const rowsOf = async (co: string) =>
  (
    await f.admin.query<{ effective_from: string; gst_basis: string; bas_frequency: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis, bas_frequency
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [co],
    )
  ).rows.map((r) => [r.effective_from, r.gst_basis, r.bas_frequency]);
const prepVia = (co: string, from: string, to: string) =>
  call('GET', `/tax/bas/single-supply?company_id=${co}&from=${from}&to=${to}`, 'accountant');

describe('SS-PLAT-564 a recorded BAS always opens, whatever the settings are (older data) [T-0499 review 3 R1]', () => {
  it('September recorded with its snapshot and October recorded without one, then older settings change the basis on 1 September: both open with their record and a warning, the replay answers 200, October can be confirmed; November stays refused', async () => {
    const co = await f.addCompany('Basis Recorded Older Co');
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    expect((await lodgeVia(co, '2026-09-01', '2026-09-30', '2026-10-21')).status).toBe(201);
    await f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: co,
        from: '2026-10-01',
        to: '2026-10-31',
        lodgedOn: '2026-11-21',
      }),
    );
    await seedOlderTaxSettings(f.admin, co, [['2026-09-01', 'cash', 'monthly']]);

    const sep = await prepVia(co, '2026-09-01', '2026-09-30');
    expect(sep.status).toBe(200);
    const sb = await json(sep);
    expect(sb['lodgement']).toMatchObject({ lodged_on: '2026-10-21' });
    expect(sb['snapshot']).not.toBeNull();
    expect(sb['gst_reconciliation']).toBeDefined();
    const warning = (sb['lodged_bas_warnings'] as { code: string; message: string }[]).find(
      (w) => w.code === 'BASIS_CHANGED',
    );
    expect(warning?.message).toContain('1 Sep 2026');
    expect(warning?.message).toContain('registered tax or BAS agent');

    const replay = await lodgeVia(co, '2026-09-01', '2026-09-30', '2026-10-21');
    expect(replay.status).toBe(200);
    expect(await json(replay)).toMatchObject({ replayed: true });

    const oct = await prepVia(co, '2026-10-01', '2026-10-31');
    expect(oct.status).toBe(200);
    const ob = await json(oct);
    expect(ob['snapshot']).toBeNull();
    const id = String(
      (ob['lodgement'] as { id?: string; lodgement_id?: string }).id ??
        (ob['lodgement'] as { lodgement_id?: string }).lodgement_id,
    );
    const confirm = await call('POST', `/tax/bas/lodgements/${id}/confirmation`, 'accountant', {
      company_id: co,
      claimed: [],
    });
    expect(confirm.status).toBe(201);

    expect((await prepVia(co, '2026-11-01', '2026-11-30')).status).toBe(422);
    await refusedPlainly(await lodgeVia(co, '2026-11-01', '2026-11-30', '2026-12-21'), 409);
  });
});

describe('SS-PLAT-563 a contract on another basis than the company’s one basis (older data) [T-0499 review 3 R3, m4]', () => {
  it('R3: a cash company with an accruals contract saves a new frequency (200, never 500); then the first-date save to accruals, the contract’s basis, is allowed and applies to every row', async () => {
    const { co, party } = await companyWithCustomer('Basis Contract Older Co');
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    await f.inTenant((trx) =>
      createSingleSupplyContract(trx, {
        companyId: co,
        partyId: party,
        reference: 'OLDER-1',
        contractDate: '2026-08-01',
        knownNet: '10000.00',
        confirmedBy: people['fa']?.id ?? '',
        idempotencyKey: `older-contract-${randomUUID()}`,
      }),
    );
    await seedOlderTaxSettings(f.admin, co, [['2026-07-01', 'cash', 'monthly']]);
    expect((await put(co, '2027-01-01', 'cash', 'quarterly')).status).toBe(200);
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    expect(await rowsOf(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2027-01-01', 'accrual', 'quarterly'],
    ]);
  });

  it('m4: the first-date save that changes every row is audited with every row it changed', async () => {
    const co = await f.addCompany('Basis Audit Co');
    expect((await put(co, '2026-07-01', 'accrual')).status).toBe(200);
    expect((await put(co, '2026-10-01', 'accrual', 'quarterly')).status).toBe(200);
    expect((await put(co, '2026-07-01', 'cash')).status).toBe(200);
    const a = (
      await f.admin.query<{ after: Record<string, unknown>; before: Record<string, unknown> }>(
        `SELECT before, after FROM audit.audit_log
          WHERE entity_type = 'tax_settings' AND entity_id = $1
          ORDER BY occurred_at DESC LIMIT 1`,
        [`${co}:2026-07-01`],
      )
    ).rows[0];
    expect(a?.after['other_rows']).toEqual([
      expect.objectContaining({ effective_from: '2026-10-01', gst_basis: 'cash' }),
    ]);
    expect(a?.before['other_rows']).toEqual([
      expect.objectContaining({ effective_from: '2026-10-01', gst_basis: 'accrual' }),
    ]);
  });
});
