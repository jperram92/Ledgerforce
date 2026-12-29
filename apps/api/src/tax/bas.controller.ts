/**
 * Single-supply BAS preparation and the BAS lodgement record over HTTP (T-0420, T-0419, ADR-0140
 * amendment A2 R9, RQ-0247, DL-1563). Thin: validates the request and calls the ar and tax module
 * functions in the caller's tenant transaction (RLS). Nothing posts.
 *
 * - `GET /tax/bas/single-supply?company_id&from&to[&as_at]` (tax.read): `prepareSingleSupplyBas` —
 *   the presented labels, the recorded lodgement (or null), `held_on`, the decreases with GST over
 *   $75 whose adjustment note is not held, their totals and the ADJUSTMENT_NOTES_NOT_HELD lodgement
 *   warnings; since T-0427 (ADR-0140 R6) also `carried_in` (decreases brought in from an earlier
 *   lodged period, with that period), `carried_in_total` and `gst_reconciliation`. INVALID_PERIOD 400; NO_TAX_SETTINGS, BASIS_CHANGED_IN_PERIOD and the other
 *   preparation refusals 422; another tenant's company 404.
 * - `POST /tax/bas/lodgements {company_id, from, to, lodged_on, reference?}` (tax.bas.prepare,
 *   Idempotency-Key, audited): `recordBasLodgement`. 201 when recorded; 200 with `replayed` for
 *   the same period and day again (nothing written, not audited again); ALREADY_LODGED and
 *   PERIOD_OVERLAPS_LODGEMENT 409 (and BASIS_CHANGED, T-0499: the GST basis changed on or before
 *   the period's end); INVALID_LODGEMENT and INVALID_PERIOD 400.
 *   Since T-0457 (ADR-0140 A4, DL-1633) it calls the ar module's `recordLodgedBas`, which also
 *   stores the snapshot of what was lodged; the response adds `snapshot` and `warnings` (late or
 *   backdated record, attribution differences, earlier periods without a record). A late record is
 *   accepted with warnings, never refused. The preparation adds `snapshot`,
 *   `confirmation_candidates` and `lodged_bas_warnings`; since T-0460 (DL-1791) `waiting_for_notes`
 *   (earlier decreases still waiting for an adjustment note, with their period, `party_name` and
 *   `claimed_now_in` {from, to} or null, `carry` automatic or by_hand, re-review 5 v1), its total and `waiting_notice` (cash basis).
 * - `POST /tax/bas/lodgements/:id/confirmation {company_id, claimed: [{source_type, source_id}]}`
 *   (tax.bas.prepare, Idempotency-Key, audited; T-0457, DL-1636): `confirmLodgedBasDecreases` for a
 *   lodgement recorded without a snapshot. 201 when stored; 200 with `replayed` when the same
 *   confirmation (as a set of decreases) is already stored, decided under the lodgement lock
 *   (security review L2, DL-1667); ALREADY_CONFIRMED (a different one) and ALREADY_CLAIMED 409;
 *   NOT_A_CANDIDATE 422; unknown lodgement 404; a source_type outside the four sources 400.
 * - `GET /tax/bas/oldest-unrecorded-period?company_id` (tax.read; T-0503, DL-1767, DL-1826): the
 *   oldest days no recorded lodgement covers in an ended BAS period, from the first settings row on
 *   (with `bas_period`, `recorded_in_period`, the settings cut and `recorded_before`), or
 *   `period: null`; with `today` and `time_zone`.
 * - `POST /tax/bas/lodgements/:id/statements {company_id, kind, reason, lodged_on?, revised_on?,
 *   labels?, claimed: [{source_type, source_id}]}` (tax.bas.prepare, Idempotency-Key, audited;
 *   T-0464, ADR-0140 A10, DL-1739): `recordLodgedBasStatement` stores a new version of the record
 *   (entered, revision or correction) that supersedes the previous one. 201 when stored; 200 with
 *   `replayed` when the same statement is the effective record already; INVALID_STATEMENT and
 *   NOT_A_CANDIDATE 422; unknown lodgement 404; a malformed body 400. The
 *   preparation of a lodged BAS adds `statement_candidates`, and `snapshot` adds `version`,
 *   `lodged_on`, `revised_on`, `reason` and `history`.
 *   Accounting review 1 (ADR-0140 A11, DL-1783..DL-1785): `labels` are as presented on the BAS
 *   (the 14 labels of the page, G7 and G18 included; whole dollars or cents; never negative), and
 *   only those sent are stored; `checked: [{source_type, source_id}]` lists the decreases the
 *   preparer answered for; a revision needs `lodged_with_ato: true` and may carry `ato_reference`.
 *   A decrease another BAS claims may be claimed (a recorded double claim warns on both BASs), so
 *   statements have no ALREADY_CLAIMED. `snapshot` adds `label_form`, `presented_labels`,
 *   `lodged_with_ato`, `ato_reference`, `checked` per decrease, and labels per version in
 *   `history`. The audit entry carries the labels, the claims and the answers.
 *   Re-review 2 (ADR-0140 A13, DL-1807): `corrections: [{kind: 'labels', source_lodgement_id,
 *   amount} | {kind: 'double_claim', source_lodgement_id, source_type, source_id, amount}]` (GST
 *   of an earlier lodged BAS this BAS reported: signed for labels, positive is more GST; a double
 *   claim paid back with its GST) and, for a revision, `latest_confirmed`. `snapshot` and the
 *   audit entry add `corrections` and `latest_confirmed` (and history `latest_confirmed`). The
 *   preparation of a lodged BAS adds `correction_sources`: the earlier lodged BASs (latest
 *   first) with the decreases each record claims.
 *   T-0465 (ADR-0140 A12, DL-1798..DL-1800): the preparation adds `lodged_period` for a lodged
 *   BAS (what was lodged, `identified_by` inputs or time, each change since with its key, labels,
 *   GST, answer, `count` and `included_in`, and `revised_matches_today`), `included_changes` (the
 *   changes of earlier lodged periods this BAS includes) and, in `gst_reconciliation`,
 *   `included_changes_tax` and `changes_since_lodgement`. A statement takes
 *   `included_changes: [{source_lodgement_id, key}]` (left out: the record's items are kept).
 * - `POST /tax/bas/lodgements/:id/changes/answers {company_id, keys, answer: included_later |
 *   revised, later_from?, later_to?, statement_id?, reason}` (tax.bas.prepare, Idempotency-Key,
 *   audited; T-0465): `answerLodgedPeriodChanges`. 201 when stored; 200 with `replayed` for the
 *   same key and changes; UNKNOWN_LODGEMENT 404; ANSWER_FINAL and LATER_PERIOD_LODGED 409; the
 *   other refusals 422; a malformed body 400.
 *
 * Money in responses is a decimal string ("100.0000").
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  answerLodgedPeriodChanges,
  LodgedChangeError,
  type IncludedChange,
  type LodgedPeriodChange,
  confirmLodgedBasDecreases,
  lodgedBasStatementCandidates,
  lodgedBasCorrectionSources,
  LodgedBasError,
  recordLodgedBasStatement,
  type CorrectionInput,
  prepareSingleSupplyBas,
  recordLodgedBas,
  type LodgedBasSnapshot,
  type LodgedBasWarning,
  type SingleSupplyBasPreparation,
} from '@ledgerforce/ar';
import {
  basDefaultPeriod,
  booksStartWarning,
  recordedBooksStart,
  basOldestUnrecordedPeriod,
  BasLodgementError,
  BasPreparationError,
  type BasLodgement,
} from '@ledgerforce/tax';
import type { Response } from 'express';
import { Authz } from '../authz/authz.ts';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { bodyOf, companyOf, requireKey, uuid } from '../settings/settings-common.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const bad = (message: string, error = 'INVALID_PERIOD'): never => {
  throw new BadRequestException({ error, message });
};
const dateOf = (v: unknown, name: string, error?: string): string =>
  typeof v === 'string' && DATE.test(v) ? v : bad(`${name} must be a date YYYY-MM-DD`, error);

const refusal = (e: unknown): never => {
  if (e instanceof BasPreparationError) {
    if (e.code === 'INVALID_PERIOD') bad(e.message, e.code);
    throw new UnprocessableEntityException({ error: e.code, message: e.message });
  }
  if (e instanceof BasLodgementError) {
    if (e.code === 'INVALID_LODGEMENT') bad(e.message, e.code);
    throw new ConflictException({ error: e.code, message: e.message });
  }
  if (e instanceof LodgedBasError) {
    if (e.code === 'UNKNOWN_LODGEMENT')
      throw new NotFoundException({ error: e.code, message: e.message });
    if (e.code === 'NOT_A_CANDIDATE' || e.code === 'INVALID_STATEMENT')
      throw new UnprocessableEntityException({ error: e.code, message: e.message });
    throw new ConflictException({ error: e.code, message: e.message });
  }
  if (e instanceof LodgedChangeError) {
    if (e.code === 'UNKNOWN_LODGEMENT')
      throw new NotFoundException({ error: e.code, message: e.message });
    if (e.code === 'ANSWER_FINAL' || e.code === 'LATER_PERIOD_LODGED')
      throw new ConflictException({ error: e.code, message: e.message });
    throw new UnprocessableEntityException({ error: e.code, message: e.message });
  }
  throw e;
};

/** A change key as the module names it (`entry:<uuid>` or `allocation:<uuid>`). */
const CHANGE_KEY =
  /^(entry|allocation):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const changeKeyOf = (v: unknown, error: string): string =>
  typeof v === 'string' && CHANGE_KEY.test(v)
    ? v
    : bad('a change key is entry:<id> or allocation:<id>', error);

const lodgedChangeView = (c: LodgedPeriodChange) => ({
  key: c.key,
  kind: c.kind,
  document_entry_id: c.documentEntryId,
  entry_no: c.entryNo,
  source_type: c.sourceType,
  memo: c.memo,
  date: c.date,
  recorded_at: c.recordedAt,
  labels: c.labels,
  gst: c.gst,
  group: c.group,
  needs_answer: c.needsAnswer,
  answer: c.answer
    ? {
        answer: c.answer.answer,
        later_from: c.answer.laterFrom,
        later_to: c.answer.laterTo,
        statement_id: c.answer.statementId,
        reason: c.answer.reason,
        answered_by: c.answer.answeredBy,
        answered_at: c.answer.answeredAt,
        final: c.answer.final,
        later_lodgement_id: c.answer.laterLodgementId,
        left_out: c.answer.leftOut,
      }
    : null,
  count: c.count,
  included_in: c.includedIn,
});

const includedChangeView = (c: IncludedChange) => ({
  source_lodgement_id: c.sourceLodgementId,
  source_from: c.sourceFrom,
  source_to: c.sourceTo,
  key: c.key,
  date: c.date,
  labels: c.labels,
  gst: c.gst,
});

const lodgementView = (l: BasLodgement) => ({
  lodgement_id: l.lodgementId,
  company_id: l.companyId,
  from: l.from,
  to: l.to,
  lodged_on: l.lodgedOn,
  reference: l.reference,
  recorded_by: l.recordedBy,
  recorded_at: l.recordedAt,
  replayed: l.replayed,
});

const totalsView = (t: { decreaseNet: string; decreaseTax: string; decreaseGross: string }) => ({
  decrease_net: t.decreaseNet,
  decrease_tax: t.decreaseTax,
  decrease_gross: t.decreaseGross,
});

type Decrease = SingleSupplyBasPreparation['missingAdjustmentNotes'][number];
const decreaseView = (m: Decrease) => ({
  source_type: m.sourceType,
  source_id: m.sourceId,
  contract_id: m.contractId,
  reference: m.reference,
  party_id: m.partyId,
  document_date: m.documentDate,
  entry_id: m.entryId,
  entry_date: m.entryDate,
  decrease_net: m.decreaseNet,
  decrease_tax: m.decreaseTax,
});

/** The four decrease sources (ADR-0140 R5); anything else is refused without being echoed. */
const SOURCE_TYPES: readonly string[] = [
  'single_supply_cancellation',
  'single_supply_refund',
  'single_supply_final_invoice',
  'single_supply_variation',
];

const correctionView = (c: LodgedBasSnapshot['corrections'][number]) =>
  c.kind === 'labels'
    ? { kind: c.kind, source_lodgement_id: c.sourceLodgementId, amount: c.amount }
    : c.kind === 'double_claim'
      ? {
          kind: c.kind,
          source_lodgement_id: c.sourceLodgementId,
          source_type: c.sourceType,
          source_id: c.sourceId,
          amount: c.amount,
        }
      : { kind: c.kind, source_lodgement_id: c.sourceLodgementId, source_id: c.sourceId };

const snapshotView = (s: LodgedBasSnapshot) => ({
  snapshot_id: s.snapshotId,
  lodgement_id: s.lodgementId,
  origin: s.origin,
  labels: s.labels,
  // T-0464 review 1 (ADR-0140 A11): how the labels are stored, and as presented on the BAS.
  label_form: s.labelForm,
  presented_labels: s.presentedLabels,
  lodged_with_ato: s.lodgedWithAto,
  ato_reference: s.atoReference,
  // T-0464 re-review 2 (ADR-0140 A13): corrections of earlier BASs; revision confirmed latest.
  latest_confirmed: s.latestConfirmed,
  corrections: s.corrections.map(correctionView),
  decreases: s.decreases.map((d) => ({
    source_type: d.sourceType,
    source_id: d.sourceId,
    entry_id: d.entryId,
    treatment: d.treatment,
    decrease_net: d.decreaseNet,
    decrease_tax: d.decreaseTax,
    checked: d.checked,
  })),
  recorded_by: s.recordedBy,
  recorded_at: s.recordedAt,
  recorded_on: s.recordedOn,
  // T-0464 (ADR-0140 A10): the version of the record and every version.
  version: s.version,
  lodged_on: s.lodgedOn,
  revised_on: s.revisedOn,
  reason: s.reason,
  history: s.history.map((h) => ({
    version: h.version,
    origin: h.origin,
    lodged_on: h.lodgedOn,
    revised_on: h.revisedOn,
    reason: h.reason,
    recorded_by: h.recordedBy,
    recorded_at: h.recordedAt,
    recorded_on: h.recordedOn,
    superseded: h.superseded,
    labels: h.labels,
    label_form: h.labelForm,
    presented_labels: h.presentedLabels,
    lodged_with_ato: h.lodgedWithAto,
    ato_reference: h.atoReference,
    latest_confirmed: h.latestConfirmed,
  })),
});

const lodgedWarningView = (w: LodgedBasWarning) => ({
  code: w.code,
  message: w.message,
  from: w.from,
  to: w.to,
  decreases: w.decreases.map(decreaseView),
  periods: w.periods.map((x) => ({ from: x.from, to: x.to })),
  ...totalsView(w),
});

function preparationView(p: SingleSupplyBasPreparation) {
  return {
    company_id: p.companyId,
    from: p.from,
    to: p.to,
    basis: p.basis,
    bas_frequency: p.basFrequency,
    as_at: p.asAt,
    held_on: p.heldOn,
    labels: p.labels,
    lodgement: p.lodgement ? lodgementView(p.lodgement) : null,
    missing_adjustment_notes: p.missingAdjustmentNotes.map(decreaseView),
    missing_adjustment_notes_total: totalsView(p.missingAdjustmentNotesTotal),
    // T-0457 re-review r2 (ADR-0140 A6): claimed by a confirmed record before the note was held.
    claimed_before_note_held: p.claimedBeforeNoteHeld.map(decreaseView),
    lodgement_warnings: p.lodgementWarnings.map((w) => ({
      code: w.code,
      message: w.message,
      count: w.count,
      as_at: w.asAt,
      lodged_on: w.lodgedOn,
      ...totalsView(w),
    })),
    // T-0427 (ADR-0140 R6, DL-1616, DL-1617): decreases carried in and the GST reconciliation.
    carried_in: p.carriedIn.map((m) => ({
      ...decreaseView(m),
      source_from: m.sourceFrom,
      source_to: m.sourceTo,
      source_lodged_on: m.sourceLodgedOn,
    })),
    carried_in_total: totalsView(p.carriedInTotal),
    gst_reconciliation: {
      gst_control: p.gstReconciliation.gstControl,
      excluded_tax: p.gstReconciliation.excludedTax,
      carried_in_tax: p.gstReconciliation.carriedInTax,
      control_after_moves: p.gstReconciliation.controlAfterMoves,
      reported_1a: p.gstReconciliation.reported1A,
      adjustment_1b: p.gstReconciliation.adjustment1B,
      // T-0465 (ADR-0140 A12): changes of earlier lodged periods included here; changes of this
      // lodged period since it was recorded.
      included_changes_tax: p.gstReconciliation.includedChangesTax,
      changes_since_lodgement: p.gstReconciliation.changesSinceLodgement,
      unexplained: p.gstReconciliation.unexplained,
      moved: p.gstReconciliation.moved.map((m) => ({
        direction: m.direction,
        ...decreaseView(m),
        source_from: m.sourceFrom,
        source_to: m.sourceTo,
      })),
    },
    // T-0457 (ADR-0140 A4, DL-1633..DL-1636): what the lodged BAS reported and the warnings.
    snapshot: p.snapshot ? snapshotView(p.snapshot) : null,
    confirmation_candidates: p.confirmationCandidates.map((m) => ({
      ...decreaseView(m),
      kind: m.kind,
      held_at_lodgement: m.heldAtLodgement,
      // T-0464 review 1 B2: another lodged BAS's record claims it, so this BAS leaves it out.
      claimed_in: m.claimedIn ? { from: m.claimedIn.from, to: m.claimedIn.to } : null,
    })),
    lodged_bas_warnings: p.lodgedBasWarnings.map(lodgedWarningView),
    // T-0460 (RQ-0267, DL-1791): earlier decreases still waiting for their adjustment note.
    waiting_for_notes: p.waitingForNotes.map((m) => ({
      ...decreaseView(m),
      period_from: m.periodFrom,
      period_to: m.periodTo,
      lodged_on: m.lodgedOn,
      claimed_at: m.claimedAt,
      note_no: m.noteNo,
      note_issued_on: m.noteIssuedOn,
      // T-0460 review 1 m3, m1 (DL-1817): the customer, and the record that claims it now.
      party_name: m.partyName,
      claimed_now_in: m.claimedNowIn,
      // T-0464 re-review 5 v1 (DL-1847): carried in by LedgerForce, or claimed by hand.
      carry: m.carry,
    })),
    waiting_for_notes_total: totalsView(p.waitingForNotesTotal),
    waiting_notice: p.waitingNotice,
    // T-0465 (ADR-0140 A12): what the lodged BAS reported and every change of its period since.
    lodged_period: p.lodgedPeriod
      ? {
          lodgement_id: p.lodgedPeriod.lodgementId,
          labels_from: p.lodgedPeriod.labelsFrom,
          label_form: p.lodgedPeriod.labelForm,
          labels: p.lodgedPeriod.labels,
          identified_by: p.lodgedPeriod.identifiedBy,
          changes: p.lodgedPeriod.changes.map(lodgedChangeView),
          gst_change: p.lodgedPeriod.gstChange,
          revised_matches_today: p.lodgedPeriod.revisedMatchesToday
            ? { statement_id: p.lodgedPeriod.revisedMatchesToday.statementId }
            : null,
        }
      : null,
    included_changes: p.includedChanges.map(includedChangeView),
  };
}

@Controller('tax/bas')
export class BasController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
  ) {}

  /**
   * T-0481 (DL-1744, DL-1745): the BAS screen's default period, the last full BAS period of the
   * frequency in force, with today in the tenant's report time zone. Same permission as the
   * preparation. With no setting in force: the last calendar month, frequency null.
   */
  @Get('default-period')
  @RequirePermission('tax.read')
  async defaultPeriod(@Query('company_id') companyIdIn: unknown) {
    const companyId = uuid(companyIdIn, 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const p = await basDefaultPeriod(trx, { companyId }).catch(refusal);
    return {
      from: p.from,
      to: p.to,
      frequency: p.frequency,
      // T-0481 accounting review 1 (DL-1759): the period in progress, and a period cut at settings.
      ended: p.ended,
      part_of_period: p.partOfPeriod,
      settings_change_on: p.settingsChangeOn,
      settings_start_on: p.settingsStartOn,
      // T-0516 accounting review 1 M1: the first settings start later than today.
      settings_first_from: p.settingsFirstFrom,
      today: p.today,
      time_zone: p.timeZone,
    };
  }

  /**
   * T-0503 (DL-1767, DL-1826): the oldest days, in an ended BAS period from the first settings
   * row on, that no recorded lodgement covers, with the period holding them and its recorded part;
   * or null. "Not recorded" is not "not
   * lodged": the screen says "not recorded as lodged in LedgerForce". Same permission as the
   * preparation.
   */
  @Get('oldest-unrecorded-period')
  @RequirePermission('tax.read')
  async oldestUnrecordedPeriod(@Query('company_id') companyIdIn: unknown) {
    const companyId = uuid(companyIdIn, 'company_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const p = await basOldestUnrecordedPeriod(trx, { companyId }).catch(refusal);
    const d = p.period;
    return {
      // DL-1826: the oldest days no recorded lodgement covers, inside the period that holds them.
      period: d
        ? {
            from: d.from,
            to: d.to,
            frequency: d.frequency,
            bas_period: d.period,
            recorded_in_period: d.recordedInPeriod,
            part_of_period: d.partOfPeriod,
            settings_change_on: d.settingsChangeOn,
            settings_start_on: d.settingsStartOn,
            recorded_before: d.recordedBefore,
          }
        : null,
      today: p.today,
      time_zone: p.timeZone,
    };
  }

  @Get('single-supply')
  @RequirePermission('tax.read')
  async prepare(
    @Query('company_id') companyIdIn: unknown,
    @Query('from') fromIn: unknown,
    @Query('to') toIn: unknown,
    @Query('as_at') asAtIn: unknown,
  ) {
    const companyId = uuid(companyIdIn, 'company_id');
    const from = dateOf(fromIn, 'from');
    const to = dateOf(toIn, 'to');
    const asAt = asAtIn === undefined ? undefined : dateOf(asAtIn, 'as_at');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const p = await prepareSingleSupplyBas(trx, {
      companyId,
      from,
      to,
      ...(asAt === undefined ? {} : { asAt }),
    }).catch(refusal);
    // T-0528 (SS-PLAT-584): the books start inside this period.
    const start = await booksStartWarning(trx, { companyId, from, to });
    // AC-3: what the warning said when this BAS was recorded (kept, never recomputed).
    const recorded = p.lodgement
      ? await recordedBooksStart(trx, { companyId, lodgementId: p.lodgement.lodgementId })
      : null;
    const booksView = (w: typeof start) =>
      w
        ? {
            kind: w.kind,
            starts_on: w.startsOn,
            missing_from: w.missingFrom,
            missing_to: w.missingTo,
          }
        : null;
    // T-0464: what a lodgement statement can list, for a lodged BAS.
    const statementCandidates = p.lodgement
      ? await lodgedBasStatementCandidates(trx, { companyId, lodgementId: p.lodgement.lodgementId })
      : [];
    // Re-review 2: the earlier lodged BASs a statement can correct.
    const correctionSources = p.lodgement
      ? await lodgedBasCorrectionSources(trx, { companyId, lodgementId: p.lodgement.lodgementId })
      : [];
    return {
      ...preparationView(p),
      // T-0528 (SS-PLAT-584): the books start inside this period; a warning, the figures unchanged.
      books_start: booksView(start),
      books_start_recorded: booksView(recorded),
      correction_sources: correctionSources.map((c) => ({
        lodgement_id: c.lodgementId,
        from: c.from,
        to: c.to,
        claimed: c.claimed.map((d) => ({
          source_type: d.sourceType,
          source_id: d.sourceId,
          decrease_tax: d.decreaseTax,
        })),
      })),
      statement_candidates: statementCandidates.map((m) => ({
        source_type: m.sourceType,
        source_id: m.sourceId,
        contract_id: m.contractId,
        reference: m.reference,
        entry_id: m.entryId,
        entry_date: m.entryDate,
        decrease_net: m.decreaseNet,
        decrease_tax: m.decreaseTax,
        own_period: m.ownPeriod,
        adjustment_note_no: m.adjustmentNoteNo,
        shares_reference_and_date: m.sharesReferenceAndDate,
      })),
    };
  }

  @Post('lodgements')
  @HttpCode(201)
  @RequirePermission('tax.bas.prepare')
  async lodge(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const from = dateOf(b['from'], 'from');
    const to = dateOf(b['to'], 'to');
    const lodgedOn = dateOf(b['lodged_on'], 'lodged_on', 'INVALID_LODGEMENT');
    const reference = b['reference'];
    if (reference !== undefined && reference !== null && typeof reference !== 'string')
      bad('reference must be text', 'INVALID_LODGEMENT');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const {
      lodgement: l,
      snapshot,
      warnings,
    } = await recordLodgedBas(trx, {
      companyId,
      from,
      to,
      lodgedOn,
      ...(typeof reference === 'string' ? { reference } : {}),
      recordedBy: this.authz.userId(),
    }).catch(refusal);
    if (l.replayed) res.status(200);
    else
      this.audit.describe({
        entityType: 'bas_lodgement',
        entityId: l.lodgementId,
        after: { from: l.from, to: l.to, lodged_on: l.lodgedOn, reference: l.reference },
      });
    return {
      ...lodgementView(l),
      snapshot: snapshot ? snapshotView(snapshot) : null,
      warnings: warnings.map(lodgedWarningView),
    };
  }

  @Post('lodgements/:id/confirmation')
  @HttpCode(201)
  @RequirePermission('tax.bas.prepare')
  async confirm(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') idIn: unknown,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const lodgementId = uuid(idIn, 'id');
    const claimedIn = b['claimed'];
    if (!Array.isArray(claimedIn)) bad('claimed must be a list', 'INVALID_CONFIRMATION');
    const claimed = (claimedIn as unknown[]).map((x) => {
      const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
      const sourceType = o['source_type'];
      if (typeof sourceType !== 'string' || !SOURCE_TYPES.includes(sourceType)) {
        bad(`source_type must be one of ${SOURCE_TYPES.join(', ')}`, 'INVALID_CONFIRMATION');
      }
      return { sourceType: sourceType as string, sourceId: uuid(o['source_id'], 'source_id') };
    });
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    // The replay check runs in the module under the lodgement lock, on the list as a set
    // (security review L2, DL-1667): two identical requests give 201 and 200.
    const s = await confirmLodgedBasDecreases(trx, {
      companyId,
      lodgementId,
      claimed,
      confirmedBy: this.authz.userId(),
    }).catch(refusal);
    if (s.replayed) {
      // Nothing written, not audited again.
      res.status(200);
      return { ...snapshotView(s), replayed: true };
    }
    this.audit.describe({
      entityType: 'bas_lodgement_snapshot',
      entityId: s.snapshotId,
      after: {
        lodgement_id: s.lodgementId,
        origin: s.origin,
        claimed: [
          ...new Map(claimed.map((c) => [`${c.sourceType}:${c.sourceId}`, c])).values(),
        ].map((c) => ({ source_type: c.sourceType, source_id: c.sourceId })),
      },
    });
    return { ...snapshotView(s), replayed: false };
  }

  @Post('lodgements/:id/statements')
  @HttpCode(201)
  @RequirePermission('tax.bas.prepare')
  async statement(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') idIn: unknown,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const lodgementId = uuid(idIn, 'id');
    const kind = b['kind'];
    if (kind !== 'entered' && kind !== 'revision' && kind !== 'correction')
      bad('kind must be entered, revision or correction', 'INVALID_STATEMENT');
    const reason = b['reason'];
    if (typeof reason !== 'string') bad('reason must be text', 'INVALID_STATEMENT');
    const optionalDay = (name: string) =>
      b[name] === undefined || b[name] === null
        ? undefined
        : dateOf(b[name], name, 'INVALID_STATEMENT');
    const lodgedOn = optionalDay('lodged_on');
    const revisedOn = optionalDay('revised_on');
    const labelsIn = b['labels'];
    let labels: Record<string, string> | undefined;
    if (labelsIn !== undefined && labelsIn !== null) {
      if (typeof labelsIn !== 'object' || Array.isArray(labelsIn))
        bad('labels must be an object of label amounts', 'INVALID_STATEMENT');
      labels = {};
      for (const [k, v] of Object.entries(labelsIn as Record<string, unknown>)) {
        if (typeof v !== 'string')
          bad('label amounts must be decimal strings', 'INVALID_STATEMENT');
        labels[k] = v as string;
      }
    }
    const decreasesOf = (name: string, list: unknown) => {
      if (!Array.isArray(list)) bad(`${name} must be a list`, 'INVALID_STATEMENT');
      return (list as unknown[]).map((x) => {
        const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
        const sourceType = o['source_type'];
        if (typeof sourceType !== 'string' || !SOURCE_TYPES.includes(sourceType)) {
          bad(`source_type must be one of ${SOURCE_TYPES.join(', ')}`, 'INVALID_STATEMENT');
        }
        return { sourceType: sourceType as string, sourceId: uuid(o['source_id'], 'source_id') };
      });
    };
    const claimed = decreasesOf('claimed', b['claimed']);
    // Review 1 M3: the decreases the preparer answered for (optional; none by default).
    const checked =
      b['checked'] === undefined || b['checked'] === null
        ? []
        : decreasesOf('checked', b['checked']);
    // Review 1 M6: a revision is confirmed as lodged with the ATO; the ATO reference is optional.
    const lodgedWithAto = b['lodged_with_ato'];
    if (lodgedWithAto !== undefined && lodgedWithAto !== null && typeof lodgedWithAto !== 'boolean')
      bad('lodged_with_ato must be true or false', 'INVALID_STATEMENT');
    const atoReference = b['ato_reference'];
    if (atoReference !== undefined && atoReference !== null && typeof atoReference !== 'string')
      bad('ato_reference must be text', 'INVALID_STATEMENT');
    // Re-review 2 R4: a revision confirmed as the latest the ATO holds.
    const latestConfirmed = b['latest_confirmed'];
    if (
      latestConfirmed !== undefined &&
      latestConfirmed !== null &&
      typeof latestConfirmed !== 'boolean'
    )
      bad('latest_confirmed must be true or false', 'INVALID_STATEMENT');
    // Re-review 2 R1/R2: corrections of earlier lodged BASs this BAS reported.
    const correctionsIn = b['corrections'];
    let corrections: CorrectionInput[] | undefined;
    if (correctionsIn !== undefined && correctionsIn !== null) {
      if (!Array.isArray(correctionsIn) || correctionsIn.length > 50)
        bad('corrections must be a list of at most 50', 'INVALID_STATEMENT');
      corrections = (correctionsIn as unknown[]).map((x): CorrectionInput => {
        const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
        const sourceLodgementId = uuid(o['source_lodgement_id'], 'source_lodgement_id');
        if (typeof o['amount'] !== 'string')
          bad('a correction amount is a decimal string', 'INVALID_STATEMENT');
        const amount = o['amount'] as string;
        if (o['kind'] === 'labels') return { kind: 'labels', sourceLodgementId, amount };
        if (o['kind'] !== 'double_claim')
          bad('a correction kind is labels or double_claim', 'INVALID_STATEMENT');
        const sourceType = o['source_type'];
        if (typeof sourceType !== 'string' || !SOURCE_TYPES.includes(sourceType))
          bad(`source_type must be one of ${SOURCE_TYPES.join(', ')}`, 'INVALID_STATEMENT');
        return {
          kind: 'double_claim',
          sourceLodgementId,
          sourceType: sourceType as string,
          sourceId: uuid(o['source_id'], 'source_id'),
          amount,
        };
      });
    }
    // T-0465 (ADR-0140 A12): the changes of earlier lodged periods this BAS included.
    const includedIn = b['included_changes'];
    let includedChanges: { sourceLodgementId: string; key: string }[] | undefined;
    if (includedIn !== undefined && includedIn !== null) {
      if (!Array.isArray(includedIn) || includedIn.length > 200)
        bad('included_changes must be a list of at most 200', 'INVALID_STATEMENT');
      includedChanges = (includedIn as unknown[]).map((x) => {
        const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {};
        return {
          sourceLodgementId: uuid(o['source_lodgement_id'], 'source_lodgement_id'),
          key: changeKeyOf(o['key'], 'INVALID_STATEMENT'),
        };
      });
    }
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const s = await recordLodgedBasStatement(trx, {
      companyId,
      lodgementId,
      kind: kind as 'entered' | 'revision' | 'correction',
      reason: reason as string,
      ...(lodgedOn === undefined ? {} : { lodgedOn }),
      ...(revisedOn === undefined ? {} : { revisedOn }),
      ...(labels === undefined ? {} : { labels }),
      claimed,
      checked,
      ...(typeof lodgedWithAto === 'boolean' ? { lodgedWithAto } : {}),
      ...(typeof atoReference === 'string' && atoReference !== '' ? { atoReference } : {}),
      ...(typeof latestConfirmed === 'boolean' ? { latestConfirmed } : {}),
      ...(corrections === undefined ? {} : { corrections }),
      ...(includedChanges === undefined ? {} : { includedChanges }),
      recordedBy: this.authz.userId(),
    }).catch(refusal);
    if (s.replayed) {
      res.status(200);
      return { ...snapshotView(s), replayed: true };
    }
    this.audit.describe({
      entityType: 'bas_lodgement_statement',
      entityId: s.snapshotId,
      after: {
        lodgement_id: s.lodgementId,
        version: s.version,
        kind: s.origin,
        lodged_on: s.lodgedOn,
        revised_on: s.revisedOn,
        reason: s.reason,
        claimed: s.decreases
          .filter((d) => d.treatment !== 'excluded')
          .map((d) => ({ source_type: d.sourceType, source_id: d.sourceId })),
        // Review 1 M5/M3/M6: the labels as lodged, the answers, the ATO confirmation.
        labels: s.labels,
        label_form: s.labelForm,
        checked: s.decreases
          .filter((d) => d.checked)
          .map((d) => ({ source_type: d.sourceType, source_id: d.sourceId })),
        lodged_with_ato: s.lodgedWithAto,
        ato_reference: s.atoReference,
        // Re-review 2: the corrections of earlier BASs and the latest-revision confirmation.
        latest_confirmed: s.latestConfirmed,
        corrections: s.corrections.map(correctionView),
      },
    });
    return { ...snapshotView(s), replayed: false };
  }

  /**
   * T-0465 (ADR-0140 A12, DL-1799): a person answers changes of a lodged period: included in a
   * named later BAS not yet recorded, or the earlier BAS revised (a revision statement recorded
   * after the change). LedgerForce sends nothing to the ATO.
   */
  @Post('lodgements/:id/changes/answers')
  @HttpCode(201)
  @RequirePermission('tax.bas.prepare')
  async answerChanges(
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id') idIn: unknown,
    @Body() body: unknown,
  ) {
    requireKey(key);
    const b = bodyOf(body);
    const companyId = uuid(b['company_id'], 'company_id');
    const lodgementId = uuid(idIn, 'id');
    const keysIn = b['keys'];
    if (!Array.isArray(keysIn) || keysIn.length < 1 || keysIn.length > 200)
      bad('keys must be a list of 1 to 200 change keys', 'INVALID_ANSWER');
    const keys = (keysIn as unknown[]).map((k) => changeKeyOf(k, 'INVALID_ANSWER'));
    const answer = b['answer'];
    if (answer !== 'included_later' && answer !== 'revised')
      bad('answer must be included_later or revised', 'INVALID_ANSWER');
    const reason = b['reason'];
    if (typeof reason !== 'string') bad('reason must be text', 'INVALID_ANSWER');
    const optionalDay = (name: string) =>
      b[name] === undefined || b[name] === null
        ? undefined
        : dateOf(b[name], name, 'INVALID_ANSWER');
    const laterFrom = optionalDay('later_from');
    const laterTo = optionalDay('later_to');
    const statementId =
      b['statement_id'] === undefined || b['statement_id'] === null
        ? undefined
        : uuid(b['statement_id'], 'statement_id');
    const trx = this.tx.get();
    await companyOf(trx, companyId);
    const a = await answerLodgedPeriodChanges(trx, {
      companyId,
      lodgementId,
      keys,
      answer: answer as 'included_later' | 'revised',
      ...(laterFrom === undefined ? {} : { laterFrom }),
      ...(laterTo === undefined ? {} : { laterTo }),
      ...(statementId === undefined ? {} : { statementId }),
      reason: reason as string,
      answeredBy: this.authz.userId(),
      idempotencyKey: key as string,
    }).catch(refusal);
    if (a.replayed) {
      // Nothing written, not audited again.
      res.status(200);
      return { lodgement_id: a.lodgementId, keys: a.keys, replayed: true };
    }
    this.audit.describe({
      entityType: 'bas_lodged_change_answer',
      entityId: a.lodgementId,
      after: {
        keys: a.keys,
        answer,
        later_from: laterFrom ?? null,
        later_to: laterTo ?? null,
        statement_id: statementId ?? null,
        reason: (reason as string).trim(),
      },
    });
    return { lodgement_id: a.lodgementId, keys: a.keys, replayed: false };
  }
}
