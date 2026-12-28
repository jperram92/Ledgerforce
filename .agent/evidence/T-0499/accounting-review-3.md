> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0499 accounting review 3: one GST basis per company

- Reviewer: Claude (same provider as the builder; not the cross-provider review). 2026-12-27.
- Reviewed: `origin/feat/T-0499-basis-change-refusal`, 989c669a, against bc1d717e.
- Assumptions: Australian company, GST registered, monthly BAS, fixtures from 1 July 2026.

## Verdict: FAIL (0 blockers, 3 majors, 7 minors)

B1 and B2 are fixed on every product path, and the correction gives the right figures. The majors
concern older data (R1, R2) and contracts on another basis (R3).

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| R1 | MAJOR | **A BAS already recorded after the change can no longer be opened, replayed or confirmed.** Older data: accruals from July, cash from October, October BAS already recorded. `GET /tax/bas/single-supply` for October: 422. The same `POST /tax/bas/lodgements` again: 422 (was a replay). Confirmation of a lodgement without a snapshot: 422. The text says "This BAS cannot be prepared ... do not record", though it is recorded. The page is the only place with the lodged labels, the lodged-BAS warnings and the GST reconciliation, so all three are lost. If a BAS is recorded on each side, neither undo is allowed, so the loss is permanent. This conflicts with the rule "record what was really lodged, and warn until it is dealt with". | Keep refusing new preparation and recording. For a period with a recorded BAS, open the page read-only from the stored record, with a warning that the basis changed and the figures need an agent. Return a replay as before. Allow the confirmation, or give a specific reason. Test all three. |
| R2 | MAJOR | **The undo is impossible when more than one row follows the change, and the message sends the user in a circle.** Rows: July accruals, October cash, January cash quarterly (an ordinary frequency row); August recorded on accruals. BASIS_CHANGED says "undo the change ... if every recorded BAS was made on the remaining basis", which is true here. Accruals from October: refused. Accruals from January: refused. Both refusals say "save the other basis from the first settings date"; that is refused because of the August BAS. No save works, so a lawful undo cannot be done and no BAS from October can be prepared. | Let a save on the first row's basis, dated at the first change, convert every differing row, under the same history checks. Say that date in the message. Test three or more rows, both directions. |
| R3 | MAJOR | **A contract on another basis than the company's single basis is reachable; DL-1810 says it is not.** (a) With one cash basis and an accruals contract, August prepares (200) and `basisFlags` returns the contract. The removed SS-PLAT-232 assertion was therefore a real loss. (b) In that state a plain frequency save answers **500** (trigger, 23514): the module checks contracts only when a basis changes. (c) A race creates the state: contract creation does not hold the BAS recording fence, so a correction committed while a contract is being created answers 200 and leaves an accruals contract in a cash company. Reach: at this head no API creates contracts, so only code callers and older rows are exposed. | Restore a positive flag assertion on this state and correct DL-1810. Refuse in plain words, or allow, a save that changes no basis. Hold the fence in `createSingleSupplyContract` before the settings are read. |
| m1 | MINOR | Two **direct** writes at the same moment (July accruals, October cash) both commit and leave two bases; each deferred trigger sees only its own row. No product path does this, and preparation then refuses, so no wrong BAS results. AC-O1 and DL-1809 claim the database prevents it. | Take the company's tax-settings advisory lock in the trigger, or state the limit in DL-1809. |
| m2 | MINOR | A refused save dated before the first row names the wrong day: rows from 1 July, save cash from 1 May, text "save the other basis from the first settings date, 1 May 2026", which is the save just refused. | Name the first existing row's date. |
| m3 | MINOR | After a correction to cash, a later row keeps `ato_adjustment` with cash. The figures are not affected, but the next frequency save is refused until "net" is chosen (422, plain words). | Set those rows to net in the correction, or say so. |
| m4 | MINOR | The correction changes every row but the audit entry describes only the first one. | List all changed rows in the audit entry. |
| m5 | MINOR | The way out says nothing about BASs **already lodged** on the wrong basis. | Add: "Ask the agent whether BASs already lodged must be corrected with the ATO." |
| m6 | MINOR | For a company that must change method, Finding 8 says "do not record further BASs". Periods before the change are still right. Finding 7 said "for periods from the change", which was better. | Separate the two cases: wrong from the start, and changing from a date. |
| m7 | MINOR | RQ-0264 names `GET /reports/gl/detail`; the route is `GET /gl/detail`. The report shows no tax code and no allocation of payments to documents, so an agent needs the documents as well. | Correct the path; keep "documents and" in the text. |

## The six checks

1. **B1, B2: fixed on product paths.** A second basis in an empty company is refused, later or
   earlier (422). Ten rounds of three simultaneous API saves always ended with one basis. The
   builder's test of the move over a recorded BAS passes. The wizard only reads settings; I found no
   import that writes them; `lf_app` cannot delete a row. Only simultaneous direct writes get through
   (m1).
2. **Correction: figures right; undo: not complete.** Two August invoices (GST 100.00 each), one paid
   in September. Accruals: August 1A 200.00, September nil. Corrected to cash: August nil, September
   1A 100.00 and G1 1,100.00. Corrected back: the first figures again. Contracts, recorded BASs and
   GST-ADJ lines refuse the correction. I did not probe deposits or supplier bills separately. Undo:
   R2. A 500 remains: R3.
3. **Older data.** Preparing and recording are refused from the first change on; August still opens.
   Lodged pages, replays, confirmations and the reconciliation from the change on are closed: R1.
4. **M2: honest and usable, not yet complete.** It promises nothing the product lacks. m5 to m7
   should be fixed in the same text. I did not check the second-company point, as you asked.
5. **DL-1810.** The basis flag is a loss (R3). In the diff I read, the other changed tests keep their
   assertions, on older data or on a one-basis company; the aged report moved to February with its
   ages recalculated.
6. **Acceptance.**
   - DL-1809: the one-basis rule can be accepted. Its older-data and undo parts need R1 and R2.
   - DL-1787: accept only with a note that DL-1809 replaces its history and cash-type bullet.
   - DL-1810: not yet; its "no longer reachable" statement is wrong.
   - RQ-0264 Finding 8: after m5 to m7.
   - T-0499 is not complete as a release condition until R1 to R3 are closed.

**Merge with T-0464:** its form for a BAS lodged with other figures uses the same page and recording
path. Once R1 is fixed, decide whether an agent-lodged BAS after the change may be entered there, and
align "do not record further BASs" with it.

## Run

- 13 probe cases of my own through the API and module on local PostgreSQL. Kept:
  `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/zz-p499.db.test.ts`,
  `zz-q499.db.test.ts` (same folder), outputs `p499.txt` and `q499.txt`. Older data was seeded with
  the branch's own helper.
- Targeted tests of tax settings, preparation, default period, credit-note setting, contracts, lodged
  BAS, wizard, API settings and web settings/reports: 36 files, 239 tests passed.

## Not verified

- GST Act text and ATO pages: not reachable from here, nothing quoted. The findings rest on the
  product's own rules and figures, not on a reading of the law on changing basis.
- Full verify.sh, Playwright, and the mutation evidence were not run by me.
- Migration 0121 shares its number with T-0464; you renumber at merge.
