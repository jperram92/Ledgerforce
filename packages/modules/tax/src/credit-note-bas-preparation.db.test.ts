/**
 * SS-PLAT-252 (BAS half): BAS preparation of the periods of the GP-058 journals (T-0283,
 * ADR-0124 R3/R6, RQ-0212 Q5), against a real PostgreSQL as lf_app. Each GP-058 table is posted
 * with its golden tax codes alone in its month; the raw labels and the presented labels are the
 * golden's Tax/BAS line: 1B (decreases) or 1A (increases), G1 unchanged, no presentation move.
 *
 * Tax settings: accruals monthly, `credit_note_bas = ato_adjustment` from 2026-07-01. Ledger:
 * GP-001 invoice 2026-11-05 and GP-040a 2026-11-10 (November), GP-058b 2026-12-05, GP-058a
 * 2027-01-20, GP-058c 2027-02-15, GP-058d 2027-03-03.
 *
 * SS-PLAT-260 (T-0301, RQ-0213 Q6, review finding 5): April 2027 holds a same-month netted credit
 * note (GP-005 coding, 2027-04-08) and a GP-058a credit (2027-04-20) together.
 */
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
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BAS_LABELS } from './bas.ts';
import { PRESENTED_BAS_LABELS } from './bas-presentation.ts';
import { prepareBas } from './bas-preparation.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings } from './tax-settings.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));

let f: LedgerFixture;
const parties = new Map<string, string>();

/** Post a golden table on `date` with each line's golden tax code (GST-ADJ included) and tax. */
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
        ...(g?.taxAmount ? { taxAmount: g.taxAmount.replace(/^[-−]/, '') } : {}),
      });
    }
    return (await post(trx, { ...command, lines })).entryId;
  });
}

const prepare = (from: string, to: string) =>
  f.inTenant((trx) => prepareBas(trx, { companyId: f.companyId, from, to }));
const full = <L extends string>(labels: readonly L[], want: Partial<Record<L, string>>) =>
  Object.fromEntries(labels.map((l) => [l, want[l] ?? '0.0000']));

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000028304');
  await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `C${String(i)}-` })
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
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
      creditNoteBas: 'ato_adjustment',
    });
  });
  await postGolden('GP-001', '2026-11-05');
  await postGolden('GP-040a', '2026-11-10');
  await postGolden('GP-058b', '2026-12-05');
  await postGolden('GP-058a', '2027-01-20');
  await postGolden('GP-058c', '2027-02-15');
  await postGolden('GP-058d', '2027-03-03');
  await postGolden('GP-005', '2027-04-08');
  await postGolden('GP-058a', '2027-04-20');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-252: BAS preparation reports GP-058 adjustments at 1B/1A with G1 unchanged', () => {
  const cases = [
    ['GP-058b', '2026-12-01', '2026-12-31', { '1B': '1000.0000' }],
    ['GP-058a', '2027-01-01', '2027-01-31', { '1B': '20.0000' }],
    ['GP-058c', '2027-02-01', '2027-02-28', { '1B': '50.0000' }],
    ['GP-058d', '2027-03-01', '2027-03-31', { '1A': '50.0000' }],
  ] as const;
  for (const [id, from, to, want] of cases) {
    it(`SS-PLAT-252 ${id} alone in ${from.slice(0, 7)}: raw and presented ${JSON.stringify(want)}, G1 0.00, no move [T-0283]`, async () => {
      const p = await prepare(from, to);
      expect(p).toMatchObject({ basis: 'accrual', basFrequency: 'monthly' });
      expect(p.raw).toEqual(full(BAS_LABELS, want));
      expect(p.labels).toEqual(full(PRESENTED_BAS_LABELS, want));
      expect(p.moves).toEqual([]);
    });
  }

  it('SS-PLAT-252 the attribution month is unaffected: GP-001 and GP-040a report G1 12,375.00 / 1A 1,125.00 [T-0283]', async () => {
    const p = await prepare('2026-11-01', '2026-11-30');
    expect(p.raw).toEqual(full(BAS_LABELS, { G1: '12375.0000', '1A': '1125.0000' }));
  });
});

describe('SS-PLAT-260: one month with a netted credit note and a GP-058a credit', () => {
  it('SS-PLAT-260 raw G1 −220.00 / 1A −20.00 / 1B 20.00 present as G1 0.00, G18 220.00, 1B 40.00; 1A − 1B is −40.00 raw and presented [T-0301]', async () => {
    const p = await prepare('2027-04-01', '2027-04-30');
    expect(p.raw).toEqual(full(BAS_LABELS, { G1: '-220.0000', '1A': '-20.0000', '1B': '20.0000' }));
    expect(p.labels).toEqual(full(PRESENTED_BAS_LABELS, { G18: '220.0000', '1B': '40.0000' }));
    expect(p.moves).toEqual([
      { from: 'G1', to: 'G18', amount: '220.0000' },
      { from: '1A', to: '1B', amount: '20.0000' },
    ]);
    // Net GST payable (1A − 1B) is the same before and after presentation.
    const payable = (l: Record<string, string>) =>
      Money.of(new Decimal(l['1A'] ?? '0').minus(l['1B'] ?? '0'), 'AUD').toNumericString();
    expect(payable(p.raw)).toBe('-40.0000');
    expect(payable(p.labels)).toBe('-40.0000');
  });
});
