/**
 * SS-PLAT-270 (static part; T-0315, security review of T-0300/T-0304 INFO-D, RQ-0216, DL-1287) —
 * `SodSubject.performedBy` lets TenantInterceptor skip the SoD check for the actor's own replay.
 * It is honoured only on a route that declares `@SoD(step, subjectFrom, { replayBy: 'stored' })`.
 * This test lists every `@SoD` route of the API and which of them declare it, so a new route (or a
 * new `SubjectFrom` that reports `performedBy`) cannot skip SoD without changing this list.
 * SS-PLAT-282 (T-0323, T-0315 review INFO-4): the list includes handlers a controller inherits from
 * a base class, enumerated as Nest's MetadataScanner does when it registers routes.
 */
import 'reflect-metadata';
import { Controller, Post } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { MetadataScanner } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { API_CONTROLLERS } from '../app.ts';
import { SoD, sodOf } from './sod.decorator.ts';

type Handler = (...args: unknown[]) => unknown;

function sodRoutes(
  controllers: readonly (abstract new (...args: never[]) => unknown)[] = API_CONTROLLERS,
): { route: string; step: string; replayBy: string | undefined }[] {
  const out: { route: string; step: string; replayBy: string | undefined }[] = [];
  for (const cls of controllers) {
    const proto = cls.prototype as Record<string, unknown>;
    // The names Nest itself routes: own and inherited methods along the prototype chain, nearest
    // definition first (T-0323, T-0315 review INFO-4). proto[key] resolves the same definition.
    for (const key of new MetadataScanner().getAllMethodNames(proto)) {
      const fn = proto[key] as Handler;
      if (typeof fn !== 'function' || Reflect.getMetadata(METHOD_METADATA, fn) === undefined)
        continue;
      const sod = sodOf(fn);
      if (sod) out.push({ route: `${cls.name}.${key}`, step: sod.step, replayBy: sod.replayBy });
    }
  }
  return out.sort((a, b) => a.route.localeCompare(b.route));
}

describe('SS-PLAT-270 performedBy is an explicit per-route opt-in [T-0315]', () => {
  it('SS-PLAT-270 only the security-notice acknowledgement declares replayBy stored [T-0315]', () => {
    expect(sodRoutes().filter((r) => r.replayBy !== undefined)).toEqual([
      {
        route: 'SecurityNoticesController.acknowledge',
        step: 'security_notice.acknowledge',
        replayBy: 'stored',
      },
    ]);
  });

  it('SS-PLAT-270 every other SoD route is listed and declares no replay [T-0315]', () => {
    expect(
      sodRoutes()
        .filter((r) => r.replayBy === undefined)
        .map((r) => `${r.route} ${r.step}`),
    ).toEqual([
      'ApBillsController.approve bill.approve',
      'ApBillsController.enter bill.enter',
      'ApInboxController.code bill.enter',
      'ApPaymentBatchesController.create payment_batch.create',
      'ApPaymentBatchesController.release payment_batch.release',
      'ArCreditNotesController.approve credit_note.approve',
      'ArCreditNotesController.create credit_note.create',
      'ArInvoicesController.approve invoice.approve',
      'ArRefundsController.approve refund.approve',
      'ArRefundsController.confirmResend refund_resend.confirm',
      'ArRefundsController.create refund.create',
      'ArRefundsController.requestResend refund_resend.request',
      'BankDetailChangesController.request bank_detail_change.request',
      'BankDetailChangesController.verify bank_detail_change.verify',
      'ManualJournalsController.approve manual_journal.approve',
      'ManualJournalsController.submit manual_journal.post',
      'PeriodReopenController.approve period_reopen_request.approve',
      'PeriodReopenController.request period_reopen_request.request',
      'RemittanceAccountController.approve remittance_change.approve',
      'RemittanceAccountController.request remittance_change.request',
    ]);
  });

  it('SS-PLAT-282 an @SoD handler a controller inherits from a base class is listed under the controller [T-0323]', () => {
    const subject = () => ({ id: 'x' });
    class BaseBills {
      @Post(':id/approve')
      @SoD('bill.approve', subject)
      approve(): void {}

      @Post(':id/ack')
      @SoD('security_notice.acknowledge', subject, { replayBy: 'stored' })
      ack(): void {}
    }
    @Controller('inherited-bills')
    class InheritedBillsController extends BaseBills {}
    class MiddleBills extends BaseBills {
      @Post(':id/enter')
      @SoD('bill.enter', subject)
      enter(): void {}
    }
    @Controller('grand-bills')
    class GrandBillsController extends MiddleBills {
      @Post(':id/approve')
      @SoD('bill.approve', subject)
      override approve(): void {}
    }
    expect(sodRoutes([InheritedBillsController, GrandBillsController])).toEqual([
      {
        route: 'GrandBillsController.ack',
        step: 'security_notice.acknowledge',
        replayBy: 'stored',
      },
      { route: 'GrandBillsController.approve', step: 'bill.approve', replayBy: undefined },
      { route: 'GrandBillsController.enter', step: 'bill.enter', replayBy: undefined },
      {
        route: 'InheritedBillsController.ack',
        step: 'security_notice.acknowledge',
        replayBy: 'stored',
      },
      { route: 'InheritedBillsController.approve', step: 'bill.approve', replayBy: undefined },
    ]);
  });

  it('SS-PLAT-270 the decorator accepts only the stored replay [T-0315]', () => {
    const subject = () => ({ id: 'x' });
    expect(() =>
      SoD('bill.approve', subject, { replayBy: 'request' as unknown as 'stored' }),
    ).toThrow(/replayBy/);
  });
});
