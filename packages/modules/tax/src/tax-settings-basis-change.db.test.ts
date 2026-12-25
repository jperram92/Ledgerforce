/**
 * SS-PLAT-563 and SS-PLAT-564 (T-0499, DL-1786, migration tax_basis_change_guard): a change of GST basis is refused
 * once it could make a BAS wrong, because LedgerForce cannot yet move documents between the cash
 * and accruals methods (T-0509). Real PostgreSQL as lf_app.
 *
 * SS-PLAT-563 — saving a GST basis that differs from its neighbouring settings is refused when the
 * company has any posted line with a tax code (whatever its date), any single-supply contract
 * (ar module test) or any recorded BAS; in the domain (setTaxSettings, under the BAS recording
 * fence, so a parallel posting cannot get round it) and in the database (a deferred trigger, so a
 * direct write cannot). Frequency and credit-note changes are not affected,
 * and a later row with the same basis is allowed. One exception: a basis chosen wrongly at set-up
 * may be corrected for the whole history (saved from the first settings date) while no BAS is
 * recorded, no contract exists and no line is coded GST-ADJ; nothing then crosses a change.
 * SS-PLAT-564 — a company whose settings already contain a change (an earlier version or test
 * data): its BASs for periods that end on or after the change cannot be recorded.
 */
import { randomUUID } from 'node:crypto';
import { entrySeriesFor, post, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CASH_SETTLEMENT_SOURCE_TYPES, type GstBasis } from './bas.ts';
import { recordBasLodgement } from './bas-lodgement.ts';
import { seedTaxCodes, taxCodeIdOn } from './tax-codes.ts';
import { setTaxSettings, type BasFrequency } from './tax-settings.ts';

let f: LedgerFixture;
let n = 0;

interface Co {
  id: string;
  acct: Record<string, string>;
  party: string;
}

/** A new company of the tenant with number series, tax codes and one customer. */
async function company(): Promise<Co> {
  n += 1;
  const id = await f.addCompany(`Basis Co ${String(n)}`);
  const { acct } = f.chart(id);
  const party = await f.inTenant(async (trx) => {
    const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
    for (const [i, code] of series.entries()) {
      await trx
        .insertInto('app.number_series')
        .values({ company_id: id, code, prefix: `B${String(n)}-${String(i)}-` })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    await seedTaxCodes(trx, id);
    const p = await trx
      .insertInto('app.party')
      .values({ company_id: id, legal_name: `Customer ${String(n)} Pty Ltd`, status: 'active' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return p.id;
  });
  return { id, acct, party };
}

const save = (
  co: Co,
  effectiveFrom: string,
  gstBasis: GstBasis,
  basFrequency: BasFrequency = 'monthly',
) =>
  f.inTenant((trx) =>
    setTaxSettings(trx, { companyId: co.id, effectiveFrom, gstBasis, basFrequency }),
  );

/** A posted sales invoice of 1,100.00 with GST 100.00 (code `code`). */
const invoice = (co: Co, date: string, code = 'GST') =>
  f.inTenant(async (trx) => {
    const tax = (await taxCodeIdOn(trx, co.id, code, date)) ?? '';
    return (
      await post(trx, {
        companyId: co.id,
        idempotencyKey: randomUUID(),
        entryDate: date,
        sourceType: 'ar_invoice',
        lines: [
          { account: { role: 'AR_CONTROL' }, debit: '1100.00', partyId: co.party },
          {
            account: { id: co.acct['4110'] ?? '' },
            credit: '1000.00',
            taxCodeId: tax,
            taxAmount: '100.00',
          },
          { account: { role: 'GST_COLLECTED' }, credit: '100.00', taxCodeId: tax },
        ],
      })
    ).entryId;
  });

const lodge = (co: Co, from: string, to: string, lodgedOn: string) =>
  f.inTenant((trx) => recordBasLodgement(trx, { companyId: co.id, from, to, lodgedOn }));

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => {
      const x = e as { code?: string; message?: string };
      return x.code === undefined || /^[0-9A-Z]{5}$/.test(x.code)
        ? `db: ${x.message ?? String(e)}`
        : x.code;
    },
  );

const rows = async (co: Co) =>
  (
    await f.admin.query<{ effective_from: string; gst_basis: string; bas_frequency: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, gst_basis, bas_frequency
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [co.id],
    )
  ).rows.map((r) => [r.effective_from, r.gst_basis, r.bas_frequency]);

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049911');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-563 a change of GST basis is refused once it could make a BAS wrong [T-0499]', () => {
  it('a document with GST dated before the change: refused with the plain reason, nothing written', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await invoice(co, '2026-08-05');
    const refused = await f
      .inTenant((trx) =>
        setTaxSettings(trx, {
          companyId: co.id,
          effectiveFrom: '2026-10-01',
          gstBasis: 'cash',
          basFrequency: 'monthly',
        }),
      )
      .then(
        () => null,
        (e: unknown) => e as { code: string; message: string },
      );
    expect(refused?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(refused?.message).toContain(
      'cannot yet move documents between the cash and accruals methods',
    );
    expect(refused?.message).toContain('registered tax or BAS agent');
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });

  it('a document with GST dated after the change date only: refused too', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await invoice(co, '2026-12-05');
    expect(await codeOf(save(co, '2026-10-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
  });

  it('a customer deposit with no tax code (an unallocated receipt): refused; the history types are the cash types of the BAS query', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await f.inTenant((trx) =>
      post(trx, {
        companyId: co.id,
        idempotencyKey: randomUUID(),
        entryDate: '2026-08-05',
        sourceType: 'ar_receipt',
        lines: [
          { account: { id: co.acct['1010'] ?? '' }, debit: '500.00' },
          { account: { role: 'AR_CONTROL' }, credit: '500.00', partyId: co.party },
        ],
      }),
    );
    expect(await codeOf(save(co, '2026-10-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
    const def = (
      await f.admin.query<{ d: string }>(
        `SELECT pg_get_functiondef('app.tax_company_has_bas_history(uuid, boolean)'::regprocedure) AS d`,
      )
    ).rows[0]?.d;
    for (const t of CASH_SETTLEMENT_SOURCE_TYPES) expect(def).toContain(`'${t}'`);
  });

  it('a recorded BAS and no document: refused', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual', 'quarterly');
    await lodge(co, '2026-07-01', '2026-09-30', '2026-10-21');
    expect(await codeOf(save(co, '2026-10-01', 'cash', 'quarterly'))).toBe('BASIS_CHANGE_REFUSED');
  });

  it('frequency changes and a later row with the same basis are allowed; no history allows any change', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual', 'quarterly');
    await invoice(co, '2026-08-05');
    await save(co, '2026-10-01', 'accrual', 'monthly');
    await save(co, '2026-07-01', 'accrual', 'monthly'); // correct the first row's frequency
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'accrual', 'monthly'],
    ]);
    const fresh = await company();
    await save(fresh, '2026-07-01', 'accrual');
    await save(fresh, '2026-10-01', 'cash');
    expect(await rows(fresh)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
    ]);
  });

  it('set-up exception: saved from the first settings date, the basis is corrected for the whole history while no BAS is recorded', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual', 'quarterly');
    await save(co, '2026-10-01', 'accrual', 'monthly');
    await invoice(co, '2026-08-05');
    await save(co, '2026-07-01', 'cash', 'quarterly');
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'cash', 'quarterly'],
      ['2026-10-01', 'cash', 'monthly'],
    ]);
    // Not from the first date: a change, refused.
    expect(await codeOf(save(co, '2026-10-01', 'accrual'))).toBe('BASIS_CHANGE_REFUSED');
  });

  it('set-up exception refused once a BAS is recorded or a line is coded GST-ADJ', async () => {
    const lodged = await company();
    await save(lodged, '2026-07-01', 'accrual', 'quarterly');
    await invoice(lodged, '2026-08-05');
    await lodge(lodged, '2026-07-01', '2026-09-30', '2026-10-21');
    expect(await codeOf(save(lodged, '2026-07-01', 'cash', 'quarterly'))).toBe(
      'BASIS_CHANGE_REFUSED',
    );
    const coded = await company();
    await save(coded, '2026-07-01', 'accrual');
    await invoice(coded, '2026-08-05', 'GST-ADJ');
    expect(await codeOf(save(coded, '2026-07-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
    expect(await rows(coded)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });

  it('the database refuses a direct write as lf_app: a new row with another basis, or the only row edited over a recorded BAS', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual', 'quarterly');
    await invoice(co, '2026-08-05');
    const direct = await codeOf(
      f.inTenant((trx) =>
        sql`INSERT INTO app.tax_settings (company_id, effective_from, gst_basis, bas_frequency)
            VALUES (${co.id}::uuid, '2026-10-01', 'cash', 'quarterly')`.execute(trx),
      ),
    );
    expect(direct).toMatch(/db: .*GST basis/);
    await lodge(co, '2026-07-01', '2026-09-30', '2026-10-21');
    const edited = await codeOf(
      f.inTenant((trx) =>
        sql`UPDATE app.tax_settings SET gst_basis = 'cash' WHERE company_id = ${co.id}::uuid`.execute(
          trx,
        ),
      ),
    );
    expect(edited).toMatch(/db: .*GST basis/);
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'quarterly']]);
  });

  it('a parallel posting cannot get round it: the change waits for the posting, then is refused', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let posted: () => void = () => {};
    const inFlight = new Promise<void>((r) => {
      posted = r;
    });
    // Posting in flight: the invoice is written but not committed.
    const poster = f.inTenant(async (trx) => {
      const tax = (await taxCodeIdOn(trx, co.id, 'GST', '2026-08-05')) ?? '';
      await post(trx, {
        companyId: co.id,
        idempotencyKey: randomUUID(),
        entryDate: '2026-08-05',
        sourceType: 'ar_invoice',
        lines: [
          { account: { role: 'AR_CONTROL' }, debit: '1100.00', partyId: co.party },
          {
            account: { id: co.acct['4110'] ?? '' },
            credit: '1000.00',
            taxCodeId: tax,
            taxAmount: '100.00',
          },
          { account: { role: 'GST_COLLECTED' }, credit: '100.00', taxCodeId: tax },
        ],
      });
      posted();
      await held;
    });
    await inFlight;
    const change = codeOf(save(co, '2026-10-01', 'cash'));
    await new Promise((r) => setTimeout(r, 300));
    release();
    await poster;
    expect(await change).toBe('BASIS_CHANGE_REFUSED');
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });
});

/** Resolves on its own, or 'pending' if not settled within `ms`. */
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);

/** A deferred promise: `open` resolves it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

/** Post the 1,100.00 GST invoice in `trx` (no commit of its own). */
const postIn = async (
  trx: Parameters<Parameters<LedgerFixture['inTenant']>[0]>[0],
  co: Co,
  date: string,
) => {
  const tax = (await taxCodeIdOn(trx, co.id, 'GST', date)) ?? '';
  await post(trx, {
    companyId: co.id,
    idempotencyKey: randomUUID(),
    entryDate: date,
    sourceType: 'ar_invoice',
    lines: [
      { account: { role: 'AR_CONTROL' }, debit: '1100.00', partyId: co.party },
      {
        account: { id: co.acct['4110'] ?? '' },
        credit: '1000.00',
        taxCodeId: tax,
        taxAmount: '100.00',
      },
      { account: { role: 'GST_COLLECTED' }, credit: '100.00', taxCodeId: tax },
    ],
  });
};

describe('SS-PLAT-563 a posting between the check and the commit of a change of basis [T-0499]', () => {
  it('through the module: a posting started after the check waits until the change commits, so none lands in between', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const checked = gate();
    const commit = gate();
    const change = f.inTenant(async (trx) => {
      await setTaxSettings(trx, {
        companyId: co.id,
        effectiveFrom: '2026-10-01',
        gstBasis: 'cash',
        basFrequency: 'monthly',
      });
      checked.open();
      await commit.wait;
    });
    await checked.wait;
    const posting = f.inTenant((trx) => postIn(trx, co, '2026-08-05'));
    // The posting holds the fence in SHARE mode: it waits for the change's EXCLUSIVE hold.
    expect(await within(posting, 400)).toBe('pending');
    commit.open();
    await change;
    await posting;
    // The change committed with no history (allowed); the document came after it, so the next
    // BAS from the change on is refused (SS-PLAT-564), not a silent crossing.
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
    ]);
    expect(await codeOf(lodge(co, '2026-10-01', '2026-10-31', '2026-11-21'))).toBe('BASIS_CHANGED');
  });

  it('through a direct write: a posting that commits after the write but before its commit makes the commit fail', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const written = gate();
    const commit = gate();
    const direct = codeOf(
      f.inTenant(async (trx) => {
        await sql`INSERT INTO app.tax_settings (company_id, effective_from, gst_basis, bas_frequency)
                  VALUES (${co.id}::uuid, '2026-10-01', 'cash', 'monthly')`.execute(trx);
        written.open();
        await commit.wait;
      }),
    );
    await written.wait;
    // The direct write takes no fence, so the posting commits while the write is still open.
    await f.inTenant((trx) => postIn(trx, co, '2026-08-05'));
    commit.open();
    expect(await direct).toMatch(/db: .*GST basis/);
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });
});

describe('SS-PLAT-564 a company whose settings already contain a change cannot record a BAS from the change on [T-0499]', () => {
  it('periods before the change record; from the change on, refused with the plain reason, in the domain and the database', async () => {
    const co = await company();
    // Settings written before any document (allowed), as an earlier version or test data did.
    await save(co, '2026-07-01', 'accrual');
    await save(co, '2026-10-01', 'cash');
    await invoice(co, '2026-08-05');
    await invoice(co, '2026-10-05');
    expect((await lodge(co, '2026-09-01', '2026-09-30', '2026-10-21')).replayed).toBe(false);
    const refused = await lodge(co, '2026-10-01', '2026-10-31', '2026-11-21').then(
      () => null,
      (e: unknown) => e as { code: string; message: string },
    );
    expect(refused?.code).toBe('BASIS_CHANGED');
    expect(refused?.message).toContain('1 Oct 2026');
    expect(refused?.message).toContain(
      'cannot yet move documents between the cash and accruals methods',
    );
    expect(refused?.message).toContain('registered tax or BAS agent');
    const direct = await codeOf(
      f.inTenant((trx) =>
        sql`INSERT INTO app.bas_lodgement (company_id, period_from, period_to, lodged_on)
            VALUES (${co.id}::uuid, '2026-11-01', '2026-11-30', '2026-12-21')`.execute(trx),
      ),
    );
    expect(direct).toMatch(/db: .*GST basis/);
  });
});
