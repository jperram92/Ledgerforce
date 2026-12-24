/**
 * SS-PLAT-546..549: documents that cross a change of GST basis (T-0499, RQ-0264, ADR-0146,
 * DL-1762..DL-1764), against a real PostgreSQL as lf_app, every journal through the posting engine
 * from the Approved golden tables (GP-001 invoice, GP-029 credit note, GP-006 refund, GP-008 bill,
 * GP-009 payment, GP-024 write-off, GP-026 recovery).
 *
 * Two companies, monthly, the basis changing on 2026-10-01; every document is dated in September
 * and settled in cash (or allocated) in October or November:
 * - accruals → cash: the cash query counts again, in the settlement period, the share of a
 *   document already reported on the accruals basis (invoice part paid, credit note refunded,
 *   invoice net of a credit allocated after the change, supplier bill).
 * - cash → accruals: the share settled after the change is never reported.
 * - A debt written off before the change and recovered after it is reported once on both paths;
 *   a credit note allocated to an invoice (no cash) moves nothing by itself.
 * BAS preparation lists each document open at the change (`basisChangeItems`, with the GST open at
 * the change and the share settled in the period) for every period on the new basis while it is
 * open or moves; recording the lodgement is refused unless the preparer states that the figures
 * were adjusted (SS-PLAT-548). The treatment itself is ADR-0146 (Proposed).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  allocate,
  entrySeriesFor,
  post,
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BAS_LABELS, type GstBasis } from './bas.ts';
import { basisChangePreview } from './bas-basis-change.ts';
import { recordBasLodgement } from './bas-lodgement.ts';
import { prepareBas } from './bas-preparation.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings } from './tax-settings.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));
const table = (id: string): GoldenJournal => {
  const t = tables.find((x) => `${x.entryId}${x.label}` === id);
  if (!t) throw new Error(`golden ${id} not Approved`);
  return t;
};

const SEP: [string, string] = ['2026-09-01', '2026-09-30'];
const OCT: [string, string] = ['2026-10-01', '2026-10-31'];
const NOV: [string, string] = ['2026-11-01', '2026-11-30'];

interface World {
  f: LedgerFixture;
  parties: Map<string, string>;
  seq: number;
  inv1: string;
  cn: string;
  inv2: string;
  cn2: string;
  bill: string;
  inv3: string;
  wo: string;
}

async function postGolden(w: World, id: string, date: string): Promise<string> {
  const t = table(id);
  return w.f.inTenant(async (trx) => {
    const command = toCommand(t, {
      companyId: w.f.companyId,
      entryDate: date,
      idempotencyKey: randomUUID(),
      account: (binding) => {
        const b = AU_SERVICES_BINDINGS[binding];
        if (!b) throw new Error(`${id}: unresolved ${binding}`);
        return 'role' in b ? { role: b.role } : { id: w.f.acct[b.code] ?? `missing ${b.code}` };
      },
      party: (name) => w.parties.get(name) ?? `missing party ${name}`,
    });
    const lines = [];
    for (const [i, l] of command.lines.entries()) {
      const g = t.lines[i];
      const taxCodeId = g?.taxCode
        ? await taxCodeIdOn(trx, w.f.companyId, g.taxCode, date)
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

async function allocateBetween(
  w: World,
  fromEntry: string,
  toEntry: string,
  amount: string,
  date: string,
) {
  await w.f.inTenant(async (trx) => {
    const [from] = await subledgerEntriesOf(trx, fromEntry);
    const [to] = await subledgerEntriesOf(trx, toEntry);
    w.seq += 1;
    await allocate(trx, {
      companyId: w.f.companyId,
      idempotencyKey: `basis-alloc-${String(w.seq)}`,
      fromEntryId: from?.id ?? '',
      toEntryId: to?.id ?? '',
      amount,
      allocationDate: date,
    });
  });
}

/** A cash movement (GP-002 receipt, GP-006 refund, GP-009 payment) allocated to `doc`. */
async function settle(
  w: World,
  doc: string,
  amount: string,
  date: string,
  kind: 'ar_receipt' | 'ar_refund' | 'ap_payment',
) {
  const bank = w.f.acct['1010'] ?? '';
  const party = w.parties.get(kind === 'ap_payment' ? 'Supplier' : 'Acme') ?? '';
  const entryId = await w.f.inTenant(
    async (trx) =>
      (
        await post(trx, {
          companyId: w.f.companyId,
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
  await allocateBetween(w, entryId, doc, amount, date);
}

async function world(tenant: string, before: GstBasis, after: GstBasis): Promise<World> {
  const f = await createLedgerFixture(tenant);
  const parties = new Map<string, string>();
  await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: f.companyId, code, prefix: `X${String(i)}-` })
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
      gstBasis: before,
      basFrequency: 'monthly',
    });
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-10-01',
      gstBasis: after,
      basFrequency: 'monthly',
    });
  });
  const w: World = {
    f,
    parties,
    seq: 0,
    inv1: '',
    cn: '',
    inv2: '',
    cn2: '',
    bill: '',
    inv3: '',
    wo: '',
  };
  // Invoice part paid before the change and the rest after it.
  w.inv1 = await postGolden(w, 'GP-001', '2026-09-05');
  await settle(w, w.inv1, '550.00', '2026-09-20', 'ar_receipt');
  await settle(w, w.inv1, '825.00', '2026-11-10', 'ar_receipt');
  // Credit note held as customer credit, refunded after the change (GP-029, GP-006).
  w.cn = await postGolden(w, 'GP-029', '2026-09-12');
  await settle(w, w.cn, '220.00', '2026-11-15', 'ar_refund');
  // Invoice and credit note before the change, the credit allocated (no cash) and the rest paid
  // after it.
  w.inv2 = await postGolden(w, 'GP-001', '2026-09-08');
  w.cn2 = await postGolden(w, 'GP-029', '2026-09-25');
  await allocateBetween(w, w.cn2, w.inv2, '220.00', '2026-10-20');
  await settle(w, w.inv2, '1155.00', '2026-11-20', 'ar_receipt');
  // Supplier bill before the change, paid after it (GP-008, GP-009).
  w.bill = await postGolden(w, 'GP-008', '2026-09-03');
  await settle(w, w.bill, '2750.00', '2026-11-28', 'ap_payment');
  // Debt written off before the change (GP-024), recovered after it (GP-026).
  w.inv3 = await postGolden(w, 'GP-001', '2026-07-05');
  w.wo = await postGolden(w, 'GP-024', '2026-09-30');
  await allocateBetween(w, w.wo, w.inv3, '1375.00', '2026-09-30');
  await postGolden(w, 'GP-026', '2026-11-25');
  return w;
}

const prepare = (w: World, [from, to]: [string, string]) =>
  w.f.inTenant((trx) => prepareBas(trx, { companyId: w.f.companyId, from, to }));
const full = (want: Record<string, string>) =>
  Object.fromEntries(BAS_LABELS.map((l) => [l, want[l] ?? '0.0000']));
const items = async (w: World, p: [string, string]) =>
  (await prepare(w, p)).basisChangeItems.map((i) => [
    i.entryId,
    i.entryBasis,
    i.effect,
    i.openAtChange,
    i.gstOpenAtChange['1A'],
    i.gstOpenAtChange['1B'],
    i.settledInPeriod.G1,
    i.settledInPeriod['1A'],
    i.settledInPeriod['1B'],
  ]);

let toCash: World;
let toAccrual: World;

beforeAll(async () => {
  toCash = await world('01900000-0000-7000-8000-000000049901', 'accrual', 'cash');
  toAccrual = await world('01900000-0000-7000-8000-000000049902', 'cash', 'accrual');
}, 600_000);

afterAll(async () => {
  await (toCash as World | undefined)?.f.close();
  await (toAccrual as World | undefined)?.f.close();
});

describe('SS-PLAT-546 accruals → cash: a document reported on accruals is counted again when settled in cash after the change [T-0499]', () => {
  it('September (accruals) reports every document in full on its date', async () => {
    expect((await prepare(toCash, SEP)).raw).toEqual(
      full({
        G1: '2310.0000', // 1,375 × 2 − 220 × 2
        '1A': '210.0000', // 125 × 2 − 20 × 2
        G10: '2200.0000',
        G11: '550.0000',
        '1B': '375.0000', // 250 bill + 125 write-off (GP-024)
      }),
    );
  });

  it('October (cash): the credit allocated to an invoice moves no cash and nothing is reported; every document open at the change is listed', async () => {
    const oct = await prepare(toCash, OCT);
    expect(oct.raw).toEqual(full({}));
    expect(oct.basisChange).toEqual({
      effectiveFrom: '2026-10-01',
      fromBasis: 'accrual',
      toBasis: 'cash',
    });
    // Listed while open: their GST will be counted again when paid (SS-PLAT-548).
    expect(await items(toCash, OCT)).toEqual([
      [
        toCash.bill,
        'accrual',
        'reported_again',
        '-2750.0000',
        '0.0000',
        '250.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toCash.inv1,
        'accrual',
        'reported_again',
        '825.0000',
        '75.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toCash.inv2,
        'accrual',
        'reported_again',
        '1375.0000',
        '125.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toCash.cn,
        'accrual',
        'reported_again',
        '-220.0000',
        '-20.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toCash.cn2,
        'accrual',
        'reported_again',
        '-220.0000',
        '-20.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
    ]);
  });

  it('November (cash): the cash query counts again 825 + 1,155 − 220 of sales and the 2,750 bill; the recovery is counted once', async () => {
    expect((await prepare(toCash, NOV)).raw).toEqual(
      full({
        G1: '3135.0000', // 825 + 1,155 − 220 again, + 1,375 recovery
        '1A': '285.0000', // 75 + 105 − 20 again, + 125 recovery
        G10: '2200.0000',
        G11: '550.0000',
        '1B': '250.0000', // again
      }),
    );
  });

  it('November lists each document open at the change with the share settled in it, counted again (SS-PLAT-548)', async () => {
    expect(await items(toCash, NOV)).toEqual([
      [
        toCash.bill,
        'accrual',
        'reported_again',
        '-2750.0000',
        '0.0000',
        '250.0000',
        '0.0000',
        '0.0000',
        '250.0000',
      ],
      [
        toCash.inv1,
        'accrual',
        'reported_again',
        '825.0000',
        '75.0000',
        '0.0000',
        '825.0000',
        '75.0000',
        '0.0000',
      ],
      [
        toCash.inv2,
        'accrual',
        'reported_again',
        '1375.0000',
        '125.0000',
        '0.0000',
        '1155.0000',
        '105.0000',
        '0.0000',
      ],
      [
        toCash.cn,
        'accrual',
        'reported_again',
        '-220.0000',
        '-20.0000',
        '0.0000',
        '-220.0000',
        '-20.0000',
        '0.0000',
      ],
    ]);
  });
});

describe('SS-PLAT-547 cash → accruals: the share of a cash-basis document settled after the change is never reported [T-0499]', () => {
  it('September (cash) reports only the 550 received', async () => {
    expect((await prepare(toAccrual, SEP)).raw).toEqual(full({ G1: '550.0000', '1A': '50.0000' }));
  });

  it('November (accruals) reports only the recovery (GP-026 increasing adjustment)', async () => {
    expect((await prepare(toAccrual, NOV)).raw).toEqual(full({ '1A': '125.0000' }));
  });

  it('October and November list each document open at the change; its GST is reported by no BAS (SS-PLAT-548)', async () => {
    expect(await items(toAccrual, OCT)).toEqual([
      [
        toAccrual.bill,
        'cash',
        'not_reported',
        '-2750.0000',
        '0.0000',
        '250.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toAccrual.inv1,
        'cash',
        'not_reported',
        '825.0000',
        '75.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toAccrual.inv2,
        'cash',
        'not_reported',
        '1375.0000',
        '125.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toAccrual.cn,
        'cash',
        'not_reported',
        '-220.0000',
        '-20.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
      [
        toAccrual.cn2,
        'cash',
        'not_reported',
        '-220.0000',
        '-20.0000',
        '0.0000',
        '0.0000',
        '0.0000',
        '0.0000',
      ],
    ]);
    expect(await items(toAccrual, NOV)).toEqual([
      [
        toAccrual.bill,
        'cash',
        'not_reported',
        '-2750.0000',
        '0.0000',
        '250.0000',
        '0.0000',
        '0.0000',
        '250.0000',
      ],
      [
        toAccrual.inv1,
        'cash',
        'not_reported',
        '825.0000',
        '75.0000',
        '0.0000',
        '825.0000',
        '75.0000',
        '0.0000',
      ],
      [
        toAccrual.inv2,
        'cash',
        'not_reported',
        '1375.0000',
        '125.0000',
        '0.0000',
        '1155.0000',
        '105.0000',
        '0.0000',
      ],
      [
        toAccrual.cn,
        'cash',
        'not_reported',
        '-220.0000',
        '-20.0000',
        '0.0000',
        '-220.0000',
        '-20.0000',
        '0.0000',
      ],
    ]);
  });
});

describe('SS-PLAT-549 flows reported once across the change [T-0499]', () => {
  it('a debt written off before the change and recovered after it: GST once on both paths, and never listed', async () => {
    // accruals → cash: invoice 1A +125 (July), write-off 1B +125 (September), recovery 1A +125
    // (November, cash receipt): net 125 once. cash → accruals: nothing until the recovery, 1A +125.
    const jul: [string, string] = ['2026-07-01', '2026-07-31'];
    expect((await prepare(toCash, jul)).raw['1A']).toBe('125.0000');
    expect((await prepare(toAccrual, jul)).raw['1A']).toBe('0.0000');
    for (const w of [toCash, toAccrual])
      expect((await prepare(w, NOV)).basisChangeItems.map((i) => i.entryId)).not.toContain(w.inv3);
  });

  it('a period with no change behind it lists nothing', async () => {
    expect((await prepare(toCash, SEP)).basisChangeItems).toEqual([]);
    expect((await prepare(toAccrual, SEP)).basisChangeItems).toEqual([]);
  });
});

describe('SS-PLAT-548 recording a lodgement after a change of basis needs the preparer to state the figures were adjusted [T-0499]', () => {
  const lodge = (w: World, p: [string, string], adjusted?: boolean) =>
    w.f.inTenant((trx) =>
      recordBasLodgement(trx, {
        companyId: w.f.companyId,
        from: p[0],
        to: p[1],
        lodgedOn: '2026-12-10',
        ...(adjusted === undefined ? {} : { basisChangeAdjusted: adjusted }),
      }),
    );

  it('September (before the change) records as before', async () => {
    expect((await lodge(toCash, SEP)).replayed).toBe(false);
  });

  it('October and November are refused BASIS_CHANGE_NOT_ADJUSTED without the statement, on both paths', async () => {
    for (const w of [toCash, toAccrual])
      for (const p of [OCT, NOV])
        await expect(lodge(w, p)).rejects.toMatchObject({ code: 'BASIS_CHANGE_NOT_ADJUSTED' });
    await expect(lodge(toCash, OCT, false)).rejects.toThrow(/open at it/);
  });

  it('with the statement October records, and a replay without it returns the record', async () => {
    expect((await lodge(toAccrual, OCT, true)).replayed).toBe(false);
    expect((await lodge(toAccrual, OCT)).replayed).toBe(true);
  });
});

describe('SS-PLAT-548 before the change is saved, the settings screen can list what it will affect [T-0499]', () => {
  const preview = (w: World, gstBasis: GstBasis) =>
    w.f.inTenant((trx) =>
      basisChangePreview(trx, { companyId: w.f.companyId, effectiveFrom: '2026-10-01', gstBasis }),
    );

  it('a change to the other basis lists every document open at that day with the GST at risk', async () => {
    const p = await preview(toCash, 'cash');
    expect(p.change).toEqual({
      effectiveFrom: '2026-10-01',
      fromBasis: 'accrual',
      toBasis: 'cash',
    });
    expect(
      p.items.map((i) => [
        i.entryId,
        i.openAtChange,
        i.gstOpenAtChange['1A'],
        i.gstOpenAtChange['1B'],
      ]),
    ).toEqual([
      [toCash.bill, '-2750.0000', '0.0000', '250.0000'],
      [toCash.inv1, '825.0000', '75.0000', '0.0000'],
      [toCash.inv2, '1375.0000', '125.0000', '0.0000'],
      [toCash.cn, '-220.0000', '-20.0000', '0.0000'],
      [toCash.cn2, '-220.0000', '-20.0000', '0.0000'],
    ]);
    expect(p.items.map((i) => i.effect)).toEqual(Array(5).fill('reported_again'));
    expect((await preview(toAccrual, 'accrual')).items.map((i) => i.effect)).toEqual(
      Array(5).fill('not_reported'),
    );
  });

  it('the same basis again lists nothing', async () => {
    expect(await preview(toCash, 'accrual')).toEqual({ change: null, items: [] });
  });
});
