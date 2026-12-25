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
 *   T-0478: then `constraint <name>` for a database error on our schemas, and `at <path>:<line>`
 *   for up to two application frames (`errorLocation`). No message, no stack, no `cause`. Nest's `IntrinsicException` stays unlogged, as by default.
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
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Request } from 'express';
import { requestIdOf } from '../audit/request-id.ts';

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const METHOD = /^[A-Z]{3,7}$/;
const ROUTE = /^[A-Za-z0-9/:_.*-]{1,200}$/;

/**
 * The repository root of this install: `<root>/apps/api/{src,dist}/security/` holds this module in
 * the source tree and in the built image alike.
 */
const APP_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
/** One V8 stack frame: `at fn (location)` or `at location`, location `file:line:column`. */
const FRAME = /^\s+at (?:.*?\()?((?:file:\/\/)?\/[^():]+):(\d{1,7}):\d{1,7}\)?$/;
/** An application file relative to the root: source or built, never a dependency. */
const APP_FILE = /^(?:apps|packages)\/(?:[A-Za-z0-9_.-]+\/){1,12}[A-Za-z0-9_.-]+\.(?:ts|js|mjs)$/;
/** Our schemas (migrations): a constraint there is named by our DDL, never by data. */
const OWN_SCHEMAS = new Set(['app', 'audit']);
const CONSTRAINT = /^[a-z][a-z0-9_]{0,62}$/;

/** How many stack frames `errorLocation` looks at, at most (V8 records 10 by default). */
const MAX_FRAMES = 50;

/** Line counts of application files already read (only files that exist under a root). */
const LINES = new Map<string, number>();
const LINES_MAX = 5000;

/** The file's line count when it is an existing regular file, else null; cached when found. */
function lineCount(path: string): number | null {
  const known = LINES.get(path);
  if (known !== undefined) return known;
  let n: number;
  try {
    if (!statSync(path).isFile()) return null;
    n = readFileSync(path, 'utf8').split('\n').length;
  } catch {
    return null;
  }
  if (LINES.size < LINES_MAX) LINES.set(path, n);
  return n;
}

/**
 * Where an error was raised (T-0478, DL-1723; T-0486 review L1 and L2, DL-1731): up to two
 * application stack frames as `path:line`, relative to the install root. Frames are read only
 * after the error's own header (`<name>: <message>`, which may hold request text and forged
 * frames); when the stack does not start with that header, nothing is read. A frame counts only
 * under the root, outside node_modules, without `.` or `..` segments, through the strict APP_FILE
 * pattern, and for a file that exists there with at least that many lines: a frame forged in a
 * message that was cut back after the stack was built names nothing: V8 fixes the header at the
 * first read of `.stack` (DL-1748, correcting DL-1731's "at construction"), so a message cut after
 * that read is a prefix of the header and the forged frame cannot be told apart by text. At most
 * 50 frames are looked at. A path holds
 * source file names only and a line only digits. Never throws: any failure gives no location, so
 * the redacted line is always logged. In the built image the frames name `apps/api/dist/...js`, or
 * the source file and line where Node maps them (`--enable-source-maps`, Dockerfile).
 */
export function errorLocation(error: unknown, root: string = APP_ROOT): string[] {
  try {
    return locate(error, root);
  } catch {
    return [];
  }
}

function locate(error: unknown, root: string): string[] {
  if (!(error instanceof Error)) return [];
  const stack: unknown = error.stack;
  if (typeof stack !== 'string') return [];
  const header = Error.prototype.toString.call(error);
  if (!stack.startsWith(`${header}\n`)) return [];
  const found: string[] = [];
  // At most MAX_FRAMES frames are looked at, so a stack padded with forged frames costs no more
  // than that many file checks (T-0486 re-review 1 R4, DL-1748).
  for (const line of stack.slice(header.length + 1).split('\n', MAX_FRAMES)) {
    const m = FRAME.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const file = m[1].startsWith('file://') ? decodeURIComponent(m[1].slice(7)) : m[1];
    if (!file.startsWith(`${root}/`)) continue;
    const rel = file.slice(root.length + 1);
    const segments = rel.split('/');
    if (
      rel.includes('node_modules/') ||
      segments.includes('..') ||
      segments.includes('.') ||
      !APP_FILE.test(rel)
    ) {
      continue;
    }
    const lines = lineCount(file);
    if (lines === null || Number(m[2]) < 1 || Number(m[2]) > lines) continue;
    found.push(`${rel}:${m[2]}`);
    if (found.length === 2) break;
  }
  return found;
}

/** The violated constraint of a database error, only on our schemas and by a strict pattern. */
export function errorConstraint(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const { schema, constraint } = error as { schema?: unknown; constraint?: unknown };
  return typeof schema === 'string' &&
    OWN_SCHEMAS.has(schema) &&
    typeof constraint === 'string' &&
    CONSTRAINT.test(constraint)
    ? constraint
    : null;
}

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
  const constraint = errorConstraint(error);
  const at = errorLocation(error);
  return `unexpected error ${errorClass}${errorCode ? ` ${errorCode}` : ''}${constraint ? ` constraint ${constraint}` : ''} on ${method} ${route} (request ${id})${at.length > 0 ? ` at ${at.join(', ')}` : ''}`;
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
