---
id: RQ-0255
title: How does the API log unexpected errors today, and how should it log them without raw message text or stack?
status: answered
opened: 2026-12-21
resolved: 2026-12-21
opened_by: claude
linked_tasks: [T-0463]
linked_adrs: []
superseded_by:
---

# RQ-0255: Logging unexpected API errors without raw text or stack

## Question

T-0463 (T-0448 security review I-b, DL-1630). The Stripe webhook controller rethrows errors it
does not expect: guard violations, `StripeApiError`, `StripePayoutError`, database errors. Other
controllers do the same. The review said Nest's default exception filter then logs the error's
`message` and `stack`, so guard and Stripe text (company UUIDs, amounts) reaches the API log.

- **Q1.** What exactly does the API log today for an unexpected error, and for an `HttpException`?
- **Q2.** Which pattern fits: a global exception filter that logs facts only, or a redacting Nest
  logger that rewrites whatever is logged?
- **Q3.** What must the line contain so an operator can still find the cause?
- **Q4.** What does the change leave out?

## Sources consulted

The proxy blocks most documentation sites, so the behaviour comes from the installed packages
(read-only). The standards are cited from the reviewer's working knowledge; they were **not**
fetched in this session.

| # | Source | Finding |
|---|---|---|
| S1 | `@nestjs/core@12.1.2` `exceptions/base-exception-filter.js` (installed) | `catch()`: an `HttpException` is answered with its own response and **not logged**. `handleUnknownError()`: answers `{statusCode: 500, message: 'Internal server error'}` (or, for http-errors-shaped errors, their status and message), then `BaseExceptionFilter.logger.error(exception)` unless it is an `IntrinsicException`. The whole error object is logged. |
| S2 | `@nestjs/common@12.1.2` `services/console-logger.service.js` (installed) | `error()` prints the message to stderr and then `printStackTrace(stack)`. For an Error argument both the message and the stack are printed. Reproduced in the T-0463 RED run (`.agent/evidence/T-0463/red.txt`): `[ExceptionsHandler] StripeApiError: stripe request failed (500): RAW-STRIPE-TEXT company 0190aaaa-… amount 123.45` plus the stack. |
| S3 | `@nestjs/core@12.1.2` `router/router-exception-filters.js` (installed) | Global filters (`APP_FILTER` or `useGlobalFilters`) are merged after method and controller filters. A filter is chosen by its `@Catch()` types, so method-scoped filters keep what they catch. |
| S4 | `apps/api/src/app.ts` (this repo) | `NestFactory.create(…, { logger: ['error', 'warn'] })`. No global filter, no custom logger. One method-scoped filter (`InvoicePdfSignInFilter`, 401 only). |
| S5 | `apps/api/src/ap/mailgun-inbound.controller.ts` `failureLine` (this repo, T-0215) | Precedent: the inbound webhooks log `inbound webhook failed: <class> <SQLSTATE>` and answer 500 `internal_error` themselves. |
| S6 | `connector-stripe` `errorSummary` (T-0448, DL-1629) | Precedent: class and code each through a strict pattern; `errorCode`, then `stripeCode`, then `code`. |
| S7 | `express@5.2.1` `application.js` `logerror`, `finalhandler@2.1.1` (installed) | An error passed to `next(err)` by plain Express middleware (`app.use`, outside Nest's router) goes to Express's final handler, which logs `err.stack` unless the env is `test`. Nest filters never see it. |
| S8 | OWASP Logging Cheat Sheet, "Data to exclude" (knowledge, not fetched) | Do not log sensitive personal data, financial data, or internal details not needed for troubleshooting. Keep an event identifier to correlate. |
| S9 | CWE-532 "Insertion of Sensitive Information into Log File"; CWE-209 "Generation of Error Message Containing Sensitive Information" (knowledge, not fetched) | Log files are a disclosure channel. The usual fix is to log a classified, minimal event and keep the details where access is controlled. |
| S10 | pino `redact` option, nestjs-pino, Sentry `beforeSend` / data scrubbing, Datadog sensitive-data scanner (knowledge, not fetched; none installed here) | Comparable tools redact **known paths or patterns** (e.g. `req.headers.authorization`, card numbers). They cannot reliably redact free text inside an error message, whose shape is unknown. Teams that need that keep the message out of the log and log a classification plus a correlation id. |

## Analysis

**Q1 (today).** See S1 and S2. An `HttpException` (all 4xx and 503 answers the API raises on
purpose) is answered and not logged. Anything else is answered 500 with Nest's fixed body and then
logged with its full message and stack. The RED run shows a Stripe error's text, with a company
UUID and an amount, in the log.

**Q2 (pattern).**

- **Option A: a redacting logger** (`app.useLogger(...)`) that rewrites lines. It sees only the
  error object or a string, so it would have to guess which text is sensitive. Every pattern
  approach in S10 fails on free text. It would also change every other Nest log line (bootstrap,
  pg-boss warnings). Rejected.
- **Option B: a global exception filter** (`APP_FILTER`) that extends `BaseExceptionFilter` and
  overrides only `handleUnknownError`. It keeps Nest's reply byte for byte (S1), including the
  http-errors branch, and replaces the single `logger.error(exception)` with a facts-only line. The
  `HttpException` branch is inherited unchanged, so 4xx and 503 answers and bodies cannot change.
  Method-scoped filters still win for what they catch (S3). **Chosen.**
- **Option C: try/catch in each controller** (the S5 pattern). This is already done where the body
  must be `internal_error`. Doing it everywhere duplicates code, and the review asked for the whole
  API. B covers every route; S5 stays as it is.

**Q3 (content).** The line is `unexpected error <class> [<code>] on <METHOD> <route pattern> (request <id>)`:

- The class and code follow S6. Each must match `^[A-Za-z][A-Za-z0-9_]{0,99}$` or
  `^[A-Za-z0-9_]{1,64}$`. The code comes from `errorCode`, then `stripeCode`, then `code`, which
  also covers SQLSTATE and Node error codes.
- The route is Express's *pattern* (`req.route.path`, e.g. `/ar/invoices/:id`), never the URL, so
  ids and query strings stay out.
- The request id is the one the API echoes in `x-request-id`. `requestIdMiddleware` already
  restricts it to `[A-Za-z0-9._-]{1,64}` or a UUID.
- It has no message, no stack and no `cause`.

An operator correlates through the request id. The error class and code (e.g.
`StripeApiError api_error`, `error 23505`) are usually enough to start investigating.
`IntrinsicException` stays unlogged, as it is by default.

**Q4 (left out).**

- **Plain Express middleware errors (S7).** For example a body-parser `SyntaxError` on malformed
  JSON is answered by Express's final handler, which logs `err.stack`. In production that can
  include a fragment of the request body. Nest filters never see these errors. Carded as T-0472
  (an Express error-handling middleware registered after Nest's router, with its own test).
- **Code and class shapes.** A code shaped like an identifier could in theory hold a secret
  (T-0448 review I-d). No current error does this, and the same residue is accepted in DL-1629.
- **Non-HTTP contexts** (none in the API) still use the inherited behaviour.

## Conclusion

- Register a global `RedactingExceptionFilter` (`APP_FILTER`) that extends Nest's
  `BaseExceptionFilter`.
- Override only `handleUnknownError`. The reply stays Nest's. The log becomes one facts-only line
  (class, code, method, route pattern, request id).
- `HttpException` answers are inherited unchanged.
- Test it at the API through the Stripe webhook with a sentinel UUID and amount, and assert on the
  captured stdout and stderr (T-0463 AC-2/3).
- Express-level middleware errors are a separate card (T-0472).
- Decision DL-1653.

## Addendum 1 (2026-12-22, T-0463 security review L3) — S7 and Q4 corrected

S7 and Q4 say that errors from plain Express middleware never reach Nest's filters. That is wrong
for the installed version: Nest 12.1.2 registers its own Express error handler, so these errors do
reach the global filters. With `NODE_ENV=production` the reviewer found that malformed JSON and a bad
URL parameter logged nothing, and that 413 and 415 logged only the redacted line. No tested path
leaked. T-0472 stays as a regression test of this behaviour (DL-1671).

## Addendum 2 (2026-12-23, T-0472 AC-1) — which middleware can call `next(err)`

Read from `apps/api/src/app.ts` and `apps/api/src/security/*` at 7c45723a, checked with
`middleware-errors.db.test.ts` (API created with NODE_ENV=production):

| Middleware | Errors it passes on | Answer today | Logged |
|---|---|---|---|
| Nest's JSON / urlencoded / raw parsers (100 kB, `rawBody: true`) | malformed JSON (SyntaxError, status 400), too large (413), unsupported charset or encoding (415) | 400 BadRequestException with the parser's message (a position, not the text); 413 `{statusCode, message: 'request entity too large'}`; 415 `{statusCode, message: 'unsupported charset "<CHARSET>"'}` | 400: nothing; 413/415: one redacted line |
| Express router parameter decoding | an undecodable `%` sequence does not match the route | 404, Nest's default body naming the requested path | nothing |
| `applySecurity` (headers, trusted proxy hops, rate limits) | none: rate limiting answers 429 `rate_limited` itself | — | — |
| CSRF guard | none: answers 403 `csrf_rejected` itself | — | — |
| Statement import and logo upload readers (`scopedJsonBody`) | none: answer 400 `invalid_json` / `request_aborted`, 413, 415 themselves | — | — |
| Inbound webhook readers (Mailgun, SendGrid, Postmark, SES) | none: answer their refusals themselves | — | — |
| `requestIdMiddleware` | none | — | — |

So every error that reaches Express's chain goes through Nest's global filter (addendum 1); nothing
reaches Express's final handler, which would log `err.stack` outside the test environment. The 404
and 415 bodies echo the requester's own path or charset back to the requester only. DL-1722.


## Addendum 3 (2026-12-24, T-0486 security review 1 L3 and I4) — corrections to addendum 2

Addendum 2 stays as written; these rows correct it (DL-1731). Checked with
`middleware-errors.db.test.ts` (NODE_ENV=production):

| Addendum 2 said | Correct |
|---|---|
| Malformed JSON: the 400 carries "the parser's message (a position, not the text)" | Depends on the input. For an unexpected token at the start, V8's message quotes up to the first ten characters of the body (`Unexpected token 'z', "zz_raw_t04"... is not valid JSON`). It is a piece of request text, but it goes back only to the requester, in a JSON answer with `nosniff` and CSP `default-src 'none'`. Nothing is logged. |
| Undecodable `%` parameter: "does not match the route, 404" | Only when no route matches that path. On a route with a parameter (`/users/:id`, `/periods/:id/reopen-requests`), the router's decoding fails with 400 `Failed to decode param '<raw>'`, a Nest BadRequestException naming the raw parameter to the requester. Nothing is logged. Both cases are tested. |
| (not listed) | Corrupt gzip body (`Content-Encoding: gzip` with no gzip data): 400 `{statusCode, message: 'incorrect header check'}`, one redacted line (`Z_DATA_ERROR`). |
| (not listed) | Upload aborted mid-body: no answer (the client is gone), one redacted line (`BadRequestError ECONNABORTED`). |

The conclusion of addendum 2 holds: every error that Express middleware passes on reaches Nest's
global filter, and nothing raw is logged.
