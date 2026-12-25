> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

# T-0464 accounting review: entering, revising and correcting lodged BAS figures

Reviewed: a115af14 against 2abf1a56. Author: Claude; reviewer: Claude (same provider, so this is
NOT the cross-provider gate). Finished 2026-12-25.

## Verdict: FAIL (2 blockers, 6 majors, 8 minors)

The version model itself is sound. The form cannot submit, and one ordinary statement leads to an
unwarned double claim and a BAS that cannot be recorded.

Probe sources: `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/`
(`p464.db.test.ts.txt` A-F, `p464b...` G-J, `p464c...` K, `form464.txt`, `model464.txt`,
`model464b.txt`). Copy to `packages/modules/ar/src/zz-*.db.test.ts` (form464 to `apps/api/src/tax/`).

## Blockers

**B1. The form can never record a statement.** `LABEL_NAMES` in
`apps/web/src/reports/BasPreparationPage.tsx` has 14 labels including G7 and G18; the form always
sends all 14. `recordLodgedBasStatement` accepts only the 12 `BAS_LABELS`.
- Reproduce: lodge a BAS, open its page, enter a reason, submit; or POST the form's label set (form464.txt).
- Result over the real controller: 422 `{"error":"INVALID_STATEMENT","message":"unknown label G7"}`.
- Not caught because the Playwright spec fakes the API with 201, and the API test sends only `1A`.
- Dropping G7/G18 is not enough. Stored labels are raw signed figures (`reportedRaw`), while a lodged
  BAS has presented figures: a carried decrease is stored as 1A = -75.01, but presented as 1B = 75.01.
  Prefilling raw figures under "Labels as lodged" shows figures nobody lodged.
- Fix: prefill, accept and store the presented labels (with G7/G18) for statements, and mark which
  form a record holds. Test the page's real request body against the real API.

**B2. A decrease claimed by a later BAS whose own period is not recorded is claimed again without a
warning, and then that period cannot be recorded.** (probe G)
1. Decrease of 20 Aug, GST $75.01, note 25 Aug. July recorded; August not; September recorded.
2. On September: `entered`, claimed = the August decrease. Accepted (candidates are all decreases up to period_to).
3. Prepare August: 1A = -75.01 (claims it), no warning at all. A preparer lodges it: GST underpaid by $75.01.
4. Record August: fails with SQL 21000 "more than one row returned by a subquery used as an
   expression" (`lodgedBasWarningsOf`, `actual_id` subquery, single-supply-bas.ts about line 1914). It is
   not a domain error, and August stays unrecordable until September's true record is falsified.
- The extended model found the same crash by itself at run 78, seed 45710 (model464.txt).
- Fix: the preparation of an own period must check claims in other effective records, leave the decrease out
  or warn with the claiming BAS named; recording must store it as excluded. Do not solve it only by
  refusing the September statement, since that may be what was lodged.

## Majors

**M1. An unrelated statement turns "check this BAS" into "Nothing to correct".** (probe D)
- July lodged before the note; September recorded first and claims; August recorded late. Both pages rightly
  say LedgerForce "cannot rely on" August's record.
- Record a `correction` on September with the same claims, reason "G1 typo".
- Both pages now say "Nothing to correct: no further action", though nobody checked August. August's page at
  the same time says the GST "may be claimed twice".
- Cause: `recorded_in_order` compares `lg.created_at < ac.snapshot_at`, and `snapshot_at` is now the time
  of the latest version. Fix: use when that BAS first stored this claim.

**M2. The reverse: checking August does not settle it.** (probe D2) `entered` on August, claiming nothing, still gives
"cannot rely on that". The exception tests only `snapshot_origin = 'preparer_confirmed'`. It should also accept
entered, revision and correction records of the BAS concerned. This is the one reader that treats
statements incorrectly; it contradicts R19/R20.

**M3. Correcting a typing error silently clears the missed-claim warning.** (probe E) July and August recorded in one
batch; September warns that $75.01 may never have been claimed. A `correction` on August with the prefilled
ticks unchanged, reason "G1 typo", leaves September with no warning. If August did not claim it, the
decrease is lost without a warning. R20 says every correction settles it; that is too wide. Fix: require an
explicit answer for each warned decrease before it is settled; otherwise keep the warning.

**M4. A decrease really claimed on two BASs cannot be recorded, and entering the labels loses the trace.** (probe I)
- July claims it; August as lodged claimed it too. `entered` on August is refused, ALREADY_CLAIMED.
- `entered` on August with 1B = 75.01 and no tick is accepted. July, August and September then show no warning.
- The refusal's advice ("record what that BAS claimed first") invites a false record of July when both claimed. The web
  page does not show it anyway: ALREADY_CLAIMED is absent from `REFUSALS` and `SAY_WHY`, so the user reads
  "did not accept this (ALREADY_CLAIMED). Try again, or ask the Owner."
- Fix: say that if both BASs claimed it, GST is underpaid, and one must be revised with the ATO (or corrected
  within the limits). Keep a lasting warning, for example by storing the disputed claim.

**M5. Entered labels are not checked, shown or audited.** (probe A)
- 1A = -12.3456 with 1B = 99999999 is accepted. Unticking a decrease leaves the labels unchanged without a remark.
- The versions table shows no labels or claims, and the page's label table shows today's preparation, not the
  stored figures. An auditor (no form) cannot see what was lodged. The API returns labels for the latest version only.
- The audit entry omits the labels.
- If no labels were stored (a confirmed BAS), the form prefills today's prepared figures and stores them "as lodged".
- Fix: show stored labels beside prepared ones, per version; audit them; warn when labels and ticks disagree; let
  labels stay "not recorded". Negative figures and cents need a warning, not silence: BAS labels are
  whole dollars and not negative.

**M6. The form does not say that a revision must already be lodged with the ATO.** "Revision: the BAS was revised with the ATO"
can be chosen, with today's date, by someone who thinks this sends it. Say: "LedgerForce does not send anything to the
ATO. Lodge the revision with the ATO first, then record it here", with a tick to confirm and an optional ATO
reference. After recording, the next BAS claims the released decrease, so a revision never lodged leads
to a double claim.

## Minors
1. A `correction` after a revision clears `revised_on` in the effective record and can set the lodgement day after
   the earlier revision day (probe A: revised 10 Sep, then lodged 20 Sep).
2. A second revision may carry an earlier revision day than the first (probe H: 1 Dec, then 10 Sep). Recording order
   then wins over revision order. Warn.
3. The API fills labels not sent with 0.00 where no labels were stored (probe F). Store only those given, or refuse.
4. A claim whose note was never issued is accepted (probe B). July's page does warn, so this is acceptable; the form should
   say so before saving.
5. A correction on a later BAS that adds back a wrong claim (a debit error) has no place except labels. LedgerForce goes on
   treating the decrease as claimed and never carries it when the note is later held. Document it, or add it.
6. Messages call a revision or entry "confirmed" ("was not confirmed until 25 Dec 2026", "confirmed lodgement record").
7. "Labels as lodged" is the wrong legend for a revision; use "as revised".
8. The model's revisions only go down to nothing; extend it as in model464.txt.

## The ten checks
1. **ATO rules.** The three kinds fit: revise the earlier BAS, or correct on a later one. Per search extracts, a debit
   error may go on a later BAS within 18 months and under $12,500 net (turnover under $20 million), or 12 months and under
   $25,000 ($20 million to under $100 million); credit errors within the four-year period. One earlier search summary gave
   $100,000 for the smallest band, which conflicts; two extracts support $12,500. RQ-0257 and the page give no numbers;
   the page does say limits exist. Add them only once the primary text is read.
2. **Readers.** I found no reader of the first snapshot where the effective one is needed: views are used by the preparation, carry, overlap,
   warnings and API. The direct reads of `app.bas_lodgement` left take only the period; the direct snapshot read in
   `insertSnapshot` is deliberate. Exceptions in meaning: M1 and M2. I found no BAS export that reads lodgement records.
3. **Never lost, never twice.** Not met: B2, M3, M4. Works: release when later BASs are already lodged (next open BAS
   carries it), down and up again, and partial revisions (probes C, K).
4. **Figures.** M5. Empty label refused; a decrease dated later, or not among the company's own, refused as NOT_A_CANDIDATE.
5. **Who may enter.** `tax.bas.prepare` alone is acceptable: it matches recording a lodgement and nothing posts. The
   trail (version, person, time, reason) is good, but not enough without labels (M5).
6. **Words.** Yes, someone can record a revision they never lodged: M6.
7. **Model.** With revisions to random subsets the original model crashes (B2). With that case excluded, 2 seeds of 300 runs pass:
   71 revisions (37 claiming more, 34 claiming nothing). The random runs never reached a revision keeping one of two claims,
   nor an already-warned decrease (0 both seeds), so coverage there stays thin. I covered keep-one and swap by hand (K): correct.
8. **T-0488, T-0456, T-0481.** Naming and default period agree. Reconciliation had `unexplained` 0.00 in every probe. It
   explains the prepared figures, not the entered ones, and the page should say so. M1/M2 affect the T-0488-era wording.
9. **T-0499.** `entered` is not right as it stands: it lists only contract decreases with GST over $75, not the invoices, bills and
   payments that a basis change reports twice or never, and it would settle unrelated warnings (M3). Testing `.origin`
   alone would accept any typing correction. Use a separate basis-change acknowledgement that refers to the lodged labels.
10. **ADR and completeness.** A10 cannot stand unchanged. R18 (append-only versions) and R21 stand. R19 needs the
    own-period rule (B2), R20 must be narrowed (M3) and cover M1/M2, and the consequence on ALREADY_CLAIMED needs M4.
    T-0464 is not complete as a release condition. A re-review is needed for B1, B2 and M1 to M6.

## Run
- Probes A-K: 12 tests, completed; findings above are their printed results, not assertions.
- Existing targeted tests: 17 files, 130 passed (they do not cover the findings).
- Real-controller form body: 422.
- Model: crash at run 78 (seed 45710); B2 case excluded, seeds 45710 and 464, 300 runs each, passed.

## Not verified
- GST Act and determination text: legislation.gov.au was unreachable and ato.gov.au refuses direct fetches. All ATO points are search extracts.
- Playwright and full verify.sh were not run. B1 in a browser is inferred from the form code plus the API result.
- The renumbering of the migration to 0120 was not reviewed.

Sources (search extracts, not read directly, December 2026):
- [Correcting GST Errors Determination 2023, F2023L01284](https://legislation.gov.au/F2023L01284/asmade/2023-09-25/text/original/pdf)
- [ATO, Types of GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/types-of-gst-errors?page=3)
- [ATO, Completing your BAS to correct GST errors](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/completing-your-bas-for-gst/correcting-gst-errors/completing-your-bas-to-correct-gst-errors)
