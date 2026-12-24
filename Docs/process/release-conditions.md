# Release conditions

Work that a review or a decision said must be finished before the first release. A release is the
product owner's decision (AGENTS.md §6). This list does not gate anything by itself: whoever
prepares a release checks every row, and names any that is still open in the release request.

Add a row when a review or decision-log entry makes something a release condition. When it is done,
keep the row and add the date and commit to its Source column.

## Cards

| Card | What | Source |
|---|---|---|
| [T-0464](../../.agent/backlog/T-0464.md) | Lodged BAS: let the preparer enter the lodged labels and claimed decreases when they differ from the preparation | DL-1666; S3 example added, DL-1676 |
| [T-0465](../../.agent/backlog/T-0465.md) | Lodged BAS: list changes to a lodged period after lodgement (snapshot vs current preparation) | DL-1666 |
| [T-0475](../../.agent/backlog/T-0475.md) | Lodged BAS snapshot: store the labels in lodged form (whole dollars, no negatives); G labels on error corrections; cash-basis notice | DL-1666, DL-1673 |
| [T-0481](../../.agent/backlog/T-0481.md) | BAS screen: open on the last full BAS period of the frequency in force, not always last month | T-0457 accounting review 3; marked in the card, DL-1676 |
| [T-0428](../../.agent/backlog/T-0428.md) | Tax research: read GST Act s 29-20(3), 29-75, 29-80, s 195-1 and the 2022 adjustment-note Determination in full once legislation.gov.au or AustLII is reachable; confirm RQ-0245 and RQ-0246 | DL-1625, T-0457 accounting review 3; marked in the card, DL-1676 |
| [T-0456](../../.agent/backlog/T-0456.md) | R6 BAS labels under credit_note_bas = ato_adjustment and on the cash basis: prove the moved labels and the GST reconciliation | DL-1625, T-0457 accounting review 3; marked in the card, DL-1676 |
| [T-0460](../../.agent/backlog/T-0460.md) | BAS preparation lists decreases still waiting for an adjustment note from earlier periods; time-limit research | DL-1625 |
| [T-0474](../../.agent/backlog/T-0474.md) | Reconciliation report reads balance, lines and items from one snapshot | DL-1662; built and reviewed, merged to the working branch 2026-12-23 (4af1b73a); full verify pending |
| [T-0488](../../.agent/backlog/T-0488.md) | BAS warnings: an earlier BAS prepared late gives no warning (U1); clearer warning and recording-form text (U2 to U4); claim instructions say once only (review 1 V1, V2, DL-1709) | T-0457 accounting review 5, DL-1699; T-0488 accounting review 1 |
| [T-0487](../../.agent/backlog/T-0487.md) | Invoice PDFs stored before migration 0118 that need review: an audited way to issue them again and send the held invoice email; earlier versions listed | T-0470 security re-review 2, DL-1702 |

## Checks and actions that are not cards

| What | Who | Source |
|---|---|---|
| Subscribe the Stripe webhook endpoint to `payout.failed` | Product owner (Stripe dashboard) | T-0402, T-0448 |
| Any database that ran migration 0116 before 0117: run the first two queries of DL-1674 and both queries of DL-1677 as a superuser; every row they return needs a designed repair | Whoever operates the database | DL-1677 |
| BAS page: say that LedgerForce knows only the lodgements recorded in it | Done in T-0457 (re-review 4, DL-1680) | T-0457 accounting review 4 |
| Recording form: say what to do when the figures differ from the lodged BAS, until T-0464 is done | Closed by T-0488 accounting review 1 ("the recording-form row can be closed"); text added in T-0457 (DL-1680), corrected in T-0488 (DL-1706) | T-0457 accounting reviews 4 and 5 |
| A registered tax or BAS agent checks the BAS rules (ADR-0140); every review so far is an AI review working from extracts of ATO material | Product owner | T-0457 accounting reviews |
| Cross-provider review (gate 8) of the cards still at `verifying` | Agents, when the other provider is available | AGENTS.md §2 |
