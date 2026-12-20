/**
 * SS-PLAT-402 — a BAS lodgement is recorded once per company and BAS period, after the period end
 * and not later than today in the company's report time zone; a repeat with the same day is a
 * replay, another day is ALREADY_LODGED, an overlapping period PERIOD_OVERLAPS_LODGEMENT; the record
 * is immutable and tenant-isolated (T-0419, RQ-0247, DL-1562, ADR-0140 amendment A2). Against a
 * real PostgreSQL as lf_app. Nothing posts.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { basLodgementFor, recordBasLodgement } from './bas-lodgement.ts';

let f: LedgerFixture;
let other: LedgerFixture;
let owner = '';

const record = (
  q: { from: string; to: string; lodgedOn: string; reference?: string },
  fx: LedgerFixture = f,
) =>
  fx.inTenant((trx) =>
    recordBasLodgement(trx, {
      companyId: fx.companyId,
      ...q,
      ...(fx === f ? { recordedBy: owner } : {}),
    }),
  );

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => ({ code: 'accepted', message: '' }),
    (e: unknown) => e as { code: string; message: string },
  );

const days = () =>
  f.inTenant(
    async (trx) =>
      (
        await sql<{ today: string; tomorrow: string }>`
          SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS today,
                 to_char((now() AT TIME ZONE app.sod_report_timezone())::date + 1, 'YYYY-MM-DD')
                   AS tomorrow`.execute(trx)
      ).rows[0] ?? { today: '', tomorrow: '' },
  );

const count = (fx: LedgerFixture = f) =>
  fx.inTenant(
    async (trx) =>
      (await sql<{ c: number }>`SELECT count(*)::int AS c FROM app.bas_lodgement`.execute(trx))
        .rows[0]?.c,
  );

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000041901');
  other = await createLedgerFixture('01900000-0000-7000-8000-000000041902', { tdb: f.tdb });
  owner = await f.addUser('owner');
}, 180_000);

afterAll(async () => {
  await (other as LedgerFixture | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-402: a BAS lodgement is recorded once per period and never changes [T-0419]', () => {
  it('records the lodgement of a period and reads it back; a repeat with the same day replays', async () => {
    const l = await record({
      from: '2026-10-01',
      to: '2026-10-31',
      lodgedOn: '2026-11-21',
      reference: 'ATO receipt 4711',
    });
    expect(l).toMatchObject({
      companyId: f.companyId,
      from: '2026-10-01',
      to: '2026-10-31',
      lodgedOn: '2026-11-21',
      reference: 'ATO receipt 4711',
      recordedBy: owner,
      replayed: false,
    });
    const again = await record({ from: '2026-10-01', to: '2026-10-31', lodgedOn: '2026-11-21' });
    expect(again).toMatchObject({ lodgementId: l.lodgementId, replayed: true });
    const read = await f.inTenant((trx) =>
      basLodgementFor(trx, { companyId: f.companyId, from: '2026-10-01', to: '2026-10-31' }),
    );
    expect(read).toMatchObject({ lodgementId: l.lodgementId, lodgedOn: '2026-11-21' });
    expect(
      await f.inTenant((trx) =>
        basLodgementFor(trx, { companyId: f.companyId, from: '2026-11-01', to: '2026-11-30' }),
      ),
    ).toBeNull();
    expect(await count()).toBe(1);
  });

  it('refuses another day for a lodged period, an overlapping period, a day in or before the period and a future day', async () => {
    const { today, tomorrow } = await days();
    const cases: [Parameters<typeof record>[0], string][] = [
      [{ from: '2026-10-01', to: '2026-10-31', lodgedOn: '2026-11-22' }, 'ALREADY_LODGED'],
      [{ from: '2026-10-01', to: '2026-11-30', lodgedOn: today }, 'PERIOD_OVERLAPS_LODGEMENT'],
      [{ from: '2026-09-15', to: '2026-10-14', lodgedOn: today }, 'PERIOD_OVERLAPS_LODGEMENT'],
      [{ from: '2026-11-01', to: '2026-11-30', lodgedOn: '2026-11-30' }, 'INVALID_LODGEMENT'],
      [{ from: '2026-11-01', to: '2026-11-30', lodgedOn: '2026-11-15' }, 'INVALID_LODGEMENT'],
      [{ from: '2026-11-01', to: '2026-11-30', lodgedOn: tomorrow }, 'INVALID_LODGEMENT'],
      [{ from: '2026-11-01', to: '2026-11-30', lodgedOn: '2026-12-32' }, 'INVALID_LODGEMENT'],
      [{ from: '2026-11-30', to: '2026-11-01', lodgedOn: today }, 'INVALID_PERIOD'],
    ];
    for (const [q, code] of cases) {
      const r = await refusal(record(q));
      expect([q, r.code]).toEqual([q, code]);
    }
    const future = await refusal(
      record({ from: '2026-11-01', to: '2026-11-30', lodgedOn: tomorrow }),
    );
    expect(future.message).toContain(`later than today ${today}`);
    expect(await count()).toBe(1);
  });

  it('UPDATE and DELETE of a lodgement raise, for lf_app and for the table owner', async () => {
    const upd = await refusal(
      f.inTenant((trx) => sql`UPDATE app.bas_lodgement SET lodged_on = '2026-11-22'`.execute(trx)),
    );
    expect(upd.code).not.toBe('accepted');
    const del = await refusal(f.inTenant((trx) => sql`DELETE FROM app.bas_lodgement`.execute(trx)));
    expect(del.code).not.toBe('accepted');
    // The owner bypasses grants (not RLS on a superuser pool): the trigger still refuses.
    await expect(
      f.admin.query(`UPDATE app.bas_lodgement SET reference = 'changed'`),
    ).rejects.toThrow();
    await expect(f.admin.query(`DELETE FROM app.bas_lodgement`)).rejects.toThrow();
    expect(await count()).toBe(1);
  });

  it('another tenant neither sees the lodgement nor is blocked by it', async () => {
    expect(await count(other)).toBe(0);
    expect(
      await other.inTenant((trx) =>
        basLodgementFor(trx, { companyId: f.companyId, from: '2026-10-01', to: '2026-10-31' }),
      ),
    ).toBeNull();
    const l = await record({ from: '2026-10-01', to: '2026-10-31', lodgedOn: '2026-11-25' }, other);
    expect(l).toMatchObject({ lodgedOn: '2026-11-25', replayed: false, recordedBy: null });
    expect(await count(other)).toBe(1);
    expect(await count()).toBe(1);
  });
});
