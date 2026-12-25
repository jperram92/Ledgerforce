---
adr: 0147
title: "Invoice-email payment links are prepared outside the email's locks, offered only for the exact amount owed, and switched off in Stripe when stale (two outbox topics, v2 idempotency key, Checkout Session expiry)"
status: Proposed
date: 2026-12-25
author: claude
category: security
human_gate: yes (delegated, DL-0691): Proposed until the independent security review of T-0501
supersedes: none
superseded_by: none
---

# ADR-0147: Payment links in the worker's invoice email

## Status

Proposed, 2026-12-25 (T-0501). Research RQ-0265. Decisions DL-1772 to DL-1775; amendment 1
(security review 1) DL-1794 to DL-1796 and DL-1796 addendum 1 (re-review).

**Ready to accept** (with amendment 1): the security re-review passed
(`.agent/evidence/T-0501/security-review-2.md`). Its four Low findings (N1 to N4) are fixed on
the branch. The coordinator sets the status at merge. Extends ADR-0048
(Payment Links) and ADR-0049 (webhook). No new runtime dependency and no schema change.

## Context and problem statement

Design §9.1 puts payment links in the MVP. The worker's invoice email offered none: the provider
was never wired in (T-0489 review I6). There are four problems with wiring it in naively:

- Calling Stripe from the email would hold the invoice-email lock and the open-item lock for the
  whole network call.
- A link already emailed stays payable after a part payment, a credit or a settlement, and after
  Stripe is removed from the accepted methods.
- The v1 idempotency key returns a deactivated link when an invoice's amount comes back to a value
  it had before.
- The link block always printed "$".

## Decision

1. **Stored links only, under the email's locks.** The email takes `InvoicePaymentLinkStore.lookup`,
   a database read. That read gives the stored active link only when its amount equals the amount
   owed that the email has just read under the open-item lock, in the invoice's currency.
2. **Prepare outside the locks.** When no link matches, the format uses Stripe links, Stripe is
   allowed in both the printed and the live methods, and the event carries no `paymentLink`
   marker, then the email does this:
   - it publishes `stripe.payment_link.requested` (payload: `partyId` and the event's `purpose`) and
     returns without sending;
   - the handler `stripe.payment_link_prepare` holds only the link lock (`stripe_payment_link:<id>`)
     and calls Stripe with a 5 s deadline;
   - it then publishes `documents.invoice_pdf.stored` again with `paymentLink: 'ready' |
     'unavailable'`. An email already sent stops the chain.

   With a marker present, the email never requests again. A Stripe error or timeout becomes
   `'unavailable'`, and the email goes out with the other ways to pay, or with the contact line
   (DL-1770).
3. **Stale links are switched off.** The handler `stripe.payment_link_check` runs on
   `ledger.entry.posted`. It also runs on `stripe.payment_link.check`, which the API publishes after
   `POST /ar/receipts/:id/allocations` and after `PUT /setup/billing/invoice`. It deactivates every
   active link of the company that is no longer exact or no longer allowed, then expires its open
   Checkout Sessions:
   - `GET /v1/checkout/sessions?payment_link=…&status=open&limit=100`;
   - `POST /v1/checkout/sessions/:id/expire`, with idempotency key `lf-cs-expire-v1-<id>`.

   A customer who opens the old link sees `PAYMENT_LINK_INACTIVE_MESSAGE`.
4. **Key v2.** The key is `lf-plink-v2-<invoice>-<cents>-<n>`, where `n` is the number of links
   already stored for the invoice.
5. **Logs.** Log lines carry only the invoice id, the outcome and Stripe's error code. They never
   carry the key, a link URL or a response body.
6. **Currency.** The payment blocks write "1,375.00 USD" for any currency other than AUD.

## Consequences

- The first email of an invoice whose link must be created goes out one outbox round later, at most
  5 s plus delivery. No invoice lock is held during a Stripe call.
- Between a payment and the check, an old link can still be paid. The webhook keeps the excess as
  customer credit (ADR-0049), so a refund may be needed. The check narrows that window but does not
  close it.
- Removing the deployment's Stripe key leaves the links already emailed active. Remove Stripe from
  the accepted methods first, then wait for the check to run. This is in the release note.
- Whether a session already open can still be paid after its link is deactivated is unverified
  (RQ-0265 F4). Expiring the open sessions covers that case either way.

## Amendment 1 (2026-12-25): after security review 1 (DL-1794 to DL-1796)

Security review 1 failed the first version: 3 Medium, 5 Low and 4 Info findings
(`.agent/evidence/T-0501/security-review-1.md`). Decision items 2 and 3 are amended as follows;
items 1, 4, 5 and 6 stand.

- **A1 (M1): who raises the check.**
  - `POST /ar/receipts` and credit-note approval now pass the posting outbox, so their entries raise
    `ledger.entry.posted`.
  - Every route and job that posts was audited (DL-1794). Those that do not publish are listed in
    card T-0512.
- **A2 (M2): one link at a time.**
  - `stripe.payment_link_posted` (on `ledger.entry.posted`) only publishes `stripe.payment_link.check`,
    and only for a company with an active link.
  - `stripe.payment_link_check` only publishes one `stripe.payment_link.switch_off` per stale link.
    It skips a link that already has an undelivered one.
  - `stripe.payment_link_switch_off` switches one link off under the link lock. It first reads the
    link again and leaves it alone if it is no longer active or no longer stale.
  - A failure fails that event only. It is retried, then becomes a Sync issue. A link that the key
    does not know (HTTP 404) fails at once with `LINK_NOT_FOUND_FOR_KEY`, a permanent error.
  - No Stripe call happens on the posting event, so the other handlers of a posting always run.
- **A3 (M3): nothing is lost to a worker without the handlers.**
  - The four link handlers are registered with or without the Stripe key. Without it, prepare
    answers `unavailable` and the email goes out with the other ways to pay. A needed switch-off
    fails permanently with `STRIPE_NOT_CONFIGURED`.
  - The topics requested, check and switch_off go to their own pg-boss queue,
    `outbox.payment_link`, which every worker of this release consumes. A worker of an earlier
    release does not consume that queue, so during a rolling upgrade the jobs wait instead of being
    delivered to nobody.
  - `deliver()` is unchanged.
  - Limitation: a `ledger.entry.posted` event delivered by a worker of an earlier release does not
    reach the posted handler. Such a check is missed until the next posting, a later allocation or
    a methods change. During an upgrade, stop the old workers before starting the new ones
    (install.md).
- **A4 (L1): finished sessions.** After a 400 from the expire endpoint, the session is read again.
  Only `expired`, or `complete` (paid; the webhook records it), counts as not open. Otherwise the
  400 is an error.
- **A5 (L2): keys.** Switch-off and expire carry a new key on every attempt
  (`lf-plink-off-v2-<id>-<uuid>`, `lf-cs-expire-v2-<id>-<uuid>`). Both calls are safe to repeat. This
  replaces the fixed `lf-cs-expire-v1-<id>` of item 3.
- **A6 (L3, I2, I3, I4).**
  - A connection lost while the answer is read is `unreachable`.
  - `ensureInvoicePaymentLink` reuses a link only in the invoice's currency. When it replaces a
    link, it expires that link's sessions too.
  - A ready link asks for a check.
  - The inactive message no longer points to "the latest invoice".

- **A7 (re-review N1, N2, N4).**
  - A switch-off whose Sync issue is ignored or resolved no longer counts as waiting. The next
    check publishes a new event, with at most one open issue per link.
  - The check takes the link lock before it looks.
  - The switch-off reads the link first. A link already off in Stripe is recorded as off, and a
    Retry then succeeds.
  - The Sync issue messages name the fix and say how the issue closes.

## Links

RQ-0265, RQ-0115, ADR-0048, ADR-0049, DL-1734, DL-1770, DL-1772..DL-1775, DL-1794..DL-1796,
T-0501, T-0489, T-0512.
