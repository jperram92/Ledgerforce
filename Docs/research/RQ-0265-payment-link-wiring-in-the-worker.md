---
id: RQ-0265
title: Wiring Stripe payment links into the worker's invoice email — creation, storage, expiry, stale links and failure handling
status: resolved
opened: 2026-12-24
resolved: 2026-12-25
opened_by: claude
linked_tasks: [T-0501, T-0073, T-0074, T-0489]
linked_adrs: [ADR-0048, ADR-0049]
superseded_by:
---

# RQ-0265 — Payment links in the worker's invoice email (T-0501)

> **Status: resolved 2026-12-25.** Findings F1–F7 come from the code at 3868f103 and from the
> Stripe SDK's types; F8 and F9 were added on resolution. The decision is below (DL-1772..DL-1775,
> ADR-0147 Proposed). Stripe's own website was not reachable. Wherever the SDK types are silent, the
> point is marked **unverified**.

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

- **F8 — Idempotency key and a repeated amount.**
  - The key `lf-plink-v1-<invoice>-<cents>` is the same each time an invoice's amount comes back to
    a value it had before, for example 100 → 60 (a receipt) → 100 (the receipt reversed).
  - Within Stripe's idempotency window, the create then returns the link that was **deactivated**.
  - Its id is already stored, and `UNIQUE (tenant_id, stripe_id)` refuses the insert. The handler
    would fail on every retry, and the link would point at a deactivated page.
  - So the key needs a per-invoice sequence number (the count of links already stored for the
    invoice). A retry after a rollback sees the same count and gets the same link back; a new
    amount, or a repeated one, gets a new key.
- **F9 — Who triggers the check.**
  - Every change to what is owed that posts an entry raises `ledger.entry.posted`: receipts,
    Stripe card receipts, credit notes, write-offs, refunds, prepayments, single-supply finals and
    reversals.
  - The only allocation that posts nothing is `allocateReceipt`, behind
    `POST /ar/receipts/:id/allocations`.
  - Stripe is switched off in `PUT /setup/billing/invoice` (accepted methods) and in a billing
    format's `payment_link`.

## Conclusion (decided)

1. **The email makes no network call (Q4, DL-1772).**
   - Under its locks (the invoice email lock, the remittance designation lock and the open-item
     lock), the worker's email reads only a **stored** active link whose amount equals the amount
     owed it has just read, in the invoice's currency (`InvoicePaymentLinkStore.lookup`, a database
     read).
   - So a link is never for more than is owed when the email is sent, and never for another amount.
2. **A missing link is prepared outside those locks (Q4, DL-1772).**
   - If no matching link is stored, the format uses Stripe links, Stripe is allowed, and the event
     carries no `paymentLink` marker, the email publishes `stripe.payment_link.requested` and sends
     nothing yet.
   - The prepare handler holds only the link lock and calls Stripe with a short deadline (5 s,
     `PAYMENT_LINK_TIMEOUT_MS`). It then publishes `documents.invoice_pdf.stored` again, with
     `paymentLink: 'ready'` or `'unavailable'`. A Stripe error, timeout or refusal means
     `'unavailable'`, logged with Stripe's code only.
   - The email then goes out once, with the link if it matches, or else with the other ways to pay,
     or the contact line when there are none (DL-1770).
   - The delay is bounded by one outbox round and the 5 s deadline. A slow Stripe never holds an
     invoice lock.
3. **Stale links are switched off (Q3, AC-4, DL-1773).**
   - A check handler runs on `ledger.entry.posted` and on `stripe.payment_link.check`, which the
     receipt-allocation route and the invoice and billing-format settings routes publish.
   - For each active link of the company whose amount no longer equals what is owed, or that Stripe
     no longer allows (live accepted methods, or the format's `payment_link`), it:
     - deactivates the link in Stripe (the customer then sees `PAYMENT_LINK_INACTIVE_MESSAGE`, S1);
     - expires the link's open Checkout Sessions (S2), because whether an open session can still be
       paid after deactivation is unverified (F4);
     - marks the row deactivated.
   - A Stripe failure fails the delivery, which is retried by the outbox and then becomes a Sync
     issue. It never touches an email.
   - Between a payment and the check, the old link can still be paid. The webhook then allocates at
     most what is owed and keeps the rest as customer credit (F3), as today.
   - If the deployment's Stripe key is removed, links cannot be deactivated. The release note says
     to switch Stripe off in the accepted methods first.
4. **Retries (Q5, DL-1774).** The idempotency key becomes `lf-plink-v2-<invoice>-<cents>-<n>` (F8).
   Together with the link lock and the unique active index, a retry never creates a second live link.
5. **Logs (DL-1774).** Nothing logs the key, the full link URL or Stripe's response body. Log lines
   carry the invoice id, the outcome and Stripe's error code.
6. **AC-5 (DL-1775).** The invoice's payment blocks write a currency other than AUD as
   "1,375.00 USD", as the email's `amountText` does.
7. **Integration contract:** two new outbox topics, the `paymentLink` marker, the v2 key and
   session expiry, recorded in ADR-0147 (Proposed). No schema change is needed, so there is no
   migration.

## Addendum 1 (2026-12-25, T-0501 security review 1; DL-1794 to DL-1796)

The independent security review (`.agent/evidence/T-0501/security-review-1.md`) found F9 wrong,
and found three more points about how the check and the request are delivered. The record is
corrected here. The text above is kept as it was written.

- **F9 corrected.** "Every change to what is owed that posts an entry raises `ledger.entry.posted`"
  is false. The engine writes the event only when its caller passes `posting: { outbox }`.
  - `POST /ar/receipts` and `POST /ar/credit-notes/:id/approve` did not pass it; both now do
    (DL-1794).
  - Write-offs, prepayment application, refunds paid by bank and the single-supply documents have
    no API or worker caller today.
  - The audit of every route and job that posts is in DL-1794 and card T-0512.
  - No billing-format route changes `payment_link` today. Any route that later does must call
    `requestPaymentLinkCheck`.
- **Check delivery (review M2).**
  - On `ledger.entry.posted`, the worker now only publishes the check.
  - The check publishes one `stripe.payment_link.switch_off` per stale link. Each link is switched
    off in its own delivery, so one link that cannot be switched off never holds back another link
    or another handler.
- **Lost requests (review M3).** `deliver` counts an event with no handler as delivered. The link
  topics therefore go to their own queue, `outbox.payment_link`. A worker of an earlier release does
  not consume it, so its jobs wait until a worker with the handlers runs. Those handlers are always
  registered.
- **Session expiry (review L1).** A 400 from the expire endpoint is checked by reading the session
  again. Only `expired`, or `complete`, counts as finished. `complete` means paid, and the webhook
  records it.
- **Idempotency keys on switch-off and expire (review L2).** Both calls are safe to repeat, so each
  attempt carries a new key. That Stripe stores and replays a 500 for a key is general knowledge,
  not read in Stripe's documentation (docs.stripe.com is unreachable). It is one of the test-mode
  checks before release.
- **Key permissions (review L5).** Superseded by addendum 2 (re-review N3).
  - The text first written here listed only Payment Links write, Checkout Sessions read and write,
    and Refunds. It is kept as written.

## Addendum 2 (2026-12-25, T-0501 security re-review; DL-1796 addendum 1)

- **Key permissions (N3).** The deployment's one key also serves the refund and payout sweeps:
  - Payment Links: write and read;
  - Checkout Sessions: write and read;
  - Refunds: write and read;
  - Events, Balance transactions and Payouts: read (`/v1/events`, `/v1/balance_transactions`,
    `/v1/payouts`).

  Stripe's dashboard names are unverified (docs.stripe.com unreachable). Test-mode check (h).
- **A switch-off that has ended (N1).** A switch-off event counts as waiting only while it is
  undelivered and its Sync issue, if any, is open or retried. Once the issue is ignored or resolved,
  the next check publishes a new event, so there is at most one open issue per link. The check takes
  the link lock before it looks (N2).
- **A link switched off by a person (N4).** The switch-off reads the link first. An inactive link is
  recorded as deactivated and its open sessions are expired; a link the key cannot find fails with a
  message that names the fix (the other account's key, then Retry).
- **I5.** Correcting addendum 1: refunds paid by bank are paid in an AP payment batch, which
  publishes `ledger.entry.posted` (DL-1794). They change no amount an invoice owes.
