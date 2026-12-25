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

Proposed, 2026-12-25 (T-0501). Research RQ-0265. Decisions DL-1772 to DL-1775. Extends ADR-0048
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

## Links

RQ-0265, RQ-0115, ADR-0048, ADR-0049, DL-1734, DL-1770, DL-1772..DL-1775, T-0501, T-0489.
