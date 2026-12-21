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
  Post,
  Query,
  Res,
  UnprocessableEntityException,
} from '@nestjs/common';
import { prepareSingleSupplyBas, type SingleSupplyBasPreparation } from '@ledgerforce/ar';
import {
  BasLodgementError,
  BasPreparationError,
  recordBasLodgement,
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
      unexplained: p.gstReconciliation.unexplained,
      moved: p.gstReconciliation.moved.map((m) => ({
        direction: m.direction,
        ...decreaseView(m),
        source_from: m.sourceFrom,
        source_to: m.sourceTo,
      })),
    },
  };
}

@Controller('tax/bas')
export class BasController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
  ) {}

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
    const l = await recordBasLodgement(trx, {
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
    return lodgementView(l);
  }
}
