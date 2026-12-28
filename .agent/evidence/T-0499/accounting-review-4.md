# T-0499 accounting review 4 (re-review 3) - bda8d916

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewer: Claude, same provider as the builder, so this is not the cross-provider review.
Date 2026-12-27 (UTC). Commit bda8d916, compared with 989c669a.

## Verdict: FAIL (3 majors, 4 minors)

R3 is closed. The three-row circle in R2 is closed. R1 is closed only in part, and the new rule
judges a recorded BAS by the settings of today, not by the basis it was made on. All three majors
need older data (two bases, written before this rule). On the working branch before T-0499,
`setTaxSettings` accepted a second basis from any month, also over a recorded BAS, so an ordinary
settings save could create each state. No product path creates them at this head.

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| S1 | MAJOR | **The page of a recorded BAS shows recalculated figures, not the stored ones.** August recorded on accruals: G1 1,100, 1A 100. Older settings then change to cash from 1 August. The page opens, but its `labels` are G1 0, 1A 0, and the reconciliation shows -100.00 unexplained. The API returns the stored labels in `snapshot.labels`; the web page never displays them. It prints the recalculated table under the notes "These are the figures LedgerForce prepared when the lodgement was recorded" and "what it stored is shown as recorded". Both are untrue here. The API test of R1 checks only that a snapshot and a reconciliation exist, not the figures. DL-1823 and AC-R1 claim the stored figures are shown. | Show the stored labels on the page of a recorded BAS, at least when they differ, and call the other column "prepared now". Say that the reconciliation is prepared now; no reconciliation is stored. Assert the amounts in the API and web tests. |
| S2 | MAJOR | **The first-date save can put a company on the wrong basis, over a recorded BAS, without a warning.** Same state, August recorded on accruals. Save accruals (the true basis): refused, "a recorded BAS ... made on the other basis", which is untrue. Save cash (the wrong basis): 200. The BASIS_CHANGED warning then disappears. The August invoice was paid in September, so the September cash BAS reports 1A 100 again, with no warning, and is recorded (201). GST is over-reported by 100.00. The refusal texts tell the user to save the basis every recorded BAS was made on; only the other one is accepted. Cause: `lockedByHistory` and the trigger take a BAS's basis from the settings row now covering its period. | Do not infer the basis from today's row. A BAS records no basis, so: (a) store it for new recordings; (b) for older ones, when a settings row covering the period was written after the BAS was recorded (`set_at` later than the recording), treat the basis as unknown and refuse both saves, saying so and naming the agent; or compare the stored labels with a preparation on each basis. Same rule in the trigger. Test both directions, with the payment case. |
| S3 | MAJOR | **A recorded BAS with the change inside its period still cannot be opened or replayed.** July to September recorded quarterly on accruals; older settings change to cash from 1 August. Opening: 422 `BASIS_CHANGED_IN_PERIOD`. Replay: 422. Both first-date saves are refused, so this is permanent. `basisForPeriod` skips only `BASIS_CHANGED` for a recorded period. DL-1823 says "always opens ... whatever the settings are". Confirmation uses the same function; I did not run it for this case. | Skip this refusal too for a recorded period, with the warning. The basis in force on the first day can serve for the "prepared now" figures, but the stored ones must lead (S1). Test open, replay and confirm. |
| m1 | MINOR | The contract flag never reaches a user. `basisFlags` is set in the module, but the API view leaves it out and the page has no text for it. A cash company with an accruals contract prepares and records August with no sign of it. No API creates contracts at this head, so reach is small. | Return and show it, or say in DL-1824 that it is internal only and card the rest. |
| m2 | MINOR | A save to cash, then back to accruals, leaves every row on `net`; a later row's `ato_adjustment` is not restored and nothing says so. Net on cash is right. No GST-ADJ line can lie on the changed days, so no past figure changes, but later credit notes would be shown net. The audit entry holds the old value. | One sentence after the save, or in the settings note: check the credit-note setting after changing back. |
| m3 | MINOR | The release-conditions row still says older data "can undo it" and "Built, not yet verified or re-reviewed" and names DL-1809 only. | Update with DL-1823 when S1 to S3 are closed. |
| m4 | MINOR | The refusal says a BAS, contract or GST-ADJ line was "made on the other basis" without saying which. With S2 this matters: the user cannot check it. | Name what was found (for example, the BAS period). |

## The six checks

1. **R1: partly.** With the change on or before the period's first day, a recorded BAS opens,
   replays (200) and, in the builder's test, is confirmed. Its stored figures are not what the page
   shows (S1). A change inside the period still closes it (S3). New BASs stay refused: part of the
   recorded period, a longer period from the same day, one from an earlier day, and the next month
   all gave 422 on preparation and 409 on recording. Another lodgement day gives 409
   `ALREADY_LODGED`.
2. **R2: the rule is simple and the three-row circle is gone.** The save from 1 July converted all
   three rows and kept their frequencies. A one-row save is refused and names the right first date.
   But a history can still end on the wrong basis (S2) or be refused with an untrue reason (S2, S3).
   The save does not alter stored snapshots; what the page shows for a recorded BAS does change (S1).
   The contract and GST-ADJ locks worked in the cases I ran. `net` on cash is right; going back, see m2.
3. **R3: closed.** A contract in progress makes the basis save wait, then be refused (422). The
   frequency save answers 200. The SS-PLAT-232 flag assertion is back. A cash company holding only
   an accruals contract can go to accruals. Honest to the user: not yet, m1.
4. **Texts: true and enough for a company with one basis.** Both cases are separated, BASs already
   lodged are covered, and nothing is promised. For older data, the refusal's reason and the
   recorded-BAS warning are untrue in S1 and S2.
5. **Later changes: yes, in substance.** After 158068f7, product code changed only in formatting
   (`tax-settings.ts`, the controller) and in web texts; the migration did not change. Tests also
   changed: dates in the API test, two web assertions and the e2e text. The commit says the api-db
   suite ran on the present tree except the e2e spec and web texts, and that the web unit and e2e
   tests ran after the text changes. This rests on the commit message; I did not rerun the full
   suites.
6. **Acceptance.**
   - DL-1787: yes, read with DL-1809 and DL-1823, which replace its history and cash-type points.
   - DL-1809: the one-basis rule, yes, as amended by DL-1823.
   - DL-1810: yes, as corrected by DL-1824.
   - DL-1824: yes; m1 should be noted.
   - DL-1823: not yet. R3, m1 to m7 and the single save can stand; "always opens", "shows its stored
     snapshot" and "made on that basis" need S1 to S3.
   - RQ-0264 Finding 8: the release text, yes. Its sentence that a recorded BAS "still opens, replays,
     shows what it stored" is not yet true.
   - T-0499 is **not complete** as a release condition: S1 to S3 first, then verify and the
     cross-provider review.

The T-0464 note is sensible: an agent-lodged BAS after the change goes in as a statement of what was
lodged. That form also needs S1, so that its page shows the stored figures.

## Run

- 8 probe cases of my own through the API and module, local PostgreSQL. Older data was seeded with the
  branch's helper. Probe: `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/zz-r4.db.test.ts`;
  outputs `r4.txt`, `r4b.txt`, `r4c.txt` in the same folder. They print results; the figures above
  are read from those outputs.
- Targeted tests (tax settings, BAS, credit-note setting, contracts, lodged BAS, set-up, settings and
  tax API, web settings and reports): 42 files, 299 tests passed.

## Not verified

- GST Act text and ATO pages: no new legal source was opened. The advice to ask an agent about BASs
  already lodged is a referral, not a rule I checked.
- The web page was read in source, not opened in a browser.
- Full suites, verify.sh, the mutation runs and Playwright were not rerun.
- The direct-write race (accepted in DL-1823) was not rerun.
