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

## Re-review 1 (4e348b6a, a885b458, 305acd25; branch tip 80302ad8 also run)

Reviewer: claude, not the builder; the cross-provider (codex) review is still needed. Date: 2026-12-24. The T-0487 part of the merge was not reviewed.

**Verdict: PASS.** No Critical, High or Medium. Three Low, five Info. M1, L1, L2, L3, I2, I3 and I4 are closed; I6 is carded as T-0501. This is the complete list.

### Findings

**N1 (Low) - the email can show a bank account that the attached PDF does not.**
If the PDF was stored while no account was designated, it says the details are available on request. If an account is designated before the email goes out, the PDF still counts as current, and
`invoice-email.ts` puts the new account in the HTML. Probed: PDF without an account; HTML with name, BSB, account number and "Our bank details do not change by email". The account is the company's own
approved one, so no money goes astray, but it looks like the fraud customers are warned about. Older behaviour (T-0470).
Fix: show bank details in the email only if the attached version printed them (`printed.kind === 'account'`); the contact line then appears by itself. Or issue the PDF again.
**N2 (Low) - three texts still state the old rule.** RQ-0260 (F3, conclusion 1, residual risks) still says companies without a renderer emailed a PDF, and that no stored PDF means no seller; it needs an addendum. The rule in the
`invoice-email.ts` file comment and T-0497 AC-1 also say "without a snapshot, no seller", which the new decision changes for invoices never stored or emailed.
**N3 (Low) - three rules have no test.** These mutations left all 81 tests green: bank details no longer counting as a way to pay (the contact line would then always appear); no contact line in the plain body;
no invoice-email lock in the reminder. The code is right today.

**N4 (Info)** - the attached PDF still prints a method that was switched off since ("Ask us for a secure payment link"). It is the issued document, so leaving it is right.
**N5 (Info)** - my earlier I5 is not carded: turning Stripe off does not cancel links already emailed. Add it to T-0501, since it matters once links exist.
**N6 (Info)** - the payment-link block writes "Amount due $..." for every currency (`invoice-html.ts`). Not in use until T-0501; add it there.
**N7 (Info)** - when the HTML shows bank details, the plain text gives neither them nor the contact line. The PDF has them.
**N8 (Info)** - the doc comment of `linkFor` now sits above `liveMethods`. If a company has no legal name, the nameless wording gives a reason that is not the real one.

### Answers

1. **M1: closed.** With nothing owed, text and HTML say "Nothing is owed on this invoice, so there is nothing to pay." The HTML has no "How to pay", bank details or link. The reminder is not sent. The merge
   kept `linkFor`; dropping `reviewedForReissue` follows DL-1760 and cannot ask for money, because the same path applies.
2. **L1: closed.** Both emails take the invoice-email lock, then the open-item lock. The invoice email also holds the settings row in between; the reminder does not, so there is no cycle. Payments take open-item locks in id order and
   never the email lock. Stress probe: 36 payments, 36 reminders and 36 invoice emails on three invoices, started together: all succeeded, no deadlock. A payment waits for the send, as decided earlier.
3. **L2: closed.**

| Case | Seller named |
|---|---|
| PDF with a snapshot | as printed, also after a rename |
| PDF from before snapshots | none, with the agreed wording |
| Invoice emailed, no PDF stored | none, with the agreed wording |
| Never stored or emailed | current legal name |

   I found no untrue statement, apart from the rare reason in N8. In the last case the customer may hold a copy sent some other way under an older name; LedgerForce cannot know that.
4. **L3: closed** in the email body. Probed with Stripe and bank transfer printed and Stripe since switched off: no card block. The contact line appears without a link or bank details. "A number you already know" is sound:
   it is the standard advice, and the email gives no number itself. Bank details: an account that replaced the printed one is held back and the PDF issued again; N1 is the exception.
5. **I2: closed.** AUD gives "$1,000.00", others "1,000.00 USD", in the text, the notes and the reminder. The invoice table keeps "$" with "Amounts in USD", as on the PDF. The new NZD test at the tip catches both currency mutations.
6. **T-0501 is not a security condition.** Without it no link is sent, and bank details or the contact line cover payment. But design 9.1 lists "Stripe payment links" in the MVP, so leaving it out is a scope choice for the product
   owner at the release or phase gate, not for an agent. If it is left out: say so in the release notes, and advise companies not to accept Stripe only, because their invoices tell customers to ask for a link the worker does not send.
7. **T-0489 is complete** as a release condition from the security side, apart from verify and the cross-provider review. DL-1733 (as changed by DL-1770), DL-1734 and DL-1770 (formerly DL-1758) can be accepted. DL-1735 (T-0469)
   passed last time. Do N2 before closing the card; N1 and N3 can be small follow-ups.

### Runs (detached worktree, removed afterwards)

- At 305acd25, `vitest --project db --project unit`, customer emails, invoice email, invoice PDF, reminder, amount text: 11 files, 81 tests passed.
- At 80302ad8, customer-email-details: 14 tests passed; both currency mutations were caught by 1 test each.
- Mutations at 305acd25: switched-off methods shown, and live name after an email without a PDF: caught by 1 test each. The three in N3 were not caught. The two currency ones were not caught there, but are at the tip.
- Probes: lock stress, USD, methods, account designated after the PDF was stored. All removed.

Not checked: verify.sh, the full suites, real Stripe, a real mail program, and later commits than 80302ad8.
