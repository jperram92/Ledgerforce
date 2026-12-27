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
 *   PERIOD_OVERLAPS_LODGEMENT 409; INVALID_LODGEMENT and INVALID_PERIOD 400.
 *   Since T-0457 (ADR-0140 A4, DL-1633) it calls the ar module's `recordLodgedBas`, which also
 *   stores the snapshot of what was lodged; the response adds `snapshot` and `warnings` (late or
 *   backdated record, attribution differences, earlier periods without a record). A late record is
 *   accepted with warnings, never refused. The preparation adds `snapshot`,
 *   `confirmation_candidates` and `lodged_bas_warnings`; since T-0460 (DL-1791) `waiting_for_notes`
 *   (earlier decreases still waiting for an adjustment note, with their period, `party_name` and
 *   `claimed_now_in` {from, to} or null), its total and `waiting_notice` (cash basis).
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
  confirmLodgedBasDecreases,
  LodgedBasError,
  prepareSingleSupplyBas,
  recordLodgedBas,
  type LodgedBasSnapshot,
  type LodgedBasWarning,
  type SingleSupplyBasPreparation,
} from '@ledgerforce/ar';
import {
  basDefaultPeriod,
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
    if (e.code === 'NOT_A_CANDIDATE')
      throw new UnprocessableEntityException({ error: e.code, message: e.message });
    throw new ConflictException({ error: e.code, message: e.message });
  }
  throw e;
};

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

const snapshotView = (s: LodgedBasSnapshot) => ({
  snapshot_id: s.snapshotId,
  lodgement_id: s.lodgementId,
  origin: s.origin,
  labels: s.labels,
  decreases: s.decreases.map((d) => ({
    source_type: d.sourceType,
    source_id: d.sourceId,
    entry_id: d.entryId,
    treatment: d.treatment,
    decrease_net: d.decreaseNet,
    decrease_tax: d.decreaseTax,
  })),
  recorded_by: s.recordedBy,
  recorded_at: s.recordedAt,
  recorded_on: s.recordedOn,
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
    })),
    waiting_for_notes_total: totalsView(p.waitingForNotesTotal),
    waiting_notice: p.waitingNotice,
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
    return preparationView(p);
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
}
