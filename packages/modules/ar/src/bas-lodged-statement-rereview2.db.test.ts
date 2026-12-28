/**
 * T-0464 accounting re-review 2 (`.agent/evidence/T-0464/accounting-review-2.md`; ADR-0140 A13,
 * DL-1807, DL-1808). Against a real PostgreSQL as lf_app; histories play on their true days. The
 * rule: a warning ends when its own remedy has been followed, and a correct BAS that followed
 * LedgerForce's advice never warns.
 *
 * - SS-PLAT-560 (R1, m3): the label check compares the GST (1A less 1B), not each label; when it
 *   differs it gives the amount, the direction and what to do if the BAS was wrong or if
 *   LedgerForce is; following either remedy ends it.
 * - SS-PLAT-561 (R2, R3, m4, m5): a later BAS that paid back a decrease claimed twice is recorded as
 *   such and settles the warning on all BASs; no text tells the preparer to add a decrease that
 *   another record claims; a BAS not yet lodged mentions an open double claim; a BAS not yet lodged
 *   says why a decrease it would carry is left out.
 * - SS-PLAT-562 (R4, m1, m2): REVISIONS_OUT_OF_ORDER ends when its remedy is followed; an answer
 *   survives an unrelated correction; a revision without labels does not show the old ones.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b).
 */
import { Money } from '@ledgerforce/shared/money';
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import {
  at,
  closeHistories,
  decreaseAt,
  find,
  ids,
  issueAt,
  lodgeAt,
  newHistoryBase,
  prepare,
  restate,
  restateAt,
  sale,
  startHistory,
  type History,
  type Period,
} from './testing/bas-history.ts';

const b = newHistoryBase();
afterAll(async () => {
  await closeHistories(b);
});
let k = 10;
const T = 400_000;
const start = () => startHistory(b, `01900000-0000-7000-8000-0000000472${String(k++)}`);
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
const JUL = M('07', '31');
const AUG = M('08', '31');
const SEP = M('09', '30');
const OCT = M('10', '31');
const c = (d: string) => [{ sourceId: d }];
const codes = async (x: History, p: Period) =>
  (await prepare(x, p)).lodgedBasWarnings.map((w) => w.code);
const messages = async (x: History, p: Period) =>
  (await prepare(x, p)).lodgedBasWarnings.map((w) => w.message).join('\n');
/** A label as the form takes it: dollars and cents (Money keeps four places). */
const money = (v: Decimal.Value) =>
  Money.of(new Decimal(v).toString(), 'AUD').toNumericString().slice(0, -2);
/** The labels LedgerForce prepares for a period now, as presented. */
const labelsOf = async (x: History, p: Period) => ({ ...(await prepare(x, p)).labels });

/** July claims a decrease of 20 Jul (note 25 Jul), recorded on its lodgement day; sales in July. */
const claimedJul = async () => {
  const x = await start();
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  const j = await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
  return { x, d, j: j.lodgement.lodgementId };
};

describe('SS-PLAT-560: the label check compares the GST and says what to do [T-0464 re-review 2 R1, m3]', () => {
  it(
    'R1: 1A 1,000.00 and 1B 75.01 lodged for LedgerForce 924.99 and 0.00 is the same GST: no warning',
    async () => {
      const { x, d, j } = await claimedJul();
      const lf = await labelsOf(x, JUL);
      await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: {
          G1: money(lf.G1),
          '1A': money(new Decimal(lf['1A']).plus('75.01')),
          '1B': '75.01',
        },
        reason: 'The decrease was reported at 1B',
      });
      expect(await codes(x, JUL)).not.toContain('STATEMENT_LABELS_DIFFER');
    },
    T,
  );

  it(
    'R1: a GST difference gives the amount, the direction and both next steps; each remedy ends it',
    async () => {
      const { x, d, j } = await claimedJul();
      const lf = await labelsOf(x, JUL);
      await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: {
          G1: money(lf.G1),
          '1A': money(new Decimal(lf['1A']).plus(10)),
          '1B': money(lf['1B']),
        },
        reason: 'As lodged',
      });
      const w = find((await prepare(x, JUL)).lodgedBasWarnings, 'STATEMENT_LABELS_DIFFER');
      expect(w).toHaveLength(1);
      const m = w[0]?.message ?? '';
      expect(m).toContain('$10.00');
      expect(m).toMatch(/over-paid/);
      expect(m).toMatch(/If the BAS as lodged was wrong/);
      expect(m).toMatch(/If LedgerForce's figures are wrong/);
      expect(m).toMatch(/report \$10\.00 less GST on a later BAS/);
      // m3: it says what it does not compare.
      expect(m).toMatch(/G and W labels are not compared/);
      // Follow "report $10.00 less GST on a later BAS and record that correction with that BAS".
      // August has a sale, so its 1A can carry $10.00 less.
      await sale(x, '2026-08-05', '1000.00');
      const a = await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'));
      const lfAug = await labelsOf(x, AUG);
      await restate(x, a.lodgement.lodgementId, {
        kind: 'entered',
        claimed: [],
        labels: {
          G1: money(lfAug.G1),
          '1A': money(new Decimal(lfAug['1A']).minus(10)),
          '1B': money(lfAug['1B']),
        },
        corrections: [{ kind: 'labels', sourceLodgementId: j, amount: '-10.00' }],
        reason: 'July over-reported 1A by $10.00, corrected here',
      });
      for (const p of [JUL, AUG, SEP])
        expect(await codes(x, p)).not.toContain('STATEMENT_LABELS_DIFFER');
    },
    T,
  );

  it(
    'R1: the other remedy, a revision with the right figures, ends it too',
    async () => {
      const { x, d, j } = await claimedJul();
      const lf = await labelsOf(x, JUL);
      await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: { '1A': money(new Decimal(lf['1A']).minus(10)), '1B': money(lf['1B']) },
        reason: 'As lodged',
      });
      expect(await messages(x, JUL)).toMatch(/under-paid/);
      await restate(x, j, {
        kind: 'revision',
        claimed: c(d),
        checked: c(d),
        revisedOn: '2026-12-01',
        labels: { '1A': money(lf['1A']), '1B': money(lf['1B']) },
        reason: 'Revised with the ATO',
      });
      expect(await codes(x, JUL)).not.toContain('STATEMENT_LABELS_DIFFER');
    },
    T,
  );
});

describe('SS-PLAT-561: double claims paid back, one claimer per text, later BASs told [T-0464 re-review 2 R2, R3, m4, m5]', () => {
  it(
    'R2: September pays back a decrease July and August both claimed; all three BASs and October are clear',
    async () => {
      const { x, d } = await claimedJul();
      const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'))).lodgement.lodgementId;
      await restate(x, a, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'Both claimed',
      });
      for (const p of [JUL, AUG]) expect(await codes(x, p)).toContain('DECREASE_CLAIMED_TWICE');
      // m4: a BAS not yet lodged mentions the open double claim.
      const sepW = find((await prepare(x, SEP)).lodgedBasWarnings, 'DECREASE_CLAIMED_TWICE');
      expect(sepW).toHaveLength(1);
      expect(sepW[0]?.message).toMatch(/pay back \$75\.01 \(one claim\) on the next BAS you lodge/);
      expect(ids(sepW[0])).toEqual([d]);
      // Follow it: September reports 75.01 more GST and records the paid-back claim.
      const s = (await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'))).lodgement.lodgementId;
      const lf = await labelsOf(x, SEP);
      await restate(x, s, {
        kind: 'entered',
        claimed: [],
        labels: {
          G1: money(lf.G1),
          '1A': money(new Decimal(lf['1A']).plus('75.01')),
          '1B': money(lf['1B']),
        },
        corrections: [{ kind: 'double_claim', sourceLodgementId: a, sourceId: d, amount: '75.01' }],
        reason: 'Paid back the double claim of the RH-1 decrease',
      });
      for (const p of [JUL, AUG, SEP, OCT]) {
        const cs = await codes(x, p);
        expect(cs).not.toContain('DECREASE_CLAIMED_TWICE');
        expect(cs).not.toContain('STATEMENT_LABELS_DIFFER');
      }
    },
    T,
  );

  it(
    'R3: after following "add $75.01 to 1B", no text tells anyone to add it again; one message names the record to correct',
    async () => {
      // July claimed it; its revision without the claim was recorded after August's lodgement day
      // and before August was recorded: August's stored claim rests on a later record.
      const { x, d, j } = await claimedJul();
      await restateAt(
        x,
        j,
        { kind: 'revision', claimed: [], revisedOn: '2026-09-23', reason: 'Claim taken out' },
        at('2026-09-24'),
      );
      const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-09-26'))).lodgement.lodgementId;
      const advice = await messages(x, SEP);
      expect(advice).toMatch(/add \$75\.01 to 1B on this BAS/);
      // Follow it: September claims it, with 75.01 more at 1B, the answer checked.
      const s = (await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'))).lodgement.lodgementId;
      const lf = await labelsOf(x, SEP);
      await restate(x, s, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: {
          G1: money(lf.G1),
          '1A': money(lf['1A']),
          '1B': money(new Decimal(lf['1B']).plus('75.01')),
        },
        reason: 'Claimed as advised',
      });
      for (const p of [AUG, SEP, OCT]) {
        const m = await messages(x, p);
        expect(m).not.toMatch(/may never have been claimed/);
        expect(m).not.toMatch(/add \$75\.01/);
      }
      expect(await codes(x, SEP)).not.toContain('STATEMENT_LABELS_DIFFER');
      const augW = find((await prepare(x, AUG)).lodgedBasWarnings, 'DECREASE_CLAIMED_TWICE');
      expect(augW).toHaveLength(1);
      expect(augW[0]?.message).toMatch(
        /If the BAS for August 2026 did not claim it, correct its record/,
      );
      // Follow that: August's record corrected, the decrease answered as not claimed.
      await restate(x, a, {
        kind: 'correction',
        claimed: [],
        checked: c(d),
        reason: 'August did not claim it',
      });
      for (const p of [AUG, SEP, OCT]) {
        const cs = await codes(x, p);
        expect(cs).not.toContain('DECREASE_CLAIMED_TWICE');
        expect(cs).not.toContain('STORED_CLAIM_AFTER_LODGEMENT_DAY');
      }
    },
    T,
  );

  it(
    'm5: an unrecorded August says why the July decrease it would carry is left out: September claimed it',
    async () => {
      const x = await start();
      const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
      await lodgeAt(x, JUL, '2026-08-02', at('2026-08-02'));
      await issueAt(x, d, '2026-08-10', at('2026-08-10'));
      const s = (await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'))).lodgement.lodgementId;
      await restate(x, s, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        reason: 'Claimed in September',
      });
      const w = find((await prepare(x, AUG)).lodgedBasWarnings, 'CLAIMED_IN_ANOTHER_BAS');
      expect(w).toHaveLength(1);
      expect(ids(w[0])).toEqual([d]);
      expect(w[0]?.from).toBe(SEP[0]);
    },
    T,
  );
});

describe('SS-PLAT-562: remedies end warnings; answers and labels survive later versions [T-0464 re-review 2 R4, m1, m2]', () => {
  it(
    'R4: revisions of 1 Dec then 10 Sep warn; recording the 1 Dec revision again ends it',
    async () => {
      const { x, d, j } = await claimedJul();
      const rev = (revisedOn: string, latestConfirmed?: boolean) =>
        restate(x, j, {
          kind: 'revision',
          claimed: c(d),
          checked: c(d),
          revisedOn,
          reason: `Revised on ${revisedOn}`,
          ...(latestConfirmed === undefined ? {} : { latestConfirmed }),
        });
      await rev('2026-12-01');
      await rev('2026-09-10');
      expect(await messages(x, JUL)).toMatch(/record it again as a revision/);
      await rev('2026-12-01');
      expect(await codes(x, JUL)).not.toContain('REVISIONS_OUT_OF_ORDER');
    },
    T,
  );

  it(
    "R4: if 10 Sep is the ATO's latest, a checked answer settles it",
    async () => {
      const { x, d, j } = await claimedJul();
      const rev = (revisedOn: string, latestConfirmed?: boolean) =>
        restate(x, j, {
          kind: 'revision',
          claimed: c(d),
          checked: c(d),
          revisedOn,
          reason: `Revised on ${revisedOn}`,
          ...(latestConfirmed === undefined ? {} : { latestConfirmed }),
        });
      await rev('2026-12-01');
      await rev('2026-09-10');
      expect(await messages(x, JUL)).toMatch(/is the latest the ATO holds/);
      await rev('2026-09-10', true);
      expect(await codes(x, JUL)).not.toContain('REVISIONS_OUT_OF_ORDER');
    },
    T,
  );

  it(
    'm1: an answer survives a later typo correction that does not repeat it',
    async () => {
      const x = await start();
      const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
      await lodgeAt(x, JUL, '2026-08-02', at('2026-08-02'));
      await issueAt(x, d, '2026-08-10', at('2026-08-10'));
      await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'));
      const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-10-25'))).lodgement.lodgementId;
      await restate(x, a, { kind: 'entered', claimed: [], checked: c(d), reason: 'checked' });
      for (const p of [AUG, SEP]) expect(await messages(x, p)).not.toMatch(/cannot rely/);
      await restate(x, a, { kind: 'correction', claimed: [], reason: 'Reference typo' });
      for (const p of [AUG, SEP]) expect(await messages(x, p)).not.toMatch(/cannot rely/);
    },
    T,
  );

  it(
    'm2: a revision sent without labels shows none; a correction without labels keeps them',
    async () => {
      const { x, d, j } = await claimedJul();
      const e = await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: { '1A': '924.99', '1B': '0.00' },
        reason: 'As lodged',
      });
      expect(e.labels?.['1A']).toBe('924.9900');
      const r = await restate(x, j, {
        kind: 'revision',
        claimed: c(d),
        checked: c(d),
        revisedOn: '2026-12-01',
        reason: 'Revised; labels not to hand',
      });
      expect(r.labels).toBeNull();
      const k2 = await restate(x, j, {
        kind: 'entered',
        claimed: c(d),
        checked: c(d),
        labels: { '1A': '924.99' },
        reason: 'Entered again',
      });
      expect(k2.labels?.['1A']).toBe('924.9900');
      const corr = await restate(x, j, {
        kind: 'correction',
        claimed: c(d),
        checked: c(d),
        reason: 'Day typo',
      });
      expect(corr.labels?.['1A']).toBe('924.9900');
    },
    T,
  );
});

describe('SS-PLAT-561: an included correction is stored only with its statement and never changes [T-0464 re-review 2 R2]', () => {
  it(
    'a correction cannot be added to a stored statement, nor changed or removed, even by the table owner',
    async () => {
      const { x, j } = await claimedJul();
      const a = (await lodgeAt(x, AUG, '2026-09-21', at('2026-09-21'))).lodgement.lodgementId;
      const s = await restate(x, a, {
        kind: 'entered',
        claimed: [],
        labels: { '1A': '0.00' },
        corrections: [{ kind: 'labels', sourceLodgementId: j, amount: '-10.00' }],
        reason: 'July over-reported 1A by $10.00',
      });
      expect(s.corrections).toEqual([{ kind: 'labels', sourceLodgementId: j, amount: '-10.0000' }]);
      // As lf_app: a second correction for the stored statement is refused.
      await expect(
        x.f.inTenant((trx) =>
          sql`INSERT INTO app.bas_lodgement_included_correction
                (company_id, lodgement_id, record_id, source_lodgement_id, item_key, amount)
              VALUES (${x.f.companyId}::uuid, ${a}::uuid, ${s.snapshotId}::uuid, ${j}::uuid,
                      ${`decrease:single_supply_variation:${s.snapshotId}`}, 1)`.execute(trx),
        ),
      ).rejects.toThrow(/already stored complete/);
      const t = 'app.bas_lodgement_included_correction';
      await expect(
        x.f.admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [x.f.tenantId]),
      ).rejects.toThrow();
      await expect(
        x.f.admin.query(`UPDATE ${t} SET amount = 1 WHERE tenant_id = $1`, [x.f.tenantId]),
      ).rejects.toThrow();
    },
    T,
  );
});
