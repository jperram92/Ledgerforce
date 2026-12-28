/**
 * SS-PLAT-563 and SS-PLAT-564 (T-0499, DL-1809 superseding DL-1786, migration
 * tax_basis_change_guard): in the first release a company has ONE GST basis over its whole settings
 * history, because LedgerForce cannot yet move documents between the cash and accruals methods
 * (T-0509). Real PostgreSQL as lf_app.
 *
 * SS-PLAT-563 — any save that would leave two different bases among the company's rows is
 * refused, with or without documents, in the domain (setTaxSettings) and in the database at commit
 * (a deferred trigger). Frequency and credit-note rows on the same basis are allowed. The set-up
 * correction (another basis saved from the first settings date changes every row) is allowed while
 * there is no recorded BAS, no single-supply contract and no line coded GST-ADJ; it runs under the
 * BAS recording fence, so a parallel posting cannot get round it.
 * SS-PLAT-564 — settings that already hold two bases (older data, written before this rule): a BAS
 * for a period that ends on or after the first change can be neither prepared nor recorded; earlier
 * periods work as before. Undoing the change is allowed when the result is one basis and every
 * recorded BAS, contract and GST-ADJ line on the days that change was made on that basis;
 * otherwise refused in plain words.
 */
import { randomUUID } from 'node:crypto';
import { entrySeriesFor, post, SOURCE_TYPES } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { allowCompanies, seedOlderTaxSettings } from '@ledgerforce/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { type GstBasis } from './bas.ts';
import { prepareBas } from './bas-preparation.ts';
import { adjustmentCoding } from './credit-note-bas.ts';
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

/** Settings written before the one-basis rule (older data): seeded past the triggers. */
async function olderData(co: Co, settings: readonly [string, GstBasis][]): Promise<void> {
  const c = await f.admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    for (const [from, basis] of settings) {
      await c.query(
        `INSERT INTO app.tax_settings (tenant_id, company_id, effective_from, gst_basis, bas_frequency)
         SELECT tenant_id, id, $2::date, $3, 'monthly' FROM app.company WHERE id = $1`,
        [co.id, from, basis],
      );
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const refusalOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as { code: string; message: string },
  );

const prepare = (co: Co, from: string, to: string) =>
  f.inTenant((trx) => prepareBas(trx, { companyId: co.id, from, to }));

const directInsert = (co: Co, from: string, basis: GstBasis) =>
  codeOf(
    f.inTenant((trx) =>
      sql`INSERT INTO app.tax_settings (company_id, effective_from, gst_basis, bas_frequency)
          VALUES (${co.id}::uuid, ${from}::date, ${basis}, 'monthly')`.execute(trx),
    ),
  );

const directBasis = (co: Co, basis: GstBasis, from?: string) =>
  codeOf(
    f.inTenant((trx) =>
      from === undefined
        ? sql`UPDATE app.tax_settings SET gst_basis = ${basis}
               WHERE company_id = ${co.id}::uuid`.execute(trx)
        : sql`UPDATE app.tax_settings SET gst_basis = ${basis}
               WHERE company_id = ${co.id}::uuid AND effective_from = ${from}::date`.execute(trx),
    ),
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000049911');
  // Every test (and every property run) makes its own company: more than the fixture's 50
  // (company limit, T-0516 ADR-0150 decision 5; raised as the admin role).
  await allowCompanies(f.admin, f.tenantId, 1000);
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-563 a company has one GST basis over its whole settings history [T-0499 B1, B2]', () => {
  it('B1: a second basis is refused in a new company with no documents, later or earlier than the first row, with the plain reason; nothing written', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const later = await refusalOf(save(co, '2026-10-01', 'cash'));
    expect(later?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(later?.message).toContain('one GST basis');
    expect(later?.message).toContain('1 Jul 2026');
    expect(later?.message).toContain(
      'cannot yet move documents between the cash and accruals methods',
    );
    expect(await codeOf(save(co, '2026-04-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });

  it('frequency and credit-note rows on the same basis are allowed, with documents', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual', 'quarterly');
    await invoice(co, '2026-08-05');
    await save(co, '2026-10-01', 'accrual', 'monthly');
    await save(co, '2026-04-01', 'accrual', 'quarterly');
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: co.id,
        effectiveFrom: '2027-01-01',
        gstBasis: 'accrual',
        basFrequency: 'monthly',
        creditNoteBas: 'ato_adjustment',
      }),
    );
    expect(await rows(co)).toEqual([
      ['2026-04-01', 'accrual', 'quarterly'],
      ['2026-07-01', 'accrual', 'quarterly'],
      ['2026-10-01', 'accrual', 'monthly'],
      ['2027-01-01', 'accrual', 'monthly'],
    ]);
  });

  it('B2: the reviewer’s case — accruals from July, the August BAS recorded: cash from August, September or October is refused, and August still prepares on accruals', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await invoice(co, '2026-08-05');
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    for (const from of ['2026-08-01', '2026-09-01', '2026-10-01', '2026-06-01'])
      expect(await codeOf(save(co, from, 'cash')), from).toBe('BASIS_CHANGE_REFUSED');
    expect(await codeOf(save(co, '2026-07-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
    const aug = await prepare(co, '2026-08-01', '2026-08-31');
    expect(aug.basis).toBe('accrual');
    expect(aug.labels['1A']).toBe('100.0000');
  });

  it('B2 in the database: a row added, edited or re-dated so that two bases would exist is refused at commit; re-dating on one basis is allowed', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await save(co, '2026-10-01', 'accrual');
    expect(await directInsert(co, '2026-12-01', 'cash')).toMatch(/db: .*one GST basis/);
    expect(await directInsert(co, '2026-04-01', 'cash')).toMatch(/db: .*one GST basis/);
    expect(await directBasis(co, 'cash', '2026-10-01')).toMatch(/db: .*one GST basis/);
    // Moving a row changes no basis on any day.
    await f.inTenant((trx) =>
      sql`UPDATE app.tax_settings SET effective_from = '2026-11-01'
           WHERE company_id = ${co.id}::uuid AND effective_from = '2026-10-01'`.execute(trx),
    );
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-11-01', 'accrual', 'monthly'],
    ]);
  });
});

describe('SS-PLAT-563 the set-up correction: every row together [T-0499]', () => {
  it('allowed with documents while no BAS is recorded, no contract exists and no line is coded GST-ADJ', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual', 'quarterly');
    await save(co, '2026-10-01', 'accrual', 'monthly');
    await invoice(co, '2026-08-05');
    await save(co, '2026-07-01', 'cash', 'quarterly');
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'cash', 'quarterly'],
      ['2026-10-01', 'cash', 'monthly'],
    ]);
    // Directly, every row in one statement: one basis at commit, allowed.
    expect(await directBasis(co, 'accrual')).toBe('resolved');
  });

  it('M2, m1: refused once a BAS is recorded or a line is coded GST-ADJ, naming all three reasons and what the company can do', async () => {
    const lodged = await company();
    await save(lodged, '2026-07-01', 'accrual', 'quarterly');
    await lodge(lodged, '2026-07-01', '2026-09-30', '2026-10-21');
    const r = await refusalOf(save(lodged, '2026-07-01', 'cash', 'quarterly'));
    expect(r?.code).toBe('BASIS_CHANGE_REFUSED');
    for (const words of [
      'recorded BAS',
      'single-supply contract',
      'GST-ADJ',
      'bad-debt write-off',
      'do not record further BASs in LedgerForce',
      'registered tax or BAS agent',
    ])
      expect(r?.message).toContain(words);
    expect(await directBasis(lodged, 'cash')).toMatch(/db: .*recorded/);
    const coded = await company();
    await save(coded, '2026-07-01', 'accrual');
    await invoice(coded, '2026-08-05', 'GST-ADJ');
    expect(await codeOf(save(coded, '2026-07-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
    expect(await directBasis(coded, 'cash')).toMatch(/db: .*GST-ADJ/);
    expect(await rows(coded)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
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

/** Post the 1,100.00 invoice coded `code` in `trx` (no commit of its own). */
const postIn = async (
  trx: Parameters<Parameters<LedgerFixture['inTenant']>[0]>[0],
  co: Co,
  date: string,
  code = 'GST-ADJ',
) => {
  const tax = (await taxCodeIdOn(trx, co.id, code, date)) ?? '';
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

describe('SS-PLAT-563 a GST-ADJ posting racing the set-up correction [T-0499]', () => {
  it('through the module: a posting in flight makes the correction wait, then be refused', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const inFlight = gate();
    const held = gate();
    const poster = f.inTenant(async (trx) => {
      await postIn(trx, co, '2026-08-05');
      inFlight.open();
      await held.wait;
    });
    await inFlight.wait;
    const correction = codeOf(save(co, '2026-07-01', 'cash'));
    expect(await within(correction, 300)).toBe('pending');
    held.open();
    await poster;
    expect(await correction).toBe('BASIS_CHANGE_REFUSED');
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });

  it('through the module: a posting started after the check waits until the correction commits', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const checked = gate();
    const commit = gate();
    const change = f.inTenant(async (trx) => {
      await setTaxSettings(trx, {
        companyId: co.id,
        effectiveFrom: '2026-07-01',
        gstBasis: 'cash',
        basFrequency: 'monthly',
      });
      checked.open();
      await commit.wait;
    });
    await checked.wait;
    const posting = f.inTenant((trx) => postIn(trx, co, '2026-08-05', 'GST'));
    expect(await within(posting, 400)).toBe('pending');
    commit.open();
    await change;
    await posting;
    expect(await rows(co)).toEqual([['2026-07-01', 'cash', 'monthly']]);
  });

  it('through a direct write: a GST-ADJ line that commits before the write’s commit makes the commit fail', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const written = gate();
    const commit = gate();
    const direct = codeOf(
      f.inTenant(async (trx) => {
        await sql`UPDATE app.tax_settings SET gst_basis = 'cash'
                   WHERE company_id = ${co.id}::uuid`.execute(trx);
        written.open();
        await commit.wait;
      }),
    );
    await written.wait;
    await f.inTenant((trx) => postIn(trx, co, '2026-08-05'));
    commit.open();
    expect(await direct).toMatch(/db: .*GST-ADJ/);
    expect(await rows(co)).toEqual([['2026-07-01', 'accrual', 'monthly']]);
  });
});

describe('SS-PLAT-564 settings that already hold two bases (older data) [T-0499]', () => {
  it('a BAS for a period that ends on or after the first change can be neither prepared nor recorded, with the reason; earlier periods work as before', async () => {
    const co = await company();
    await olderData(co, [
      ['2026-07-01', 'accrual'],
      ['2026-10-01', 'cash'],
    ]);
    await invoice(co, '2026-08-05');
    await invoice(co, '2026-10-05');
    expect((await prepare(co, '2026-08-01', '2026-08-31')).labels['1A']).toBe('100.0000');
    expect((await lodge(co, '2026-09-01', '2026-09-30', '2026-10-21')).replayed).toBe(false);
    for (const [from, to] of [
      ['2026-10-01', '2026-10-31'],
      ['2026-11-01', '2026-11-30'],
    ] as const) {
      const p = await refusalOf(prepare(co, from, to));
      expect(p?.code, from).toBe('BASIS_CHANGED');
      expect(p?.message).toContain('1 Oct 2026');
      expect(p?.message).toContain('registered tax or BAS agent');
      const l = await refusalOf(lodge(co, from, to, '2026-12-21'));
      expect(l?.code, from).toBe('BASIS_CHANGED');
    }
    expect(
      await codeOf(
        f.inTenant((trx) =>
          sql`INSERT INTO app.bas_lodgement (company_id, period_from, period_to, lodged_on)
              VALUES (${co.id}::uuid, '2026-11-01', '2026-11-30', '2026-12-21')`.execute(trx),
        ),
      ),
    ).toMatch(/db: .*GST basis/);
    // Any save that keeps two bases is refused, a frequency change included.
    expect(await codeOf(save(co, '2026-10-01', 'cash', 'quarterly'))).toBe('BASIS_CHANGE_REFUSED');
    expect(await codeOf(save(co, '2027-01-01', 'cash'))).toBe('BASIS_CHANGE_REFUSED');
  });

  it('M1 (review 3 R2): the first-date save to the basis every recorded BAS was made on is allowed and applies to every row; a save of one row is refused; the periods from the change on then prepare and record on it, with the documents posted after the change date right', async () => {
    const co = await company();
    await olderData(co, [
      ['2026-07-01', 'accrual'],
      ['2026-10-01', 'cash'],
    ]);
    await invoice(co, '2026-08-05');
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    await invoice(co, '2026-10-05'); // unpaid: in October on accruals, in no cash BAS yet
    // Changing the October row alone is not the way: refused, naming the first-date save.
    const one = await refusalOf(save(co, '2026-10-01', 'accrual'));
    expect(one?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(one?.message).toContain('from the first settings date, 1 Jul 2026');
    await save(co, '2026-07-01', 'accrual');
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'accrual', 'monthly'],
    ]);
    const oct = await prepare(co, '2026-10-01', '2026-10-31');
    expect(oct.basis).toBe('accrual');
    expect(oct.labels['1A']).toBe('100.0000');
    expect((await lodge(co, '2026-10-01', '2026-10-31', '2026-11-21')).replayed).toBe(false);
  });

  it('M1: undoing towards the other basis is refused in plain words when a recorded BAS or a GST-ADJ line was made on the basis being replaced, never by the database alone', async () => {
    const lodged = await company();
    await olderData(lodged, [
      ['2026-07-01', 'accrual'],
      ['2026-10-01', 'cash'],
    ]);
    await lodge(lodged, '2026-08-01', '2026-08-31', '2026-09-21');
    const r = await refusalOf(save(lodged, '2026-07-01', 'cash'));
    expect(r?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(r?.message).toContain('recorded BAS');
    expect(r?.message).toContain('registered tax or BAS agent');
    expect(await directBasis(lodged, 'cash', '2026-07-01')).toMatch(/db: .*recorded/);
    const coded = await company();
    await olderData(coded, [
      ['2026-07-01', 'cash'],
      ['2026-10-01', 'accrual'],
    ]);
    await invoice(coded, '2026-11-05', 'GST-ADJ');
    const c = await refusalOf(save(coded, '2026-07-01', 'cash'));
    expect(c?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(c?.message).toContain('line coded GST-ADJ');
    expect(await directBasis(coded, 'cash', '2026-10-01')).toMatch(/db: .*GST-ADJ/);
    // Towards accruals instead: the GST-ADJ line was made on accruals, allowed.
    await save(coded, '2026-07-01', 'accrual');
    expect(await rows(coded)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'accrual', 'monthly'],
    ]);
  });
});

describe('SS-PLAT-563 property: random saves in any order never leave a company with two bases [T-0499]', () => {
  it('for random saves (date, basis, frequency, correction or not), the rows always hold one basis', async () => {
    const months = ['2026-04-01', '2026-07-01', '2026-08-01', '2026-10-01', '2027-01-01'];
    const saveArb = fc.record({
      from: fc.constantFrom(...months),
      basis: fc.constantFrom<GstBasis>('cash', 'accrual'),
      freq: fc.constantFrom<BasFrequency>('monthly', 'quarterly'),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(saveArb, { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        async (saves, withInvoice) => {
          const co = await company();
          if (withInvoice) await invoice(co, '2026-08-05');
          for (const s of saves) {
            const r = await codeOf(save(co, s.from, s.basis, s.freq));
            expect(['resolved', 'BASIS_CHANGE_REFUSED']).toContain(r);
            const bases = new Set((await rows(co)).map((x) => x[1]));
            expect(bases.size).toBeLessThanOrEqual(1);
          }
        },
      ),
    );
  }, 900_000);
});

const allRows = async (co: Co) =>
  (
    await f.admin.query<{ d: string; b: string; q: string; c: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS d, gst_basis AS b, bas_frequency AS q,
              credit_note_bas AS c
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [co.id],
    )
  ).rows.map((r) => [r.d, r.b, r.q, r.c]);

describe('SS-PLAT-563 the one save that changes a basis: from the first settings date, applied to every row [T-0499 review 3 R2, m2, m3, m5]', () => {
  it('R2: older data with three rows (accruals July, cash October, cash quarterly January), August recorded on accruals: accruals from 1 July applies to every row, frequencies kept', async () => {
    const co = await company();
    await seedOlderTaxSettings(f.admin, co.id, [
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
      ['2027-01-01', 'cash', 'quarterly'],
    ]);
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    await save(co, '2026-07-01', 'accrual');
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'accrual', 'monthly'],
      ['2027-01-01', 'accrual', 'quarterly'],
    ]);
    expect((await prepare(co, '2026-10-01', '2026-10-31')).basis).toBe('accrual');
  });

  it('R2: the other direction (cash July, accruals October and January), August recorded on cash: cash from 1 July applies to every row', async () => {
    const co = await company();
    await seedOlderTaxSettings(f.admin, co.id, [
      ['2026-07-01', 'cash', 'monthly'],
      ['2026-10-01', 'accrual', 'monthly'],
      ['2027-01-01', 'accrual', 'quarterly'],
    ]);
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    await save(co, '2026-07-01', 'cash', 'monthly');
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'cash', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
      ['2027-01-01', 'cash', 'quarterly'],
    ]);
  });

  it('R2: no other save changes a basis; each refusal names exactly the one save that does (the basis and the first settings date)', async () => {
    const co = await company();
    await seedOlderTaxSettings(f.admin, co.id, [
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
      ['2027-01-01', 'cash', 'quarterly'],
    ]);
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    for (const from of ['2026-10-01', '2027-01-01']) {
      const r = await refusalOf(save(co, from, 'accrual'));
      expect(r?.code, from).toBe('BASIS_CHANGE_REFUSED');
      expect(r?.message, from).toContain('from the first settings date, 1 Jul 2026');
    }
    const p = await refusalOf(prepare(co, '2026-10-01', '2026-10-31'));
    expect(p?.code).toBe('BASIS_CHANGED');
    // Review 4 (DL-1837): two bases are not supported; the refusal promises no way out but support.
    expect(p?.message).toContain('contact support');
    // The first-date save towards the basis the August BAS was not made on is refused, with the
    // way out, including what to do about BASs already lodged.
    const locked = await refusalOf(save(co, '2026-07-01', 'cash'));
    expect(locked?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(locked?.message).toContain('recorded BAS');
    expect(locked?.message).toContain('already lodged must be corrected with the ATO');
    expect(await rows(co)).toEqual([
      ['2026-07-01', 'accrual', 'monthly'],
      ['2026-10-01', 'cash', 'monthly'],
      ['2027-01-01', 'cash', 'quarterly'],
    ]);
  });

  it('m2: another basis saved before the first row is refused naming the first existing row, not the refused date', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    const r = await refusalOf(save(co, '2026-05-01', 'cash'));
    expect(r?.code).toBe('BASIS_CHANGE_REFUSED');
    expect(r?.message).toContain('from the first settings date, 1 Jul 2026');
    expect(r?.message).not.toContain('1 May 2026');
  });

  it('m3: the first-date save to cash sets a later ato_adjustment row to net (ato_adjustment needs accruals); a frequency save then works', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: co.id,
        effectiveFrom: '2026-10-01',
        gstBasis: 'accrual',
        basFrequency: 'monthly',
        creditNoteBas: 'ato_adjustment',
      }),
    );
    await save(co, '2026-07-01', 'cash');
    expect(await allRows(co)).toEqual([
      ['2026-07-01', 'cash', 'monthly', 'net'],
      ['2026-10-01', 'cash', 'monthly', 'net'],
    ]);
    await save(co, '2027-01-01', 'cash', 'quarterly');
  });
});

/** Rewrite every settings row's basis past the triggers (a direct write, the defence case). */
async function rewriteBasis(co: Co, basis: GstBasis): Promise<void> {
  const c = await f.admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query(`UPDATE app.tax_settings SET gst_basis = $2 WHERE company_id = $1`, [
      co.id,
      basis,
    ]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

describe('SS-PLAT-563 the lock reads the basis a BAS was recorded on, and names what it found [T-0499 review 4 S2, m4; DL-1837]', () => {
  it('S2: a recorded BAS stores the basis it was made on', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    const r = await f.admin.query<{ gst_basis: string | null }>(
      `SELECT gst_basis FROM app.bas_lodgement WHERE company_id = $1`,
      [co.id],
    );
    expect(r.rows).toEqual([{ gst_basis: 'accrual' }]);
  });

  it('S2: the first-date save to the basis a BAS stored is allowed even when today’s rows say otherwise; the other basis is refused, in the module and in the database', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'cash');
    await lodge(co, '2026-08-01', '2026-08-31', '2026-09-21');
    await rewriteBasis(co, 'accrual');
    expect(await codeOf(save(co, '2026-07-01', 'cash'))).toBe('resolved');
    expect(await rows(co)).toEqual([['2026-07-01', 'cash', 'monthly']]);
    expect(await codeOf(save(co, '2026-07-01', 'accrual'))).toBe('BASIS_CHANGE_REFUSED');
    expect(await directBasis(co, 'accrual')).toMatch(/db: .*recorded/);
    await rewriteBasis(co, 'accrual');
    expect(await directBasis(co, 'cash')).toBe('resolved');
  });

  it('S1, S3 (DL-1837): two bases written directly after a BAS was recorded: that BAS is refused like any other period from the change, with the reason and "contact support"; nothing is shown as recorded', async () => {
    const co = await company();
    await save(co, '2026-07-01', 'accrual');
    await invoice(co, '2026-09-05');
    await lodge(co, '2026-09-01', '2026-09-30', '2026-10-21');
    await olderData(co, [['2026-09-01', 'cash']]);
    const p = await refusalOf(prepare(co, '2026-09-01', '2026-09-30'));
    expect(p?.code).toBe('BASIS_CHANGED');
    expect(p?.message).toContain('1 Sep 2026');
    expect(p?.message).toContain('contact support');
    expect(p?.message).not.toContain('written before');
  });

  it('m4: the refusal names the recorded BAS period or the GST-ADJ line it found', async () => {
    const lodged = await company();
    await save(lodged, '2026-07-01', 'accrual');
    await lodge(lodged, '2026-08-01', '2026-08-31', '2026-09-21');
    const r = await refusalOf(save(lodged, '2026-07-01', 'cash'));
    expect(r?.message).toContain('Found: the BAS for 1 Aug 2026 to 31 Aug 2026.');
    const coded = await company();
    await save(coded, '2026-07-01', 'accrual');
    await invoice(coded, '2026-08-05', 'GST-ADJ');
    const c = await refusalOf(save(coded, '2026-07-01', 'cash'));
    expect(c?.message).toMatch(/Found: a line coded GST-ADJ dated 5 Aug 2026 \(entry [^)]+\)\./);
  });
});

describe('SS-PLAT-563 the GST-ADJ coding waits for a basis change in flight [T-0499 review 5 n1, DL-1839]', () => {
  it('n1: adjustmentCoding (credit notes, contracts) holds the BAS recording fence before it reads the settings: during a first-date save to cash it waits, then codes nothing', async () => {
    const co = await company();
    await f.inTenant((trx) =>
      setTaxSettings(trx, {
        companyId: co.id,
        effectiveFrom: '2026-07-01',
        gstBasis: 'accrual',
        basFrequency: 'monthly',
        creditNoteBas: 'ato_adjustment',
      }),
    );
    const coding = (trx: Parameters<Parameters<LedgerFixture['inTenant']>[0]>[0]) =>
      adjustmentCoding(trx, {
        companyId: co.id,
        eventDate: '2026-09-10',
        attributedOn: '2026-08-05',
      });
    expect(await f.inTenant(coding)).not.toBeNull();
    const checked = gate();
    const commit = gate();
    const change = f.inTenant(async (trx) => {
      await setTaxSettings(trx, {
        companyId: co.id,
        effectiveFrom: '2026-07-01',
        gstBasis: 'cash',
        basFrequency: 'monthly',
      });
      checked.open();
      await commit.wait;
    });
    await checked.wait;
    const read = f.inTenant(coding);
    expect(await within(read, 400)).toBe('pending');
    commit.open();
    await change;
    expect(await read).toBeNull();
  });
});
