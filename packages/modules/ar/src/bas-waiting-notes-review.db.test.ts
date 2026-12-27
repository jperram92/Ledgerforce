/**
 * SS-PLAT-565, T-0460 accounting review 1 (DL-1817): against a real PostgreSQL as lf_app; every
 * journal through the posting engine (GP-040a, GP-057b, GP-045c, GP-022a).
 *
 * - M1: following the list's text literally claims each decrease exactly once, for both kinds of
 *   row. A decrease of a recorded period is carried in once its note is held. A decrease of a period
 *   with no lodgement record is not carried in while that period stays unrecorded: get the note and
 *   record that BAS, then the next BAS carries it in.
 * - m1: a lodged BAS keeps the list it had at lodgement. When another BAS's record now claims a
 *   listed decrease, the row says where.
 * - m3: each row names the customer, so two contracts with the same reference and date can be told
 *   apart.
 * - m5: a final invoice below the contract price waits for its note when GST was reported before
 *   (GP-045c), and gives no row when nothing was reported (GP-022a).
 */
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from './single-supply.ts';
import { finaliseSingleSupply } from './single-supply-final.ts';
import {
  closeHistories,
  confirm,
  decrease,
  at,
  issueAt,
  lodge,
  lodgeWithoutSnapshot,
  newHistoryBase,
  prepare,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const DEC: Period = ['2026-12-01', '2026-12-31'];

const base = newHistoryBase();
let h: History;
let r = ''; // 2026-09-20, GST 75.01; September recorded as lodged without its note
let u = ''; // 2026-10-20, GST 75.01; October has no lodgement record
let h2: History;
let x = ''; // 2026-10-20; October recorded without a snapshot, later confirmed as claiming it
let octId = '';
let fin: History;
let finWithGst = '';
let finWithout = '';

/** Rows of every lodgement record of the company that claim the decrease (not 'excluded'). */
const claimsOf = (y: History, sourceId: string) =>
  y.f.inTenant(
    async (trx) =>
      (
        await sql<{ n: string }>`
          SELECT count(*)::text AS n FROM app.bas_lodgement_snapshot_decrease
           WHERE company_id = ${y.f.companyId}::uuid AND source_id = ${sourceId}::uuid
             AND treatment <> 'excluded'`.execute(trx)
      ).rows[0]?.n,
  );

async function finalContract(y: History, reference: string, withReceipt: boolean) {
  const n = ++y.seq;
  const c = await y.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: y.f.companyId,
      partyId: y.acme,
      reference,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: y.owner,
      idempotencyKey: `wait-final-contract-${String(n)}`,
    }),
  );
  if (withReceipt) {
    await y.f.inTenant((trx) =>
      recordSingleSupplyReceipt(trx, {
        companyId: y.f.companyId,
        contractId: c.contractId,
        receiptDate: '2026-07-01',
        gross: '3300.00',
        depositTo: { accountId: y.f.acct['1010'] ?? '' },
        idempotencyKey: `wait-final-${String(n)}-r`,
      }),
    );
  }
  const profile = await y.f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string }>`
          SELECT id::text FROM app.product_posting_profile
           WHERE company_id = ${y.f.companyId}::uuid AND code = 'PROFESSIONAL_SERVICES'`.execute(
          trx,
        )
      ).rows[0]?.id ?? '',
  );
  // Price 10,000.00 reduced to 8,800.00 on the invoice date (GP-045c when GST was attributed).
  await y.f.inTenant((trx) =>
    finaliseSingleSupply(
      trx,
      {
        companyId: y.f.companyId,
        contractId: c.contractId,
        invoiceDate: '2026-10-20',
        lines: [{ description: 'Work completed', productProfileId: profile, amount: '8800.00' }],
        priceChange: { variationDate: '2026-10-20', reason: 'Scope reduced' },
        idempotencyKey: `wait-final-${String(n)}`,
        createdBy: y.owner,
      },
      { outbox: { publish: async () => {} } },
    ),
  );
  return c.contractId;
}

beforeAll(async () => {
  h = await startHistory(base, '01900000-0000-7000-8000-000000046031');
  r = await decrease(h, '2026-09-20');
  await lodge(h, SEP, '2026-10-21');
  u = await decrease(h, '2026-10-20');

  h2 = await startHistory(base, '01900000-0000-7000-8000-000000046032');
  x = await decrease(h2, '2026-10-20');
  octId = (await lodgeWithoutSnapshot(h2, OCT, '2026-11-21')).lodgementId;
  await lodge(h2, NOV, '2026-12-10');

  fin = await startHistory(base, '01900000-0000-7000-8000-000000046033');
  finWithGst = await finalContract(fin, 'F-1', true);
  finWithout = await finalContract(fin, 'F-2', false);
}, 600_000);

afterAll(async () => {
  await closeHistories(base);
});

const listed = (ws: readonly { sourceId: string }[]) => ws.map((w) => w.sourceId);

describe('SS-PLAT-565 accounting review 1: the list says only what LedgerForce does, and each row is told apart [T-0460]', () => {
  it('M1 recorded period: once the note is held the next BAS carries the decrease in, exactly once', async () => {
    const before = await prepare(h, NOV, '2026-12-05');
    expect(before.waitingForNotes.find((w) => w.sourceId === r)?.lodgedOn).toBe('2026-10-21');
    // Issued and recorded on 25 November (held when November is lodged on 10 December).
    await issueAt(h, r, '2026-11-25', at('2026-11-25'));
    const held = await prepare(h, NOV, '2026-12-05');
    expect(held.carriedIn.map((m) => m.sourceId)).toEqual([r]);
    expect(listed(held.waitingForNotes)).not.toContain(r);
  });

  it('M1 period with no lodgement record: nothing carries it until that BAS is recorded; then the next BAS carries it in, exactly once', async () => {
    const before = await prepare(h, NOV, '2026-12-05');
    expect(before.waitingForNotes.find((w) => w.sourceId === u)).toEqual(
      expect.objectContaining({ lodgedOn: null, periodFrom: '2026-10-01' }),
    );
    // The text: get the note ...
    await issueAt(h, u, '2026-11-26', at('2026-11-26'));
    const noted = await prepare(h, NOV, '2026-12-05');
    // ... and nothing carries it forward while October stays unrecorded (only the warning names it).
    expect(noted.carriedIn.map((m) => m.sourceId)).not.toContain(u);
    expect(listed(noted.waitingForNotes)).not.toContain(u);
    const warning = noted.lodgedBasWarnings.find((w) => w.code === 'EARLIER_PERIOD_NOT_LODGED');
    expect(warning?.decreases.map((m) => m.sourceId)).toContain(u);
    // ... and record that BAS, lodged on 21 November without the note.
    await lodge(h, OCT, '2026-11-21');
    const nov = await prepare(h, NOV, '2026-12-05');
    expect(nov.carriedIn.map((m) => m.sourceId).sort()).toEqual([r, u].sort());
    await lodge(h, NOV, '2026-12-10');
    const dec = await prepare(h, DEC);
    expect(dec.carriedIn).toEqual([]);
    expect(dec.waitingForNotes).toEqual([]);
    expect(await claimsOf(h, r)).toBe('1');
    expect(await claimsOf(h, u)).toBe('1');
  });

  it('m1 lodged November keeps its list; the row says that October is now confirmed as claiming the decrease', async () => {
    const nov = await prepare(h2, NOV);
    expect(nov.waitingForNotes.find((w) => w.sourceId === x)?.claimedNowIn).toBeNull();
    await confirm(h2, octId, [x]);
    const again = await prepare(h2, NOV);
    expect(again.waitingForNotes.find((w) => w.sourceId === x)?.claimedNowIn).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
    });
    expect(listed((await prepare(h2, DEC)).waitingForNotes)).not.toContain(x);
  });

  it('m3 each row names the customer', async () => {
    const nov = await prepare(fin, NOV, '2026-12-05');
    const name = await fin.f.inTenant(
      async (trx) =>
        (
          await sql<{ legal_name: string }>`
            SELECT legal_name FROM app.party WHERE id = ${fin.acme}::uuid`.execute(trx)
        ).rows[0]?.legal_name,
    );
    expect(name).toBeTruthy();
    expect(nov.waitingForNotes.map((w) => w.partyName)).toEqual([name]);
  });

  it('m5 a final invoice below the price waits for its note when GST was reported before, and gives no row when it was not', async () => {
    const nov = await prepare(fin, NOV, '2026-12-05');
    expect(
      nov.waitingForNotes.map((w) => [w.sourceType, w.contractId, w.decreaseTax, w.lodgedOn]),
    ).toEqual([['single_supply_final_invoice', finWithGst, '120.0000', null]]);
    expect(nov.waitingForNotes.map((w) => w.contractId)).not.toContain(finWithout);
  });
});
