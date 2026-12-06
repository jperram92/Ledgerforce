---
adr: 0130
title: "Credit-note responses carry the contract GST attribution they adjust (contract_attribution)"
status: Proposed
date: 2026-12-06
author: claude
category: architecture
human_gate: no
supersedes: none
superseded_by: none
---

# ADR-0130: Credit-note responses carry the contract GST attribution they adjust

## Status
Proposed. It becomes Accepted on green CI plus cross-review by codex. The category is
architecture (a public API change, design §10.6 and `apps/api/AGENTS.md`). It only adds one
response field to existing routes and adds no permission, table, migration or dependency, so it
has no human gate. Recorded after the fact for T-0312 (DL-1298); precedents ADR-0057, ADR-0103,
ADR-0112.

## Context and problem statement
Approved golden GP-059 (T-0301) says a credit note on the final invoice of an accruals
single-supply contract names the contract's GST attribution it adjusts, because that attribution
date (not the invoice date) decides whether the credit is coded GST-ADJ under `credit_note_bas =
ato_adjustment` (ADR-0124 amendment A1). The accounting review of T-0301 (DL-1266) found the
product did not show it. The credit-note screen needs the contract reference and attribution date.

## Decision
`PUT`, `GET` and `POST …/approve` on `/ar/credit-notes/:id` return one more field,
`contract_attribution`: `{ "contract_reference": string, "attribution_date": "YYYY-MM-DD" } | null`.
It is set when the credited invoice finalises an accruals single-supply contract with GST
attributed and the credit carries GST; otherwise `null`. It is computed by the same
`finalisedContractAttribution` that dates the GP-059 journal, so the document and the journal
cannot disagree. Every existing field is unchanged.

## Considered options
1. **Additive field on the existing routes (chosen).** One read gives the screen what it shows.
2. A separate route for the attribution (rejected: a second request for one line of text).
3. Declare the reference optional in a successor golden (rejected: the reference helps the
   customer and the BAS preparer see why the credit is an adjustment).

## Consequences
- Good: the document states the basis of its GST treatment; no client breaks (additive).
- Neutral: no OpenAPI contract covers credit notes yet; when one is added it must include this field.
- Tests: SS-PLAT-272 (module db, API db, Playwright at 1440 and 390, and the no-attribution case).
