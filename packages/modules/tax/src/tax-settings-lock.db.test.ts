/**
 * SS-PLAT-314: tax-settings saves are serialised per company (T-0357, DL-1400, security review
 * F3 of T-0298), against a real PostgreSQL as lf_app.
 *
 * `creditNoteBasRefusal` reads the rows around a save and `setTaxSettings` writes one. Under READ
 * COMMITTED two concurrent saves on different effective dates of one company could each miss the
 * other's uncommitted row and together store a mid-period credit_note_bas change. Both now take a
 * transaction-scoped advisory lock per company first, so the second save checks against the
 * first one's committed row. Saves of different companies do not wait for each other.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { Database } from '@ledgerforce/db';
import type { Transaction } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creditNoteBasRefusal } from './credit-note-bas.ts';
import { setTaxSettings, taxSettingsOf, type SetTaxSettings } from './tax-settings.ts';

let f: LedgerFixture;

type Req = Omit<SetTaxSettings, 'companyId'>;
type Outcome = { code: string; message: string };

/** The settings API's order: the refusal check, then the save, in one tenant transaction. */
const checkAndSave = async (trx: Transaction<Database>, s: SetTaxSettings) => {
  await creditNoteBasRefusal(trx, s);
  return setTaxSettings(trx, s);
};

const outcome = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as Outcome,
  );

async function waitFor(cond: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor: condition not met');
}

/** Sessions of this test database waiting for an advisory lock. */
const advisoryWaiters = async () =>
  (
    await f.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    )
  ).rows[0]?.n ?? 0;

const storedRows = async (companyId: string) =>
  (
    await f.admin.query<{ effective_from: string; credit_note_bas: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, credit_note_bas
         FROM app.tax_settings WHERE company_id = $1 ORDER BY effective_from`,
      [companyId],
    )
  ).rows;

/**
 * Save `first` in a transaction held open after its check; while it is open, start `second`.
 * Returns once both transactions ended. `secondWaited` says whether the second one queued on an
 * advisory lock before the first committed.
 */
async function race(first: SetTaxSettings, second: SetTaxSettings) {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let checked!: () => void;
  const firstChecked = new Promise<void>((r) => {
    checked = r;
  });
  const t1 = outcome(
    f.inTenant(async (trx) => {
      await creditNoteBasRefusal(trx, first);
      checked();
      await gate;
      return setTaxSettings(trx, first);
    }),
  );
  await firstChecked;
  let settled = false;
  const t2 = outcome(f.inTenant((trx) => checkAndSave(trx, second))).finally(() => {
    settled = true;
  });
  // Either the second save ran to its end (no serialisation) or it queues behind the first.
  let secondWaited = false;
  await waitFor(async () => {
    if (settled) return true;
    secondWaited = (await advisoryWaiters()) > 0;
    return secondWaited;
  });
  release();
  return { first: await t1, second: await t2, secondWaited };
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000035701');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const q = (effectiveFrom: string, creditNoteBas?: 'net' | 'ato_adjustment'): Req => ({
  effectiveFrom,
  gstBasis: 'accrual',
  basFrequency: 'quarterly',
  ...(creditNoteBas ? { creditNoteBas } : {}),
});

describe('SS-PLAT-314: concurrent tax-settings saves of one company are serialised', () => {
  it('SS-PLAT-314 a save racing an uncommitted period-start change cannot add a mid-period change [T-0357]', async () => {
    const company = await f.addCompany('Race One Pty Ltd');
    // ato_adjustment from 1 Jul (a quarter start); net from 1 Aug would split Jul–Sep.
    const r = await race(
      { companyId: company, ...q('2026-07-01', 'ato_adjustment') },
      { companyId: company, ...q('2026-08-01', 'net') },
    );
    expect(r.first.code).toBe('accepted');
    // Without serialisation both rows are stored: a change on 1 Aug inside Jul–Sep.
    expect(await storedRows(company)).toEqual([
      { effective_from: '2026-07-01', credit_note_bas: 'ato_adjustment' },
    ]);
    expect(r.second.code).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(r.secondWaited).toBe(true);
  });

  it('SS-PLAT-314 the other order: a period-start change racing an uncommitted later row is refused for that row [T-0357]', async () => {
    const company = await f.addCompany('Race Two Pty Ltd');
    const r = await race(
      { companyId: company, ...q('2026-08-01', 'net') },
      { companyId: company, ...q('2026-07-01', 'ato_adjustment') },
    );
    expect(r.first.code).toBe('accepted');
    expect(await storedRows(company)).toEqual([
      { effective_from: '2026-08-01', credit_note_bas: 'net' },
    ]);
    expect(r.second.code).toBe('CREDIT_NOTE_BAS_NOT_PERIOD_START');
    expect(r.second.message).toMatch(/2026-08-01/);
    expect(r.secondWaited).toBe(true);
  });

  it('SS-PLAT-314 saves of different companies do not wait for each other [T-0357]', async () => {
    const one = await f.addCompany('Race Three Pty Ltd');
    const two = await f.addCompany('Race Four Pty Ltd');
    const r = await race(
      { companyId: one, ...q('2026-07-01', 'ato_adjustment') },
      { companyId: two, ...q('2026-08-01', 'net') },
    );
    expect(r).toEqual({
      first: { code: 'accepted', message: '' },
      second: { code: 'accepted', message: '' },
      secondWaited: false,
    });
    expect(await f.inTenant((trx) => taxSettingsOf(trx, two, '2026-08-01'))).toMatchObject({
      creditNoteBas: 'net',
    });
  });

  it('SS-PLAT-314 lf_app takes the lock with its existing privileges; no grant was added [T-0357]', async () => {
    const r = await f.admin.query<{ exec: boolean; upd: boolean }>(
      `SELECT has_function_privilege('lf_app', 'pg_catalog.pg_advisory_xact_lock(bigint)', 'EXECUTE') AS exec,
              has_table_privilege('lf_app', 'app.tax_settings', 'UPDATE') AS upd`,
    );
    expect(r.rows[0]).toEqual({ exec: true, upd: true });
  });
});
