# T-0464 accounting re-review 4 - f0b559e8

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Reviewer: Claude, same provider as the builder, so this is not the cross-provider review.
Date 2026-12-27 (UTC). Commit f0b559e8, compared with 5283f3de.

## Verdict: FAIL (2 majors, 6 minors)

S1, S2 and S3 of re-review 3 are closed as I reported them: no history I played is silent any more.
Both majors are in the new text DECREASE_CLAIM_COUNT: in two states its advice, followed literally,
gives a wrong BAS.

## Findings

| # | Severity | Finding | Proposed action |
|---|---|---|---|
| T1 | MAJOR | **With a count of -1 the advice over-claims.** July claims 75.01, August pays it back, July is then revised to take the claim out (or: July and August claim, September and October both pay back, August is revised out). The text says: "claim $150.02 on a later BAS and record it there as claimed". One record can claim a decrease only once, so after doing exactly that the count is 0, and LedgerForce says "GST is over-paid by $75.01 ... claim $75.01 on a later BAS". The GST was already right; doing it over-claims 75.01. With the labels entered, November also says "under-paid by $75.01" at the same time. In the first history November already carries 75.01 in its prepared figures, and the text does not say so, so claiming 150.02 on top takes 225.03 in all. Lodging November as prepared and then claiming 75.01 on a further BAS does come out right. | State what one BAS can claim and record: its GST once, on each of as many later BASs as the count needs ("claim $75.01 on each of two later BASs"). On a BAS that already carries it in, say that this one is included. |
| T2 | MAJOR | **The advice to claim ignores the adjustment note.** July and August both claimed 75.01, and no note was ever held. September pays both back, which is right: nothing may be claimed yet. LedgerForce says "GST is over-paid by $75.01 (a credit error) ... claim $75.01 on a later BAS". GST is not over-paid until a note is held; that is the module's own rule (ADR-0140 R6; the July warning cites GST Act s 29-20(3)). I followed it: October claims, the count is 1, and October shows nothing about the note. Only July's older warning still mentions it. The waiting list is empty on October and November, because a claim exists. | Ask whether the note is held. If not: say the decrease is not claimed, that this is right until the note is held, and that it can be claimed on the first BAS lodged while it is held. Put it on the waiting list when its claims less paybacks are nought. |
| u1 | MINOR | A decrease claimed on three BASs says "is claimed twice" and "GST is under-paid by $75.01"; it is 150.02. Followed one payback at a time it still ends right. | Use the count: "claimed 3 times", its GST times the count less one. |
| u2 | MINOR | **The three new warnings have no heading on the page.** `LODGED_TITLES` and the code list in `apps/web/src/reports/client.ts` do not have DECREASE_CLAIM_COUNT, LABEL_CORRECTION_UNCHECKED or STATEMENT_LABELS_INCOMPLETE, so the heading is empty. No web or e2e test names them. (From reading the source.) | Add the headings and codes, and test that every code has a heading. |
| u3 | MINOR | The form offers only open double claims, but a record being corrected may hold another payback. Its row then shows "Choose a decrease claimed twice" as if empty, while the stored payback is still sent. This is the very record the new warning asks to correct. (From reading.) | Always offer the payback already in the record. |
| u4 | MINOR | An `entered` statement after two revisions out of order ends REVISIONS_OUT_OF_ORDER without an answer; `entered` is the form's default kind. DL-1836 and R24b say only a new revision answers it. Less serious than the old S2, because the person states again what was lodged. | Keep the warning, or say in R24b that an `entered` statement also ends it. |
| u5 | MINOR | Wording: "-1 time in all, not once"; and two paybacks in one record name the same BAS twice ("the BAS for September 2026 ... and the BAS for September 2026"). | "paid back more often than claimed"; name each BAS once, with "twice". |
| u6 | MINOR | The release-conditions row for T-0464 still describes 24 December ("ADR-0140 A10, DL-1739..DL-1741"). | Update when T1 and T2 are closed. |

## The six checks

1. **S1: closed.**
   - My histories: a payback of a single claim, paid back on two BASs, twice in one record, and paid
     back then revised out all warn now, on every BAS in the count and on the next open one. The
     label correction for a BAS without labels warns too.
   - A revision that removes a claim and adds a payback: count 0, warned. A BAS entered late with an
     earlier lodgement day, and two BASs with the same day: right names, right counts. A payback
     before the claim: refused while the earlier record holds no claim; as soon as the claim is
     entered, the count is right.
   - Between the count and the carry rules I found no silent case. A count of 0 without a payback was
     carried into the next open BAS (75.01) in all three histories I played, also when every earlier BAS
     was already lodged. T2 is the opposite: not silent, but wrong.
2. **The property test covers the count, not the advice.** Its model counts from its own inputs, so
   it does not call the code it tests, but it shares the idea "claims less paybacks is one". That is
   enough to prove when the warning shows. It would not have found T1 or T2: it follows only one of
   the two remedies (taking a payback out), never "claim it on a later BAS"; it always holds the
   note; and it checks no amounts. It also revises only July and has no late or equal lodgement
   days. Proposed: follow both remedies, read the amount from the text, and compare the lodged total
   with the true total, with and without a note.
3. **S2: closed for corrections.** Two revisions out of order, then two typo corrections: the warning
   stays. The builder's test covers the confirmed answer being kept. See u4.
   **S3: closed.** With only 1A or only 1B the text says which is missing and states no payment.
   Typing 1A as 0 in the older test is right: that BAS had a nil 1A, and nil must now be stated.
4. **Warnings, labels and waiting list.** They name the same BASs in my histories, and the list now
   takes the first lodged claimer (m2). One gap: a decrease paid back in full with no note held is
   not on the list for later BASs (T2).
5. **The three texts.**
   - LABEL_CORRECTION_UNCHECKED and STATEMENT_LABELS_INCOMPLETE: plain and right; they ask for
     missing figures and state no payment.
   - DECREASE_CLAIM_COUNT: right to the cent for a count of 0 with the note held; I followed it with
     labels and every warning ended. Not right for -1 (T1) or without a note (T2).
6. **Acceptance.**
   - DL-1784, DL-1785, DL-1807 and DL-1808: accept, as superseded in part by the later entries.
   - DL-1836: R23b, R30c, m1 to m6 yes; R24b with u4 settled; R30's remedy text after T1 and T2.
   - ADR-0140 A13: yes, except R30's remedy text.
   - T-0464 is not complete as a release condition until T1 and T2 are closed. The rule itself is
     sound; both are changes to one text and its test.

## Run

- 12 histories of my own (new) and my 10 from re-review 3, on local PostgreSQL. Probes in
  `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`: `zz-r6.db.test.ts`,
  `zz-r6b.db.test.ts`, `zz-r6c.db.test.ts`; outputs `r6.txt`, `r6b.txt`, `r6c.txt`, `r6-old.txt`. They
  print results; the figures above are read from them.
- Targeted tests (BAS and single-supply BAS in the ar module, tax API), the count property with 12
  runs and a seed of my own: 28 files, 195 tests passed. The test that failed at b206c3bd passes here.

## Not verified

- GST Act text and ATO pages: no new legal source was opened; the note rule is taken from ADR-0140
  and the product's own texts.
- The web page was read in source, not opened in a browser; u2 and u3 rest on that reading.
- Full suites, verify.sh, mutation runs and Playwright were not rerun.
- Cash-basis histories were not replayed in this round.
