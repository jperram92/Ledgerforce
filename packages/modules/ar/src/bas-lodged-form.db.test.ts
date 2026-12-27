/**
 * SS-PLAT-572 (T-0475, RQ-0269, DL-1813) — RED before the code; the code follows once T-0464 is
 * merged. Against a real PostgreSQL as lf_app.
 *
 * The reviewer's example (T-0457 accounting review 1 M2): a September decrease (GP-057b, net
 * 750.10, GST 75.01) is claimed with its note held. The BAS is reported at G18 825 and 1B 75; the
 * 0116 snapshot holds G1 −825.11 and 1A −75.01. When the lodgement is recorded, LedgerForce also
 * stores each presented label with its cents and in whole dollars (cents left out). The
 * preparation shows the whole dollars, the reconciliation explains the cents, and the amount owed
 * to or refunded by the ATO is given as lodged and in cents.
 *
 * Still to come with the code (after the T-0464 merge, plan accepted 2026-12-27):
 * - T-0464 statements store what the person entered;
 * - entered cents are asked about;
 * - old records are derived on read;
 * - a snapshot that presentBas refuses is shown, not an error.
 */
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
  decrease,
  issueAt,
  lodge,
  newHistoryBase,
  prepare,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const SEP: Period = ['2026-09-01', '2026-09-30'];
const base = newHistoryBase();
let h: History;

beforeAll(async () => {
  h = await startHistory(base, '01900000-0000-7000-8000-000000047501');
  const d = await decrease(h, '2026-09-20');
  await issueAt(h, d, '2026-09-21', at('2026-09-21'));
  await lodge(h, SEP, '2026-10-21');
}, 600_000);

afterAll(async () => {
  await closeHistories(base);
});

describe('SS-PLAT-572 a recorded BAS stores its labels with cents and in whole dollars [T-0475]', () => {
  it('stores each presented label, G7 and G18 included, with its cents and its whole dollars', async () => {
    const rows = await h.f.inTenant(
      async (trx) =>
        (
          await sql<{ label: string; presented: string; lodged: string }>`
            SELECT x.label, x.presented::text AS presented, x.lodged::text AS lodged
              FROM app.bas_lodgement_record_lodged_label x
              JOIN app.bas_lodgement l ON l.tenant_id = x.tenant_id AND l.id = x.lodgement_id
             WHERE l.company_id = ${h.f.companyId}::uuid AND l.period_from = '2026-09-01'
             ORDER BY x.label`.execute(trx)
        ).rows,
    );
    expect(rows).toHaveLength(14);
    expect(rows.find((r) => r.label === 'G18')).toEqual({
      label: 'G18',
      presented: '825.1100',
      lodged: '825.0000',
    });
    expect(rows.find((r) => r.label === '1B')).toEqual({
      label: '1B',
      presented: '75.0100',
      lodged: '75.0000',
    });
    expect(rows.find((r) => r.label === '1A')).toEqual({
      label: '1A',
      presented: '0.0000',
      lodged: '0.0000',
    });
  });

  it('the preparation gives the whole dollars, the snapshot says they are stored, and nothing is negative', async () => {
    const sep = await prepare(h, SEP);
    expect(sep.lodgedLabels).toMatchObject({ G18: '825.0000', '1B': '75.0000', G1: '0.0000' });
    expect(Object.values(sep.lodgedLabels).every((v) => !v.startsWith('-'))).toBe(true);
    expect(sep.snapshot?.lodgedLabels).toMatchObject({ G18: '825.0000', '1B': '75.0000' });
    expect(sep.snapshot?.lodgedLabelsSource).toBe('stored');
  });

  it('the reconciliation explains the cents of 1B, and the amount owed is given as lodged and in cents', async () => {
    const sep = await prepare(h, SEP);
    expect(sep.gstReconciliation).toMatchObject({
      lodged1B: '75.0000',
      centsLeftOut1B: '0.0100',
    });
    expect(sep.owedToAto).toEqual({
      lodged1A: '0.0000',
      lodged1B: '75.0000',
      netLodged: '-75.0000',
      netPrepared: '-75.0100',
      centsLeftOut: '0.0100',
      direction: 'refund',
    });
  });
});
