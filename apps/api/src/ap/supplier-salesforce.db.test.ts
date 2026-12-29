/**
 * T-0538 (SS-PLAT-585, ADR-0153 point 1, DL-1852), against a real PostgreSQL as lf_app: a party
 * that came from a Salesforce Account and was then made a supplier here keeps the supplier role and
 * the fields entered in LedgerForce (trading name, ABN, remittance contact, supplier profile) when
 * Salesforce changes the Account; only the Salesforce-owned fields (legal name) change.
 * Lives in apps/api because it needs both @ledgerforce/ap and the Salesforce connector.
 */
import { randomUUID } from 'node:crypto';
import { addSupplierRole, getSupplier, updateSupplier } from '@ledgerforce/ap';
import { seedPayablesCompany } from '@ledgerforce/ap/testing';
import { applyInboundChange, polledChange } from '@ledgerforce/connector-salesforce';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { toSalesforceId18 } from '@ledgerforce/parties';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let f: LedgerFixture;
const ACCOUNT = toSalesforceId18('001000000000777');
const ctx = () => ({
  companyId: f.companyId,
  reportIssue: () => Promise.resolve(randomUUID()),
});
const account = (name: string, stamp: string) =>
  polledChange('poll:Account', 'Account', {
    Id: ACCOUNT,
    SystemModstamp: stamp,
    IsDeleted: false,
    Name: name,
    BillingStreet: '1 Wharf Rd',
    BillingCity: 'Sydney',
  });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000058502');
  await seedPayablesCompany(f);
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-585 Salesforce never takes away what LedgerForce added to a supplier', () => {
  it('SS-PLAT-585 an Account change keeps the supplier role and the locally entered supplier fields', async () => {
    const created = await f.inTenant((trx) =>
      applyInboundChange(
        trx,
        ctx(),
        account('Coastal Freight Pty Ltd', '2026-12-01T09:00:00.000+0000'),
      ),
    );
    const party = created.targetId ?? '';
    expect(party).not.toBe('');
    await f.inTenant(async (trx) => {
      await addSupplierRole(trx, f.companyId, party, {
        confirmLegalName: 'Coastal Freight Pty Ltd',
      });
      await updateSupplier(trx, f.companyId, party, {
        tradingName: 'Coastal Freight',
        abn: '51 824 753 556',
        remittanceContact: { name: 'Accounts', email: 'pay@coastal.example' },
      });
    });
    const before = await f.inTenant((trx) => getSupplier(trx, f.companyId, party));
    expect(before).toMatchObject({ roles: ['customer', 'supplier'], salesforceLinked: true });

    const changed = await f.inTenant((trx) =>
      applyInboundChange(
        trx,
        ctx(),
        account('Coastal Freight Group Pty Ltd', '2026-12-02T09:00:00.000+0000'),
      ),
    );
    expect(changed.targetId).toBe(party);
    const after = await f.inTenant((trx) => getSupplier(trx, f.companyId, party));
    expect(after).toMatchObject({
      legalName: 'Coastal Freight Group Pty Ltd',
      tradingName: 'Coastal Freight',
      abn: '51824753556',
      roles: ['customer', 'supplier'],
      status: 'active',
      profileCode: before.profileCode,
      remittanceContact: { name: 'Accounts', email: 'pay@coastal.example' },
    });
  });
});
