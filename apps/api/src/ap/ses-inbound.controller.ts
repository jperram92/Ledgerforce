/**
 * POST /webhooks/ses/inbound (T-0224, ADR-0139 rules 1, 4, 7; RQ-0242 F4–F7). Public: SNS has no
 * session. The route-scoped reader has already refused a wrong media type or a body over 1 MiB and
 * kept the bytes; `receiveSesInbound` verifies the SNS signature (configured topic first, pinned
 * certificate URL, RSA SHA1/SHA256, the 3,900 s window), confirms a subscription through its
 * pinned SubscribeURL, and for an SES `Received` notification checks the S3 action (configured
 * bucket and prefix), routes by the receipt recipients, fetches the object with SigV4 (least
 * privilege, bounded) before any tenant transaction, and records the replay receipt before the
 * message is ingested. Answers: 200 `{received, outcome}`; refusals carry fixed `{error}` codes
 * (406 terminal — SNS does not retry 4xx; 502 `upstream_unavailable` is retried); 503 when not
 * configured.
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
  receiveSesInbound,
  s3ObjectFetcher,
  snsCertificateFetcher,
  snsSubscriptionConfirmer,
  SNS_MESSAGE_TYPE_HEADER,
  type SesInboundOptions,
} from '@ledgerforce/ap';
import type { Database } from '@ledgerforce/db';
import type { Request } from 'express';
import type { Kysely } from 'kysely';
import {
  inboundBodyOf,
  inboundReserveOf,
  type InboundBodyLimits,
} from '../security/inbound-body.ts';
import { clientAddress } from '../security/rate-limit.ts';
import { Public } from '../tenancy/public.decorator.ts';
import { DB, SES_INBOUND } from '../tokens.ts';
import { failureLine } from './mailgun-inbound.controller.ts';

export interface SesInboundConfig {
  readonly topicArns: readonly string[];
  readonly bucket: string;
  readonly prefix: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly inboundDomain: string;
  /** 2: refuse SNS SignatureVersion 1 (SHA-1), T-0416 L-3; absent: accept 1 and 2. */
  readonly minSignatureVersion?: 2;
  /** Upload bounds of the shared body reader; must equal the other configured routes' (r16 m-2). */
  readonly limits?: Partial<InboundBodyLimits>;
  /** Tests only: the HTTP client for the certificate, S3 and confirmation requests. */
  readonly fetchFn?: typeof fetch;
}

@Controller('webhooks/ses')
export class SesInboundController {
  private readonly logger = new Logger('SesInbound');
  private readonly options: Omit<SesInboundOptions, 'nowSeconds'> | null;

  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(SES_INBOUND) config: SesInboundConfig | null,
  ) {
    const fetchFn = config?.fetchFn ?? fetch;
    this.options =
      config && config.topicArns.length > 0 && config.inboundDomain !== ''
        ? {
            topicArns: config.topicArns,
            bucket: config.bucket,
            prefix: config.prefix,
            inboundDomain: config.inboundDomain,
            // One cache per process: certificates are fetched once per URL.
            certificate: snsCertificateFetcher({ fetchFn }),
            fetchObject: s3ObjectFetcher({
              region: config.region,
              credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
              },
              fetchFn,
            }),
            confirmSubscription: snsSubscriptionConfirmer(fetchFn),
            minSignatureVersion: config.minSignatureVersion,
          }
        : null;
  }

  @Public()
  @Post('inbound')
  @HttpCode(200)
  async inbound(@Req() req: Request): Promise<{ received: true; outcome: string }> {
    if (!this.options) {
      throw new ServiceUnavailableException({ error: 'inbound_webhook_not_configured' });
    }
    const body = inboundBodyOf(req);
    if (!body) throw new HttpException({ error: 'unsupported_media_type' }, 415);
    const type = req.headers[SNS_MESSAGE_TYPE_HEADER];
    try {
      const out = await receiveSesInbound(
        this.db,
        {
          body,
          messageType: Array.isArray(type) ? type.join(',') : type,
          // The S3 object shares the reader's byte budget (T-0416 L-2).
          reserve: inboundReserveOf(req),
          // The certificate fetch budget is per client address (T-0417 N-1).
          clientAddress: clientAddress(req),
        },
        this.options,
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
