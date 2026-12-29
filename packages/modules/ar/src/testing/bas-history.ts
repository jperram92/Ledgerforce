/**
 * Test helpers for BAS lodgement histories (T-0457 re-review 3; ADR-0140 A7). One company per
 * history, created in a shared test database; GP-057b decreases (net 750.10, GST 75.01), adjustment
 * notes, preparations, lodgement records with and without snapshots, and confirmations. Used by
 * the hand-written re-review tests and by the model-based property test.
 */
import { generateFiscalYear } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { recordBasLodgement, setTaxSettings } from '@ledgerforce/tax';
import { sql } from 'kysely';
import { issueAdjustmentNote, type AdjustmentNoteSource } from '../adjustment-notes.ts';
import { confirmLodgedBasDecreases, recordLodgedBas } from '../bas-lodged-snapshot.ts';
import { recordLodgedBasStatement } from '../bas-lodged-statement.ts';
import { createSingleSupplyContract, recordSingleSupplyReceipt } from '../single-supply.ts';
import { cancelSingleSupply, refundCancelledSingleSupply } from '../single-supply-cancel.ts';
import { prepareSingleSupplyBas, type LodgedBasWarning } from '../single-supply-bas.ts';
import { recordSingleSupplyVariation } from '../single-supply-variation.ts';
import { seedBillableCustomers, seedBillingCompany } from './batch-fixture.ts';

export type Frequency = 'monthly' | 'quarterly' | 'annual';
export type Period = readonly [string, string];

export interface History {
  f: LedgerFixture;
  acme: string;
  owner: string;
  seq: number;
  /**
   * T-0464 re-review 4: the source type of the decreases the history claims and pays back
   * (`single_supply_variation` unless set; `single_supply_refund` on the cash basis).
   */
  decreaseType?: AdjustmentNoteSource;
}

/** The source type the history's decreases are stored under. */
const typeOf = (x: History) => x.decreaseType ?? 'single_supply_variation';

export interface HistoryBase {
  tdb: LedgerFixture['tdb'] | undefined;
  all: History[];
}

export const newHistoryBase = (): HistoryBase => ({ tdb: undefined, all: [] });

/** A company with the given BAS frequency settings, in tenant `...0457{n}` (n has 2 digits). */
export async function startHistory(
  b: HistoryBase,
  tenant: string,
  freqs: readonly (readonly [string, Frequency])[] = [['2026-07-01', 'monthly']],
  gstBasis: 'accrual' | 'cash' = 'accrual',
): Promise<History> {
  const f = await createLedgerFixture(tenant, b.tdb ? { tdb: b.tdb } : {});
  b.tdb ??= f.tdb;
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  const owner = await f.addUser('owner');
  await f.inTenant(async (trx) => {
    // T-0464 re-review 4: settings before the fixture's FY2027 need the fiscal year before it.
    if (freqs.some(([effectiveFrom]) => effectiveFrom < '2026-07-01')) {
      await generateFiscalYear(trx, { companyId: f.companyId, convention: 'AU', startYear: 2025 });
    }
    for (const [effectiveFrom, basFrequency] of freqs) {
      await setTaxSettings(trx, {
        companyId: f.companyId,
        effectiveFrom,
        gstBasis,
        basFrequency,
      });
    }
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  const x: History = { f, acme, owner, seq: 0 };
  b.all.push(x);
  return x;
}

export async function closeHistories(b: HistoryBase): Promise<void> {
  for (const x of b.all.reverse()) await x.f.close();
  b.all.length = 0;
}

/** Today in the company's report time zone. */
export const todayOf = (x: History): Promise<string> =>
  x.f.inTenant(
    async (trx) =>
      (
        await sql<{ d: string }>`
          SELECT to_char((now() AT TIME ZONE app.sod_report_timezone())::date, 'YYYY-MM-DD') AS d`.execute(
          trx,
        )
      ).rows[0]?.d ?? '',
  );

/** A GP-057b decrease: GST on 9,249.90 is 924.99, so the change is GST −75.01 (net −750.10). */
export async function decrease(
  x: History,
  variationDate: string,
  contractDate = '2026-07-01',
): Promise<string> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `RH-${String(n)}`,
      contractDate,
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `rh-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: contractDate,
      gross: '3300.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `rh-${String(n)}-r`,
    }),
  );
  const v = await x.f.inTenant((trx) =>
    recordSingleSupplyVariation(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      variationDate,
      variedNet: '9249.90',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `rh-vary-${String(n)}`,
      createdBy: x.owner,
    }),
  );
  return v.variationId;
}

export const issue = (x: History, sourceId: string, issueDate: string) =>
  x.f.inTenant((trx) =>
    issueAdjustmentNote(trx, {
      companyId: x.f.companyId,
      sourceType: typeOf(x),
      sourceId,
      issueDate,
      issuedBy: x.owner,
    }),
  );

export const prepare = (x: History, [from, to]: Period, asAt?: string) =>
  x.f.inTenant((trx) =>
    prepareSingleSupplyBas(trx, {
      companyId: x.f.companyId,
      from,
      to,
      ...(asAt === undefined ? {} : { asAt }),
    }),
  );

export const lodge = (x: History, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordLodgedBas(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

/** A lodgement recorded through the tax module alone: no snapshot (as before T-0457). */
export const lodgeWithoutSnapshot = (x: History, [from, to]: Period, lodgedOn: string) =>
  x.f.inTenant((trx) =>
    recordBasLodgement(trx, { companyId: x.f.companyId, from, to, lodgedOn, recordedBy: x.owner }),
  );

export const confirm = (x: History, lodgementId: string, claimed: readonly string[]) =>
  x.f.inTenant((trx) =>
    confirmLodgedBasDecreases(trx, {
      companyId: x.f.companyId,
      lodgementId,
      claimed: claimed.map((sourceId) => ({ sourceType: typeOf(x), sourceId })),
      confirmedBy: x.owner,
    }),
  );

/** A lodgement statement (T-0464): what the lodged BAS reported, a revision or a correction. */
export const restate = (
  x: History,
  lodgementId: string,
  s: {
    kind: 'entered' | 'revision' | 'correction';
    claimed: readonly { sourceId: string }[];
    reason: string;
    lodgedOn?: string;
    revisedOn?: string;
    labels?: Record<string, string>;
    /** Decreases the preparer answered (checked against the BAS as lodged); default none (a correction keeps the earlier answers). */
    checked?: readonly { sourceId: string }[];
    /** Revision: confirmed as lodged with the ATO (default true for a revision). */
    lodgedWithAto?: boolean;
    atoReference?: string;
    /**
     * Re-review 2 R2/R1 (ADR-0140 A13): GST of an earlier BAS this BAS paid back or corrected: a
     * decrease claimed twice (`double_claim`) or a label difference (`labels`).
     */
    corrections?: readonly (
      | { kind: 'double_claim'; sourceLodgementId: string; sourceId: string; amount: string }
      | { kind: 'labels'; sourceLodgementId: string; amount: string }
    )[];
    /** Re-review 2 R4: the preparer checked that this revision is the latest the ATO holds. */
    latestConfirmed?: boolean;
  },
) =>
  x.f.inTenant((trx) =>
    recordLodgedBasStatement(trx, {
      companyId: x.f.companyId,
      lodgementId,
      kind: s.kind,
      claimed: s.claimed.map((c) => ({
        sourceType: typeOf(x),
        sourceId: c.sourceId,
      })),
      reason: s.reason,
      ...(s.lodgedOn === undefined ? {} : { lodgedOn: s.lodgedOn }),
      ...(s.revisedOn === undefined ? {} : { revisedOn: s.revisedOn }),
      ...(s.labels === undefined ? {} : { labels: s.labels }),
      // Re-review 2 m1: left out, a correction keeps the answers of the version it corrects.
      ...(s.checked === undefined
        ? {}
        : {
            checked: s.checked.map((c) => ({
              sourceType: typeOf(x),
              sourceId: c.sourceId,
            })),
          }),
      ...(s.kind === 'revision' || s.lodgedWithAto !== undefined
        ? { lodgedWithAto: s.lodgedWithAto ?? true }
        : {}),
      ...(s.atoReference === undefined ? {} : { atoReference: s.atoReference }),
      ...(s.corrections === undefined
        ? {}
        : {
            corrections: s.corrections.map((c) =>
              c.kind === 'double_claim'
                ? {
                    kind: c.kind,
                    sourceLodgementId: c.sourceLodgementId,
                    sourceType: typeOf(x),
                    sourceId: c.sourceId,
                    amount: c.amount,
                  }
                : c,
            ),
          }),
      ...(s.latestConfirmed === undefined ? {} : { latestConfirmed: s.latestConfirmed }),
      recordedBy: x.owner,
    }),
  );

export const find = (ws: readonly LodgedBasWarning[], code: string) =>
  ws.filter((w) => w.code === code);
export const ids = (w: LodgedBasWarning | undefined) => (w?.decreases ?? []).map((m) => m.sourceId);

/**
 * A moment on `day` in the company's report time zone (Australia/Sydney in the fixture), `n`
 * minutes after 09:00: histories played on their true days order every record by these.
 */
export const at = (day: string, n = 0): string =>
  `${day} ${String(9 + Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:00 Australia/Sydney`;

/**
 * Test database only (ADR-0140 A8, re-review 4 T2): move when rows were recorded to `when`, so a
 * history plays on its true days. As the superuser with triggers off (the immutability triggers
 * would refuse it), in one statement per table; never used outside tests.
 */
async function moveRecordedAt(x: History, statements: readonly [string, readonly unknown[]][]) {
  const c = await x.f.admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    for (const [text, values] of statements) await c.query(text, [...values]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

/** An adjustment note issued on `issueDate` and recorded at `when`. */
export async function issueAt(x: History, sourceId: string, issueDate: string, when: string) {
  await issue(x, sourceId, issueDate);
  await moveRecordedAt(x, [
    [
      'UPDATE app.adjustment_note SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND source_id = $3::uuid',
      [when, x.f.companyId, sourceId],
    ],
  ]);
}

/**
 * A decrease (see `decrease`) recorded at `when`: its variation row, which A8 replays by. The
 * journal entry is left as posted (ledger tables are written only by the posting engine).
 */
export async function decreaseAt(
  x: History,
  variationDate: string,
  when: string,
  contractDate?: string,
) {
  const id = await decrease(x, variationDate, contractDate);
  await moveRecordedAt(x, [
    [
      'UPDATE app.single_supply_variation SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND id = $3::uuid',
      [when, x.f.companyId, id],
    ],
  ]);
  return id;
}

/**
 * T-0464 re-review 4: a cash-basis decrease, recorded at `when`: a contract paid 2,200.00 on
 * `contractDate`, cancelled with the refund undecided, then refunded on `refundDate` (GST 200.00,
 * GP-044d). Sets the history's decrease type to `single_supply_refund`; returns the contract id
 * (the refund's source id).
 */
export async function cashRefundAt(
  x: History,
  contractDate: string,
  refundDate: string,
  when: string,
): Promise<string> {
  const n = ++x.seq;
  x.decreaseType = 'single_supply_refund';
  const approver = await x.f.addUser('owner');
  const bank = x.f.acct['1010'] ?? '';
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `RC-${String(n)}`,
      contractDate,
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `rc-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: contractDate,
      gross: '2200.00',
      depositTo: { accountId: bank },
      idempotencyKey: `rc-${String(n)}-r`,
    }),
  );
  await x.f.inTenant((trx) =>
    cancelSingleSupply(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      cancelDate: refundDate,
      refund: 'undecided',
      reason: 'Customer cancelled the project',
      idempotencyKey: `rc-cancel-${String(n)}`,
      createdBy: x.owner,
    }),
  );
  await x.f.inTenant((trx) =>
    refundCancelledSingleSupply(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      refundDate,
      payFrom: { accountId: bank },
      reason: 'Refund of the money held',
      createdBy: x.owner,
      approvedBy: approver,
      idempotencyKey: `rc-refund-${String(n)}`,
    }),
  );
  await moveRecordedAt(x, [
    [
      'UPDATE app.single_supply_refund SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND contract_id = $3::uuid',
      [when, x.f.companyId, k.contractId],
    ],
  ]);
  return k.contractId;
}

/** A lodgement (lodged on `lodgedOn`) recorded with its snapshot at `when`. */
export async function lodgeAt(x: History, p: Period, lodgedOn: string, when: string) {
  const r = await lodge(x, p, lodgedOn);
  if (!r.lodgement.replayed) {
    await moveRecordedAt(x, [
      [
        'UPDATE app.bas_lodgement SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND id = $3::uuid',
        [when, x.f.companyId, r.lodgement.lodgementId],
      ],
      [
        'UPDATE app.bas_lodgement_snapshot SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND lodgement_id = $3::uuid',
        [when, x.f.companyId, r.lodgement.lodgementId],
      ],
    ]);
  }
  return r;
}

/**
 * Several decreases on ONE contract (T-0488 re-review 2, X1): each `[variationDate, variedNet,
 * when]` varies the contract down to `variedNet`, recorded at `when`. Returns the variation ids.
 * `reference` (re-review 3 Y1) gives the contract a reference another contract may already have:
 * references are not unique.
 */
export async function contractDecreasesAt(
  x: History,
  changes: readonly (readonly [string, string, string])[],
  reference = `RH-${String(x.seq + 1)}`,
): Promise<{ reference: string; ids: string[] }> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: x.owner,
      idempotencyKey: `rh-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `rh-${String(n)}-r`,
    }),
  );
  const ids: string[] = [];
  for (const [i, [variationDate, variedNet, when]] of changes.entries()) {
    const v = await x.f.inTenant((trx) =>
      recordSingleSupplyVariation(trx, {
        companyId: x.f.companyId,
        contractId: k.contractId,
        variationDate,
        variedNet,
        reason: 'Scope reduced at the customer request',
        idempotencyKey: `rh-vary-${String(n)}-${String(i)}`,
        createdBy: x.owner,
      }),
    );
    await moveRecordedAt(x, [
      [
        'UPDATE app.single_supply_variation SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND id = $3::uuid',
        [when, x.f.companyId, v.variationId],
      ],
    ]);
    ids.push(v.variationId);
  }
  return { reference, ids };
}

/**
 * T-0464 re-review 2: a sale on `date`: a single-supply contract of `net` (GST exclusive) and a
 * receipt on the same day (the GST of the whole supply is attributable then).
 */
export async function sale(x: History, date: string, net: string): Promise<void> {
  const n = ++x.seq;
  const k = await x.f.inTenant((trx) =>
    createSingleSupplyContract(trx, {
      companyId: x.f.companyId,
      partyId: x.acme,
      reference: `SL-${String(n)}`,
      contractDate: date,
      knownNet: net,
      confirmedBy: x.owner,
      idempotencyKey: `sl-contract-${String(n)}`,
    }),
  );
  await x.f.inTenant((trx) =>
    recordSingleSupplyReceipt(trx, {
      companyId: x.f.companyId,
      contractId: k.contractId,
      receiptDate: date,
      gross: '110.00',
      depositTo: { accountId: x.f.acct['1010'] ?? '' },
      idempotencyKey: `sl-${String(n)}-r`,
    }),
  );
}

/** The number of the adjustment note issued for a decrease (re-review 3 Y1). */
export async function noteNumber(x: History, sourceId: string): Promise<string> {
  const r = await x.f.inTenant((trx) =>
    sql<{ no: string }>`
      SELECT adjustment_note_no AS no FROM app.adjustment_note
       WHERE company_id = ${x.f.companyId}::uuid AND source_id = ${sourceId}::uuid`.execute(trx),
  );
  return r.rows[0]?.no ?? '';
}

/**
 * T-0464 model (DL-1741): a lodgement recorded without a snapshot and confirmed at once, both moved
 * to `when`; the confirmation stores `claimed`. Returns the lodgement id and the confirmed record.
 */
export async function lodgeConfirmedAt(
  x: History,
  p: Period,
  lodgedOn: string,
  claimed: readonly string[],
  when: string,
) {
  const l = await lodgeWithoutSnapshot(x, p, lodgedOn);
  const snapshot = await confirm(x, l.lodgementId, claimed);
  await moveRecordedAt(x, [
    [
      'UPDATE app.bas_lodgement SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND id = $3::uuid',
      [when, x.f.companyId, l.lodgementId],
    ],
    [
      'UPDATE app.bas_lodgement_snapshot SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND lodgement_id = $3::uuid',
      [when, x.f.companyId, l.lodgementId],
    ],
  ]);
  return { lodgementId: l.lodgementId, snapshot };
}

/** T-0464 model (DL-1741): a lodgement statement (see `restate`) recorded at `when`. */
export async function restateAt(
  x: History,
  lodgementId: string,
  s: Parameters<typeof restate>[2],
  when: string,
) {
  const r = await restate(x, lodgementId, s);
  if (!r.replayed) {
    await moveRecordedAt(x, [
      [
        'UPDATE app.bas_lodgement_statement SET created_at = $1::timestamptz WHERE company_id = $2::uuid AND id = $3::uuid',
        [when, x.f.companyId, r.snapshotId],
      ],
    ]);
  }
  return r;
}
