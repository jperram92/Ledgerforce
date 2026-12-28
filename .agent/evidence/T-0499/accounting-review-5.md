# T-0499 accounting review 5 - f729df91

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewer: Claude, same provider as the builder, so this is not the cross-provider review.
Date 2026-12-27 (UTC). Commit f729df91, compared with bda8d916.

## Verdict: PASS (no blocker, no major; 5 minors, 2 info)

S1 to S3 of review 4 are closed by the decision in DL-1837: the upgrade refuses two bases, and no
product path I found makes them.

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| n1 | MINOR | **A credit note approved during a first-date save can still leave a GST-ADJ line on the other basis.** Company on accruals with `ato_adjustment`. The save to cash is in progress; a credit note is approved. `approveCreditNote` reads the coding first and only then waits for the fence in `post`. Both succeed: a cash company holds a credit note coded GST-ADJ (reproduced). By reading `basLabels`, the cash figures are the same as with GST coding, so no BAS is wrong. But a save back to accruals is then refused because of a line "made on the other basis", which it was not. The window is very short and needs a save before any BAS is recorded. | Hold the fence before `adjustmentCoding` reads the settings, as contract creation now does. |
| n2 | MINOR | **The upgrade check looks only for two bases.** The old `setTaxSettings` also let the first (or only) row be overwritten over a contract or a recorded BAS. That leaves one basis, with a contract or BAS made on the other, and passes the check. A recorded BAS then has no stored basis, so the fallback takes the wrong one. DL-1837 says a contract on another basis "needs a direct write"; for data written before this version that is not so. Nothing is released, so nobody has it. | Add the contract comparison to the check (one query), or say in DL-1837 that such data is not supported and not detected. A BAS cannot be compared, because no basis was stored. |
| n3 | MINOR | `bas_lodgement.gst_basis` is described as "the basis the BAS was made on". It is the basis of the LedgerForce settings at recording. With T-0464, a preparer can enter the figures of a BAS an agent lodged on the other basis; the column still says the settings' basis, and the refusal then says the BAS was "made on the other basis". Refusing is the safe result. | Word the column comment and DL-1837 as "the basis in LedgerForce's settings when recorded", and note it on T-0464. |
| n4 | MINOR | "Nothing was changed" and "stops before changing anything" are true of this migration only. Each migration commits on its own, so earlier new ones in the same update stay applied. The user is then told to keep the old version running on that database. | Say "no company data was changed", and check or state that the old version runs on the partly updated database. |
| n5 | MINOR | Leftover texts. SS-PLAT-564 says a period that "has no recorded BAS" is refused and then that a recorded one is refused too. Comments that speak of "older settings", or of a warning now removed, remain in `BasPreparationPage.tsx` line 216, `logic.ts`, `bas-presentation.ts` and `bas-lodgement.ts`. The release-conditions row needs this review's result. | Tidy with the next change. |
| i1 | INFO | Two direct writes at the same moment can still leave two bases (accepted in DL-1823). Preparation and recording then refuse. | None. |
| i2 | INFO | At T-0464's head b206c3bd (marked unverified) one test fails on that branch alone: "1B that the record claims nothing for warns (STATEMENT_LABELS_DIFFER)". Not caused by T-0499. | For the T-0464 builder. |

## The six checks

1. **Product paths.** Two bases: none found. `setTaxSettings` is the only product code that writes
   the settings, and the trigger repeats the rule. Contract: created under the fence, and it locks
   the basis. Recorded BAS: recorded under the exclusive fence. GST-ADJ line: only the race in n1.
2. **The stored basis: right.** There is one product insert into `app.bas_lodgement`, and the trigger
   sets the basis there. T-0464 adds statements to an existing lodgement and no second insert, so
   it needs no change (wording: n3). In a trial merge with b206c3bd, with this migration renumbered
   to 0123, 147 of 148 targeted tests passed; the one failure is i2. Rows without a stored basis: the module and the
   trigger both refused the change, and a frequency save still worked. That is right for data that
   always had one basis (n2 otherwise).
3. **Figures after a correction: right in the cases run.** I compared a company corrected by the
   first-date save with one on that basis from the start, in both directions
   (two settings rows, three periods, three invoices, a full and a part payment). Prepared and
   recorded G1, 1A, 1B and G11, and the stored basis, were identical. Accruals to cash: August 1A 0,
   September 100, October 40. Cash to accruals: 200, 100, 0. After recording, the way back is
   refused and names the August BAS.
4. **What was taken out: no loss for a company with one basis.** The removed branch and warning ran
   only when the settings held a change. The replaced API test had checked opening, replay and
   confirmation on two bases, which is no longer supported; the ordinary tests of those three
   remain and passed. The other changed assertion follows the new text.
5. **Texts: true for a company with one basis, apart from n4.** The way out is honest and usable:
   earlier BASs stay in LedgerForce, later ones are prepared with a registered agent from the
   documents and the general ledger detail report, and nothing is promised about later support. The
   m2 sentence on credit notes is right.
6. **Acceptance.**
   - DL-1787: yes, read with DL-1809 and DL-1823.
   - DL-1809: yes, without its older-data part, which DL-1837 replaces.
   - DL-1810: yes, as corrected by DL-1824.
   - DL-1823: yes, without R1 and its T-0464 note, which DL-1837 replaces.
   - DL-1824: yes.
   - DL-1837: yes, with the wording of n2 and n3 corrected by a new entry.
   - RQ-0264 with Finding 8: yes.
   - T-0499 is complete as a release condition for accounting, apart from verify and the
     cross-provider review. The minors do not hold it.

**At the merge:** two migrations are numbered 0121 (this one and the bank statement time zone). The
census test looks for the file name `0121_tax_basis_change_guard.sql` and for version 120, so it must be
changed with the number.

## Run

- 2 probe cases of my own on local PostgreSQL (figures both ways, stored basis and fallback, the
  credit-note race). Probes: `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/zz-r5.db.test.ts`
  and `zz-r5a.db.test.ts`; outputs `r5.txt`, `r5b.txt`. A first run of one probe failed because
  my own test invoice lay outside the fiscal year; corrected and rerun.
- Targeted tests at f729df91: 45 files, 348 tests passed.
- Trial merge with T-0464 b206c3bd: 17 files, 147 of 148 passed. For the two code conflicts I took
  T-0464's version of both files, so the merge itself still has to be done and tested properly.

## Not verified

- GST Act text and ATO pages: no new legal source was opened.
- Full suites, verify.sh, mutation runs and Playwright were not rerun; the web pages were read in
  source.
- The new database policy that lets `lf_migrator` read every tenant is for the security review.
- An old version running on a partly updated database (n4).
