/**
 * SS-PLAT-231: BAS preparation basis guard and presentation (T-0218, T-0204 AC-4 first part and
 * AC-7, RQ-0171 cash-basis finding, RQ-0206 Q1/Q2, DL-1140, DL-1141), against a real PostgreSQL
 * as lf_app.
 *
 * Tax settings: accruals monthly from 2026-07-01, accruals quarterly from 2027-02-01 (frequency
 * change only), cash monthly from 2027-03-01. Ledger: GP-001 invoice on 2026-12-05 and the GP-029
 * credit note (= GP-005 journal) on 2027-01-20, alone in January.
 */
import { seedOlderTaxSettings } from '@ledgerforce/db/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { entrySeriesFor, post, SOURCE_TYPES } from '@ledgerforce/ledger';
import {
  AU_SERVICES_BINDINGS,
  approvedTables,
  parsePostings,
  toCommand,
} from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BAS_LABELS } from './bas.ts';
import { PRESENTED_BAS_LABELS } from './bas-presentation.ts';
import { prepareBas } from './bas-preparation.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings } from './tax-settings.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));

let f: LedgerFixture;
let other: LedgerFixture;
const parties = new Map<string, string>();

async function postGolden(id: string, date: string): Promise<string> {
  const t = tables.find((x) => `${x.entryId}${x.label}` === id);
  if (!t) throw new Error(`golden ${id} not Approved`);
  return f.inTenant(async (trx) => {
    const command = toCommand(t, {
      companyId: f.companyId,
      entryDate: date,
      idempotencyKey: randomUUID(),
      account: (binding) => {
        const b = AU_SERVICES_BINDINGS[binding];
        if (!b) throw new Error(`${id}: unresolved ${binding}`);
        return 'role' in b ? { role: b.role } : { id: f.acct[b.code] ?? `missing ${b.code}` };
      },
      party: (name) => parties.get(name) ?? `missing party ${name}`,
    });
    const lines = [];
    for (const [i, l] of command.lines.entries()) {
      const g = t.lines[i];
      const taxCodeId = g?.taxCode
        ? await taxCodeIdOn(trx, f.companyId, g.taxCode, date)
        : undefined;
      if (g?.taxCode && !taxCodeId) throw new Error(`${id}: tax code ${g.taxCode} not seeded`);
      lines.push({
        ...l,
        ...(taxCodeId ? { taxCodeId } : {}),
        ...(g?.taxAmount ? { taxAmount: g.taxAmount } : {}),
      });
    }
    return (await post(trx, { ...command, lines })).entryId;
  });
}

const prepare = (from: string, to: string, basis?: 'accrual' | 'cash') =>
  f.inTenant((trx) =>
    prepareBas(trx, { companyId: f.companyId, from, to, ...(basis ? { basis } : {}) }),
  );
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );
const full = <L extends string>(labels: readonly L[], want: Partial<Record<L, string>>) =>
  Object.fromEntries(labels.map((l) => [l, want[l] ?? '0.0000']));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000021801');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000021802', { tdb: f.tdb });
  await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `P${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    const p = await trx
      .insertInto('app.party')
      .values({ company_id: f.companyId, legal_name: 'Acme Pty Ltd', status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    parties.set('Acme', p.id);
    await seedTaxCodes(trx, f.companyId);
    for (const [effectiveFrom, gstBasis, basFrequency] of [
      ['2026-07-01', 'accrual', 'monthly'],
      ['2027-02-01', 'accrual', 'quarterly'],
    ] as const) {
      await setTaxSettings(trx, { companyId: f.companyId, effectiveFrom, gstBasis, basFrequency });
    }
  });
  // Both bases in one company: older data since T-0499 (DL-1809), seeded past the guard.
  await seedOlderTaxSettings(f.admin, f.companyId, [['2027-03-01', 'cash', 'monthly']]);
  await other.inTenant((trx) =>
    setTaxSettings(trx, {
      companyId: other.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    }),
  );
  await postGolden('GP-001', '2026-12-05');
  await postGolden('GP-029', '2027-01-20');
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-231: BAS preparation uses the basis in force and never presents a negative label', () => {
  it('SS-PLAT-231 GP-029 credit note alone in January (default net): raw G1 −220.00 / 1A −20.00 presented as G18 220.00 / 1B 20.00, basis and frequency from the settings in force [T-0218]', async () => {
    const p = await prepare('2027-01-01', '2027-01-31');
    expect(p).toMatchObject({
      companyId: f.companyId,
      from: '2027-01-01',
      to: '2027-01-31',
      basis: 'accrual',
      basFrequency: 'monthly',
    });
    expect(p.raw).toEqual(full(BAS_LABELS, { G1: '-220.0000', '1A': '-20.0000' }));
    expect(p.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '220.0000', '1B': '20.0000' }));
    expect(p.moves).toEqual([
      { from: 'G1', to: 'G18', amount: '220.0000' },
      { from: '1A', to: '1B', amount: '20.0000' },
    ]);
  });

  it('SS-PLAT-231 a period holding the invoice and the credit note nets as before (G1 1,155.00, 1A 105.00), nothing moved; the caller may name the basis in force [T-0218]', async () => {
    const p = await prepare('2026-12-01', '2027-01-31', 'accrual');
    expect(p.labels).toEqual(full(PRESENTED_BAS_LABELS, { G1: '1155.0000', '1A': '105.0000' }));
    expect(p.moves).toEqual([]);
  });

  it('SS-PLAT-231 a settings change inside the period that keeps the basis is accepted (frequency only) [T-0218]', async () => {
    const p = await prepare('2027-01-01', '2027-02-28');
    expect(p.basis).toBe('accrual');
  });

  it('SS-PLAT-231 refusals: BASIS_MISMATCH for the other basis, BASIS_CHANGED_IN_PERIOD across the cash change, NO_TAX_SETTINGS before any setting, INVALID_PERIOD [T-0218]', async () => {
    const mismatch = await refusal(prepare('2027-01-01', '2027-01-31', 'cash'));
    expect(mismatch.code).toBe('BASIS_MISMATCH');
    expect(mismatch.message).toContain('accrual');
    const changed = await refusal(prepare('2027-02-01', '2027-04-30'));
    expect(changed.code).toBe('BASIS_CHANGED_IN_PERIOD');
    expect(changed.message).toContain('2027-03-01');
    expect((await refusal(prepare('2026-06-01', '2026-06-30'))).code).toBe('NO_TAX_SETTINGS');
    expect((await refusal(prepare('2027-01-31', '2027-01-01'))).code).toBe('INVALID_PERIOD');
    expect((await refusal(prepare('2027-1-1', '2027-01-31'))).code).toBe('INVALID_PERIOD');
  });

  // Superseded by T-0499 (DL-1809): the cash row from 2027-03-01 is older data (a change of basis);
  // a BAS for a period that ends on or after the change is refused with the reason, not prepared on
  // the cash basis. A company on the cash basis throughout prepares on it (checked below).
  it('SS-PLAT-231 the older settings change to the cash basis on 2027-03-01: a March period is refused BASIS_CHANGED with the reason [T-0218, T-0499]', async () => {
    const p = await refusal(prepare('2027-03-01', '2027-03-31'));
    expect(p.code).toBe('BASIS_CHANGED');
    expect(p.message).toContain('1 Mar 2027');
    expect(p.message).toContain('registered tax or BAS agent');
    // The assertion this test made, on a company on the cash basis throughout.
    const cashCo = await f.addCompany('Cash Throughout Pty Ltd');
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: cashCo,
        effectiveFrom: '2026-07-01',
        gstBasis: 'cash',
        basFrequency: 'monthly',
      }),
    );
    const cash = await f.inTenant((trx) =>
      prepareBas(trx, { companyId: cashCo, from: '2027-03-01', to: '2027-03-31' }),
    );
    expect(cash.basis).toBe('cash');
    expect(cash.labels).toEqual(full(PRESENTED_BAS_LABELS, {}));
  });

  it('SS-PLAT-231 cross-tenant: another tenant naming this company sees no settings (NO_TAX_SETTINGS) and its own company prepares nothing of ours [T-0218]', async () => {
    const leak = await refusal(
      other.inTenant((trx) =>
        prepareBas(trx, { companyId: f.companyId, from: '2027-01-01', to: '2027-01-31' }),
      ),
    );
    expect(leak.code).toBe('NO_TAX_SETTINGS');
    const own = await other.inTenant((trx) =>
      prepareBas(trx, { companyId: other.companyId, from: '2027-01-01', to: '2027-01-31' }),
    );
    expect(own.labels).toEqual(full(PRESENTED_BAS_LABELS, {}));
  });
});
