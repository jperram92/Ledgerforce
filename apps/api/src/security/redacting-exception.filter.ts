/**
 * The API's global exception filter (T-0463, RQ-0255, DL-1653; T-0448 security review I-b).
 *
 * Nest's default `BaseExceptionFilter` (12.1.2) answers an unexpected error with
 * `500 {statusCode, message: 'Internal server error'}` and then logs the whole error object,
 * so its message and stack reach the log. Guard, database and Stripe messages can carry company
 * UUIDs and amounts (OWASP Logging Cheat Sheet; CWE-532). This filter keeps every answer as Nest
 * gives it and replaces only that log line:
 *
 * - `HttpException` (every 4xx/5xx the API raises on purpose): unchanged — Nest does not log it.
 * - Anything else: the same reply Nest builds (including its http-errors handling), then one error
 *   line `unexpected error <class> [<code>] on <METHOD> <route pattern> (request <id>)`. The class
 *   and code pass strict patterns; the route is Express's pattern (`/ar/invoices/:id`), never the
 *   URL; the request id is the one the API echoes (requestIdMiddleware, already a safe token).
 *   No message, no stack, no `cause`. Nest's `IntrinsicException` stays unlogged, as by default.
 *
 * Method-scoped filters (e.g. InvoicePdfSignInFilter for its 401s) still run first for what they
 * catch; everything they do not catch ends here.
 */
import {
  type ArgumentsHost,
  Catch,
  type HttpServer,
  HttpStatus,
  IntrinsicException,
  Logger,
} from '@nestjs/common';
import { type AbstractHttpAdapter, BaseExceptionFilter } from '@nestjs/core';
import type { Request } from 'express';
import { requestIdOf } from '../audit/request-id.ts';

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const METHOD = /^[A-Z]{3,7}$/;
const ROUTE = /^[A-Za-z0-9/:_.*-]{1,200}$/;

/** Class and code of an error, each only when it matches its strict pattern. */
export function errorFacts(error: unknown): { errorClass: string; errorCode: string | null } {
  const e = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const ctor = (e['constructor'] as { name?: unknown } | undefined)?.name;
  const name =
    typeof e['name'] === 'string' && e['name'] !== 'Error' && NAME.test(e['name'])
      ? e['name']
      : typeof ctor === 'string' && NAME.test(ctor) && ctor !== 'Object'
        ? ctor
        : typeof error === 'object' && error !== null
          ? 'Error'
          : typeof error;
  // Our errors carry `errorCode`; StripeApiError `stripeCode`; pg and Node errors `code`.
  const raw =
    typeof e['errorCode'] === 'string'
      ? e['errorCode']
      : typeof e['stripeCode'] === 'string'
        ? e['stripeCode']
        : e['code'];
  return { errorClass: name, errorCode: typeof raw === 'string' && CODE.test(raw) ? raw : null };
}

/** The one log line for an unexpected error: no message text, no stack. */
export function unexpectedErrorLine(error: unknown, req: Request | undefined): string {
  const { errorClass, errorCode } = errorFacts(error);
  const method = req && METHOD.test(req.method) ? req.method : '-';
  const routePath = (req?.route as { path?: unknown } | undefined)?.path;
  const route = typeof routePath === 'string' && ROUTE.test(routePath) ? routePath : '-';
  const id = (req ? requestIdOf(req) : undefined) ?? '-';
  return `unexpected error ${errorClass}${errorCode ? ` ${errorCode}` : ''} on ${method} ${route} (request ${id})`;
}

@Catch()
export class RedactingExceptionFilter extends BaseExceptionFilter {
  private static readonly log = new Logger('ExceptionsHandler');

  /** Nest's own handling of a non-HttpException, with the redacted line instead of the error. */
  override handleUnknownError(
    exception: unknown,
    host: ArgumentsHost,
    applicationRef: AbstractHttpAdapter | HttpServer,
  ): void {
    const body = this.isHttpError(exception)
      ? { statusCode: exception.statusCode, message: exception.message }
      : { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal server error' };
    const response: unknown = host.getArgByIndex(1);
    if (!applicationRef.isHeadersSent(response)) {
      applicationRef.reply(response, body, body.statusCode);
    } else {
      applicationRef.end(response);
    }
    if (exception instanceof IntrinsicException) return;
    const req = host.getType() === 'http' ? host.switchToHttp().getRequest<Request>() : undefined;
    RedactingExceptionFilter.log.error(unexpectedErrorLine(exception, req));
  }
}
