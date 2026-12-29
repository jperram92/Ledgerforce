/**
 * T-0124 AC-1 (SS-PLAT-592, DL-1860): a customer payment settles an invoice brought over from the
 * old system (an opening AR item, GP-037) as it settles a LedgerForce invoice. The receipt's
 * journal is GP-002's (bank debit, AR control credit with the customer), unchanged; the allocation
 * closes the opening item's open amount. The customer's open items list both kinds.
 *
 * In packages/modules/setup, not ar: postOpeningBalance lives here and setup depends on ar, so ar
 * cannot import it without a cycle.
 */
import {
  allocateReceipt,
  openItemsOf,
  recordReceipt,
  ReceiptError,
  type ReceiptInput,
} from '@ledgerforce/ar';
import { entrySeriesFor, reverse, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseOpenItemsCsv, parseTrialBalanceCsv } from './opening-csv.ts';
import { postOpeningBalance } from './opening-balances.ts';

const TB_CSV = [
  'account_code,account_name,debit,credit',
  '1010,Operating account,12400.00,',
  '1200,Trade debtors,1925.00,',
  '1500,Office equipment,3000.00,',
  '1820,GST paid,120.00,',
  '6230,Office expenses,2515.00,',
  '2000,Trade creditors,,660.00',
  '2310,GST collected,,300.00',
  '3200,Retained earnings,,10000.00',
  '4110,Professional services,,9000.00',
].join('\n');
const AR_CSV = [
  'party,document_no,document_date,due_date,amount,gst_amount',
  'Acme Pty Ltd,INV-0991,2026-09-15,2026-10-15,1375.00,125.00',
  'Acme Pty Ltd,INV-1004,2026-10-15,2026-11-14,550.00,50.00',
].join('\n');
const AP_CSV = [
  'party,document_no,document_date,due_date,amount,gst_amount',
  'Supplier Pty Ltd,B-77,2026-10-08,2026-11-07,-660.00,-60.00',
].join('\n');

let f: LedgerFixture;
const party = new Map<string, string>();
const item = new Map<string, string>(); // document_no → opening item id

const acct = (code: string) => {
  const id = f.acct[code];
  if (!id) throw new Error(`no account ${code}`);
  return id;
};
const receipt = (over: Partial<ReceiptInput>) =>
  f.inTenant((trx) =>
    recordReceipt(trx, {
      companyId: f.companyId,
      partyId: party.get('Acme') ?? '',
      receiptDate: '2026-11-20',
      amount: '1375.00',
      method: 'eft',
      depositTo: { accountId: acct('1010') },
      idempotencyKey: `r-${Math.random().toString(36).slice(2)}`,
      allocations: [],
      ...over,
    }),
  );
const openOf = async (documentNo: string) =>
  (
    await f.inTenant((trx) =>
      openItemsOf(trx, { companyId: f.companyId, partyId: party.get('Acme') ?? '' }),
    )
  ).find((i) => i.documentNo === documentNo)?.open;
const refusal = async (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e: unknown) => (e instanceof ReceiptError ? `${e.code}: ${e.message}` : Promise.reject(e)),
  );

/** Number series, three parties and the GP-037 opening balance with its open items. */
async function seed(fx: LedgerFixture, key: string) {
  const parties = new Map<string, string>();
  await fx.inTenant(async (trx) => {
    const series = [
      ...new Set([
        ...Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)),
        'ar_receipt_document',
      ]),
    ];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: fx.companyId, code, prefix: `O${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    for (const [name, role] of [
      ['Acme', 'customer'],
      ['Beta', 'customer'],
      ['Supplier', 'supplier'],
    ] as const) {
      const p = await trx
        .insertInto('app.party')
        .values({ company_id: fx.companyId, legal_name: `${name} Pty Ltd`, status: 'active' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.party_role')
        .values({ company_id: fx.companyId, party_id: p.id, role })
        .execute();
      parties.set(name, p.id);
    }
  });
  const ob = await fx.inTenant((trx) =>
    postOpeningBalance(trx, {
      companyId: fx.companyId,
      conversionDate: '2026-11-01',
      trialBalance: parseTrialBalanceCsv(TB_CSV),
      items: [...parseOpenItemsCsv(AR_CSV, 'ar'), ...parseOpenItemsCsv(AP_CSV, 'ap')],
      idempotencyKey: key,
    }),
  );
  return {
    parties,
    items: new Map(ob.items.map((i) => [i.documentNo, i.id])),
    entryId: ob.entryId,
  };
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012401');
  const s = await seed(f, 'opening-t0124');
  for (const [k, v] of s.parties) party.set(k, v);
  for (const [k, v] of s.items) item.set(k, v);
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-592 a customer payment settles an invoice from the old system [T-0124 AC-1]', () => {
  it("the customer's open items list the opening invoices with their open amounts", async () => {
    const items = await f.inTenant((trx) =>
      openItemsOf(trx, { companyId: f.companyId, partyId: party.get('Acme') ?? '' }),
    );
    expect(items).toEqual([
      {
        kind: 'opening',
        id: item.get('INV-0991'),
        documentNo: 'INV-0991',
        documentDate: '2026-09-15',
        dueDate: '2026-10-15',
        partyId: party.get('Acme'),
        partyName: 'Acme Pty Ltd',
        amount: '1375.0000',
        open: '1375.0000',
        currency: 'AUD',
      },
      {
        kind: 'opening',
        id: item.get('INV-1004'),
        documentNo: 'INV-1004',
        documentDate: '2026-10-15',
        dueDate: '2026-11-14',
        partyId: party.get('Acme'),
        partyName: 'Acme Pty Ltd',
        amount: '550.0000',
        open: '550.0000',
        currency: 'AUD',
      },
    ]);
    // A supplier's opening bill is not a customer's open item.
    expect(
      await f.inTenant((trx) =>
        openItemsOf(trx, { companyId: f.companyId, partyId: party.get('Supplier') ?? '' }),
      ),
    ).toEqual([]);
  });

  it('AC-1 a receipt allocated to an opening invoice closes it; the receipt journal is GP-002', async () => {
    const r = await receipt({
      allocations: [{ openingItemId: item.get('INV-0991') ?? '', amount: '1375.00' }],
    });
    expect(r.unallocated).toBe('0.0000');
    expect(await openOf('INV-0991')).toBeUndefined(); // closed: no longer an open item
    const lines = await f.inTenant(
      async (trx) =>
        (
          await sql<{ code: string; debit: string; credit: string; party_id: string | null }>`
            SELECT a.code, l.debit::text, l.credit::text, l.party_id::text
              FROM app.journal_line l JOIN app.account a ON a.id = l.account_id
             WHERE l.entry_id = ${r.entryId} ORDER BY l.line_no`.execute(trx)
        ).rows,
    );
    expect(lines).toEqual([
      { code: '1010', debit: '1375.0000', credit: '0.0000', party_id: null },
      { code: '1200', debit: '0.0000', credit: '1375.0000', party_id: party.get('Acme') },
    ]);
  });

  it('AC-1 a receipt allocated later, in part, leaves the rest open; a repeat of the key replays', async () => {
    const r = await receipt({ amount: '200.00' });
    const alloc = () =>
      f.inTenant((trx) =>
        allocateReceipt(trx, {
          companyId: f.companyId,
          receiptId: r.receiptId,
          openingItemId: item.get('INV-1004') ?? '',
          amount: '200.00',
          allocationDate: '2026-11-20',
          idempotencyKey: 'later-1004',
        }),
      );
    expect(await alloc()).toMatchObject({ unallocated: '0.0000', replayed: false });
    expect(await alloc()).toMatchObject({ replayed: true });
    expect(await openOf('INV-1004')).toBe('350.0000');
  });

  it("refuses a supplier's opening bill, another customer's item and more than is open", async () => {
    expect(
      await refusal(
        receipt({ allocations: [{ openingItemId: item.get('B-77') ?? '', amount: '10.00' }] }),
      ),
    ).toMatch(/^INVALID_RECEIPT: .*B-77.* not an invoice/);
    expect(
      await refusal(
        receipt({
          partyId: party.get('Beta') ?? '',
          amount: '10.00',
          allocations: [{ openingItemId: item.get('INV-1004') ?? '', amount: '10.00' }],
        }),
      ),
    ).toMatch(/^INVALID_RECEIPT: .*INV-1004.* another customer/);
    expect(
      await refusal(
        receipt({
          amount: '400.00',
          allocations: [{ openingItemId: item.get('INV-1004') ?? '', amount: '400.00' }],
        }),
      ),
    ).toMatch(/^OVER_ALLOCATED/);
  });

  it('the opening invoices of a reversed opening balance are not open and cannot be paid', async () => {
    const g = await createLedgerFixture('01900000-0000-7000-8000-000000012402', { tdb: f.tdb });
    try {
      const { parties, items, entryId } = await seed(g, 'opening-t0124-rev');
      await g.inTenant((trx) =>
        reverse(trx, {
          companyId: g.companyId,
          entryId,
          entryDate: '2026-11-25',
          idempotencyKey: 'rev-ob-t0124',
          memo: 'wrong',
        }),
      );
      const err = await g
        .inTenant((trx) =>
          recordReceipt(trx, {
            companyId: g.companyId,
            partyId: parties.get('Acme') ?? '',
            receiptDate: '2026-11-26',
            amount: '10.00',
            method: 'eft',
            depositTo: { accountId: g.acct['1010'] ?? '' },
            idempotencyKey: 'rev-receipt',
            allocations: [{ openingItemId: items.get('INV-1004') ?? '', amount: '10.00' }],
          }),
        )
        .then(
          () => 'accepted',
          (e: unknown) => (e instanceof ReceiptError ? `${e.code}: ${e.message}` : String(e)),
        );
      expect(err).toMatch(/^INVALID_RECEIPT: .*INV-1004.*reversed/);
      expect(
        await g.inTenant((trx) =>
          openItemsOf(trx, { companyId: g.companyId, partyId: parties.get('Acme') ?? '' }),
        ),
      ).toEqual([]);
    } finally {
      await g.close();
    }
  });
});
