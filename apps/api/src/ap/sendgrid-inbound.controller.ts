/**
 * POST /webhooks/sendgrid/inbound (T-0223, ADR-0126, RQ-0208). Public: SendGrid has no session.
 * The route-scoped reader (`security/inbound-body.ts`, shared with the Mailgun route) has already
 * refused a wrong media type or an oversize body and kept the bytes; `receiveSendgridInbound`
 * verifies the security-policy signature over timestamp ‖ raw body, the ±300 s window, the form,
 * the route shape (`send_raw`), the envelope recipients (the only tenant routing) and the replay
 * receipt before the message is parsed and ingested. Answers: 200 `{received, outcome:
 * created|duplicate}`; refusals carry the fixed ADR-0099 `{error}` codes; 503 when not configured.
 */
import {
  Controller,
  HttpCode,
  HttpException,
  Inject,
  InternalServerErrorException,
  Logger,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  InboundWebhookError,
  receiveSendgridInbound,
  SENDGRID_SIGNATURE_HEADER,
  SENDGRID_TIMESTAMP_HEADER,
} from '@ledgerforce/ap';
import type { Database } from '@ledgerforce/db';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import { inboundBodyOf, type InboundBodyLimits } from '../security/inbound-body.ts';
import { Public } from '../tenancy/public.decorator.ts';
import { DB, SENDGRID_INBOUND } from '../tokens.ts';
import { failureLine } from './mailgun-inbound.controller.ts';

/** Security-policy public keys (several during a roll) and the domain of `bills-<token>@…`. */
export interface SendgridInboundConfig {
  readonly publicKeys: readonly string[];
  readonly inboundDomain: string;
  /**
   * Upload bounds of the shared body reader; with the Mailgun route configured too, both must give
   * the same effective limits or the API refuses to start (T-0300, r16 m-2).
   */
  readonly limits?: Partial<InboundBodyLimits>;
}

const header = (req: Request, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(', ') : v;
};

@Controller('webhooks/sendgrid')
export class SendgridInboundController {
  private readonly logger = new Logger('SendgridInbound');

  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(SENDGRID_INBOUND) private readonly config: SendgridInboundConfig | null,
  ) {}

  @Public()
  @Post('inbound')
  @HttpCode(200)
  async inbound(@Req() req: Request): Promise<{ received: true; outcome: string }> {
    if (!this.config || this.config.publicKeys.length === 0 || !this.config.inboundDomain) {
      throw new ServiceUnavailableException({ error: 'inbound_webhook_not_configured' });
    }
    const body = inboundBodyOf(req);
    if (!body) throw new HttpException({ error: 'unsupported_media_type' }, 415);
    try {
      const out = await receiveSendgridInbound(
        this.db,
        {
          body,
          contentType: req.headers['content-type'] ?? '',
          timestamp: header(req, SENDGRID_TIMESTAMP_HEADER),
          signature: header(req, SENDGRID_SIGNATURE_HEADER),
        },
        this.config,
      );
      return { received: true, outcome: out.outcome };
    } catch (e) {
      req.res?.setHeader('Connection', 'close');
      if (e instanceof InboundWebhookError) throw new HttpException({ error: e.reason }, e.status);
      this.logger.error(failureLine(e));
      throw new InternalServerErrorException({ error: 'internal_error' });
    }
  }
}
