# Security review: T-0489, T-0469

Reviewer: independent security-reviewer (claude), not the builder. The cross-provider (codex) review is still needed.
Diff: da037f9a..3db02889. Date: 2026-12-24. T-0487 itself was not reviewed.

**Verdict: FAIL.** One Medium in T-0489. **T-0469 on its own passes.**

## Findings

**M1 (Medium) - the HTML email for a fully paid invoice still asks for the full amount.**
`packages/modules/email/src/invoice-email.ts`, `amountLines` returns `note: null` when nothing is owed, so `fullBody` adds nothing to the HTML. Only the plain text
says "paid in full". Most mail programs show the HTML. Probe (invoice paid in full before the email, bank transfer and Stripe accepted): the HTML ended
`Total $1,375.00 How to pay Pay by bank transfer ... Reference: INV-000001 Pay online by card (Stripe) Ask us for a secure payment link`,
with no "paid in full". With a KMS and a designated account the same block prints the bank account number (by reading). Scenario: an email is held for a changed bank account, the customer
pays meanwhile, the reissued email goes out and the customer pays twice. DL-1734 and RQ-0260 read as if the HTML says it too. The code came with da037f9a (T-0487 M-1), but
T-0489 AC-3 and SS-PLAT-524 claim the rule, and the test checks `text` only. The plain body (no snapshot) is right.
Fix: return the "paid in full" sentence as the note as well, preferably above the invoice and without the "How to pay" block; assert on `html`.

**L1 - the reminder states the amount from when it was queued, not when it is sent.**
`reminder-email.ts` uses `amountDue` from the event. Probe: invoice paid in full after queueing, the reminder still said "$1,375.00 is still outstanding". Usually minutes, but a
failed delivery (no Billing contact, mail server down) can be retried days later. This is older behaviour, but it breaks the rule now written in the module.
Fix: read `invoiceAmountOwed` with the lock; send nothing when nothing is owed.

**L2 - on a default install every reminder names no seller.**
The shipped worker image has no Chromium, and without a renderer there are no stored PDFs and no invoice email. So every reminder takes the no-seller path and says
"The invoice we sent", though LedgerForce sent none. RQ-0260 F3 and its residual risk assume such a company "emailed a PDF rendered at posting"; the worker does not.
An unsigned payment demand is what scams look like (see answer 1). It contains no link or bank details, which keeps this Low.
Fix: the wording in answer 1, and correct RQ-0260. Better: use the live name when it has provably not changed since the invoice was posted.

**L3 - some customers get no way to pay.** Probed:
- PDF printed Stripe only, live setting bank transfer only: no link; email and PDF say "Ask us for a secure payment link", a method now switched off.
- Nothing saved when printed, live setting bank transfer only: no link and no payment instructions in either.
Not offering the link is right. Fix: when something is owed and there is no link and no bank block, add "Contact us on a number you already know to arrange payment."

**I1 - a legacy PDF issued again after review can carry today's seller name.** If the customer already holds the old PDF and the reissue was not emailed, the reminder names the new version's
seller. A person confirmed those details, so the risk is small.
**I2 - amounts show `$` for every currency** in the email text, notes and reminder; only the invoice HTML and PDF say "Amounts in ...". Matters if a company's base currency is not AUD.
**I3 - "paid in full" is also said when the invoice was cleared by a credit note.** "Nothing is due on this invoice" is true in every case.
**I4 - the open-item lock is not tested** in the six test files I ran: removing it left them green. It belongs to T-0487; pass it to that reviewer.
**I5 - turning Stripe off does not cancel links already emailed.** Older behaviour. Worth a card.
**I6 - the worker never offers a payment link today.** `invoiceHandlersFromEnv` (`apps/worker/src/invoice-pdf-job.ts`) builds the invoice email without `paymentLinks`, and nothing outside tests calls
`stripeInvoicePaymentLinks`. The new link rule is right but not in use: with Stripe accepted on both sides, customers still get no link. Wire it or card it, and say so in DL-1734. Until then L3's gap also
covers companies that accept Stripe only, and I5 has no effect.

## Answers

1. **Seller name.** Reissued: the current version's snapshot, which copies the original seller. Held and mismatched: no reminder is queued while the email is held (by reading). Before 0118, or no PDF:
   no seller. The phone advice is sound, but with no name at all the message does look like a scam. Suggested wording:
   > This is a reminder about invoice INV-000001, due on 15 Nov 2026. $1,375.00 is still outstanding.
   > We have left our name out because we cannot confirm how it appears on your copy. Check that you have an invoice with this number and who it is from.
   > This email contains no bank details or payment link. If anything looks wrong, phone the business on a number you already have, not one from an email.
2. **Payment link.** Not in use yet (I6). The rule itself is correct when either side has saved methods: both must include Stripe. With none saved on either side, the billing format decides, which is also the business's own live setting,
   so a link it switched off there is not offered. With Stripe printed and nothing saved live, the link is offered. No way to pay: L3.
3. **Amount due.**

| Case | Result |
|---|---|
| Part payment | text and HTML show balance, total and amount received; agrees with the PDF and is explained |
| Partial credit | same calculation (by reading) |
| Paid in full | text right, **HTML wrong (M1)** |
| Credited in full | as paid in full, with the wording in I3 |
| Overpayment | the invoice balance cannot go below zero in this path; the excess is not mentioned (by reading) |
| Payment between render and send | held back by the open-item lock (by reading; I4) |
| Other currency | I2 |
| Retention, progress invoices | I found no such feature in the receivables or ledger code |

4. **Injection: none found.** A seller name with CR/LF, `Bcc:`, `<img onerror>` and `$&` was escaped in the HTML. nodemailer folded the CR/LF in the subject into spaces and encoded it in the file name; no Bcc header
   and no extra recipient. Line breaks in a seller name do reach the text body, but only someone who can edit the company can set that. The note is passed as a replacement string to `replace`; its `$1,000.00` is
   safe today because the pattern has no groups. A replacement function would be safer.
5. **T-0469: good.** Plain, Enter, middle, Ctrl, Shift and Alt clicks and a new tab all reach sign-in and save nothing. No open redirect: the target is built from two checked UUIDs, and the web app keeps
   `return_to` only as a same-origin path. "Save link as" saving the 401 JSON is acceptable: it holds an error code only and the page cannot intercept it. Only Chromium was tested.
6. **Tests: they prove the rules except M1 and I4.**

| Mutation | Result |
|---|---|
| Live methods ignored | 1 failed |
| Printed methods ignored | 1 failed |
| Link when nothing is owed | 1 failed |
| HTML note removed | 2 failed |
| Phone check removed | 2 failed |
| Seller always missing | 1 failed |
| Middle click not caught | 2 of 16 failed |
| Open-item lock removed | **none failed (I4)** |

Not mutated: reading the live name instead of the snapshot; the rename test asserts against it.

## Role checks

Tenant isolation, roles, ledger, dependencies: pass (no migration, no new write path, no new package). Secrets: none seen. Money movement: M1.

## Runs (detached worktree at 3db02889, removed afterwards)

- `vitest --project db`: customer-email-details, invoice-email, reminder-email, invoice-pdf*: 6 files, 44 tests passed.
- `playwright test tests/e2e/web/invoice-pdf-signed-out.spec.ts`: 16 passed.
- Probes for amounts, methods, injection and paid HTML, and the mutations above; all reverted.

Not checked: verify.sh, the full suites, real Stripe, a real mail program, Firefox and Safari, and an email printing a real bank account.
