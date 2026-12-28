> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0499 accounting review 2 (a change of GST basis is refused)

Author provider: Claude (same as the builder, so this does not satisfy the cross-provider gate). Reviewed: bc1d717e against a9c67d43 (built on 020e08db). Date: 2026-12-25 UTC. Company: AU, monthly BAS.

## Verdict: FAIL (2 blockers, 2 majors)

Refusing is the right rule and works for the direct case. It counts changes instead of forbidding them, so a change can be scheduled before the first document, and an existing change can be moved.

## Findings

| # | Severity | Finding |
|---|---|---|
| B1 | BLOCKER | A change saved before any document is allowed, and BASs after it are then prepared wrongly with no warning. Settings: accruals from 1 July, cash from 1 October, saved in a new company. An invoice of 5 August (GST 100.00) is paid on 5 October. August prepares 1A 100.00 and October prepares 1A 100.00 again, so GST is over-reported by 100.00. The other way (cash, then accruals) an unpaid August invoice is in no BAS from August to November. Only *recording* October is refused, and that comes after it was lodged with the ATO. **Fix:** refuse any second basis in the settings, with or without history; a new company corrects the first row instead. Also refuse to prepare a BAS that ends on or after a change, or show a blocking notice, for settings that already contain one. |
| B2 | BLOCKER | An existing change can be moved back over a recorded BAS. The check refuses only when the number of changes grows. Accruals from July, cash from October, the BAS for August recorded with 1A 100.00: saving cash from 1 August is accepted, and August now prepares on the cash basis with 1A 0.00. Through the API, `PUT /setup/tax` with cash from 1 September answered 200 after September was recorded on accruals. **Fix:** with history, refuse any save that alters the basis in force on any day, in the module and in the trigger, apart from the set-up correction and a safe undo (M1). |
| M1 | MAJOR | A scheduled change cannot be taken back, and the user gets a server error. Same company, one BAS recorded before October: saving accruals from 1 October, which removes the change, passes the module and fails in the trigger at commit. The API answered 500 "Internal server error". From October on no BAS can be recorded, for ever. **Fix:** allow removal of a change when no BAS ending on or after it is recorded and no contract or GST-ADJ line is dated from it on; otherwise answer with a typed refusal in plain words. |
| M2 | MAJOR | The way out does not fit a company that picked the wrong basis at set-up. With one BAS recorded (even with nothing in it) or one contract (even with nothing posted), the correction is refused. The messages say "ask an agent how to make the change", and RQ-0264 Finding 7 speaks only of a company that must change method "from the change", but here every BAS is on the wrong basis. **Fix:** say so in the text and in Finding 7: LedgerForce's BAS figures cannot be used for this company; prepare its BASs outside LedgerForce with the agent, or start again in a new company. Finding 7 should also say not to record or rely on LedgerForce's BASs after the change, because they still prepare on the old basis without a warning. |
| m1 | MINOR | The page and the API do not mention the third reason, a line coded GST-ADJ. Every bad-debt write-off with GST posts one, so a user who wrote off one debt is told the reason is a BAS, a contract or documents, although documents alone do not stop the correction. |
| m2 | MINOR | Migration number 0121 is also used by T-0464. Renumber one at merge. |

## The six checks

1. **Is the refusal complete?** No: B1 and B2. Otherwise:
   - Covered: an uncoded deposit counts as history; a contract cannot be created before the settings exist; a row dated earlier with another basis is refused.
   - Documents posted before the first settings row: no BAS can be prepared for those days (NO_TAX_SETTINGS), and adding an earlier row is allowed only on the same basis.
   - Drafts and documents posted later: covered only when no change is in the settings (B1).
   - Supplier bills and imported entries count through their tax codes. I read this in the query and did not probe it.
   - Opening balances: a line without a tax code is not history. I did not probe opening items on the cash basis.
2. **Set-up correction.** Right for the whole history in my probe. Invoice in August, payment allocated in September: accruals gives August 100.00 and September 0.00; cash gives 0.00 and 100.00; back to accruals gives the first figures again. By reading, only contracts and the `ato_adjustment` credit notes post differently by basis; contracts and GST-ADJ lines are excluded.
3. **Too strict?** The strictness is acceptable for a first release, but see M1 and M2.
4. **Settings that already contain a change.** Refusing to record from the change on is right but comes too late (B1). Earlier periods record normally and their figures are right, until the change is moved (B2). A period with the change inside it is refused at preparation, which is right.
5. **DL-1787.** Acceptable. `setTaxSettings` is the only product path and takes the fence; the trigger is a second line. It rests on BASs after a change being stopped, so it needs the B1 fix. Note that a save that only moves a change does not take the fence today.
6. **Notice, conditions, decisions.** The T-0475 note says the notice is needed only for an earlier version or test data. That is wrong while B1 stands, because any new company can reach that state, and T-0475 is still `todo`. The release-condition row claims more than is built. DL-1787 can be accepted. DL-1786 can be accepted as a rule once "a change" means any difference in the basis in force. T-0499 is not complete as a release condition. T-0509 after release is fine.

## Run

- 8 probes against a real PostgreSQL, one of them through the real API. One stopped at its first step, which showed that a contract needs settings first.
- Targeted tests: 21 files, 161 passed (tax settings, BAS, contract, API settings, web settings and reports).

## Not verified

- Playwright, full verify.sh, opening items on the cash basis, a real import.
- GST Act Division 159 and ATO pages. No source was opened in this review; the findings rest on GST being reported once, not on the transition rule.
