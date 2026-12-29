/**
 * T-0538 AC-5 (SS-PLAT-585, ADR-0153 point 1, RQ-0273 Q1–Q2, DL-1852), against a real PostgreSQL as
 * lf_app: suppliers are added, changed and archived in LedgerForce.
 * - The same ABN is refused and the existing record offered (never overridden). The same legal or
 *   trading name, when either has no ABN, is offered too, and can be confirmed as a different
 *   business.
 * - An existing customer gets the supplier role and profile; there is never a second record.
 * - A party linked to a Salesforce Account keeps the fields Salesforce writes read-only here.
 * - Archive and restore; no delete. A party that is also a customer is not archived from here.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addSupplierRole,
  archiveSupplier,
  createSupplier,
  getSupplier,
  listSuppliers,
  restoreSupplier,
  updateSupplier,
  type SupplierError,
} from './suppliers.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
let bluegum = '';
const ABN = '51 824 753 556';

const refused = (pr: Promise<unknown>) =>
  pr.then(
    () => null,
    (e: unknown) => e as SupplierError,
  );
const create = (input: Parameters<typeof createSupplier>[2]) =>
  f.inTenant((trx) => createSupplier(trx, f.companyId, input));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000058501');
  p = await seedPayablesCompany(f);
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-585 suppliers are added, changed and archived in LedgerForce', () => {
  it('SS-PLAT-585 adds a supplier with its ABN, address, remittance contact and the domestic supplier profile', async () => {
    const r = await create({
      legalName: 'Bluegum Supplies Pty Ltd',
      tradingName: 'Bluegum',
      abn: ABN,
      address: { line1: '1 George St', city: 'Sydney', state: 'NSW', postcode: '2000' },
      remittanceContact: { name: 'Accounts Receivable', email: 'ar@bluegum.example' },
    });
    bluegum = r.partyId;
    const s = await f.inTenant((trx) => getSupplier(trx, f.companyId, bluegum));
    expect(s).toMatchObject({
      partyId: bluegum,
      legalName: 'Bluegum Supplies Pty Ltd',
      tradingName: 'Bluegum',
      abn: '51824753556',
      abnMissing: false,
      roles: ['supplier'],
      status: 'active',
      profileCode: 'DOMESTIC_SUPPLIER',
      salesforceLinked: false,
      address: {
        line1: '1 George St',
        city: 'Sydney',
        state: 'NSW',
        postcode: '2000',
        country: 'AU',
      },
      remittanceContact: { name: 'Accounts Receivable', email: 'ar@bluegum.example' },
    });
  });

  it('SS-PLAT-585 refuses a wrong ABN, an empty name and control characters, all problems at once', async () => {
    const err = await refused(create({ legalName: ' \u202e ', abn: '51 824 753 557' }));
    expect(err?.code).toBe('INVALID_SUPPLIER');
    expect(err?.problems).toEqual([
      expect.stringMatching(/legal name/),
      expect.stringMatching(/ABN/),
    ]);
    const mail = await refused(
      create({ legalName: 'Mail Co', remittanceContact: { name: 'A', email: 'not-an-email' } }),
    );
    expect(mail?.problems).toEqual([expect.stringMatching(/email/)]);
  });

  it('SS-PLAT-585 the same ABN is refused with the existing record, even when confirmed', async () => {
    for (const confirm of [false, true]) {
      const err = await refused(
        create({
          legalName: 'Another Name Pty Ltd',
          abn: '51824753556',
          confirmDifferentBusiness: confirm,
        }),
      );
      expect(err?.code).toBe('PARTY_EXISTS');
      expect(err?.matches).toEqual([
        expect.objectContaining({ partyId: bluegum, match: 'abn', roles: ['supplier'] }),
      ]);
    }
  });

  it('SS-PLAT-585 a second supplier with the same ABN (a division or GST branch) is added only with a reason, which is kept', async () => {
    const short = await refused(
      create({ legalName: 'Bluegum North', abn: ABN, sameAbnReason: ' ' }),
    );
    expect(short?.code).toBe('INVALID_SUPPLIER');
    expect(short?.problems).toContain(
      'the reason for a second supplier with the same ABN is required (for example a division or GST branch with its own bank account)',
    );
    const r = await create({
      legalName: 'Bluegum North',
      abn: ABN,
      sameAbnReason: 'GST branch 001 billing from its own account',
    });
    const s = await f.inTenant((trx) => getSupplier(trx, f.companyId, r.partyId));
    expect(s).toMatchObject({
      abn: '51824753556',
      sameAbnReason: 'GST branch 001 billing from its own account',
    });
    expect(await f.inTenant((trx) => getSupplier(trx, f.companyId, bluegum))).toMatchObject({
      sameAbnReason: null,
    });
    // Changing an ABN to one already recorded needs a reason too.
    const other = await create({ legalName: 'Unrelated Pty Ltd', confirmDifferentBusiness: true });
    expect(
      (
        await refused(
          f.inTenant((trx) => updateSupplier(trx, f.companyId, other.partyId, { abn: ABN })),
        )
      )?.code,
    ).toBe('PARTY_EXISTS');
    await f.inTenant((trx) =>
      updateSupplier(trx, f.companyId, other.partyId, {
        abn: ABN,
        sameAbnReason: 'Division of Bluegum',
      }),
    );
  });

  it('SS-PLAT-585 the same name without an ABN is offered, and can be confirmed as a different business', async () => {
    const err = await refused(create({ legalName: 'bluegum' }));
    expect(err?.code).toBe('PARTY_EXISTS');
    expect(err?.matches).toEqual([expect.objectContaining({ partyId: bluegum, match: 'name' })]);
    const r = await create({ legalName: 'Bluegum', confirmDifferentBusiness: true });
    expect(r.partyId).not.toBe(bluegum);
    const s = await f.inTenant((trx) => getSupplier(trx, f.companyId, r.partyId));
    expect(s.abnMissing).toBe(true);
  });

  it('SS-PLAT-585 an existing customer gets the supplier role and profile; there is no second record', async () => {
    const customer = await p.addSupplier('Acme Retail Pty Ltd', null, 'customer-only');
    const err = await refused(create({ legalName: 'Acme Retail Pty Ltd' }));
    expect(err?.matches).toEqual([
      expect.objectContaining({ partyId: customer, roles: ['customer'], match: 'name' }),
    ]);
    // The person confirms the record shown: never merged on a name match alone.
    for (const confirmLegalName of [undefined, 'Acme Retail']) {
      const e = await refused(
        f.inTenant((trx) =>
          addSupplierRole(trx, f.companyId, customer, confirmLegalName ? { confirmLegalName } : {}),
        ),
      );
      expect(e?.code).toBe('CONFIRM_RECORD');
      expect(e?.message).toMatch(/Acme Retail Pty Ltd/);
    }
    await f.inTenant((trx) =>
      addSupplierRole(trx, f.companyId, customer, { confirmLegalName: ' acme retail pty ltd ' }),
    );
    const s = await f.inTenant((trx) => getSupplier(trx, f.companyId, customer));
    expect(s).toMatchObject({ roles: ['customer', 'supplier'], profileCode: 'DOMESTIC_SUPPLIER' });
    const n = await f.inTenant(
      async (trx) =>
        (
          await sql<{ n: number }>`SELECT count(*)::int AS n FROM app.party
             WHERE legal_name = 'Acme Retail Pty Ltd'`.execute(trx)
        ).rows[0]?.n,
    );
    expect(n).toBe(1);
    // Archiving from the supplier page would hide the customer too: refused.
    expect(
      (await refused(f.inTenant((trx) => archiveSupplier(trx, f.companyId, customer))))?.code,
    ).toBe('ALSO_A_CUSTOMER');
  });

  it('SS-PLAT-585 edits a supplier; a party linked to Salesforce keeps the Salesforce fields read-only', async () => {
    await f.inTenant((trx) =>
      updateSupplier(trx, f.companyId, bluegum, {
        tradingName: 'Bluegum Supplies',
        remittanceContact: { name: 'Payments', email: 'payments@bluegum.example' },
        address: { line1: '2 George St', city: 'Sydney', state: 'NSW', postcode: '2000' },
      }),
    );
    expect(await f.inTenant((trx) => getSupplier(trx, f.companyId, bluegum))).toMatchObject({
      tradingName: 'Bluegum Supplies',
      remittanceContact: { name: 'Payments', email: 'payments@bluegum.example' },
      address: { line1: '2 George St' },
    });
    await f.inTenant((trx) =>
      sql`UPDATE app.party SET salesforce_account_id = '001000000000001AAA' WHERE id = ${bluegum}::uuid`.execute(
        trx,
      ),
    );
    const err = await refused(
      f.inTenant((trx) =>
        updateSupplier(trx, f.companyId, bluegum, {
          legalName: 'Renamed Pty Ltd',
          address: { line1: '3 George St' },
        }),
      ),
    );
    expect(err?.code).toBe('SALESFORCE_OWNED');
    expect(err?.problems).toEqual([
      expect.stringMatching(/legal name/),
      expect.stringMatching(/address/),
    ]);
    // Fields LedgerForce owns still change.
    await f.inTenant((trx) => updateSupplier(trx, f.companyId, bluegum, { tradingName: 'BG' }));
    expect(await f.inTenant((trx) => getSupplier(trx, f.companyId, bluegum))).toMatchObject({
      legalName: 'Bluegum Supplies Pty Ltd',
      tradingName: 'BG',
      salesforceLinked: true,
    });
  });

  it('SS-PLAT-585 archives and restores a supplier; the list leaves archived ones out unless asked', async () => {
    await f.inTenant((trx) => archiveSupplier(trx, f.companyId, bluegum));
    const active = await f.inTenant((trx) => listSuppliers(trx, f.companyId, {}));
    expect(active.map((s) => s.partyId)).not.toContain(bluegum);
    const all = await f.inTenant((trx) =>
      listSuppliers(trx, f.companyId, { includeArchived: true }),
    );
    expect(all.find((s) => s.partyId === bluegum)?.status).toBe('archived');
    await f.inTenant((trx) => restoreSupplier(trx, f.companyId, bluegum));
    expect((await f.inTenant((trx) => getSupplier(trx, f.companyId, bluegum))).status).toBe(
      'active',
    );
  });
});
