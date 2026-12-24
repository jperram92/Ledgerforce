---
id: RQ-0265
title: Wiring Stripe payment links into the worker's invoice email — creation, storage, expiry, stale links and failure handling
status: open
opened: 2026-12-24
resolved:
opened_by: claude
linked_tasks: [T-0501, T-0073, T-0074, T-0489]
linked_adrs: [ADR-0048, ADR-0049]
superseded_by:
---

# RQ-0265 — Payment links in the worker's invoice email (T-0501)

> **Status: open, work in progress.** Saved part-way at the coordinator's request so that the T-0496
> review fixes could be done first. Findings F1–F7 are read from the code at 3868f103 and from the
> Stripe SDK's types. The conclusion is a draft and has not been decided.

## Question

- Q1. How is a link created and stored today, and who may create one?
- Q2. When does a link expire?
- Q3. What happens to a link already emailed after a part payment, a credit note, a reversal, or
  once Stripe is turned off?
- Q4. How can the email include a link without a network call while it holds the invoice locks, and
  without being stopped or delayed by Stripe?
- Q5. How does a retry avoid creating a second live link?

## Sources consulted

`docs.stripe.com` is unreachable from this session, as it was for RQ-0115, so it was not tried
again. Stripe's behaviour is read from the official SDK's type definitions (`npm pack stripe` →
`stripe@23.4.0`, `ApiVersion = "2026-12-16.endive"`), unpacked in a scratch directory and only read.

| # | Source | Kind | What it says |
|---|---|---|---|
| S1 | `stripe@23.4.0` `cjs/resources/PaymentLinks.d.ts` | primary (SDK types from the OpenAPI spec) | `active`: "If `false`, customers visiting the URL will be shown a page saying that the link has been deactivated"; `inactive_message`; `restrictions.completed_sessions.{count,limit}`; `payment_intent_data.capture_method`. A Payment Link has no expiry field. |
| S2 | `stripe@23.4.0` `cjs/resources/Checkout/Sessions.d.ts` | primary (SDK types) | `SessionListParams.payment_link`: "Only return the Checkout Sessions for the Payment Link specified"; `status` filter. `expire`: "A Checkout Session can be expired when it is in one of these statuses: open. After it expires, a customer can't complete a Checkout Session and customers loading the Checkout Session see a message saying the Checkout Session is expired." |
| S3 | [RQ-0115](RQ-0115-stripe-invoice-payment-link.md), ADR-0048 | internal | One Payment Link per invoice and amount due; idempotency key `lf-plink-v1-<invoice>-<cents>`; single use; no expiry. |
| S4 | Code at 3868f103 | internal | See findings. |

## Findings (so far)

- **F1 — Creation and storage (Q1).**
  - `ensureInvoicePaymentLink` (`packages/connectors/stripe/src/payment-link.ts`) creates links, and
    only when the invoice's billing format has `payment_link = 'stripe'`.
  - It runs under the advisory lock `stripe_payment_link:<invoice>`. It reads the amount owed from
    the AR open item without the open-item lock, and reuses the active row while the amount is
    unchanged.
  - When the amount has changed, it deactivates the old link in Stripe and here, then creates a new
    one. The create carries the idempotency key and is single use (`completed_sessions.limit = 1`).
  - Rows live in `app.stripe_payment_link` (migration 0049): at most one active row per invoice
    (unique partial index), never deleted.
  - The worker passes no provider (T-0489 review I6), and no API route creates links. Only the
    deployment's single key `LF_STRIPE_SECRET_KEY` is used.
- **F2 — Expiry (Q2).** A Payment Link does not expire (S1). It stops working only when it is
  deactivated, or once its one completed session is used.
- **F3 — Stale links (Q3), today.**
  - A link is deactivated only when `ensure` runs again for the same invoice, and nothing calls
    `ensure` after a payment, a credit note, a reversal or a settings change.
  - So a link emailed for the full amount stays payable after a part payment or a credit, and after
    Stripe is turned off.
  - If the customer pays it, the webhook (`webhook.ts`) records a card receipt. It allocates at most
    the amount still owed, and the rest stays as customer credit. The money is taken, and the
    business has to refund it.
  - Allocations that post no entry, such as `allocateReceipt` applying an existing receipt later,
    raise no event at all.
- **F4 — Open sessions (Q3).**
  - Deactivating a link changes what a visitor to its URL sees (S1).
  - Whether a Checkout Session the customer already opened can still be completed afterwards is
    **unverified**: the types do not say.
  - Sessions can be listed by `payment_link` with `status=open`, and expired (S2). Expiring them
    closes that gap.
- **F5 — Locks (Q4).** Today `linkFor` would call `ensure`, and so Stripe, inside the email
  transaction after the invoice-email and open-item locks are taken. With a 30 s timeout, that would
  hold both locks for the whole network call.
- **F6 — Retries (Q5).** The idempotency key per invoice and amount means that a retry after a
  rolled-back transaction gets the same link back, for at least 24 h (RQ-0115 S5). The unique
  active index and the link lock prevent two active rows.
- **F7 — Logs.** The client's errors carry Stripe's code and a message of up to 300 characters, and
  never the key. The link URL is the bearer of a payment page, so it must not be logged in full.

## Draft conclusion (not yet decided)

1. **The email makes no network call.** Under its locks, the email reads only a stored active link
   whose amount equals the amount owed at send time.
   - If no such link exists, Stripe is allowed and the event has not been through a link request,
     the email publishes a link request and sends nothing yet.
   - A link handler, holding only the link lock and with a short timeout, ensures the link and then
     re-publishes the email event, marked `ready` or `unavailable`.
   - On a Stripe failure or timeout the email goes out without a link, showing the other ways to pay
     or the contact line.
   - A link for a different amount is never used, so the link is never for more than is owed.
2. **Stale links are deactivated, and their open sessions expired,** by a check handler. It is
   triggered by `ledger.entry.posted`, by receipt allocations and by changes to the accepted
   methods, and runs against every active link of the company.
3. **AC-5:** the payment-link blocks name a currency other than AUD.
4. **Integration contract change:** ADR-0147 (Proposed).
