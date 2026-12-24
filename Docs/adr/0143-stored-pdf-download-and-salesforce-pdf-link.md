---
adr: 0143
title: "Stored invoice PDFs are downloaded only through an authenticated, RBAC-checked API route; LF_PDF_Link__c is a non-secret deep link to it (no signed URLs); RFC 6266/8187 file names"
status: Accepted
date: 2026-12-15
author: claude
category: security
human_gate: yes (delegated, DL-0691) — Proposed until the independent security review of T-0391
supersedes: none
superseded_by: none
---

# ADR-0143: Stored PDF download and the Salesforce PDF link

## Status

Proposed 2026-12-15 by the building agent under the product owner's standing delegation (DL-0691,
AGENTS.md §6): research RQ-0250, decisions DL-1576..DL-1580, tests listed below. A security ADR
needs an independent security review; it moves to Accepted when T-0391's review passes.

Accepted 2026-12-20 (DL-1581): the independent security review of T-0391 passed with no
critical, high or medium findings (`.agent/evidence/T-0391/security-review-1.md`). Its two low
findings (bidi/format characters in `filename*`; a cross-site popup can tell a download from a
404 for a signed-in user who already holds both UUIDs) and info items I-2/I-3 are carded as
T-0442; this ADR accepts the L-2 residual until that card lands.

## Context and problem statement

T-0119 (ADR-0136) stores the PDF of every posted invoice in `app.document_rendition` (RLS,
append-only). Users need to download it, and Salesforce's `LF_Invoice__c.LF_PDF_Link__c` (design
§5.4) must point at it without publishing tenant files (RQ-0135 check 4). The file name carries
the tenant-configured invoice number, which may contain `"`, `;`, `/`, `\` and non-ASCII
(T-0392 security review L-3).

## Decision drivers

- Tenant isolation and RBAC decide every read (design §6); nothing is readable by URL alone.
- No bearer secrets at rest in a third-party system (OWASP REST and Session Management cheat
  sheets, RQ-0250 S1, S2).
- No CORS (ADR-0054), CSRF rules unchanged (ADR-0076), no new runtime dependency.
- A tenant-controlled string must never change the structure of a response header.

## Considered options

1. **Short-lived signed URL** written to LF_PDF_Link__c (HMAC over tenant, document, expiry).
2. **Long-lived signed/unguessable URL** (as Stripe/Xero customer invoice links).
3. **Apex callout or LWC fetch** from Salesforce to the API (Named Credential / CORS).
4. **Non-secret deep link** to an authenticated LedgerForce route; the browser's own LedgerForce
   session (`SameSite=Lax`) authenticates the click.

## Decision outcome

Chosen option: **4**.

1. `GET /ar/invoices/:id/pdf?company_id=` returns the stored rendition. It requires `ar.read`
   (guard, `@RequirePermission`); the tenant is the authenticated principal's (session or API
   token) through `TenantTx` and RLS — never a URL parameter. `company_id` only selects one of
   the tenant's companies. Another tenant's or company's invoice, a draft and an invoice not yet
   rendered are the same `404 {"error":"not_found"}`; no credentials 401; no permission 403.
2. Response headers: `Content-Type: application/pdf`, `Content-Length`,
   `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`,
   `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox` (as inbox PDFs,
   RQ-0148) and `Content-Disposition: attachment` — never `inline`.
3. File names are encoded by `contentDispositionAttachment()` (apps/api/src/security/
   content-disposition.ts), RFC 6266 with RFC 8187 (RFC 5987) extended values: control
   characters, `/` and `\` become `_`; `filename="…"` is an ASCII fallback in which every
   character outside `[A-Za-z0-9 ._()-]` is `_` (so it can never contain `"`, `\`, `;` or `%`);
   `filename*=UTF-8''…` (percent-encoded UTF-8, `attr-char` kept) is added whenever the fallback
   differs. The ABA download uses the same function.
4. `LF_PDF_Link__c` = `https://<LF_PUBLIC_URL origin>/ar/invoices/<invoice id>/pdf?company_id=<company id>`.
   The write-back handler derives it from its `publicUrl` option (https origin only) and the
   event's company for every LF_Invoice__c row whose status is not Draft; outbox payloads stay
   origin-free. The link holds no secret: two UUIDs.

### Consequences

- Good: no new key, no expiry, no revocation problem; Salesforce sharing never decides who reads a
  LedgerForce document; logs, Referer, bookmarks and CRM exports of the link disclose nothing
  usable; RBAC changes and user deactivation in LedgerForce take effect at once.
- Good: a hostile invoice prefix cannot add or alter header parameters; non-ASCII names survive.
- Bad: the person clicking needs a LedgerForce account with `ar.read` and an open session; a
  Salesforce-only user cannot open the PDF (intended). A signed-out click shows the API's 401
  JSON until T-0441 adds the sign-in round trip.
- Neutral: the link exists in Salesforce only once the write-back handler is registered in the
  worker with `LF_PUBLIC_URL` (T-0441).

### Why not the others

- 1: a stored field outlives a short expiry; refreshing it costs write-backs (design §5.6) and the
  window still exposes the PDF to every CRM reader. 2: a bearer credential at rest in a third-party
  system — exactly the "publish tenant files" RQ-0135 forbids. 3: needs CORS (rejected by
  ADR-0054) or an integration-user credential that bypasses LedgerForce RBAC and passes the bytes
  through Salesforce.

## Validation

- `apps/api/src/ar/invoice-pdf.db.test.ts` (api-db, SS-PLAT-414/415/416): bytes and headers for
  `ar.read`; 403 without it; 401 without a session; 404 for another tenant's user, another
  company, a draft and an unknown id (a posted invoice whose PDF is not rendered yet takes the
  same not-found path but has no test of its own — review I-1, added by T-0442); a hostile prefix (`/"; filename=a.exe;`) yields a header
  with exactly one `filename` and one `filename*` parameter.
- `apps/api/src/security/content-disposition.test.ts` (unit): the encoding rules over hostile and
  exhaustive inputs.
- `packages/connectors/salesforce/src/writeback/pdf-link.contract.test.ts` (connector, SS-PLAT-417): the
  write-back carries the link for posted invoices, none for drafts, none without an https
  `publicUrl`, and an explicit value is not overwritten.
- `apps/api/src/ap/payment-batch-aba.db.test.ts`: the ABA header is unchanged.

## Amendment 1 (2026-12-20, T-0442, DL-1586..DL-1588) — hardening from the T-0391 security review

Added after acceptance; the accepted text above is unchanged. Research: RQ-0250 addendum A1.

1. **File names (review L-1, DL-1586).** Decision item 3 is extended: besides control characters
   (Unicode Cc), `/` and `\`, every format character (Unicode Cf: bidi overrides and isolates
   U+202A–U+202E and U+2066–U+2069, zero-width U+200B–U+200F, U+061C, soft hyphen, BOM, tags) and
   the line and paragraph separators (Zl, Zp) become `_` before encoding, so `filename*` can no
   longer display a spoofed name.
2. **Cross-site popup oracle (review L-2, DL-1587).** The L-2 residual that the Status section
   accepted is closed, not carried: `GET /ar/invoices/:id/pdf` answers a request whose
   `Sec-Fetch-Site` is neither `same-origin` nor `none` with the same `404 {"error":"not_found"}`
   as not-found, before any lookup, unless it is a user-activated top-level navigation
   (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`, `Sec-Fetch-User: ?1`). A request
   without Fetch Metadata (browsers before 2023, API clients) is not refused
   (`apps/api/src/security/fetch-metadata.ts`). The Salesforce click (I-2) keeps working.
   - **Residual (accepted):** a hostile page that already knows both UUIDs can still learn
     existence once per real user click it lures (each probe needs a fresh user activation — corrected by item 6: one
     activation allows a burst of about five seconds), and
     browsers without Fetch Metadata are not covered. No content is ever disclosed, and the 401,
     403, CORP, frame-ancestors and SameSite=Lax controls are unchanged.
3. **Explicit `pdfUrl` (review I-3, DL-1588).** Decision item 4 is extended: an explicit `pdfUrl`
   in a write-back payload is accepted only on the deployment's https public origin
   (`mapToRecords(payload, { pdfOrigin })`); another origin, or any explicit link when no origin
   is configured, is refused (TypeError, the outbox retries and dead-letters it). The nightly
   re-push has no origin and reports such an event as unmappable. `null` (clear) is allowed.
4. **Validation.** I-1: `invoice-pdf.db.test.ts` now has its own case for a posted invoice whose
   PDF is not rendered yet (same 404). Further tests: `content-disposition.test.ts`
   (SS-PLAT-418, every Cf/Zl/Zp code point), `fetch-metadata.test.ts` and `invoice-pdf.db.test.ts`
   (SS-PLAT-419: cross-site click 200, scripted cross-site and same-site navigations 404 identical
   to not-found, legacy and address-bar requests 200), `pdf-link.contract.test.ts` and
   `stale-writebacks.test.ts` (SS-PLAT-420). The file-name note in Validation above
   (`pdf-link.test.ts`) refers to `pdf-link.contract.test.ts` (review I-1).
6. **Correction to item 2's residual (T-0442 security review F-1, DL-1596).** "Once per real user
   click" understates it. In Chromium a user activation lasts about five seconds, and a page that
   holds a popup can re-navigate it from script within that window with `Sec-Fetch-User: ?1`
   still sent: the review measured 9 probes in about 4.4 s after one lured click, after which every
   probe gets the uniform 404. The accepted residual is therefore **a short burst of existence
   checks (about five seconds) per lured user click**, still requiring both UUIDs, disclosing no
   content and starting a visible download for every hit. The stronger remedy (a same-origin
   interstitial "Download invoice" page for every cross-site click, at the cost of one extra
   click) is carded as T-0449 and would close the burst.
5. **I-4** stays with T-0441 (same-origin relative return path only); **I-5** needs no action.

## Amendment 2 (2026-12-21, T-0441, DL-1607..DL-1610) — the sign-in round trip and the worker wiring

Added after acceptance; the accepted text and amendment 1 are unchanged. Research: RQ-0250
addendum A2. It replaces the Consequences notes "A signed-out click shows the API's 401 JSON until
T-0441 adds the sign-in round trip" and "the link exists in Salesforce only once the write-back
handler is registered" for deployments that run this version.

1. **Signed-out click (DL-1607).** A 401 of `unauthenticated` or `session_expired` on a GET
   top-level document navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`, no
   `Authorization` header) to `GET /ar/invoices/:id/pdf` with UUID `id` and `company_id` becomes
   `303 See Other` to `/sign-in?return_to=/sales/invoices/<id>?company_id=<company>`
   (`Cache-Control: no-store`; `apps/api/src/auth/sign-in-redirect.filter.ts`). Every other 401 is
   unchanged. The redirect precedes the Fetch Metadata check and the lookup and is identical for
   every id.
2. **Return path (DL-1608, review I-4).** Accepted only as a same-origin relative path
   (`RETURN_TO`, `apps/api/src/auth/return-to.ts`) by the web sign-in page, by
   `GET /t/:slug/auth/login?return_to=` (else 400 `invalid_request` before the IdP) and again by
   `/auth/callback`, which redirects a login there (invalid → `/`). It travels in the cookie
   `lf_return_to` (HttpOnly, SameSite=Lax, Path=/auth, 10 minutes), because login rows of
   `app.auth_request` cannot hold it (migration 0019).
3. **Landing page (review F-4).** The round trip lands on the web invoice page, not the PDF route;
   its "Download PDF" link is a same-origin request that the amendment 1 item 2 policy allows. The
   policy itself is unchanged (T-0449).
4. **Worker (DL-1609).** The worker registers `salesforceWriteBackHandler` when the KMS is
   configured, with `publicUrl` = `LF_PUBLIC_URL` when it is an https origin (else no link, logged).
5. **Validation.** `apps/api/src/ar/invoice-pdf-sign-in.db.test.ts` (SS-PLAT-429/430, real OpenID
   Provider, script-submitted IdP return), `apps/web/src/return-to.test.tsx` (SS-PLAT-430),
   `tests/e2e/web/invoice-pdf.spec.ts` (SS-PLAT-429/431), `apps/worker/src/salesforce-writeback.test.ts`
   (SS-PLAT-428). An independent security review of T-0441 is required before main (DL-0691).

## Note to amendment 2 (2026-12-21, T-0462, DL-1643..DL-1646) — wording and the review residuals

Added after amendment 2 was accepted (DL-1627); the accepted text, amendment 1 and amendment 2 are
unchanged. It records the wording corrections of the T-0441 security review (I-5) and what T-0462
changed. Research: RQ-0250 addendum A3.

1. *Item 1, "identical for every id".* Read: the status, headers and shape are **the same whether
   or not the invoice exists**; the Location echoes only the ids the caller sent.
2. *Item 2, cookie attributes.* `lf_return_to` is also `Secure` whenever the session cookie is
   (https public URL). Since T-0462 (DL-1643) its value is bound to the login: the base64url
   SHA-256 of that login's OIDC state followed by the path, and the callback honours only a value
   bound to the state it has just proved (exactly one distinct path, else `/`). This closes the
   review's L-1 residual (a sibling subdomain planting `lf_return_to`). A failed callback now
   clears `lf_oidc` and `lf_return_to` too (I-1; before T-0462 it left them until they expired).
   The return-path rule also refuses `//` anywhere and `.`/`..` path segments in every WHATWG
   spelling (DL-1644, L-2). `__Host-` cookie names are carded as T-0468.
3. *Item 4, worker.* Before T-0462 a value that is not an http(s) origin stopped the worker
   whether or not the KMS was configured. Since T-0462 (DL-1646) it stops the worker only with the
   KMS; without it the value is unused and is logged as ignored.
4. *Web (review I-2, I-3; DL-1645).* Every route's `validateSearch` names every key it knows, so
   TanStack never keeps a raw value it dropped; the invoice page names the hinted company when it
   differs from the company the other pages use.
5. *Correction to point 2 (T-0462 security review N-1, DL-1656).* "Closes L-1" holds for the
   victim's own login: a planted `lf_return_to` alone is never used. It does not hold when the
   sibling subdomain also plants `lf_oidc` from a login the attacker started: the victim is then
   signed in to the attacker's account and lands on the attacker's chosen in-app page. That is
   login CSRF by cookie tossing; it existed before T-0441 and stays open until T-0468 (`__Host-`).

## Amendment 3 (2026-12-23, T-0470, RQ-0256, DL-1686) — a PDF printing a replaced remittance account is not served

**Status of this amendment: Accepted** (2026-12-23, under the DL-0691 delegation for category
security, after the independent security review passed in round 3:
`.agent/evidence/T-0470/security-review-3.md`; DL-1703). The accepted text, amendments 1–2 and the note are unchanged. Corrected
after security review 1 (M-2, L-1, L-4; DL-1695, DL-1696); items 5–6 are added.

1. `GET /ar/invoices/:id/pdf` serves the **current version** of the stored PDF (ADR-0136 amendment 6:
   the original or its latest reissue), and only while the remittance account it prints is still the
   designated, active one, or it prints none. It reads the designation with the company's
   `ar_settings` row held `FOR SHARE` for the request transaction (which also blocks an archive of
   the designated account; ADR-0136 amendment 6 item 4).
2. Otherwise the answer is `409` with `Cache-Control: no-store` and no PDF bytes:
   `{"error":"pdf_outdated","state":"preparing"|"stalled","message":…}`, or, for a PDF stored before
   the printed account was recorded that the records cannot prove printed none (ADR-0136 amendment 6
   item 7), `{"error":"pdf_needs_review","state":"needs_review","message":…}`. The status differs from 404 only for a caller who already passes the
   fetch-metadata check, the session, `ar.read` and RLS, so it is no oracle beyond item 1 of the
   decision. A Salesforce user's click on `LF_PDF_Link__c` gets the same.
3. With a document outbox wired, the handler publishes `documents.invoice_pdf.requested` (payload:
   the invoice's party id and `purpose: 'reissue_only'`) in the request transaction and returns the
   409 body rather than throwing, so the read-method transaction commits it. It publishes only when
   no request for the invoice is still waiting for the PDF job (a transaction advisory lock per
   invoice serialises concurrent GETs), so repeated and parallel downloads queue one request (review
   L-1; the first text called the write "idempotent in effect", which was false: every GET wrote an
   event and each led to a stored event). This is the only write a GET of this route makes; it runs
   under the same guards as the download and writes no audit row (read method). Without an outbox
   the answer is still 409 (`stalled`). **A lost request** (re-review L-1, DL-1701): a request with
   no inbox row counts as pending only while it is younger than six hours, or its last recorded
   delivery failure is younger than six hours, or an unresolved Sync issue (`open` or `retried`)
   exists for it. A request whose job was lost (for example a pg-boss table restored without it, or
   the job lost between retries) and that has no unresolved Sync issue — including one whose dead
   letter itself failed, so no Sync issue was ever recorded (re-review 3 L-1) — stops blocking six
   hours after it was queued or last failed, and the next download queues a new reissue-only
   request. While a Sync issue is open or retried, retrying it is the repair; an ignored one no
   longer blocks. No second email can follow: reissue-only requests
   never email, and a late run of the lost request finds the PDF in force and stores nothing.
4. Serving the outdated PDF "with a warning to staff" was rejected (RQ-0256 F3): the PDF travels on
   without the warning.
5. **A download never causes an email** (review M-2). The reissue-only purpose travels to the stored
   event, which the invoice email ignores, and the PDF job announces a reissue-only render only when
   it stored a new version (ADR-0136 amendment 6 item 8).
6. **What people see** (review L-4). The state is `preparing` while a request is pending for less
   than 10 minutes; `stalled` when it has waited 10 minutes or more, has a recorded delivery failure,
   or no outbox is wired — the no-renderer case: without a renderer the PDF job is not registered and
   the request waits, so after 10 minutes the message tells the person to ask an administrator to
   check Sync issues and the PDF renderer instead of promising a PDF "in a minute". The web invoice
   page fetches the PDF on a plain click and shows the message with a **Try again** button (the link
   stays an `<a href download>` for middle-click and the sign-in round trip). A browser navigation
   (`Sec-Fetch-Dest: document`, e.g. the Salesforce link) gets the same text as a small HTML page —
   no script, CSP `default-src 'none'` with only its style block allowed by hash, no framing — with a
   "Try again" link, except for `needs_review`, which no retry can fix.


## Amendment 4 — 2026-12-23: earlier PDF versions and the review of a legacy PDF (T-0487, RQ-0258, DL-1711..DL-1715)

**Status of this amendment: Accepted 2026-12-24** (security; under the DL-0691 delegation, after three
independent security reviews of T-0487, the last a PASS; DL-1776).

1. **Two new permissions** (ADR-0023 catalogue, mirrored by `app.permission_known` in migration
   0119; the round reserved 0120, corrected by DL-1738): `ar.invoice.pdf_history.read` (read: Owner, Finance Admin, Approver, Auditor) and
   `ar.invoice.pdf_review` (write: Owner, Finance Admin, Approver). `ar.invoice.pdf_review` is in
   `STEP_UP_PERMISSIONS` (fail-closed step-up, ADR-0025); both are in `TOKEN_FORBIDDEN_SCOPES`
   (ADR-0027; mirrored by `app.token_scope_allowed`): a bearer token never fetches a replaced bank
   account and cannot attest a comparison.
2. **`GET /ar/invoices/:id/pdf/versions?company_id=`** (`ar.read`): every stored version — number,
   stored date, size, reason, state (`current`, `replaced`, `needs_review`, `outdated`) and what bank
   details it printed as a status (`none`, `in_force`, `replaced`, `not_recorded`); never the
   account id or number. Another tenant's or company's invoice, a draft, or an invoice without a PDF
   is 404.
3. **`GET /ar/invoices/:id/pdf/versions/:version?company_id=`** (`ar.invoice.pdf_history.read`):
   one version's stored bytes, with the headers of the current-version route, the Fetch Metadata
   guard (DL-1587), and a file name that marks it: `<number>-version-<n>-REPLACED-do-not-send.pdf`
   for a replaced version, `<number>-version-<n>-NEEDS-REVIEW-do-not-send.pdf` for a legacy PDF
   waiting for review; `X-LedgerForce-Version-Status` says the same. The version in force is served
   by the existing route only (this route answers 404 for it), so the marked route never hands out
   the invoice to send. No email path reads anything but the current version.
4. **`GET /ar/invoices/:id/pdf/review?company_id=`** (`ar.invoice.pdf_review`): for a current
   version that needs review only (else 409 `review_not_needed`): today's seller (name, ABN,
   address), buyer, dates, lines and totals, the bank account a new PDF would print (masked to the
   last 3), the version under review, the latest review, and `digest` (SHA-256 of today's
   bank-detail-free snapshot).
5. **`POST /ar/invoices/:id/pdf/review?company_id=`** (`ar.invoice.pdf_review`, step-up,
   Idempotency-Key, audited): body `{outcome: 'reissue'|'mismatch', digest, reason,
   seller_matches, buyer_matches, lines_match}`. `reissue` needs all three true; a reason of 10–500
   characters is required. A digest that no longer matches is 409 `review_details_changed`. It
   records the review (ADR-0136 amendment 7), closes the invoice's open Sync issues for its PDF
   requests and for its held email, and for `reissue` queues one PDF request (`invoice_email` when the
   email is held, else `reissue_only`). The same Idempotency-Key replays the stored review.
6. **The download of the current version** keeps answering 409 `pdf_needs_review` until the reissue
   is stored; the message points to the review on the invoice page.
7. **Corrections and additions after security review 1** (2026-12-24, DL-1736..DL-1738; Proposed then, accepted by DL-1776):
   - *Item 4 corrected.* The view shows the seller's name and ABN only. "address" was wrong: no
     LedgerForce invoice PDF has ever printed a seller address and `app.company` has no address
     column, so there is no address to show or compare. (The coordinator preferred showing the
     address; that needs the address to exist first, which is outside T-0487.)
   - *Step-up on the view.* `GET …/pdf/review` needs a fresh step-up like the decision
     (`ar.invoice.pdf_review` is in `STEP_UP_PERMISSIONS`), because it shows the masked recipients
     and the bank account the new PDF would print. The page loads it only when the person asks and
     shows the step-up prompt on the page.
   - *New view fields.* `email {sends, reason: held|not_held|nothing_owed, to[], cc[]}` (masked as
     `maskEmailAddress`), `amounts {total, owed}`, `pending`, `mismatch_by_you`, `reissue_allowed`;
     each line also shows unit price, tax code, net and GST.
   - *Item 5 changed.* A `mismatch` no longer closes the Sync issues (they stay open until a
     `reissue` by another person resolves them); `reissue` asks for `invoice_email` only when the
     email is held and something is owed. New refusals: 409 `review_needs_another_person` (the same
     person recorded a mismatch for this version) and 409 `review_pending` (a reissue is being
     carried out).

### Amendment 4, re-review 1 additions — 2026-12-24 (T-0487 re-review 1, DL-1760, DL-1761; accepted, DL-1776)

- `GET .../pdf/review`: `email.reason` is `held`, `no_recipient` (no Billing To contact; `sends:
  false`) or `not_held`; `nothing_owed` is removed, because a held email now goes out whatever is
  owed, saying when nothing is. New `reviews`: every review of the PDF, newest first, each with
  `reviewer_name`. `latest_review` stays.
- `POST .../pdf/review`: the body needs `email_sends` (boolean, what the page showed). For a
  `reissue` that no longer matches what the email would do, the answer is 409
  `review_email_changed` and nothing is recorded.

## Links

RQ-0250, RQ-0256, RQ-0148, RQ-0135, ADR-0136, ADR-0054, ADR-0076, ADR-0079, T-0391, T-0440, T-0441, T-0442, T-0449, T-0487, RQ-0258.
