/**
 * SS-PLAT-530..SS-PLAT-533 — T-0464 (ADR-0140 A10, RQ-0257, DL-1739, DL-1740). Against a real
 * PostgreSQL as lf_app; histories play on their true days.
 *
 * A lodgement statement records what a lodged BAS actually reported when it differs from the
 * stored snapshot: `entered` (as lodged), `revision` (revised with the ATO on a day) or
 * `correction` (a mistyped record). Statements are append-only; the latest is the lodgement's
 * effective record, and carry-forward and the lodged-BAS warnings follow it.
 *
 * - SS-PLAT-530 (AC-0, M4): a revision of July that leaves the decrease out releases it; August
 *   carries it; the original snapshot stays readable as superseded; a mistyped lodgement day and a
 *   wrong confirmation are corrected the same way.
 * - SS-PLAT-531 (AC-2, S3): entered labels and claims are stored; September entered as claiming
 *   nothing makes October carry the decrease.
 * - SS-PLAT-532 (AC-4): STORED_CLAIM_AFTER_LODGEMENT_DAY stays on every later BAS until an entered
 *   record settles it; settling in the right order lets a later BAS store the claim made by hand.
 * - SS-PLAT-533: refusals (reason, revision day, correction day, a decrease already claimed, not a
 *   candidate), replay, and immutability of the statement rows.
 *
 * Nothing posts beyond the Approved goldens the fixtures use (GP-040a, GP-057b, GP-060 measure).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LodgedBasError } from './bas-lodged-snapshot.ts';
import { lodgedBasStatementCandidates } from './bas-lodged-statement.ts';
import {
  at,
  closeHistories,
  confirm,
  contractDecreasesAt,
  decreaseAt,
  find,
  ids,
  issueAt,
  lodge,
  lodgeAt,
  lodgeWithoutSnapshot,
  newHistoryBase,
  noteNumber,
  prepare,
  restate,
  startHistory,
  todayOf,
  type History,
  type Period,
} from './testing/bas-history.ts';

const JUL: Period = ['2026-07-01', '2026-07-31'];
const AUG: Period = ['2026-08-01', '2026-08-31'];
const SEP: Period = ['2026-09-01', '2026-09-30'];
const OCT: Period = ['2026-10-01', '2026-10-31'];
const NOV: Period = ['2026-11-01', '2026-11-30'];
const tenant = (n: number) => `01900000-0000-7000-8000-0000000464${String(n)}`;
const STALE = 'STORED_CLAIM_AFTER_LODGEMENT_DAY';
const carried = (p: { carriedIn: readonly { sourceId: string }[] }) =>
  p.carriedIn.map((m) => m.sourceId);

const b = newHistoryBase();
let n = 10;
const fresh = async (): Promise<History> => startHistory(b, tenant(++n));

beforeAll(async () => {
  await todayOf(await startHistory(b, tenant(10)));
}, 300_000);

afterAll(async () => {
  await closeHistories(b);
});

/** July claims the decrease: note held before July is lodged and recorded on time. */
async function julyClaims(x: History) {
  const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
  await issueAt(x, d, '2026-07-25', at('2026-07-25'));
  const jul = await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
  expect(
    (jul.snapshot?.decreases ?? [])
      .filter((m) => m.treatment === 'claimed_in_period')
      .map((m) => m.sourceId),
  ).toEqual([d]);
  return { d, julyId: jul.lodgement.lodgementId };
}

describe('SS-PLAT-530: a revision or a correction supersedes the stored record and releases a claim (AC-0, M4) [T-0464]', () => {
  it('a revision of July that leaves the decrease out releases it to August; the original stays as superseded', async () => {
    const x = await fresh();
    const { d, julyId } = await julyClaims(x);
    expect(carried(await prepare(x, AUG))).toEqual([]);
    const r = await restate(x, julyId, {
      kind: 'revision',
      revisedOn: '2026-09-10',
      claimed: [],
      reason: 'Revised with the ATO: the adjustment note was not held',
    });
    expect(r.replayed).toBe(false);
    expect(r.origin).toBe('revision');
    expect(r.version).toBe(1);
    expect(r.revisedOn).toBe('2026-09-10');
    expect(r.decreases.filter((m) => m.treatment !== 'excluded')).toEqual([]);
    expect(r.decreases.map((m) => [m.sourceId, m.treatment])).toEqual([[d, 'excluded']]);
    // Labels not given: none are stored (accounting review 1 M5, ADR-0140 A11): the figures stored
    // at lodgement are LedgerForce's preparation, never kept as "lodged".
    expect(r.labels).toBeNull();
    expect(r.history[0]?.labels).not.toBeNull();
    // The original snapshot stays readable, superseded.
    expect(r.history.map((h) => [h.version, h.origin, h.superseded])).toEqual([
      [0, 'at_lodgement', true],
      [1, 'revision', false],
    ]);
    const julPage = await prepare(x, JUL);
    expect(julPage.snapshot?.origin).toBe('revision');
    // August, not yet lodged, carries it.
    expect(carried(await prepare(x, AUG))).toEqual([d]);
    // Recording August stores the claim, although July's superseded snapshot still lists it
    // (stored as a statement of origin at_lodgement, version 1).
    const aug = await lodge(x, AUG, '2026-09-21');
    expect(aug.snapshot?.origin).toBe('at_lodgement');
    expect(aug.snapshot?.version).toBe(1);
    expect(
      (aug.snapshot?.decreases ?? [])
        .filter((m) => m.treatment === 'carried_in')
        .map((m) => m.sourceId),
    ).toEqual([d]);
    expect(carried(await prepare(x, SEP))).toEqual([]);
  });

  it('a mistyped lodgement day is corrected; the preparation holds notes as at the corrected day', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    // Lodged on 21 August, but recorded as lodged on 2 August (mistyped), before the note.
    const jul = await lodgeAt(x, JUL, '2026-08-02', at('2026-08-21'));
    await issueAt(x, d, '2026-08-10', at('2026-08-10'));
    expect(carried(await prepare(x, AUG))).toEqual([d]);
    const r = await restate(x, jul.lodgement.lodgementId, {
      kind: 'correction',
      lodgedOn: '2026-08-21',
      claimed: [{ sourceId: d }],
      reason: 'Lodgement day mistyped; the BAS claimed the decrease',
    });
    expect(r.lodgedOn).toBe('2026-08-21');
    expect((await prepare(x, JUL)).lodgement?.lodgedOn).toBe('2026-08-21');
    expect(carried(await prepare(x, AUG))).toEqual([]);
  });

  it('a wrong confirmation is corrected: the decrease ticked by mistake is released', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await issueAt(x, d, '2026-07-25', at('2026-07-25'));
    const jul = await lodgeWithoutSnapshot(x, JUL, '2026-08-21');
    await confirm(x, jul.lodgementId, [d]);
    expect(carried(await prepare(x, AUG))).toEqual([]);
    const r = await restate(x, jul.lodgementId, {
      kind: 'correction',
      claimed: [],
      reason: 'Ticked by mistake on the confirmation form',
    });
    expect(r.history.map((h) => [h.version, h.origin, h.superseded])).toEqual([
      [0, 'preparer_confirmed', true],
      [1, 'correction', false],
    ]);
    expect(carried(await prepare(x, AUG))).toEqual([d]);
  });
});

describe('SS-PLAT-531: entered labels and claims are stored and carry-forward follows them (AC-2, S3) [T-0464]', () => {
  it('September entered as claiming nothing (it was lodged at 0.00) makes October carry the decrease', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    // August and September are lodged; both recorded later, in order. One of them is stored as
    // claiming the decrease (the stored claims are LedgerForce's preparation when recorded),
    // although the BAS as lodged did not claim it (ADR-0140 A7, S3).
    await lodge(x, AUG, '2026-09-21');
    const sep = await lodge(x, SEP, '2026-10-21');
    const aug = await prepare(x, AUG);
    const augClaims = (aug.snapshot?.decreases ?? []).filter((m) => m.treatment !== 'excluded');
    const sepClaims = (sep.snapshot?.decreases ?? []).filter((m) => m.treatment !== 'excluded');
    expect([...augClaims, ...sepClaims].map((m) => m.sourceId)).toEqual([d]);
    const holder =
      augClaims.length > 0 ? (aug.lodgement?.lodgementId ?? '') : sep.lodgement.lodgementId;
    expect(carried(await prepare(x, OCT))).toEqual([]);
    // Review 1 B1: labels as presented on the BAS, in dollars and cents.
    const labels = Object.fromEntries(
      Object.entries({ ...(sep.snapshot?.presentedLabels ?? {}), '1B': '0.00' }).map(([k, v]) => [
        k,
        v.replace(/^(\d+\.\d{2})\d*$/, '$1'),
      ]),
    );
    const r = await restate(x, holder, {
      kind: 'entered',
      claimed: [],
      labels,
      reason: 'The BAS was lodged at 0.00 for 1B',
    });
    expect(r.origin).toBe('entered');
    expect(r.labels?.['1B']).toBe('0.0000');
    expect(r.labelForm).toBe('presented');
    expect(carried(await prepare(x, OCT))).toEqual([d]);
  });
});

describe('SS-PLAT-532: the stored-claim warning stays on every later BAS until an entered record settles it (AC-4) [T-0464]', () => {
  it('after a batch, the warning shows on October and November too; entering August settles it, then September stores the claim made by hand', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await prepare(x, JUL, '2026-08-21');
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    await prepare(x, AUG, '2026-09-21');
    // July and August recorded in one batch on 5 October: August is stored as claiming it.
    const jul = await lodgeAt(x, JUL, '2026-08-21', at('2026-10-05'));
    const aug = await lodgeAt(x, AUG, '2026-09-21', at('2026-10-05', 1));
    expect(jul.snapshot).not.toBeNull();
    expect(
      (aug.snapshot?.decreases ?? [])
        .filter((m) => m.treatment !== 'excluded')
        .map((m) => m.sourceId),
    ).toEqual([d]);
    // September warns, is lodged at 0.00 in LedgerForce's figures (the preparer added the
    // decrease to 1B by hand) and recorded on time.
    expect(ids(find((await prepare(x, SEP, '2026-10-21')).lodgedBasWarnings, STALE)[0])).toEqual([
      d,
    ]);
    const sep = await lodgeAt(x, SEP, '2026-10-21', at('2026-10-21'));
    // Until settled, later BASs keep the warning.
    expect(ids(find((await prepare(x, OCT)).lodgedBasWarnings, STALE)[0])).toEqual([d]);
    expect(ids(find((await prepare(x, NOV)).lodgedBasWarnings, STALE)[0])).toEqual([d]);
    // (Review 1 M4: September could store the claim now, as a recorded double claim that warns on
    // both BASs; bas-lodged-statement-review.db.test.ts covers it.)
    // August as lodged did not claim it: entered with that answer, the warning is settled (an
    // answer is needed: review 1 M3).
    await restate(x, aug.lodgement.lodgementId, {
      kind: 'entered',
      claimed: [],
      checked: [{ sourceId: d }],
      reason: 'August was lodged without the decrease',
    });
    expect(find((await prepare(x, OCT)).lodgedBasWarnings, STALE)).toEqual([]);
    expect(find((await prepare(x, AUG)).lodgedBasWarnings, STALE)).toEqual([]);
    // Nothing claims it now, so October would carry it; September did claim it by hand.
    expect(carried(await prepare(x, OCT))).toEqual([d]);
    const r = await restate(x, sep.lodgement.lodgementId, {
      kind: 'entered',
      claimed: [{ sourceId: d }],
      reason: 'Added to 1B by hand',
    });
    expect(r.decreases.filter((m) => m.treatment === 'carried_in').map((m) => m.sourceId)).toEqual([
      d,
    ]);
    expect(carried(await prepare(x, OCT))).toEqual([]);
    expect(find((await prepare(x, OCT)).lodgedBasWarnings, STALE)).toEqual([]);
  });
});

describe('SS-PLAT-532: an entered record that shows the claim ends the repeated warning (ADR-0140 A9, review V1) [T-0464, T-0488]', () => {
  it('August entered as claiming the decrease: October and November stop warning and nothing is carried', async () => {
    const x = await fresh();
    const d = await decreaseAt(x, '2026-07-20', at('2026-07-20'));
    await issueAt(x, d, '2026-08-25', at('2026-08-25'));
    // July, August and September lodged on time, recorded late in one batch (the review's history).
    await lodgeAt(x, JUL, '2026-08-21', at('2026-10-25'));
    const aug = await lodgeAt(x, AUG, '2026-09-21', at('2026-10-25', 1));
    await lodgeAt(x, SEP, '2026-10-21', at('2026-10-25', 2));
    expect(ids(find((await prepare(x, OCT)).lodgedBasWarnings, STALE)[0])).toEqual([d]);
    expect(ids(find((await prepare(x, NOV)).lodgedBasWarnings, STALE)[0])).toEqual([d]);
    await restate(x, aug.lodgement.lodgementId, {
      kind: 'entered',
      claimed: [{ sourceId: d }],
      checked: [{ sourceId: d }],
      reason: 'Checked the August BAS as lodged: it claimed the decrease',
    });
    for (const p of [AUG, SEP, OCT, NOV]) {
      expect(find((await prepare(x, p)).lodgedBasWarnings, STALE)).toEqual([]);
    }
    expect(carried(await prepare(x, OCT))).toEqual([]);
    expect(carried(await prepare(x, NOV))).toEqual([]);
  });
});

describe('SS-PLAT-533: statement refusals, replay and immutability [T-0464]', () => {
  it('refuses a missing reason, a revision without a day, a correction day before the period end, an unknown decrease; replays the same statement', async () => {
    const x = await fresh();
    const { d, julyId } = await julyClaims(x);
    const code = async (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => (e instanceof LodgedBasError ? e.code : String(e)),
      );
    expect(await code(restate(x, julyId, { kind: 'entered', claimed: [], reason: ' ' }))).toBe(
      'INVALID_STATEMENT',
    );
    expect(await code(restate(x, julyId, { kind: 'revision', claimed: [], reason: 'r' }))).toBe(
      'INVALID_STATEMENT',
    );
    expect(
      await code(
        restate(x, julyId, { kind: 'revision', revisedOn: '2026-08-01', claimed: [], reason: 'r' }),
      ),
    ).toBe('INVALID_STATEMENT');
    expect(
      await code(
        restate(x, julyId, {
          kind: 'correction',
          lodgedOn: '2026-07-31',
          claimed: [],
          reason: 'r',
        }),
      ),
    ).toBe('INVALID_STATEMENT');
    expect(
      await code(
        restate(x, julyId, {
          kind: 'entered',
          claimed: [{ sourceId: '01900000-0000-7000-8000-000000000999' }],
          reason: 'r',
        }),
      ),
    ).toBe('NOT_A_CANDIDATE');
    expect(
      await code(
        restate(x, '01900000-0000-7000-8000-000000000998', {
          kind: 'entered',
          claimed: [],
          reason: 'r',
        }),
      ),
    ).toBe('UNKNOWN_LODGEMENT');
    const first = await restate(x, julyId, {
      kind: 'entered',
      claimed: [{ sourceId: d }],
      reason: 'As lodged',
    });
    expect(first.replayed).toBe(false);
    const again = await restate(x, julyId, {
      kind: 'entered',
      claimed: [{ sourceId: d }],
      reason: 'As lodged',
    });
    expect(again.replayed).toBe(true);
    expect(again.version).toBe(first.version);
  });

  it('statement rows cannot be changed or removed, even by the table owner', async () => {
    const x = await fresh();
    const { julyId } = await julyClaims(x);
    // Labels given, so every statement table has a row to protect.
    await restate(x, julyId, {
      kind: 'entered',
      claimed: [],
      labels: { '1A': '0.00' },
      reason: 'As lodged',
    });
    for (const t of [
      'app.bas_lodgement_statement',
      'app.bas_lodgement_statement_label',
      'app.bas_lodgement_statement_decrease',
    ]) {
      await expect(
        x.f.admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [x.f.tenantId]),
      ).rejects.toThrow();
      await expect(
        x.f.admin.query(`UPDATE ${t} SET tenant_id = tenant_id WHERE tenant_id = $1`, [
          x.f.tenantId,
        ]),
      ).rejects.toThrow();
    }
  });
});

describe('SS-PLAT-534: the statement form names a decrease the way the warnings do (T-0488 DL-1755) [T-0464]', () => {
  it('two decreases with one reference on one day carry their adjustment note numbers; a lone decrease is named by reference and date', async () => {
    const x = await fresh();
    const {
      reference,
      ids: [first = '', second = ''],
    } = await contractDecreasesAt(x, [
      ['2026-07-20', '9249.90', at('2026-07-20')],
      ['2026-07-20', '8499.80', at('2026-07-20', 1)],
    ]);
    const lone = await decreaseAt(x, '2026-07-22', at('2026-07-22'));
    for (const d of [first, second, lone]) await issueAt(x, d, '2026-07-25', at('2026-07-25'));
    const jul = await lodgeAt(x, JUL, '2026-08-21', at('2026-08-21'));
    const c = await x.f.inTenant((trx) =>
      lodgedBasStatementCandidates(trx, {
        companyId: x.f.companyId,
        lodgementId: jul.lodgement.lodgementId,
      }),
    );
    const of = (id: string) => c.find((m) => m.sourceId === id);
    expect(of(first)).toMatchObject({
      reference,
      adjustmentNoteNo: await noteNumber(x, first),
      sharesReferenceAndDate: true,
    });
    expect(of(second)).toMatchObject({
      reference,
      adjustmentNoteNo: await noteNumber(x, second),
      sharesReferenceAndDate: true,
    });
    expect(of(lone)).toMatchObject({
      adjustmentNoteNo: await noteNumber(x, lone),
      sharesReferenceAndDate: false,
    });
  });
});
