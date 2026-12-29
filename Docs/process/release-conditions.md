# Release conditions

Work that a review or a decision said must be finished before the first release. A release is the
product owner's decision (AGENTS.md §6). This list does not gate anything by itself: whoever
prepares a release checks every row, and names any that is still open in the release request.

Add a row when a review or decision-log entry makes something a release condition. When it is done,
keep the row and add the date and commit to its Source column.

## Cards

| Card | What | Source |
|---|---|---|
| [T-0464](../../.agent/backlog/T-0464.md) | Lodged BAS: let the preparer enter the lodged labels and claimed decreases when they differ from the preparation | DL-1666; S3 example added, DL-1676; merged 2026-12-28 (fdde7d5b, migration 0123); accounting re-review 5 PASS, v1 to v3 read by the lead (DL-1847) |
| [T-0465](../../.agent/backlog/T-0465.md) | Lodged BAS: list changes to a lodged period after lodgement (snapshot vs current preparation) | DL-1666 |
| [T-0475](../../.agent/backlog/T-0475.md) | Lodged BAS snapshot: store the labels in lodged form (whole dollars, no negatives); G labels on error corrections; cash-basis notice | DL-1666, DL-1673 |
| [T-0481](../../.agent/backlog/T-0481.md) | BAS screen: open on the last full BAS period of the frequency in force, not always last month | T-0457 accounting review 3; marked in the card, DL-1676. Built and reviewed (re-review PASS), merged to the working branch 2026-12-24; full verify PASS on 265b8b0c, on `main` 2026-12-25 (PR #20) |
| [T-0428](../../.agent/backlog/T-0428.md) | Tax research: read GST Act s 29-20(3), 29-75, 29-80, s 195-1 and the 2022 adjustment-note Determination in full once legislation.gov.au or AustLII is reachable; confirm RQ-0245 and RQ-0246 | DL-1625, T-0457 accounting review 3; marked in the card, DL-1676 |
| [T-0456](../../.agent/backlog/T-0456.md) | R6 BAS labels under credit_note_bas = ato_adjustment and on the cash basis: prove the moved labels and the GST reconciliation | DL-1625, T-0457 accounting review 3; marked in the card, DL-1676; built and reviewed, merged to the working branch 2026-12-24; full verify PASS on 265b8b0c, on `main` 2026-12-25 (PR #20). A change of basis is T-0499 |
| [T-0499](../../.agent/backlog/T-0499.md) | One GST basis per company over its whole settings history (module and database; the set-up correction under the BAS recording fence); settings with two bases are not supported: the upgrade refuses them and contracts on another basis, changing no company data (DL-1837, DL-1839), and a direct write that makes them prepares and records no BAS from the change on; release notes text for a company on the wrong basis (RQ-0264 Finding 8). T-0509 (the transition) is not a release condition. Accounting re-review 5 PASS and security review 1 PASS (their minors and Lows fixed, DL-1839); verify and the cross-provider review pending | T-0456 accounting review 1 (M1, M2), DL-1765; B1 accounting review FAIL, redefined DL-1786; accounting review 2 FAIL, one basis DL-1809; review 3 FAIL, DL-1823, DL-1824; review 4 FAIL, DL-1837; review 5 PASS, security review 1 PASS, DL-1839 |
| [T-0510](../../.agent/backlog/T-0510.md) | Cash-basis BAS: a reversed allocation of cash (a failed Stripe refund) was counted as more cash moved; release check for BASs recorded or lodged before the fix | DL-1777, DL-1778, DL-1789 (found in T-0499; accounting review 1 PASS WITH MAJORS); reviewed (PASS WITH MAJORS, M1 fixed), merged to the working branch 2026-12-25; full verify pending |
| [T-0460](../../.agent/backlog/T-0460.md) | BAS preparation lists decreases still waiting for an adjustment note from earlier periods; time-limit research | DL-1625; built on `feat/T-0460-waiting-notes` (DL-1791, DL-1792, RQ-0267), accounting review findings fixed, merged to the working branch 2026-12-27; full verify and cross-provider review pending |
| [T-0474](../../.agent/backlog/T-0474.md) | Reconciliation report reads balance, lines and items from one snapshot | DL-1662; built and reviewed, merged to the working branch 2026-12-23 (4af1b73a); full verify passed 2026-12-23 (40231ebe), on `main` since PR 17 |
| [T-0495](../../.agent/backlog/T-0495.md) | PostgreSQL 17.12 crashes with a segmentation fault in every GitHub coverage run | DL-1725; cause found (RQ-0259), CI and compose fixed (dbf56a3d), tests drop their databases; GitHub full verify passed 2026-12-24. Still open: move to the fixed PostgreSQL minor due 2027-02-11 |
| [T-0488](../../.agent/backlog/T-0488.md) | BAS warnings: an earlier BAS prepared late gives no warning (U1); clearer warning and recording-form text (U2 to U4); claim instructions say once only (review 1 V1, V2, DL-1709) | T-0457 accounting review 5, DL-1699; T-0488 accounting review 1; built and reviewed (four rounds), merged to the working branch 2026-12-24; full verify PASS on 265b8b0c, on `main` 2026-12-25 (PR #20) |
| [T-0487](../../.agent/backlog/T-0487.md) | Invoice PDFs stored before migration 0118 that need review: an audited way to issue them again and send the held invoice email; earlier versions listed | T-0470 security re-review 2, DL-1702; built and reviewed (re-review 2 PASS), merged to the working branch 2026-12-24; full verify PASS on 265b8b0c, on `main` 2026-12-25 (PR #20) |
| [T-0489](../../.agent/backlog/T-0489.md) | Payment reminders and invoice emails: read what is owed when sent, show only ways to pay that are printed and still accepted | T-0470 security review; built and reviewed (re-review 1 PASS), merged to the working branch 2026-12-24; full verify PASS on 265b8b0c, on `main` 2026-12-25 (PR #20) |
| [T-0501](../../.agent/backlog/T-0501.md) | Stripe payment links in the invoice email (payment reminders keep having no link and say so, DL-1790): nothing passes them today | T-0489 security review I6; design 9.1 puts payment links in the MVP; built on `feat/T-0501-payment-link-wiring`; security review 1 FAIL, fixes DL-1794 to DL-1796; re-review PASS, merged to the working branch 2026-12-25; the Stripe test-mode checks (a) to (h) below and full verify pending |
| [T-0500](../../.agent/backlog/T-0500.md) | Bank account statement time zone: let a person set the zone of a bank that does not date in Sydney time (for example Perth), guarded; until then the T-0496 bank-date comparison is weaker than the UTC rule for such a bank. Acceptance: the reviewer's two Perth cases (failure 14:30 UTC on 06/11: a match to the 07/11 line is flagged; failure first, a match to the 06/11 line is refused) | T-0496 bank review F1, DL-1780, ADR-0145; built on feat/T-0500-bank-timezone (merged to the working branch 2026-12-27, ADR-0148 Accepted, DL-1781, DL-1782). After the merge, run the query for unconfirmed bank accounts and have each confirmed (Bankwest accounts before go-live; an unconfirmed Bankwest account shows a notice on the bank accounts, match and reconciliation screens), then re-run the T-0466 release query: it computes the bank date when read and uses the one late-match rule (DL-1803), so a match the guard refuses that was made under another zone is listed too. Deploy the worker before the API (row below). Corrected after bank review 1 and security review 1 (DL-1803 to DL-1806) and the re-reviews (DL-1816) |
| [T-0516](../../.agent/backlog/T-0516.md) | First company: a fresh install has no company and no product path to make one; end-to-end test from an empty database | merged 2026-12-28 (d6f6b2ee, migration 0124); security PASS, accounting re-review 3 PASS, w1 and w2 read by the lead |
| [T-0528](../../.agent/backlog/T-0528.md) | The BAS warns when the books start inside its period (the opening balance date in it, or the first entry after its first day): sales before that are missing | T-0516 accounting review 1 M1 (DL-1844) |
| [T-0518](../../.agent/backlog/T-0518.md) | Connect Salesforce from the product: connection API with a sealed key, test and disconnect | merged 2026-12-28 (migration 0125); security reviews 1 and 2 PASS (DL-1855); a real org confirms it in T-0520 |
| [T-0519](../../.agent/backlog/T-0519.md) | Worker runs the Salesforce inbound path: first import, changes, polling, nightly reconciliation, won deals to draft invoices | Found 2026-12-27 (RQ-0270, DL-1827) |
| [T-0520](../../.agent/backlog/T-0520.md) | Salesforce setup screens and the whole first-customer journey, tested from an empty install | Found 2026-12-27 (RQ-0270, DL-1827) |
| [T-0529](../../.agent/backlog/T-0529.md) | Undo a posted mistake from the app: journal, customer receipt, supplier bill; today nothing in the app can | Found 2026-12-28 |
| [T-0530](../../.agent/backlog/T-0530.md) | Finished functions nothing in the app uses: each wired, carded or listed as a known limit | Found 2026-12-28 |
| [T-0531](../../.agent/backlog/T-0531.md) | Suppliers get their remittance advice by email; built, but the worker never sends it | UC-06; T-0530, DL-1848 |
| [T-0532](../../.agent/backlog/T-0532.md) | CSV bank statements: choose the columns (today every CSV is refused); rules that suggest a match | UC-08; T-0530, DL-1848 |
| [T-0540](../../.agent/backlog/T-0540.md) | The BAS page lists customer payments not matched to an invoice; today their GST can be late or missing without a warning | Accounting check of T-0534 AC-1; DL-1851 |
| [T-0124](../../.agent/backlog/T-0124.md) | Customer payments, refunds and payment batches settle opening invoices and bills: a business that moves over with unpaid invoices cannot record their payment today | T-0528 accounting review (Q2), 2026-12-28; customer side (AC-1) built with T-0537 (DL-1860, DL-1861), payment batch side (AC-2) by builder C; reviews pending |
| [T-0125](../../.agent/backlog/T-0125.md) | Cash-basis BAS: the GST on opening invoices and bills when they are paid; today it reaches no BAS and nothing says so | T-0528 accounting review (Q2), 2026-12-28 |
| [T-0537](../../.agent/backlog/T-0537.md) | Record a customer payment in the app; the API can, no page does | UC-03; DL-1851; built on `feat/T-0537-record-customer-payment` (RQ-0274, DL-1856, DL-1857), browser test at 1440 and 390; accounting review, verify and cross-provider review pending |
| [T-0538](../../.agent/backlog/T-0538.md) | Pay suppliers from start to finish: bank details, create and confirm a batch have no page | UC-06; DL-1851 |

## Checks and actions that are not cards

| What | Who | Source |
|---|---|---|
| Subscribe the Stripe webhook endpoint to `payout.failed` | Product owner (Stripe dashboard) | T-0402, T-0448 |
| Before removing a deployment's Stripe key: remove Stripe from every company's accepted payment methods first and wait for the payment-link check to switch the emailed links off. Without the key, links already emailed cannot be deactivated (each becomes a Sync issue, `STRIPE_NOT_CONFIGURED`, DL-1795). | Whoever operates the deployment | T-0501, ADR-0147, DL-1773 |
| Payment links (T-0501), Stripe test mode before release, with a restricted test key. Record each result in RQ-0265:<br>(a) whether an open Checkout Session can still be paid after its link is deactivated;<br>(b) two open sessions on one link;<br>(c) the status and code when expiring a paid, expired or processing session (the client reads the session again after a 400, DL-1796);<br>(d) whether a stored 500 or 400 is replayed for the same Idempotency-Key (switch-off and expire use a new key per attempt);<br>(e) switching off a link that was already used;<br>(f) listing sessions by `payment_link` with `status=open`;<br>(g) delayed payment methods (a session still processing when the link is switched off);<br>(h) a restricted key with exactly the permissions in install.md (Payment Links and Checkout Sessions write and read; Refunds write and read; Events, Balance transactions and Payouts read): links, refunds, the refund sweep and the payout sweep all work, and record Stripe's dashboard names for them (DL-1796 addendum 1) | Product owner or whoever holds the Stripe test account | T-0501 security review 1, answer 7; DL-1796 |
| Any database that ran migration 0116 before 0117: run the first two queries of DL-1674 and both queries of DL-1677 as a superuser; every row they return needs a designed repair | Whoever operates the database | DL-1677 |
| BAS page: say that LedgerForce knows only the lodgements recorded in it | Done in T-0457 (re-review 4, DL-1680) | T-0457 accounting review 4 |
| Recording form: say what to do when the figures differ from the lodged BAS, until T-0464 is done | Closed by T-0488 accounting review 1 ("the recording-form row can be closed"); text added in T-0457 (DL-1680), corrected in T-0488 (DL-1706) | T-0457 accounting reviews 4 and 5 |
| A registered tax or BAS agent checks the BAS rules (ADR-0140); every review so far is an AI review working from extracts of ATO material. Includes, from T-0460 (RQ-0267): whether any time limit applies to claiming a decrease whose adjustment note is issued late, and whether a cash-basis refund waits for its note (RQ-0262) | Product owner | T-0457 accounting reviews; T-0460 |
| Cross-provider review (gate 8) of the cards still at `verifying` | Agents, when the other provider is available | AGENTS.md §2 |
| Deploy the worker before the API for the release that brings T-0500 (statement time zone): a worker without the late-match handler for `bank.account.statement_timezone_changed` completes the change's events without raising anything (the outbox counts an event without a handler as delivered). Change no zone until every worker is new. The nightly late-match recheck raises any missed case the next night, also when that night's payout sweep fails (DL-1806, DL-1816) | Whoever deploys | T-0500 security review F3, Docs/ops/install.md |
| Bankwest accounts (BSB starting 30) have their statement time zone confirmed before go-live: run the query *Bank accounts whose statement time zone nobody confirmed* in every tenant; each row needs a person to confirm the zone | Whoever operates the database, with each tenant's owner | T-0500 bank review F4, DL-1805 |
| Stripe payouts matched to a deposit after their failure, from before the late-match check was deployed: run the query under *Queries to run at release* once in every tenant that has Stripe payouts, after the release is fully rolled out; each row needs a person to check the line against the bank statement | Whoever operates the database, with the tenant's accountant | T-0466 security review L1, DL-1730 |

## Known limits for the release notes

| Limit | What people do meanwhile | Source |
|---|---|---|
| A completed bank reconciliation cannot be reopened, so a line under it cannot be unmatched (card [T-0514](../../.agent/backlog/T-0514.md)) | For a late-match issue under a completed reconciliation: if the line is not the payout, record the deposit's own entry in an open period only if it is missing from the books (the failure entry already cancelled the payout), post nothing else, and ignore the issue with a note. Not a release condition: there is a workaround and no balance is wrong | T-0500 bank re-review 2, DL-1816 |
| A GST difference between the labels entered for a lodged BAS and LedgerForce's figures (STATEMENT_LABELS_DIFFER) shows only on that BAS, not on the BAS that follows | The preparer sees it when entering the labels, and it stays there until a later BAS records the correction or the BAS is revised; check each lodged BAS with entered labels before preparing the next | T-0464 accounting re-review 3 m4, DL-1836 |
| A business that is not registered for GST cannot be set up (card [T-0521](../../.agent/backlog/T-0521.md)) | Wait for a later release; the company screen says so | RQ-0270, DL-1827 |
| Customers, products and invoices come only from Salesforce (card [T-0522](../../.agent/backlog/T-0522.md)) | Create them in Salesforce | RQ-0270, DL-1827 |
| A bank statement line cannot be matched to a manual journal already posted (card [T-0526](../../.agent/backlog/T-0526.md)) | Make the entry from the statement line instead | T-0516 |
| The next invoice number cannot be chosen, only the prefix (card [T-0527](../../.agent/backlog/T-0527.md)) | Use a new prefix | T-0516 |
| The next financial year is not made or announced before the current one ends; from its first day nothing can be posted in it, including postings made without a user (card [T-0536](../../.agent/backlog/T-0536.md)) | Add the next financial year in Company settings before the current one ends | T-0516 accounting re-review 2 n3, DL-1849 |
| No bad-debt write-off, customer statements or suggested bill coding (card [T-0533](../../.agent/backlog/T-0533.md)) | A manual journal with the accountant for a bad debt; the aged receivables report | T-0530, DL-1848 |
| No deposits, prepayments or single-supply contracts (card [T-0534](../../.agent/backlog/T-0534.md)) | Send the invoice before taking the money | T-0530, DL-1848 |
| No supplier credit notes (card [T-0535](../../.agent/backlog/T-0535.md)) | Undo the bill (T-0529) and enter it for the lower amount | T-0530, DL-1848 |
| No page to reopen a locked period, pause reminders for a customer, change system accounts or make API tokens (card [T-0539](../../.agent/backlog/T-0539.md)) | Lock a period only when its BAS is lodged; an operator can use the API | T-0530, DL-1851 |
| Every customer gets invoices by email; a preference for post is stored but not used (card [T-0541](../../.agent/backlog/T-0541.md)) | Print the PDF from the invoice page and post it as well | T-0508 security re-review 4 |
| A supplier paid without a bill is not checked for a bill entered later | Enter the bill before recording its payment; if the payment was entered from the bank statement, do not enter the bill as well | Accounting check of T-0534 AC-1 |
| A payment cannot be recorded into undeposited funds: no page banks undeposited receipts yet (card [T-0539](../../.agent/backlog/T-0539.md)) | Record each payment into the bank account it arrived in | T-0537, RQ-0274, DL-1856 |
| One bank deposit that pays for several customers cannot be recorded or matched as one | Record each customer's payment on the Receipts page; the deposit line stays unmatched in the reconciliation | T-0537, DL-1856 |
| Only the Owner can record a customer payment from a bank statement line (it needs bank reconciliation and receipt recording together) | Others record the payment on the Receipts page and match it on the statement page | T-0537, DL-1857 |

## Queries to run at release

### Stripe payouts matched to a later deposit (T-0466, DL-1730)

The Sync issue for this case (DL-1716) is raised only when a payout failure's posting event is
delivered to a worker that has the check. Failures handled before that (an older version, or an
older worker during a rolling deploy) are never checked. This query lists every such match in one
tenant; it applies the same rule as the check: the payout's entry is matched to a statement line
dated after the failure date, and a line on the failure date is not listed. The failure date is the
bank's date (T-0496): the failure instant in the bank account's statement time zone, never before
the payout's arrival, from `app.payout_failure_bank_date`, the function the check and the match
guard use. For a failure recorded before the instant was stored it is Stripe's UTC date. It only
reads.

Run it as `lf_app` (row-level security applies) in a transaction that names the tenant:
`BEGIN; SET LOCAL app.tenant_id = '<tenant uuid>';`, the query, then `COMMIT;`. No rows means
nothing to do. For each row, open the bank reconciliation screen for the bank account and compare
the line with the statement before unmatching: unmatching cannot be undone. Only for a failure
recorded before its instant was stored (Stripe's UTC date) may the dates differ by a day. The tests
that run this exact text are `packages/modules/bank/src/payout-late-match.db.test.ts` (SS-PLAT-521)
and `packages/modules/bank/src/payout-bank-date.db.test.ts` (SS-PLAT-545).

<!-- release-query: payout-late-match -->
```sql
SELECT x.company_id::text AS company_id, x.stripe_payout_id,
       to_char(b.bank_date, 'YYYY-MM-DD') AS failed_on, e.entry_no AS payout_entry_no,
       a.name AS bank_account, to_char(l.posted_on, 'YYYY-MM-DD') AS line_posted_on
  FROM app.stripe_payout_failure x
  JOIN app.stripe_payout p
    ON p.tenant_id = x.tenant_id AND p.company_id = x.company_id
   AND p.stripe_payout_id = x.stripe_payout_id
  JOIN app.journal_entry e
    ON e.tenant_id = p.tenant_id AND e.company_id = p.company_id AND e.id = p.entry_id
  JOIN app.bank_match m
    ON m.tenant_id = p.tenant_id AND m.journal_entry_id = p.entry_id AND m.status = 'matched'
  JOIN app.bank_statement_line l
    ON l.tenant_id = m.tenant_id AND l.id = m.statement_line_id
  JOIN app.bank_account a
    ON a.tenant_id = l.tenant_id AND a.id = l.bank_account_id
  CROSS JOIN LATERAL (
    SELECT app.payout_failure_bank_date(x.failed_on, x.failed_at, p.arrival_date,
                                        l.bank_account_id) AS bank_date
  ) b
 WHERE app.payout_match_late(l.posted_on, b.bank_date, m.matched_at, x.received_at)
 ORDER BY x.company_id, b.bank_date, x.stripe_payout_id;
```

### Bank accounts whose statement time zone nobody confirmed (T-0500, DL-1805)

The late-match check, the match guard and the T-0466 query above read each bank account's statement
time zone (ADR-0148). An account added before T-0500 has Sydney and is not confirmed; one added
without a zone has the suggestion (Perth for Bankwest) and is not confirmed. This query lists every
such account in one tenant, archived ones too (their old matches are still judged by the zone, and
an archived account's zone can still be corrected). It only reads. Run it as `lf_app` in a
transaction that names the tenant, as above. For each row, a person confirms the zone on
Settings > Bank accounts (keep the suggestion unless the bank says otherwise; if unsure, ask the bank
which time zone its statement dates use). Then run the T-0466 query again: the bank date is computed
when read. The test that runs this exact text is
`packages/modules/bank/src/statement-timezone.db.test.ts` (SS-PLAT-559).

<!-- release-query: unconfirmed-bank-zones -->
```sql
SELECT a.company_id::text AS company_id, a.name AS bank_account, a.bsb,
       a.statement_timezone, a.status
  FROM app.bank_account a
 WHERE a.statement_timezone_set_by IS NULL
 ORDER BY a.company_id, a.status, a.name;
```
