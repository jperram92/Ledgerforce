# T-0508 security review (head 82d6f31b)

**Verdict: FAIL, 1 Medium.** The recipient check works on the direct path (decision, PDF, email). It is lost whenever the
email is sent from a follow-up event, which includes the default Stripe billing format. R-1 and R-2 are closed.
Scope: commits 0a9571e0, d1882581, 238743e8, 3eb9985f, 82d6f31b. Merge 1894e50a has no hand edits.

## M-1 Medium: the approved recipients are dropped, and the email goes to a changed address unasked
Same result on three routes. The person approved `a•••@acme.example` (route c: nobody), the contact was then changed,
nobody was asked, and the email went to `mallory@other.example`.
- **a. Payment link.** `requestLink` (packages/modules/email/src/invoice-email.ts:510) publishes only partyId and purpose;
  `stripePaymentLinkPrepareHandler` (packages/connectors/stripe/src/payment-link-handlers.ts:182) then publishes a new
  stored event without `recipientsSha256`. Run with the real link store and the seeded STANDARD format. It applies when
  money is owed, Stripe is accepted and no link is stored for that amount. The gap lasts as long as the Stripe step,
  including its retries.
- **b. Bank account changed after the PDF was stored.** The email handler asks for a new PDF (invoice-email.ts:739) with only
  partyId and purpose.
- **c. No Billing To contact at the decision.** The request carries no digest (invoice-rendition-review.ts:741). A contact
  added later gets the email. The page tells people to do exactly this.

Why Medium: the harm of one misdirected invoice is what I rated Low as R-3, but this task exists to guarantee the rule, the
rule is stated without exceptions, and route a is an ordinary configuration, with DL-1801 recording it as enforced.

Fix: pass the check through every republish, and add a digest for "no recipients" so a first contact asks too. Publish the
digest just verified, not the original one: a confirmation by retry is tied to the event id, so a follow-up event with the
old digest would ask again after the person had confirmed. Tests: one per route, plus retry-confirmed then payment link.

## Low
- **L-1. A retry of an older issue skips the check.** The review sets the original REISSUE_NEEDS_REVIEW email issue to
  "ignored", and ignored issues can be retried. That event has no digest: retried after RECIPIENT_CHANGED, it sent to the
  new address. Its message names no recipient. Fix: for an invoice with a reviewed request, check against that request.
- **L-2. The changed address can look the same.** `ap@acme.example` changed to `attacker@acme.example` shows as
  `a•••@acme.example` in both places. I found no screen or API in LedgerForce that shows a party contact's full address, so
  "Check the customer's contacts" can only be done in Salesforce. Show the full address to people with `parties.read`.
- **L-3. Ignoring a RECIPIENT_CHANGED issue parks the invoice silently.** Email held, 0 reminders, no open issue, and the
  review page answers "does not need a review". Way out: retry the ignored issue; no page says so. Same shape as R-1.
- **L-4. The person who confirms need not be a reviewer.** Retry needs `sync.issues.manage`, with no step-up. An accountant
  has that but not `ar.invoice.pdf_review`. From the permission tables, not run through the API.
- **L-5. Long or many recipients.** The issue names at most 5 To and 5 Cc without saying more exist; a retry then sends to all.
  The check reference is at the end of the message, which is cut at 1000 characters: with very long domains it was lost, and
  every retry was refused. That fails safe but cannot be resolved. Put the reference first and say "and N more".
- **L-6. Tests.** Six mutations survive: Cc left out of the digest; list order; RECIPIENT_CHANGED not counted as held; a
  resolved issue keeping the review pending; an ignored issue counting as confirmation; the plain guard (question 4).

Info: the audit entry and review row do not record to whom the send was approved; the digest is only in outbox payloads.

## Questions
1. **Points closed?** R-1 yes: ignore then decide works, and an open failure is named with a link. R-2 yes. R-3 no (M-1, L-1).
   Contact changed between view and decision: refused. Between decision and send, direct path: nothing sent, asked again.
   Two people at once: one decision, one request, the other refused as pending.
2. **Digest.** Covers To and Cc separately, lower-cased and sorted: case and order do not matter; a Cc change or a To/Cc
   swap does. Names are not covered, which is fine. Replay with the same key returns the first review and queues nothing, even
   with another digest. A client sending none gets 409, a malformed one 400. Leak: it is an unsalted SHA-256, so someone who
   sees first letter and domain can test guesses offline. It reaches holders of `ar.invoice.pdf_review` and, through the Sync
   issue payload, `sync.issues.read`. Info; a keyed hash would remove it.
3. **Retry.** The person sees the masked address only (L-2). If it changes again, the retry asks again, naming the new one
   (committed test). After an unrelated later failure it also asks again (by reading).
4. **Plain link guard.** Acceptable as defence in depth. `linkFor` already returns no link and removing both is caught. Keep it,
   with a comment; no test needed.
5. **Isolation, permissions, audit, logs.** No new table or migration; new queries run in the tenant transaction under row
   security, and the RLS suite passes. The review keeps its permission and step-up. Retry and ignore are audited. I found no
   address or digest written to logs, by reading; the failure message is stored in the database, masked.

## Runs
41 files / 1473 tests passed; tsc and eslint (touched folders) clean; Playwright invoice-pdf passed. Mutations: 15 of mine,
10 caught, 5 survive; the sixth in L-6 is the builder's own. Not run: verify.sh, pnpm audit, a live Stripe call.
Probes: agent-a195d56d2ff3541de/probe4.db.test.ts, probe4b.db.test.ts, mut4.py, mut4.out.
