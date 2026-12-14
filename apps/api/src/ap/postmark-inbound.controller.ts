/**
 * POST /webhooks/postmark/inbound (T-0224, ADR-0139 rules 1, 3, 7; RQ-0242 F1–F3). Public:
 * Postmark has no session. The route-scoped reader (`security/inbound-body.ts`, shared with the
 * other inbound routes) has already refused a non-JSON media type or an oversize body and kept the
 * bytes; `receivePostmarkInbound` checks the optional source allow-list and the HTTP Basic
 * credentials before the JSON is parsed, then the route shape (`RawEmail`), the routing by
 * `OriginalRecipient` and the replay receipt before the message is ingested. Terminal refusals
 * answer 403 (Postmark stops retrying only on 403); bodies carry the fixed ADR-0099 `{error}`
 * codes; 503 when not configured. Postmark signs nothing: see ADR-0139 rule 7.
 *
 * T-0416 M-2: the source allow-list and the credentials are header facts, so `postmarkPreauth`
 * runs them in the body reader before it reserves a slot or reads a byte; the controller checks
 * them again (unchanged order) for a request that reached it.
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
  checkPostmarkAuthorization,
  InboundWebhookError,
  postmarkAllowList,
  postmarkStatus,
  receivePostmarkInbound,
} from '@ledgerforce/ap';
import type { Database } from '@ledgerforce/db';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import {
  inboundBodyOf,
  type InboundBodyLimits,
  type InboundRefusal,
} from '../security/inbound-body.ts';
import { clientAddress } from '../security/rate-limit.ts';
import { Public } from '../tenancy/public.decorator.ts';
import { DB, POSTMARK_INBOUND } from '../tokens.ts';
import { failureLine } from './mailgun-inbound.controller.ts';

/** Basic credential pairs (several during a roll), the inbound domain, an optional allow-list. */
export interface PostmarkInboundConfig {
  readonly credentials: readonly string[];
  readonly inboundDomain: string;
  /** Comma-separated IPv4/IPv6 addresses or CIDRs Postmark may post from; absent = any. */
  readonly allowedSources?: string;
  /** Upload bounds of the shared body reader; must equal the other configured routes' (r16 m-2). */
  readonly limits?: Partial<InboundBodyLimits>;
}

/**
 * The Postmark checks that need no body (ADR-0139 rule 3 as amended by T-0416): source address in
 * the allow-list when one is set (403 `forbidden_source`), then `Authorization: Basic` equal to a
 * configured pair (401 `missing_credentials` / `bad_credentials`). Null: let the reader read.
 */
export function postmarkPreauth(
  config: PostmarkInboundConfig,
): (req: Request) => InboundRefusal | null {
  const allowSource = config.allowedSources ? postmarkAllowList(config.allowedSources) : undefined;
  return (req) => {
    try {
      if (allowSource && !allowSource(clientAddress(req))) {
        throw new InboundWebhookError('forbidden_source');
      }
      checkPostmarkAuthorization(req.headers.authorization, config.credentials);
      return null;
    } catch (e) {
      if (e instanceof InboundWebhookError) {
        return { status: postmarkStatus(e), error: e.reason };
      }
      throw e;
    }
  };
}

@Controller('webhooks/postmark')
export class PostmarkInboundController {
  private readonly logger = new Logger('PostmarkInbound');
  private readonly allowSource: ((address: string) => boolean) | undefined;

  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(POSTMARK_INBOUND) private readonly config: PostmarkInboundConfig | null,
  ) {
    this.allowSource = config?.allowedSources
      ? postmarkAllowList(config.allowedSources)
      : undefined;
  }

  @Public()
  @Post('inbound')
  @HttpCode(200)
  async inbound(@Req() req: Request): Promise<{ received: true; outcome: string }> {
    if (!this.config || this.config.credentials.length === 0 || !this.config.inboundDomain) {
      throw new ServiceUnavailableException({ error: 'inbound_webhook_not_configured' });
    }
    const body = inboundBodyOf(req);
    if (!body) throw new HttpException({ error: 'unsupported_media_type' }, 415);
    try {
      const out = await receivePostmarkInbound(
        this.db,
        { body, authorization: req.headers.authorization, clientAddress: clientAddress(req) },
        {
          credentials: this.config.credentials,
          inboundDomain: this.config.inboundDomain,
          allowSource: this.allowSource,
        },
      );
      return { received: true, outcome: out.outcome };
    } catch (e) {
      req.res?.setHeader('Connection', 'close');
      if (e instanceof InboundWebhookError) {
        throw new HttpException({ error: e.reason }, postmarkStatus(e));
      }
      this.logger.error(failureLine(e));
      throw new InternalServerErrorException({ error: 'internal_error' });
    }
  }
}
