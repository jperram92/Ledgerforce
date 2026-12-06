import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import {
  acknowledgeSecurityNotice,
  isSecurityNoticeKind,
  listFailedSecurityNotices,
  listNoRecipientSecurityNotices,
  requestSecurityNoticeRetry,
  SecurityNoticeAcknowledgeRefused,
  SecurityNoticeRetryRefused,
  type FailedSecurityNotice,
  type NoRecipientSecurityNotice,
} from '@ledgerforce/email';
import type { Response } from 'express';
import { sql } from 'kysely';
import { Authz } from '../authz/authz.ts';
import { RequirePermission } from '../authz/permission.decorator.ts';
import { SoD, type SubjectFrom } from '../sod/sod.decorator.ts';
import { requireKey } from '../settings/settings-common.ts';
import { AuditTrail, TenantTx } from '../tenancy/tenant-tx.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface NoticeView {
  kind: string;
  id: string;
  context: string;
  account_last3: string | null;
  recipient: string;
  created_at: Date;
  attempts: number;
  last_attempt_at: Date;
  last_smtp_code: number | null;
  last_error_code: string | null;
  last_error_message: string | null;
  next_attempt_at: Date;
  retry_requested: boolean;
}

const view = (n: FailedSecurityNotice): NoticeView => ({
  kind: n.kind,
  id: n.id,
  context: n.context,
  account_last3: n.accountLast3,
  recipient: n.recipient,
  created_at: n.createdAt,
  attempts: n.attempts,
  last_attempt_at: n.lastAttemptAt,
  last_smtp_code: n.lastSmtpCode,
  last_error_code: n.lastErrorCode,
  last_error_message: n.lastErrorMessage,
  next_attempt_at: n.nextAttemptAt,
  retry_requested: n.retryRequested,
});

interface NoRecipientView {
  kind: string;
  id: string;
  context: string;
  account_last3: string | null;
  created_at: Date;
  change_id: string;
  salesforce_account_url: string | null;
  /** Who recorded how the change was confirmed, when and how (T-0289, ADR-0129). */
  acknowledgement: { by: string; at: Date; note: string } | null;
}

const noRecipientView = (n: NoRecipientSecurityNotice): NoRecipientView => ({
  kind: n.kind,
  id: n.id,
  context: n.context,
  account_last3: n.accountLast3,
  created_at: n.createdAt,
  change_id: n.changeId,
  salesforce_account_url: n.salesforceAccountUrl,
  acknowledgement: n.acknowledgement
    ? { by: n.acknowledgement.byName, at: n.acknowledgement.at, note: n.acknowledgement.note }
    : null,
});

const notFound = (): NotFoundException => new NotFoundException({ error: 'not_found' });

/**
 * The SoD subject of an acknowledgement (security review 1 of T-0289, SOD_SECURITY_NOTICE_SELF_ACK):
 * the notice, with the requester of the change it reports as its creator (ADR-0073 mechanism),
 * read under RLS in the request transaction. An unknown notice has no creator; the handler then
 * answers 404. `performedBy` is whoever already acknowledged it (insert-only rows, T-0304 LOW-1):
 * that person's replay is not checked or recorded again; the route declares `replayBy: 'stored'`
 * (T-0315 INFO-D, DL-1287), without which the interceptor would ignore it.
 */
const noticeSubject: SubjectFrom = async (req, trx) => {
  const param = (k: string): string => {
    const v: unknown = req.params[k];
    return typeof v === 'string' ? v : '';
  };
  const kind = param('kind');
  const id = param('id');
  // Not a notice address: no creator, nothing to conflict with; the handler answers 404.
  if (!isSecurityNoticeKind(kind) || !UUID.test(id)) return { id: 'not-a-notice', createdBy: null };
  const { rows } =
    kind === 'remittance_account_changed'
      ? await sql<{ requested_by: string; acknowledged_by: string | null }>`
          SELECT c.requested_by, a.acknowledged_by FROM app.remittance_account_notice n
            JOIN app.remittance_account_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
            LEFT JOIN app.security_notice_acknowledgement a
                   ON a.tenant_id = n.tenant_id AND a.remittance_notice_id = n.id
           WHERE n.id = ${id}`.execute(trx)
      : await sql<{ requested_by: string; acknowledged_by: string | null }>`
          SELECT c.requested_by, a.acknowledged_by FROM app.bank_detail_change_notice n
            JOIN app.bank_detail_change c ON c.tenant_id = n.tenant_id AND c.id = n.change_id
            LEFT JOIN app.security_notice_acknowledgement a
                   ON a.tenant_id = n.tenant_id AND a.bank_detail_notice_id = n.id
           WHERE n.id = ${id}`.execute(trx);
  return {
    id: id.toLowerCase(),
    createdBy: rows[0]?.requested_by ?? null,
    performedBy: rows[0]?.acknowledged_by ?? null,
  };
};

/** A refused acknowledgement as an HTTP answer (ADR-0129). */
const ackRefusal = (e: unknown): never => {
  if (e instanceof SecurityNoticeAcknowledgeRefused) {
    switch (e.reason) {
      case 'NOT_FOUND':
        throw notFound();
      case 'INVALID_NOTE':
        throw new BadRequestException({ error: 'invalid_note' });
      case 'NOTE_HAS_NUMBER':
        throw new BadRequestException({ error: 'note_contains_number' });
      case 'NOT_NO_RECIPIENT':
        throw new ConflictException({ error: 'security_notice_not_no_recipient' });
      case 'ALREADY_ACKNOWLEDGED':
        throw new ConflictException({ error: 'security_notice_already_acknowledged' });
      case 'REQUESTER':
        throw new ForbiddenException({ error: 'security_notice_acknowledger_requested_change' });
      case 'NOT_ALLOWED':
        throw new ForbiddenException({ error: 'forbidden' });
    }
  }
  throw e;
};

/**
 * Failed security notices (T-0209, ADR-0097, RQ-0179): the remittance account and supplier
 * bank-detail notices the dispatcher (ADR-0092) could not deliver, for administrators. Reading
 * needs security_notices.read (Owner, Finance Admin, Auditor); retry-now needs
 * security_notices.retry (Owner, Finance Admin) and an Idempotency-Key (not stored: the route is
 * idempotent by state — one release per failed attempt, 201 new, 200 already released). Recipients
 * are masked; account numbers show the last 3 digits only. Retries are audited by the interceptor.
 *
 * Acknowledge (T-0289, ADR-0129, RQ-0211): security_notices.acknowledge (Owner, Finance Admin;
 * never a token scope) records how a no-recipient notice was confirmed, with an Idempotency-Key
 * (not stored: idempotent by state — 201 new, 200 the same person replaying the same note).
 */
@Controller('security-notices')
export class SecurityNoticesController {
  constructor(
    private readonly tx: TenantTx,
    private readonly audit: AuditTrail,
    private readonly authz: Authz,
  ) {}

  @Get('failed')
  @RequirePermission('security_notices.read')
  async failed(): Promise<{ notices: NoticeView[] }> {
    return { notices: (await listFailedSecurityNotices(this.tx.get())).map(view) };
  }

  /**
   * Notices with nobody on record to receive them (T-0219, ADR-0127): never sent, never re-sent
   * to a contact added later (RQ-0209). Newest first; account numbers last 3 digits only.
   */
  @Get('no-recipient')
  @RequirePermission('security_notices.read')
  async noRecipient(): Promise<{ notices: NoRecipientView[] }> {
    return {
      notices: (await listNoRecipientSecurityNotices(this.tx.get())).map(noRecipientView),
    };
  }

  @Post(':kind/:id/retry')
  @RequirePermission('security_notices.retry')
  async retry(
    @Headers('idempotency-key') key: string | undefined,
    @Param('kind') kind: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<NoticeView> {
    requireKey(key);
    if (!isSecurityNoticeKind(kind) || !UUID.test(id)) throw notFound();
    const r = await requestSecurityNoticeRetry(this.tx.get(), {
      kind,
      noticeId: id,
      requestedBy: this.authz.userId(),
    }).catch((e: unknown) => {
      if (e instanceof SecurityNoticeRetryRefused) {
        if (e.reason === 'NOT_FOUND') throw notFound();
        throw new ConflictException({ error: 'security_notice_not_failed' });
      }
      throw e;
    });
    res.status(r.created ? 201 : 200);
    this.audit.describe({
      entityType: 'security_notice_retry',
      entityId: id,
      after: {
        kind,
        after_attempt: r.afterAttempt,
        created: r.created,
        recipient: r.notice.recipient,
      },
    });
    return view(r.notice);
  }

  @Post(':kind/:id/acknowledge')
  @RequirePermission('security_notices.acknowledge')
  // The requester of the change is refused (403 sod_violation), except as a small-team exception
  // with `sod_exception: {reason}`; the exception is recorded before the insert, whose database
  // guard requires it (migration 0096), so it appears on the weekly SoD exception report.
  @SoD('security_notice.acknowledge', noticeSubject, {
    recordBeforeHandler: true,
    replayBy: 'stored',
  })
  async acknowledge(
    @Headers('idempotency-key') key: string | undefined,
    @Param('kind') kind: string,
    @Param('id') rawId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<NoRecipientView> {
    requireKey(key);
    if (!isSecurityNoticeKind(kind) || !UUID.test(rawId)) throw notFound();
    // One spelling of the id for the lookup, the answer and the audit (T-0304 INFO-1).
    const id = rawId.toLowerCase();
    const note = (body as { note?: unknown } | null | undefined)?.note;
    if (typeof note !== 'string') throw new BadRequestException({ error: 'invalid_note' });
    const trx = this.tx.get();
    const r = await acknowledgeSecurityNotice(trx, {
      kind,
      noticeId: id,
      acknowledgedBy: this.authz.userId(),
      note,
    }).catch(ackRefusal);
    const notice = (await listNoRecipientSecurityNotices(trx)).find(
      (n) => n.kind === kind && n.id === id,
    );
    if (!notice) throw notFound();
    res.status(r.created ? 201 : 200);
    this.audit.describe({
      entityType: 'security_notice_acknowledgement',
      entityId: id,
      after: { kind, created: r.created, note: r.acknowledgement.note },
    });
    return noRecipientView(notice);
  }
}
