/**
 * SS-PLAT-556 (T-0510, RQ-0266, DL-1777): on the cash basis, an allocation of cash that is
 * reversed must take its share back out of the labels: in the same BAS period the document counts
 * nothing; in a later period its labels go down by the share reversed. Real PostgreSQL as lf_app,
 * every journal through the posting engine from the Approved golden tables (GP-001 invoice, GP-002
 * receipt, GP-029 credit note, GP-006 refund, GP-008 bill, GP-009 payment).
 *
 * The allocation reversal is the ledger's own (`reverseAllocation`: a new row with the negated
 * amount and base releases, migration 0028). The only product path that calls it today is the
 * Stripe refund failure (GP-053; its own test is in the Stripe connector). Customer receipts,
 * supplier payments and credit allocations have no unapply path in the product yet, so these
 * cases call the ledger API directly. A credit note allocated to an invoice moves no cash, so
 * reversing it must move nothing.
 *
 * SS-PLAT-557 (sign safety): an original allocation always releases a positive base amount on both
 * sides, in every direction and currency, and a reversal the same amounts negated, so the cash
 * query can use the signed amounts. Guaranteed by migration 0028: CHECK ((reversal_of_id IS NULL)
 * = (amount > 0)) and CHECK (sign(from_base_amount) * sign(amount) >= 0 AND sign(to_base_amount) *
 * sign(amount) >= 0); the BEFORE INSERT trigger computes the releases from abs() of the open
 * amounts. A property test then checks, over random receipts and reversals, that the labels summed
 * over all periods equal the share still settled and that a reversal in the same period leaves
 * nothing.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  allocate,
  entrySeriesFor,
  post,
  reverseAllocation,
  SOURCE_TYPES,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import {
  AU_SERVICES_BINDINGS,
  approvedTables,
  parsePostings,
  toCommand,
  type GoldenJournal,
} from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { Decimal } from 'decimal.js';
import { Money } from '@ledgerforce/shared/money';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { basLabels } from './bas.ts';
import { recordBasLodgement } from './bas-lodgement.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings } from './tax-settings.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));
const table = (id: string): GoldenJournal => {
  const t = tables.find((x) => `${x.entryId}${x.label}` === id);
  if (!t) throw new Error(`golden ${id} not Approved`);
  return t;
};

const NOV: [string, string] = ['2026-11-01', '2026-11-30'];
const DEC: [string, string] = ['2026-12-01', '2026-12-31'];
const JAN: [string, string] = ['2027-01-01', '2027-01-31'];

let f: LedgerFixture;
const parties = new Map<string, string>();
let seq = 0;

async function postGolden(id: string, date: string): Promise<string> {
  const t = table(id);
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

async function allocateBetween(fromEntry: string, toEntry: string, amount: string, date: string) {
  return f.inTenant(async (trx) => {
    const [from] = await subledgerEntriesOf(trx, fromEntry);
    const [to] = await subledgerEntriesOf(trx, toEntry);
    seq += 1;
    return (
      await allocate(trx, {
        companyId: f.companyId,
        idempotencyKey: `rev-alloc-${String(seq)}`,
        fromEntryId: from?.id ?? '',
        toEntryId: to?.id ?? '',
        amount,
        allocationDate: date,
      })
    ).allocationId;
  });
}

const unapply = (allocationId: string, date: string) =>
  f.inTenant(async (trx) => {
    seq += 1;
    await reverseAllocation(trx, {
      companyId: f.companyId,
      idempotencyKey: `rev-alloc-${String(seq)}`,
      allocationId,
      allocationDate: date,
    });
  });

/** A cash movement (GP-002 receipt, GP-006 refund, GP-009 payment) allocated to `doc`. */
async function settle(
  doc: string,
  amount: string,
  date: string,
  kind: 'ar_receipt' | 'ar_refund' | 'ap_payment',
): Promise<string> {
  const bank = f.acct['1010'] ?? '';
  const party = parties.get(kind === 'ap_payment' ? 'Supplier' : 'Acme') ?? '';
  const entryId = await f.inTenant(
    async (trx) =>
      (
        await post(trx, {
          companyId: f.companyId,
          idempotencyKey: randomUUID(),
          entryDate: date,
          sourceType: kind,
          lines:
            kind === 'ar_receipt'
              ? [
                  { account: { id: bank }, debit: amount },
                  { account: { role: 'AR_CONTROL' }, credit: amount, partyId: party },
                ]
              : kind === 'ar_refund'
                ? [
                    { account: { role: 'AR_CONTROL' }, debit: amount, partyId: party },
                    { account: { id: bank }, credit: amount },
                  ]
                : [
                    { account: { role: 'AP_CONTROL' }, debit: amount, partyId: party },
                    { account: { id: bank }, credit: amount },
                  ],
        })
      ).entryId,
  );
  return allocateBetween(entryId, doc, amount, date);
}

const labelsOf = async (entryId: string, [from, to]: [string, string]) => {
  const l = await f.inTenant((trx) =>
    basLabels(trx, { companyId: f.companyId, basis: 'cash', from, to, entryIds: [entryId] }),
  );
  return { G1: l.G1, '1A': l['1A'], G10: l.G10, G11: l.G11, '1B': l['1B'] };
};
const z = '0.0000';
/** Sales (G1, 1A); purchases (GP-008: G10 capital 2,200, G11 550, 1B 250). */
const want = (G1: string, A: string, G11: string, B: string, G10 = z) => ({
  G1,
  '1A': A,
  G10,
  G11,
  '1B': B,
});

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000051001');
  await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `R${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    for (const name of ['Acme', 'Supplier']) {
      const p = await trx
        .insertInto('app.party')
        .values({ company_id: f.companyId, legal_name: `${name} Pty Ltd`, status: 'active' })
        .returning('id')
        .executeTakeFirstOrThrow();
      parties.set(name, p.id);
    }
    await seedTaxCodes(trx, f.companyId);
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'cash',
      basFrequency: 'monthly',
    });
  });
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-556 cash basis: a reversed allocation of cash takes its share back out [T-0510]', () => {
  it('customer receipt allocated and reversed in the same period: the invoice counts nothing', async () => {
    const inv = await postGolden('GP-001', '2026-11-05');
    const a = await settle(inv, '1375.00', '2026-11-10', 'ar_receipt');
    await unapply(a, '2026-11-20');
    expect(await labelsOf(inv, NOV)).toEqual(want(z, z, z, z));
  });

  it('customer receipt reversed in a later period: that period goes down by the share reversed', async () => {
    const inv = await postGolden('GP-001', '2026-11-05');
    await settle(inv, '550.00', '2026-11-08', 'ar_receipt');
    const a = await settle(inv, '825.00', '2026-11-12', 'ar_receipt');
    await unapply(a, '2026-12-03');
    expect(await labelsOf(inv, NOV)).toEqual(want('1375.0000', '125.0000', z, z));
    expect(await labelsOf(inv, DEC)).toEqual(want('-825.0000', '-75.0000', z, z));
  });

  it('supplier payment reversed in the same period and in a later one', async () => {
    const same = await postGolden('GP-008', '2026-11-03');
    const a = await settle(same, '2750.00', '2026-11-15', 'ap_payment');
    await unapply(a, '2026-11-25');
    expect(await labelsOf(same, NOV)).toEqual(want(z, z, z, z));
    const later = await postGolden('GP-008', '2026-11-04');
    const b = await settle(later, '2750.00', '2026-11-16', 'ap_payment');
    await unapply(b, '2026-12-05');
    expect(await labelsOf(later, NOV)).toEqual(want(z, z, '550.0000', '250.0000', '2200.0000'));
    expect(await labelsOf(later, DEC)).toEqual(want(z, z, '-550.0000', '-250.0000', '-2200.0000'));
  });

  it('refund of a credit note reversed in the same period and in a later one', async () => {
    const same = await postGolden('GP-029', '2026-11-06');
    const a = await settle(same, '220.00', '2026-11-18', 'ar_refund');
    await unapply(a, '2026-11-27');
    expect(await labelsOf(same, NOV)).toEqual(want(z, z, z, z));
    const later = await postGolden('GP-029', '2026-11-07');
    const b = await settle(later, '220.00', '2026-11-19', 'ar_refund');
    await unapply(b, '2026-12-02');
    expect(await labelsOf(later, NOV)).toEqual(want('-220.0000', '-20.0000', z, z));
    expect(await labelsOf(later, DEC)).toEqual(want('220.0000', '20.0000', z, z));
  });

  it('a credit note allocated to an invoice (no cash) and reversed moves nothing', async () => {
    const inv = await postGolden('GP-001', '2026-11-09');
    const cn = await postGolden('GP-029', '2026-11-10');
    const a = await allocateBetween(cn, inv, '220.00', '2026-11-11');
    await unapply(a, '2026-12-04');
    for (const p of [NOV, DEC]) {
      expect(await labelsOf(inv, p)).toEqual(want(z, z, z, z));
      expect(await labelsOf(cn, p)).toEqual(want(z, z, z, z));
    }
  });
});

describe('SS-PLAT-557 sign safety: original allocations release positive base amounts, reversals the same negated [T-0510]', () => {
  it('the schema guarantees it (migration 0028 CHECK constraints)', async () => {
    const defs = (
      await f.admin.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'app.allocation'::regclass AND contype = 'c'`,
      )
    ).rows.map((r) => r.def.replace(/\s+/g, ' '));
    expect(defs).toContain('CHECK (((reversal_of_id IS NULL) = (amount > (0)::numeric)))');
    expect(
      defs.some(
        (d) =>
          d.includes('(sign(from_base_amount) * sign(amount)) >= (0)::numeric') &&
          d.includes('(sign(to_base_amount) * sign(amount)) >= (0)::numeric'),
      ),
    ).toBe(true);
  });

  it('a foreign-currency receipt at another rate releases positive amounts on both sides', async () => {
    const usd = { txnCurrency: 'USD', txnAmount: '1000.0000' };
    const party = parties.get('Acme') ?? '';
    const [inv, rcp] = await f.inTenant(async (trx) => {
      const i = await post(trx, {
        companyId: f.companyId,
        idempotencyKey: randomUUID(),
        entryDate: '2026-11-02',
        sourceType: 'ar_invoice',
        lines: [
          {
            account: { role: 'AR_CONTROL' },
            debit: '1500.0000',
            partyId: party,
            ...usd,
            fxRate: '1.5',
          },
          { account: { id: f.acct['4110'] ?? '' }, credit: '1500.0000' },
        ],
      });
      const r = await post(trx, {
        companyId: f.companyId,
        idempotencyKey: randomUUID(),
        entryDate: '2026-11-20',
        sourceType: 'ar_receipt',
        lines: [
          { account: { id: f.acct['1010'] ?? '' }, debit: '1600.0000' },
          {
            account: { role: 'AR_CONTROL' },
            credit: '1600.0000',
            partyId: party,
            ...usd,
            fxRate: '1.6',
          },
        ],
      });
      return [i.entryId, r.entryId];
    });
    const a = await allocateBetween(rcp, inv, '400.0000', '2026-11-21');
    await allocateBetween(rcp, inv, '600.0000', '2026-11-22');
    await unapply(a, '2026-11-23');
    const rows = (
      await f.admin.query<{ amount: string; f: string; t: string; rev: boolean }>(
        `SELECT amount::text, from_base_amount::text AS f, to_base_amount::text AS t,
                reversal_of_id IS NOT NULL AS rev
           FROM app.allocation a JOIN app.subledger_entry s ON s.id = a.to_entry_id
          WHERE s.entry_id = $1 ORDER BY a.created_at, a.id`,
        [inv],
      )
    ).rows;
    expect(rows).toEqual([
      { amount: '400.0000', f: '640.0000', t: '600.0000', rev: false },
      { amount: '600.0000', f: '960.0000', t: '900.0000', rev: false },
      { amount: '-400.0000', f: '-640.0000', t: '-600.0000', rev: true },
    ]);
  });

  it('every allocation written by these tests: originals positive on both sides, reversals negative', async () => {
    const bad = await f.admin.query(
      `SELECT id FROM app.allocation WHERE company_id = $1
          AND ((reversal_of_id IS NULL AND (amount <= 0 OR from_base_amount < 0 OR to_base_amount < 0))
            OR (reversal_of_id IS NOT NULL AND (amount >= 0 OR from_base_amount > 0 OR to_base_amount > 0)))`,
      [f.companyId],
    );
    expect(bad.rows).toEqual([]);
    const kinds = await f.admin.query<{ rev: boolean }>(
      'SELECT DISTINCT reversal_of_id IS NOT NULL AS rev FROM app.allocation WHERE company_id = $1 ORDER BY 1',
      [f.companyId],
    );
    expect(kinds.rows).toEqual([{ rev: false }, { rev: true }]);
  });

  it('property: labels over all periods equal the share still settled; a same-period reversal leaves nothing', async () => {
    // Receipts in tenths of GP-001's 1,375.00 (137.50, GST 12.50), so each share is exact.
    const months = ['2026-11', '2026-12', '2027-01'] as const;
    const receipt = fc.record({
      tenths: fc.integer({ min: 1, max: 4 }),
      month: fc.integer({ min: 0, max: 2 }),
      // null: kept; 0: reversed in the same month; 1, 2: that many months later (capped).
      reversedAfter: fc.option(fc.integer({ min: 0, max: 2 }), { nil: null }),
    });
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(receipt, { minLength: 1, maxLength: 3 })
          .filter((rs) => rs.reduce((t, r) => t + r.tenths, 0) <= 10),
        async (rs) => {
          const inv = await postGolden('GP-001', '2026-11-01');
          let keptTenths = 0;
          const perMonth = [0, 0, 0];
          for (const [k, r] of rs.entries()) {
            const day = String(10 + k).padStart(2, '0');
            const a = await settle(
              inv,
              Money.of(new Decimal('137.50').times(r.tenths), 'AUD').toNumericString(),
              `${months[r.month]}-${day}`,
              'ar_receipt',
            );
            perMonth[r.month] = (perMonth[r.month] ?? 0) + r.tenths;
            if (r.reversedAfter === null) {
              keptTenths += r.tenths;
              continue;
            }
            const m = Math.min(2, r.month + r.reversedAfter);
            await unapply(a, `${months[m]}-${String(20 + k)}`);
            perMonth[m] = (perMonth[m] ?? 0) - r.tenths;
          }
          const gstTenth = new Decimal('12.50');
          let summed = new Decimal(0);
          for (const [i, p] of [NOV, DEC, JAN].entries()) {
            const got = new Decimal((await labelsOf(inv, p))['1A']);
            expect(got.equals(gstTenth.times(perMonth[i] ?? 0))).toBe(true);
            summed = summed.plus(got);
          }
          expect(summed.equals(gstTenth.times(keptTenths))).toBe(true);
        },
      ),
    );
  }, 600_000);
});

describe('SS-PLAT-556 release query: periods prepared with the error before the fix [T-0510]', () => {
  const QUERY = readFileSync(
    resolve(
      import.meta.dirname,
      '../../../../Docs/process/release-queries/T-0510-reversed-cash-allocations.sql',
    ),
    'utf8',
  );

  it('lists every reversed cash allocation of a cash-basis company with the lodgement of its period, and no credit allocation', async () => {
    await f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: f.companyId,
        from: '2026-11-01',
        to: '2026-11-30',
        lodgedOn: '2026-12-21',
      }),
    );
    const found = await f.inTenant(
      async (trx) =>
        (
          await sql<{
            reversal_allocation_id: string;
            reversed_on: string;
            lodgement_id: string | null;
          }>`${sql.raw(QUERY.replace(/;\s*$/, ''))}`.execute(trx)
        ).rows,
    );
    const cashSources = ['ar_receipt', 'ar_refund', 'payments_stripe_charge', 'ap_payment'];
    const all = (
      await f.admin.query<{ id: string; cash: boolean; nov: boolean }>(
        `SELECT a.id::text,
                (ef.source_type = ANY($2) OR et.source_type = ANY($2)) AS cash,
                a.allocation_date BETWEEN '2026-11-01' AND '2026-11-30' AS nov
           FROM app.allocation a
           JOIN app.subledger_entry sf ON sf.id = a.from_entry_id
           JOIN app.journal_entry ef ON ef.id = sf.entry_id
           JOIN app.subledger_entry st ON st.id = a.to_entry_id
           JOIN app.journal_entry et ON et.id = st.entry_id
          WHERE a.company_id = $1 AND a.reversal_of_id IS NOT NULL`,
        [f.companyId, cashSources],
      )
    ).rows;
    expect(all.some((r) => !r.cash)).toBe(true); // the credit note allocation reversed
    expect(found.map((r) => r.reversal_allocation_id).sort()).toEqual(
      all
        .filter((r) => r.cash)
        .map((r) => r.id)
        .sort(),
    );
    const lodged = new Set(all.filter((r) => r.cash && r.nov).map((r) => r.id));
    expect(lodged.size).toBeGreaterThan(0);
    for (const r of found)
      expect(r.lodgement_id !== null).toBe(lodged.has(r.reversal_allocation_id));
  });
});
