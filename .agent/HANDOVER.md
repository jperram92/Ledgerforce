# Handover: round 36, main at PR #23 (2026-12-28 10:45 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md, run `bash scripts/agent/resume.sh`, then read this file, `Docs/process/release-conditions.md` and DL-1815 onwards in the decision log. Branch `claude/loving-lovelace-nozqpk`.
>
> **State**
> - `main` = ec96bce3 (PR #23: T-0499 one GST basis per company with migration 0122, T-0523 the full check in 20 to 26 minutes, nginx from ghcr.io). Every GitHub check passed on a17a6bc0.
> - Every card stays `verifying`: gate 8 (Codex cross-review) is open for all.
>
> **In progress, each on its own branch**
> - Merged into the working branch since PR #23: T-0464 (migration 0123), T-0516 first company (0124), T-0503 oldest unrecorded BAS, the temp guard's Testcontainers entry (DL-1858).
> - T-0528 (`feat/T-0528-bas-books-start`) under way, then T-0537 (plan accepted) and T-0540 by the same builder. T-0465 (`feat/T-0465-lodged-period-changes`) being built, then accounting review. T-0475 can start.
> - T-0508 PDF review leftovers, `fix/T-0508-pdf-review-leftovers` (ed3a3bfd): security re-review 4 PASS; Lows L-j to L-m under way, then the lead reads and merges.
> - T-0518 connect Salesforce (`feat/T-0518-salesforce-connection`, 921e1925): security PASS, Lows fixed (DL-1855), tenancy change reviewed PASS; at b0984778 the full suites run, then the lead reads and merges, before T-0519. T-0519 (`feat/T-0519-salesforce-inbound-worker`): resync consumer built, first import next; merges after T-0518. T-0520 the whole journey after them.
> - Not started: T-0529 (undo a posted mistake; nothing in the app can), T-0531 (remittance emails), T-0532 (CSV statements, match rules), T-0537 (record a customer payment), T-0538 (pay suppliers end to end), T-0540 (unmatched payments on the BAS page), T-0530 AC-3 (reachability test); DL-1848, DL-1851.
> - T-0538 with T-0531, pay suppliers: plan accepted, two parts (part 2: returned payment, GP-063); suppliers are added in LedgerForce (DL-1852).
> - Free ids: DL-1859, T-0542, RQ-0275, SS-PLAT-592, ADR-0154. Migrations: 0124 is the last merged; an unmerged branch is renumbered at merge.
>
> **Next actions**
> 1. Review and merge the branches above, T-0518 first (its migration becomes 0125).
> 2. Push, read GitHub's run, open the next PR, wait for its own run, merge.
> 3. Owner: `legislation.gov.au` on the network allowlist or a registered agent's answer (T-0428, RQ-0257, 0264, 0266, 0267, 0269); a Stripe test account (T-0501); a Salesforce org (T-0520, T-0110, T-0111); the OK for a workflow change (T-0393).

## Open questions for human
None that block the build. Owner actions are listed in `Docs/process/release-conditions.md`.

---

# Previous handover — round 36, main at PR #21 (2026-12-27 12:35 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md, run `bash scripts/agent/resume.sh`, then read this file, `Docs/process/release-conditions.md` and DL-1786 onwards in the decision log. Branch `claude/loving-lovelace-nozqpk`.
>
> **State**
> - `main` = 1c9df1b5 (PR #21: T-0510, T-0496, T-0482). Every GitHub check passed on 1a3b351b.
> - Pushed on top for the next PR: T-0501 (payment links in invoice emails, ADR-0147), T-0460 (waiting adjustment notes), T-0500 (bank time zone, migration 0121, ADR-0148), the BAS browser-test wait (DL-1815). Read GitHub's run, open the PR, wait for its own run too, then merge. The full verify takes 31 to 41 of 45 minutes (T-0523): rerun the failed job if it is cut off. A push cancels a running check.
> - Every card stays `verifying`: gate 8 (Codex cross-review) is open for all.
>
> **In progress, each on its own branch**
> - T-0464 entered BAS figures, `feat/T-0464-entered-bas`: S1 to S3 of accounting re-review 3 (one general rule: every amount counts exactly once), then re-review 4. Migration 0122. T-0465 (0123) follows; T-0503 (accounting PASS) merges after it; T-0475 code after it.
> - T-0499 one GST basis per company, `feat/T-0499-basis-change-refusal`: the migration refuses data with two bases (DL-1837), then re-review 5.
> - T-0516 first company, `feat/T-0516-first-company`: being built (DL-1827); security and accounting reviews to come.
> - T-0518 connect Salesforce, `feat/T-0518-salesforce-connection`: plan accepted, ADR-0151 next. T-0519 the worker's inbound path: plan next. T-0520 the whole journey.
> - T-0508 PDF review leftovers, `fix/T-0508-pdf-review-leftovers`: security review 1 FAIL (M-1), fixes under way.
> - Free ids: DL-1838, T-0524, RQ-0273, SS-PLAT-584, ADR-0153. Migrations: 0121 is the last merged; an unmerged branch is renumbered at merge.
>
> **Next actions**
> 1. The next PR as above.
> 2. Review and merge the branches above.
> 3. T-0428, RQ-0257, 0264, 0266, 0267 and 0269 need `legislation.gov.au` on the environment's network allowlist, or a registered agent's answer (owner). The Stripe test-mode checks of T-0501 need the owner's test account. T-0393 needs the owner's OK for a workflow change. T-0110 and T-0111 need a scratch org.

## Open questions for human
None that block the build. Owner actions are listed in `Docs/process/release-conditions.md`.

---

# Previous handover — round 36, main at PR #20 (2026-12-25 01:55 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md, run `bash scripts/agent/resume.sh`, then read this file, `Docs/process/release-conditions.md` and DL-1743 onwards in the decision log. Branch `claude/loving-lovelace-nozqpk`.
>
> **State**
> - `main` = cb6642be (PR #20: T-0486, T-0472, T-0478, T-0493, T-0488, T-0456, T-0481, T-0502, T-0487, T-0489). Every GitHub check passed on its head 265b8b0c, the full verify included, in 27 minutes.
> - Pushed on top, waiting for GitHub: T-0496 (migration 0120, ADR-0145), T-0482 and T-0510. On the merged tree typecheck, lint and format are clean and the targeted suites passed. If the run passes, open the PR and merge it (the owner asked for each reviewed round to be merged). Do not push while a run is going: a push cancels it.
> - Every card stays `verifying`: gate 8 (Codex cross-review) is open for all.
>
> **In progress, each on its own branch**
> - T-0464 entered BAS figures, `feat/T-0464-entered-bas`: accounting review 1 FAIL (B1, B2, M1 to M6). Rule: record what was really lodged, and warn until it is dealt with. Migration becomes 0121 at merge; use `closeBasRecordingFence`.
> - T-0499, `feat/T-0499-basis-change-refusal`: a change of GST basis is refused for the first release (DL-1786). The list-and-acknowledge version failed its review and is kept for T-0509.
> - T-0501 payment links in the emails, `feat/T-0501-payment-link-wiring`. T-0500 bank account time zone (ADR-0148), `feat/T-0500-bank-timezone`, then T-0503.
> - Reserved: up to DL-1789, T-0511, RQ-0266, SS-PLAT-564, ADR-0148. Free after: DL-1790, T-0512, RQ-0267, SS-PLAT-565, ADR-0149. Migrations: 0120 is the last merged; each branch uses the next free number and is renumbered at merge.
>
> **Next actions**
> 1. Read GitHub's run on the pushed head; PR to `main`.
> 2. Review and merge the branches above.
> 3. Then the other release conditions: T-0465, T-0475, T-0460, T-0428. Card the PostgreSQL upgrade to the fixed minor (due 2027-02-11, RQ-0259).
> 4. T-0428, RQ-0257, RQ-0264 and RQ-0266 need `legislation.gov.au` on the environment's network allowlist, or a registered agent's answer (owner). T-0393 needs the owner's OK for a workflow change. T-0110 and T-0111 need a scratch org.

## Open questions for human
None that block the build. Owner actions are listed in `Docs/process/release-conditions.md`.

---

# Previous handover — rounds 33 and 34 on main, T-0470 on the branch, round 35 started (2026-12-23 16:20 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md, run `bash scripts/agent/resume.sh`, then read this file, `Docs/process/release-conditions.md` and DL-1678 onwards in the decision log. Branch `claude/loving-lovelace-nozqpk`.
>
> **State**
> - `main` = d28f89d5 (PR #17: T-0457, T-0454, T-0474, T-0461, T-0462, T-0458, T-0459, T-0463, T-0479, T-0480). verify.sh on 40231ebe: 15 PASS, 0 FAIL, gate 8 PENDING. The security and accounting reviews passed. GitHub CI on the merge had not finished when this was written.
> - The branch is ahead with T-0470 (08303b8c): security review 3 PASS; on the merged tree typecheck, lint, format, 1,533 db and 657 other targeted tests passed; verify.sh has not run on it.
> - Migrations run to 0118. Every card stays `verifying`: gate 8 (Codex cross-review) is open for all.
>
> **Round 35, reserved ids and branches**
> - `feat/T-0488-bas-warnings`, then `feat/T-0464-entered-bas`: DL-1704..1710, RQ-0257, ADR-0144, T-0490, SS-PLAT-503..508, migration 0119.
> - `feat/T-0487-pdf-versions`: DL-1711..1715, RQ-0258, T-0491, SS-PLAT-509..513, migration 0120 (renumber at merge).
> - `feat/T-0466-payout-failure-late-match`: DL-1716..1718, T-0492, SS-PLAT-514..515.
> - `feat/T-0486-worker-log-followups` (T-0486, T-0472, T-0478): DL-1719..1723, T-0493, SS-PLAT-516..519.
> - Free after: DL-1724, T-0494, RQ-0259, SS-PLAT-520, ADR-0145, migration 0121.
>
> **Next actions**
> 1. Review each branch independently (accounting for T-0488 and T-0464; security for T-0487, T-0466 and T-0486), merge, run one full verify.sh on the combined code, then open and merge the PR to `main` (the owner asked for each reviewed round to be merged).
> 2. Then the other release conditions: T-0465, T-0475, T-0481, T-0456, T-0460; then T-0476, T-0482, T-0489, T-0477, T-0468, T-0469.
> 3. T-0428 needs `legislation.gov.au` on the environment's network allowlist (owner). T-0393 needs the owner's OK for a workflow change. T-0110 and T-0111 need a scratch org.
>
> **Process reminders:** as in the previous handover below.

## Open questions for human
None that block the build. Owner actions are listed in `Docs/process/release-conditions.md`.

---

# Previous handover — round 33 on the branch, waiting for one accounting re-review (2026-12-23 08:40 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md, run `bash scripts/agent/resume.sh`, then read this file, `Docs/process/release-conditions.md` and DL-1633 onwards in the decision log. Branch `claude/loving-lovelace-nozqpk`.
>
> **State**
> - `main` = 42fab6db (PR #16). The branch is ahead with round 33: T-0462 (sign-in return path), T-0454 (bank reconciliation locks), T-0461 (outbox prepare, PDF and pool hardening), T-0458/T-0459/T-0463 (Stripe follow-ups, redacted API errors), T-0457 (lodged BAS snapshot).
> - `bash scripts/agent/verify.sh --task T-0457` on the combined code at 2652e294: 15 PASS, 0 FAIL, gate 8 PENDING (`.agent/evidence/T-0457/verify-20261223-combined-2652e294.txt`).
> - Independent security reviews: PASS for every card of the round. T-0457 accounting re-review 3 was FAIL (S1, a silent double claim). The fix is merged at 2652e294 and re-review 4 is running on e870766c; its report goes to `.agent/evidence/T-0457/accounting-review-4.md`.
> - Migrations run to 0117. The next is 0118. Free ids: DL-1678, T-0484, RQ-0256, SS-PLAT-483, ADR-0144.
> - Every card of the round stays `verifying`: gate 8 (Codex cross-review) is open for all.
>
> **Next actions**
> 1. Read accounting re-review 4. On FAIL, fix with a RED test, extend the model test (SS-PLAT-482) and re-review. On PASS, open a PR to `main` and merge it (the owner asked for each reviewed round to be merged), then fast-forward the branch.
> 2. Next round, release conditions first: T-0464, T-0465, T-0475, T-0481, T-0474, T-0456, T-0460. Then T-0470 (an invoice PDF can show a replaced bank account), T-0476, T-0479, T-0480, T-0477, T-0482, T-0466, T-0478, T-0468, T-0469, T-0472.
> 3. T-0428 needs `legislation.gov.au` on the environment's network allowlist (owner). T-0393 needs the owner's OK for a workflow change. T-0110 and T-0111 need a scratch org.
>
> **Process reminders**
> - Reserve ids per agent; renumber migrations at merge so they stay gapless.
> - Several full verify.sh runs at once fill the disk and time tests out. Run one, on the combined code.
> - Database-tested scenarios need manifest entries: `LF_TASK_ID=T-NNNN pnpm evidence:tests --project db|api-db --require SS-... <files>`.
> - A reviewer that finds the same class of gap twice means the tests need a model or property, not one more example (T-0457).

## Open questions for human
None that block the build. Owner actions are listed in `Docs/process/release-conditions.md`.

---

# Previous handover — rounds 8-10 integrated; golden-dependent cards await main merge (2026-11-17 19:30 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md (section 6 now delegates security ADRs and open decisions, DL-0691/DL-0896), run `bash scripts/agent/resume.sh`, then read this file. Branch `claude/loving-lovelace-nozqpk`.
>
> **State (2026-12-06, evening)**
> - `main` = 9ff923f (PR #7: round 18 + CI fixes). The branch is ahead with rounds 19-20, all merged, security-reviewed and green locally: T-0314, T-0315, T-0316, T-0312 (+ ADR-0130), T-0322, T-0323, T-0321. A PR to main for them is open (see the latest PR on GitHub).
> - Full suites on the merged tree before T-0321: unit+web+api-unit 1566, db+api-db 2656, 0 skipped; after T-0321: connector/worker unit 177 and db 174, typecheck/lint/format 0.
> - Migrations run to 0102. The next is 0103.
> - Ready next: T-0330, T-0334 (review follow-ups), T-0320 (sync-issue headings), T-0324 (dev-only audit findings), T-0326 (vendor doc re-check, needs web access), T-0305 (PGDMP investigation), T-0292, T-0293, T-0294, T-0298, T-0299, T-0284, T-0287, T-0290.
> - Cards at `verifying` can now be re-verified on main (gates 2c and 4 pass there); gate 8 (Codex cross-review) remains for all.

> **Next actions**
> 1. Owner: Codex cross-review, then merge this branch to main; then re-run verify for the blocked cards and re-record the coverage baseline (2c).
> 2. Ready follow-up cards: T-0257, T-0265, T-0266, T-0251, T-0247, T-0301, T-0304, T-0300, T-0294, T-0298, T-0299, T-0235, T-0292, T-0293, T-0284, T-0287, T-0290, T-0205, T-0206, T-0224, T-0228, T-0238, T-0201, T-0130, T-0182. T-0110/T-0111 need a scratch org; T-0119 needs docker; T-0162/T-0163 wait on T-0057.
> 3. Release checklist: T-0251 (poller host_not_allowed), T-0278 (bounded pool end()) and T-0275 (dropped connections not fatal) are built, merged and reviewed or awaiting review; re-run verify on the full tree after the owner's main merge. Round 15 also merged T-0257, T-0265 (+ secfix, re-review passed), T-0266, T-0247. Migrations run to 0096.
>
> **Process reminders**
> - Reserve migration/GP/SS/card ids per agent; renumber at merge so migrations stay gapless.
> - Database-tested scenarios need manifest entries: `LF_TASK_ID=T-NNNN pnpm evidence:tests --project db|api-db --require SS-... <files>`.
> - Clean stale `/tmp/lf-web-*` and `/tmp/lf-pg-*` (not in use) and merged worktrees when the disk fills.
> - Check `pnpm typecheck` by its exit code. `.log` evidence is gitignored; use `.txt`/`.json`.

---

# Previous handover — Handover: round 2 fully merged; T-0129 built (2026-11-13 09:50 UTC)

## Codex continuation prompt
> Resume from the repository, not the chat. Read AGENTS.md, run `bash scripts/agent/resume.sh`, then read this file and DL-0477, DL-0560 to DL-0565. Branch `claude/loving-lovelace-nozqpk` (this commit is the session's final wrap-up).
>
> **State**
> - Every card built this session is in `review`, each VERIFY OK except gates 2c and 8 (both PENDING by design):
>   - T-0079, T-0117, T-0128, T-0129, T-0147, T-0148, T-0090, T-0120, T-0084, T-0086, T-0089
>   - T-0151, T-0085, T-0149, T-0088, T-0145, T-0123, T-0136, T-0153, T-0087, T-0159, T-0150, T-0158, T-0154
>   - T-0169, T-0157, T-0152, T-0132, T-0142, T-0144
> - Migrations run to 0070. The next is 0071.
> - CI (ci.yml) and security (security.yml) were green on the latest pushes checked (f50ab18).
>
> **Next actions, in order**
> 1. **T-0146** (todo, lead). Re-bind a system role through the API; the permission is `settings.chart.manage`. The RED test draft is in `.agent/wip/T-0146/`; read the card notes for the exact next steps.
> 2. **Round 7** (DL-0564) never got going, because the agents hit the usage limit with no commits. Start the cards again from the repository:
>    - T-0091: setup wizard screens.
>    - T-0160 and T-0161: bank accept-suggestion, and large statements with a 10 MB route-scoped limit (DL-0477 item 6).
>    - T-0164 and T-0165: due date from payment terms, and invoice branding. T-0164 has a test draft in `.agent/wip/T-0164/`.
> 3. **Other ready cards:**
>    - T-0172: Stripe refunds; step-up is required (DL-0562).
>    - T-0126, T-0127 (ADR), T-0130, T-0143 (network to postgresql.org is now allowed), T-0168.
>    - T-0110 needs a Salesforce scratch org. T-0119 needs docker.
>    - T-0162 and T-0163 wait on the blocked T-0057.
> 4. **Gate 8:** a Codex cross-review is pending for every card in review (`cross-review` skill). Gate 2c stays PENDING until main's baseline is re-recorded as unit+db, which happens at the next merge to main (an owner gate).
>
> **Process reminders**
> - Check `pnpm typecheck` by its exit code, not by filtered output.
> - Session-cookie API tests must send `sec-fetch-site: same-origin` (CSRF guard, ADR-0076).
> - `.log` evidence files are gitignored; use `.txt` or `.json`.
> - Never commit format-patch output (DL-0464).

## Open questions for human
- **(Resolved 2026-11-15, DL-0691/DL-0692/DL-0693, RQ-0165)** ADR-0083 (security) conditional step-up for Stripe refunds and the `lf_*` Stripe metadata: the owner instructed the building agent to make open decisions itself after research ("Stop asking me", DL-0691). Confirmed by research; T-0172 may go to review once RQ-0165's four step-up tests are green (DL-0690) and verify passes. From now on, record decisions with research instead of asking the owner.
- **(Resolved 2026-11-15 by the owner's explicit instruction, DL-0568, RQ-0150)** ADR-0079 (security, Proposed): may invoices print the company's own bank account? T-0165 shows "details available on request" for bank transfer until this is decided. The proposal:
  - a designated remittance account (a nullable `ar_settings.remittance_bank_account_id`, migration 0071);
  - decrypting only that one account for customer documents, with each decryption audited;
  - customer and supplier accounts never printed.

  Printing a business's own receiving account is established practice, but this is a new security decision outside the DL-0477 delegation, so it waits for you. It blocks T-0180.
- **(Resolved 2026-11-13, DL-0464/DL-0477; merged dbd19a5)** Security CI is red (Gitleaks, DL-0464, owner chose "Ignore + gzip").** The fix is in local stash `DL-0464 gitleaks WIP fix (awaiting owner permission)`. It is not pushed, because committing it was blocked as an oversight change: it edits the human-owned contract test `infra/test/security-workflow.contract.test.ts`, with an exception for commit 3a6bc91 only, .agent/wip T-0086/T-0089 only, and the rule sourcegraph-access-token only. The hits are 254 git object IDs in format-patch headers. To land it, run `git stash pop` and commit, or allow the commit.
- **(Resolved 2026-11-13, DL-0466)** ADR-0062: the owner accepted option 1 (fan-out from the lf_migrator maintenance instance). T-0147 is unblocked.
- **(Resolved by owner delegation, DL-0477)** **Refund permission (T-0152, blocked).** The catalogue has no permission for customer refunds, so the refund routes and screen, and the refund half of SS-UC11-08, cannot be built without a security ADR. Which permission (for example `ar.refund.create` / `ar.refund.pay`), which role templates get it, and does paying a refund go through the payment-batch SoD rules? (DL-0491)
- **(Resolved by owner delegation, DL-0477)** **T-0157 permission.** Should the setup wizard routes reuse `settings.chart.manage`, or get a new permission? A new permission is a security change (DL-0523).
- **(Resolved by owner delegation, DL-0477)** **Payment-file routes (DL-0541).** The ABA download and bank-confirmation routes check only `ap.payment_batch.release`: no SoD step and no step-up (DL-0292/DL-0304). Adding either changes the security model. The screen (T-0154) already handles both if they are added.
- **(Resolved by owner delegation, DL-0477)** **Statement upload size (T-0161, RQ-0151).** Is a route-scoped 10 MB JSON body limit for statement import a security change under design §6.9? ADR-0054's rate limits still apply.
- **(Resolved by owner delegation, DL-0477)** **Network: ato.gov.au** is blocked in this session. RQ-0153's ATO thresholds come from search results and should be re-checked against the pages.
- **(Resolved by owner delegation, DL-0477)** **T-0132 needs a security ADR:** a new `ar.invoice.approve` permission and the role templates that get it (ADR-0023). It is the owner's decision; the card stays todo until then.
- **(Resolved by owner delegation, DL-0477)** **CSRF policy (T-0144, security ADR to write).** Should cookie-authenticated writes that carry neither Fetch-Metadata nor Origin be rejected (OWASP recommends it)? That changes ~25 session-based DB test files. Owner decision or explicit delegation needed.
- **Network:** research for T-0143 (backups) needs postgresql.org, which the session proxy blocks; allowing it in the environment would help.
- [adr:security] T-0142 Accept ADR-0054 (API security headers, strict CORS, per-address rate limits auth 30 / writes 300 / webhooks 600 per minute, `LF_TRUST_PROXY_HOPS`)?
  Options: A) accept as proposed B) different limits or HSTS policy C) helmet/@nestjs/throttler instead. Recommendation: A (OWASP baseline, no new runtime dependency). See: Docs/adr/0054-api-security-headers-and-rate-limits.md, RQ-0141. Built test-first on `feat/T-0097-pilot-hardening-r2`.
- **(Resolved 2026-11-13, owner approved, DL-0408)** Golden approval registry refresh (it had been blocked by the session's permission classifier as an oversight-control change).** After the merge, `goldenGuard` fails because `Docs/decisions/golden-approvals.json` pins postings.md to the old snapshot 334a3f9 and main now holds GP-037…039. Per ADR-0047 the remedy is a refreshed record `{path: Docs/accounting/postings.md, commit: 983cc919f4911c5dd55e6e8bf9ff1e1f6a2ff404, decisions: [DL-0405, DL-0263, DL-0256, DL-0258]}`. Please approve the edit (or make it yourself); until then gate 4 stays FAIL on every branch.
- **(Approved 2026-11-13, DL-0408; implementation in T-0128)** Coverage gate measure (T-0128, RQ-0105).** Changing verify.sh gate 2c to unit+db coverage and re-recording main's baseline under that measure is also a change to a check. Not done without your explicit OK; the alternative is adding unit tests to recover about 13.7 points of unit-only coverage.

## State
- Done: security workflow remediation (RQ-0100, DL-0282–0284), owner-approved Gitleaks exception, full verify 14 PASS, Claude cross-review of Codex's commits (FAIL C6).
- In progress: none running. All six parallel agents stopped on the weekly usage limit (resets 2026-11-15 03:00 UTC) with no commits; only the T-0121 test WIP is saved (patch above). The DL-0286 ranges stay reserved; T-0083 was claimed only in a discarded worktree, so its card on this branch is untouched. T-0048 stays blocked until T-0121 is review-complete.
- Open questions for human: none new; Line A golden Approved markers may trip gate 4 after integration (the integrator reports this).
- Do not: edit Approved goldens or CI security gates, merge Line B (claude/incomplete-features-build-wivsco) or feat/T-0048-bad-debt, rewrite history.

# Handover - 2026-11-12 11:39 UTC
From: claude (run 2026-11-12-codex-r01)    Reason: parallel round in progress (DL-0286); lead merging agent branches
Task: T-0121 Reconcile verification coverage and golden approval evidence
Branch: claude/loving-lovelace-nozqpk   Last green commit: none
Done: AC-1: The unchanged coverage command passes `packages/testing/eslint-rules/no-float-money.config.test.ts`, including the negative control, and produces coverage evidence. Native Linux run: 684/684 passed; Windows limitations recorded, no timeout change.; AC-2: Researched ADR-0047 implementation reconciles `goldenGuard` with existing owner approvals; eleven adversarial acceptance tests and existing verifier regressions pass. No comparison-base override or unconditional bypass. Independent review remains step 5.; Why does loading the real ESLint configuration exceed the test timeout specifically under V8 coverage on this host? No deterministic assertion defect: unchanged focused run and native Linux full coverage pass. Windows runs also exposed WSL startup timing and transient manifest-lock EPERM. Exact timing variability is not proven; use the supported Linux validation runtime, retaining the failures as evidence.; What durable approval evidence can the guard verify while preserving immutable approved postings? RQ-0099 and Proposed ADR-0047; RED captured before implementation.; 1. Research both questions — RQ-0099; propose ADR-0047.; 2. RED tests for approval recognition, evidence recycling, and missing parent history.; 3. Implement and validate — 28/28 focused plus existing gate tests pass.; 3a. (claude) Security workflow 43151980363 diagnosed — RQ-0100. Gitleaks history: two T-0074 test fixtures, commit-scoped exception approved by owner (DL-0283). Image zlib CVE-2026-4738: `apk upgrade --no-cache` in node-runtime, contract test RED→GREEN (DL-0284); CI image gate must confirm. Nested pnpm: environmental, agent suite 93/93 unchanged (DL-0282).; 4. Full verification — claude 4489329: 14 PASS, gate 8 pending, gate 12 card-status only (`full-verify-claude-4489329.txt`); CI security 43209264765 all 9 jobs green at e15a4d0.
In progress: AC-3: Full verifier passes all applicable gates after the change; pending baseline/review gates remain honestly identified [phase: verify] — [agent: what is half-done; failing tests with file paths]
Next action: [agent: the single next command or edit to make]
Decisions taken: [agent: DL/ADR ids taken this session, or "none new"]
Open questions for human: [agent: questions that need the human, or "none"]
Do not: edit Approved golden files in Docs/accounting/; delete or rename tracked files; skip/weaken tests; push to main; edit .env*

## Log
- 2026-10-24 04:00 control files committed (d64eb32)
- 2026-10-24 ~07:2x 4 sub-agents stopped by usage limit; checkpointed 2089650; resumed 07:45 after reset — failover-by-repo-state worked as designed
- 2026-10-24T08:18:05.120Z human: release T-0001 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:05.272Z human: release T-0002 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:05.436Z human: release T-0003 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:05.560Z human: release T-0004 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:05.687Z human: release T-0005 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:05.819Z human: release T-0006 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:05.954Z human: release T-0008 → review (full verify.sh green 2026-10-24 (11 PASS, 0 FAIL); awaiting codex cross-review (DL-0053))
- 2026-10-24T08:18:06.103Z unknown: T-0009 → in_progress
- 2026-10-24T08:18:48.097Z human: release T-0009 → blocked (human gate: product owner to choose UI direction from the UI/UX research agent's three options (DL-0052); evidence harness part is complete)
- 2026-10-24T10:30:33.965Z codex: T-0010 → in_progress
- 2026-10-24T10:34:09.059Z codex: handover: Recovery checkpoint; verification continues
- 2026-10-24T10:47:41.970Z codex: T-0010 → in_progress
- 2026-10-24T10:52:32.170Z codex: handover: Blocked: Windows heartbeat regression remains red; recovery and evidence preserved
- 2026-10-24T10:52:33.083Z codex: release T-0010 → blocked (Windows missed-heartbeat regression still times out after 25 seconds; original provider PID disappears while descendant pipes remain open. Keep test unchanged and fix process ownership before full verification and Claude review.)
- 2026-10-24T12:57:04.526Z codex: release T-0010 → todo (unblocked: Windows heartbeat step moved to T-0103)
- 2026-10-24T12:57:04.841Z claude: T-0010 → verifying
- 2026-10-24T12:58:31.823Z claude: release T-0010 → review (verify 12 PASS/0 FAIL on merged tree; awaiting codex review of Claude-authored parts)
- 2026-10-24 12:5x claude: merged Codex recovery (6c7af74); T-0010 → review after verify 12 PASS/0 FAIL; T-0103 split out
- 2026-10-24T13:05:42.221Z claude: T-0104 → verifying
- 2026-10-24T13:09:05.899Z claude: release T-0104 → review (verify 12 PASS/0 FAIL; awaiting codex cross-review)
- 2026-10-24 13:2x claude: T-0104 → review (verify 12 PASS/0 FAIL)
- 2026-10-24T13:16:46.015Z claude: T-0105 → verifying
- 2026-10-24T13:38:15.135Z claude: release T-0105 → review (verify exit 0, 12 PASS/0 FAIL; awaiting codex cross-review; ADR-0016 awaiting human)
- 2026-10-24 13:4x claude: T-0105 → review (verify exit 0); conductor race fixed (DL-0069)
- 2026-10-24T14:02:08.218Z human: release T-0009 → todo (unblocked: product owner chose direction C (DL-0070))
- 2026-10-24T14:02:08.588Z claude: T-0009 → verifying
- 2026-10-24T14:03:46.723Z claude: release T-0009 → review (verify exit 0; Timeline adopted; awaiting codex cross-review)
- 2026-10-24T14:06:31.727Z claude: T-0014 → verifying
- 2026-10-24T14:08:14.888Z claude: release T-0014 → review (verify exit 0; awaiting codex cross-review)
- 2026-10-24 14:1x claude: product owner chose UI direction C (DL-0070); T-0009 and T-0014 → review (verify exit 0)
- 2026-10-24T14:09:19.988Z claude: T-0017 → verifying
- 2026-10-24T14:10:52.794Z claude: release T-0017 → review (verify exit 0; awaiting codex cross-review)
- 2026-10-24 14:2x claude: T-0017 → review (verify exit 0)
- 2026-10-24T14:19:44.096Z claude: T-0018 → verifying
- 2026-10-24T14:21:15.031Z claude: release T-0018 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 14:2x claude: T-0018 built (migration 0005, @ledgerforce/gl), evidenced SS-PLAT-31/32, verify 12 PASS/0 FAIL → review
- 2026-10-24T14:28:42.944Z claude: T-0019 → verifying
- 2026-10-24T14:30:13.199Z claude: release T-0019 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 14:3x claude: T-0019 built (migration 0006, @ledgerforce/ledger), evidenced SS-PLAT-33/34, verify 12 PASS/0 FAIL → review
- 2026-10-24T14:36:57.562Z claude: T-0020 → verifying
- 2026-10-24T14:38:23.880Z claude: release T-0020 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 14:4x claude: T-0020 built (migration 0007), evidenced SS-PLAT-01, verify 12 PASS/0 FAIL → review
- 2026-10-24T17:44:30.092Z claude: T-0021 → verifying
- 2026-10-24T17:46:34.418Z claude: release T-0021 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 17:4x claude: T-0021 built (migration 0008), evidenced SS-PLAT-02, verify 12 PASS/0 FAIL → review (resumed after a usage-limit stop; no work lost)
- 2026-10-24T18:17:38.353Z claude: T-0022 → verifying
- 2026-10-24T18:19:37.397Z claude: release T-0022 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 18:2x claude: T-0022 built (RQ-0016, ADR-0017, migration 0009), evidenced SS-PLAT-03, verify 12 PASS/0 FAIL → review
- 2026-10-24T19:31:01.463Z claude: T-0024 → verifying
- 2026-10-24T19:32:50.220Z claude: release T-0024 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 19:3x claude: register rows evidenced→green until cross-review (DL-0077); T-0024 built (migration 0010), SS-PLAT-05 + SS-UC02-06 (numbering layer) green with evidence, verify 12 PASS/0 FAIL → review
- 2026-10-24T19:45:42.609Z claude: T-0036 → verifying
- 2026-10-24T19:47:53.403Z claude: release T-0036 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 19:5x claude: T-0036 built (RQ-0017, migration 0011), SS-PLAT-35/36/37 green with evidence, verify 12 PASS/0 FAIL → review; T-0107 added; run log updated
- 2026-10-24T20:07:34.153Z claude: T-0037 → verifying
- 2026-10-24T20:09:30.915Z claude: release T-0037 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review (security-relevant: ADR-0018))
- 2026-10-24 20:1x claude: T-0037 built (RQ-0018, ADR-0018, migration 0012, shared/crypto, API masked read), SS-PLAT-22/38 green with evidence, verify 12 PASS/0 FAIL → review; T-0108 added
- 2026-10-24 22:4x claude (lead): all four parallel agents stopped on the usage limit (HTTP 429, reset 22:40 UTC) and were resumed from their worktrees. Saved progress: T-0058 research + red tests (30095b0); T-0106 research + red tests (60ee4fe); T-0062 metadata green (447b6c3); T-0011 migration 0014 + login green (c259211). No work lost.
- 2026-10-24T22:46:35.744Z claude: T-0062 → verifying
- 2026-10-24T22:48:33.837Z claude: release T-0062 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; offline only — org deploy needs Dev Hub; awaiting codex cross-review)
- 2026-10-24 22:5x claude (lead): merged T-0062 (sub-agent); gates on merged tree green (270 unit / 300 db); verify 12 PASS/0 FAIL → review. T-0011 finished (waits for T-0058's migration 0013 before merge). T-0058, T-0106 still running.
- 2026-10-24T22:55:05.585Z claude: T-0058 → verifying
- 2026-10-24T22:56:30.398Z claude: release T-0058 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; awaiting codex cross-review)
- 2026-10-24 23:0x claude (lead): merged T-0058 (conflicts in decision log + register, append-only, both kept in order); gates on merged tree green (304 unit / 337 db); verify 12 PASS/0 FAIL → review.
- 2026-10-24T22:58:12.013Z claude: T-0011 → verifying
- 2026-10-24T22:59:40.245Z claude: release T-0011 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; ADR-0016 still Proposed; awaiting codex cross-review)
- 2026-10-24 23:1x claude (lead): merged T-0011 (conflicts in decision log, register, schema header resolved; migrations 0013+0014 together); gates green (304 unit / 358 db, audit clean); verify 12 PASS/0 FAIL → review.
- 2026-10-24T23:02:14.866Z claude: T-0106 → verifying
- 2026-10-24T23:04:04.383Z claude: release T-0106 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; awaiting codex cross-review)
- 2026-10-24 23:2x claude (lead): merged T-0106 (decision log + lockfile regenerated by pnpm); gates green (370 unit / 358 db / 38 e2e, audit clean); verify 12 PASS/0 FAIL → review. Found and recorded DL-0098 (gate-run screenshots committed under T-0009); T-0109 added. All four parallel tasks merged.
- 2026-10-24T23:05:56.678Z claude: T-0107 → verifying
- 2026-10-24T23:07:47.662Z claude: release T-0107 → review (verify 12 PASS/0 FAIL/4 PENDING; awaiting codex cross-review)
- 2026-10-24 23:1x claude (lead): T-0107 built (migration 0015), SS-PLAT-47 green with evidence, verify 12 PASS/0 FAIL → review. Parallel round 1 complete.
- 2026-10-25 03:4x claude (lead): round-2 agents stopped on the usage limit (HTTP 429, reset 03:40 UTC); resumed from their worktrees. Saved: T-0012 ADR-0023 + red tests + migration 0016 green (7389163); T-0063 RQ-0024 + JWT signer/exchange (604a4b4); T-0081 RQ-0025 (e5f09d1). No work lost.
- 2026-10-25T03:51:21.647Z claude: T-0012 → verifying
- 2026-10-25T03:54:28.494Z claude: release T-0012 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; ADR-0023 Proposed (security); awaiting codex cross-review)
- 2026-10-25 04:0x claude (lead): merged T-0012 (clean); interceptor reviewed (public/undeclared/permission order fails closed); gates green (447 unit / 393 db, audit clean); verify 12 PASS/0 FAIL → review.
- 2026-10-25T03:56:39.509Z claude: T-0063 → verifying
- 2026-10-25T03:59:18.724Z claude: release T-0063 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; offline only (real token endpoint needs a scratch org); awaiting codex cross-review)
- 2026-10-25 04:1x claude (lead): merged T-0063 (registers resolved by id, totals recomputed: 144); gates green (473 unit / 413 db, audit clean); verify 12 PASS/0 FAIL → review. DL-0113 (per-agent scratchpad folders). Waiting for T-0081.
- 2026-10-25T04:07:01.032Z claude: T-0081 → verifying
- 2026-10-25T04:09:26.560Z claude: release T-0081 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; awaiting codex cross-review)
- 2026-10-25 04:3x claude (lead): merged T-0081 (registers by id, lockfile regenerated by pnpm, totals 147); gates green (506 unit / 413 db / 51 e2e, audit clean); verify 12 PASS/0 FAIL → review. Round 2 complete. T-0059 re-scoped (DL-0114).
- 2026-10-25T04:14:31.207Z claude: T-0109 → verifying
- 2026-10-25T04:16:50.703Z claude: release T-0109 → review (verify 12 PASS/0 FAIL/4 PENDING; verify run left no other task's evidence; awaiting codex cross-review)
- 2026-10-25 04:1x claude (lead): T-0109 built — verify gate 9 no longer writes other tasks' evidence (proven by a real verify run); SS-PLAT-55 green; → review. DL-0098 cleanup rule retired.
- 2026-10-25 08:4x claude (lead): round-3 agents stopped on the usage limit (HTTP 429, reset 08:40 UTC); resumed from their worktrees. Saved: T-0023 RQ-0026 + red tests (9958715); T-0013 RQ-0027 + ADR-0025 + red tests + migration 0019 (9ec2ac4); T-0059 green (2e8fca8). No work lost.
- 2026-10-25T09:02:58.126Z claude: T-0023 → verifying
- 2026-10-25T09:05:33.649Z claude: release T-0023 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; ADR-0024 Proposed (accounting); awaiting codex cross-review)
- 2026-10-25 09:1x claude (lead): merged T-0023 (clean); gates green (519 unit / 484 db / 82 agent-script); verify 12 PASS/0 FAIL → review.
- 2026-10-25T09:08:08.732Z claude: T-0013 → verifying
- 2026-10-25T09:10:37.030Z claude: release T-0013 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; ADR-0025 Proposed (security); awaiting codex cross-review)
- 2026-10-25 09:2x claude (lead): merged T-0013 (ADR index + registers resolved; totals 152); gates green (530 unit / 517 db); verify 12 PASS/0 FAIL → review.
- 2026-10-25T09:12:06.868Z claude: T-0059 → verifying
- 2026-10-25T09:14:31.636Z claude: release T-0059 → review (verify 12 PASS/0 FAIL/4 PENDING on merged tree; awaiting codex cross-review)
- 2026-10-25 09:3x claude (lead): merged T-0059 (DL resolved by id; totals 152); migrations 0018–0020 in sequence; gates green (545 unit / 526 db); verify 12 PASS/0 FAIL → review. Round 3 complete.
- 2026-10-25T13:42:19.197Z claude: T-0025 → verifying
- 2026-10-25T13:46:22.202Z claude: release T-0025 → review (verify 13 PASS/0 FAIL/3 PENDING on merged tree (gate 3 invariants now PASS); awaiting codex cross-review)
- 2026-10-25 13:4x claude (lead): merged T-0025 (clean; no migration); gates green (561 unit / 550 db); verify 13 PASS/0 FAIL/3 PENDING (gate 3 invariants now PASS) → review. Usage-limit stop/worker restart mid-merge: staged merge was intact; committed.
- 2026-10-25T13:49:21.522Z claude: T-0015 → verifying
- 2026-10-25T13:53:05.528Z claude: release T-0015 → review
- 2026-10-25 claude (lead): merged T-0015 (conflicts in decision log/register resolved by id; totals 156/16); gates green (603 unit / 612 db); verify 13 PASS/0 FAIL/3 PENDING → review. Round 4 complete.
- 2026-10-25 claude (lead): round 5 claimed (T-0016, T-0027, T-0030, T-0053; DL-0140).
- 2026-10-25 18:4x claude (lead): all four round-5 agents stopped by the usage limit (~14:4x); WIP was committed on their branches (T-0016 2, T-0027 2, T-0030 2, T-0053 3 commits); resumed after the reset.
- 2026-10-25T18:48:09.195Z claude: T-0016 → verifying
- 2026-10-25T19:06:02.529Z claude: T-0027 → verifying
- 2026-10-25T19:09:04.302Z claude: T-0030 → verifying
- 2026-10-25T19:11:59.436Z claude: T-0053 → verifying
- 2026-10-25T19:15:00.427Z claude: release T-0016 → review
- 2026-10-25T19:15:00.594Z claude: release T-0027 → review
- 2026-10-25T19:15:00.778Z claude: release T-0030 → review
- 2026-10-25T19:15:00.994Z claude: release T-0053 → review
- 2026-10-25 claude (lead): round 5 merged (T-0016, T-0027, T-0030 + ADR-0029, T-0053); final tree gates green (628 unit / 739 db / 82 agent); verify 13/0/3 each → review. First T-0016 verify had one intermittent gate-2a failure (likely the Salesforce test-key DER flake fixed in T-0030); six reruns and all later verifies green.
- 2026-10-25 claude (lead): round 6 claimed (T-0026, T-0064, T-0076, T-0093; DL-0162).
- 2026-10-25 23:4x claude (lead): all four round-6 agents stopped by the usage limit (~20:0x); their WIP commits are on the feat/T-0026, T-0064, T-0076, T-0093 branches; resumed after the reset.
- 2026-10-25T23:48:29.073Z claude: T-0026 → verifying
- 2026-10-25T23:52:22.104Z claude: release T-0026 → review
- 2026-10-26T00:04:36.583Z claude: T-0064 → verifying
- 2026-10-26T00:04:36.696Z claude: T-0076 → verifying
- 2026-10-26T00:04:36.840Z claude: T-0093 → verifying
- 2026-10-26T00:14:04.017Z claude: release T-0064 → review
- 2026-10-26T00:14:04.146Z claude: release T-0076 → review
- 2026-10-26T00:14:04.276Z claude: release T-0093 → review
- 2026-10-26 claude (lead): round 6 merged (T-0026, T-0064 [0027→0026], T-0076, T-0093 [0029→0027]); final tree gates green (697 unit / 815 db / 82 agent); verify 13/0/3 each → review. run.test.ts:104 failed once at the T-0076 merge, 5 reruns green (DL-0183, unexplained).
- 2026-10-26 claude (lead): round 7 claimed (T-0028, T-0067, T-0094, T-0108; DL-0184).
- 2026-10-26 04:4x claude (lead): all four round-7 agents stopped by the usage limit (~01:0x); T-0028 and T-0094 had uncommitted work only (still in their worktrees), T-0067 and T-0108 one commit each; resumed after the reset.
- 2026-10-26T04:56:53.864Z claude: T-0067 → verifying
- 2026-10-26T05:04:46.411Z claude: T-0067 → in_progress
- 2026-10-26 05:0x claude (lead): verify T-0067 FAILED (8 PASS/5 FAIL): (a) the outage db test timed out at 60 s under load, and the next test then failed on leaked state; (b) SS-UC01-02/UC11-05/UC12-05 can't be built yet (gate 9 manifest, gate 12 step 7). T-0067 is back to in_progress; the agent is fixing the test (deterministic, no timeout or assertion changes) and splitting those SS into T-0110 (DL-0205).
- 2026-10-26T05:30:10.156Z claude: T-0028 → verifying
- 2026-10-26T05:30:10.311Z claude: T-0067 → verifying
- 2026-10-26T05:30:10.460Z claude: T-0108 → verifying
- 2026-10-26T05:30:10.647Z claude: T-0094 → verifying
- 2026-10-26T09:42:20.989Z claude: release T-0028 → review
- 2026-10-26T09:42:21.199Z claude: release T-0067 → review
- 2026-10-26T09:42:21.351Z claude: release T-0108 → review
- 2026-10-26T09:48:35.140Z claude: release T-0094 → review
- 2026-10-26 claude (lead): round 7 merged (T-0067 [verify failed → outage test made deterministic, SS split to T-0110], T-0108, T-0028, SS-UC10-08 wiring, T-0094); final tree gates green (816 unit / 859 db / 82 agent); verify 13/0/3 each (T-0094 after ticking its evidence step, evidence checked) → review.
- 2026-10-26 claude (lead): round 8 claimed (T-0029, T-0071, T-0072; DL-0207). After it, the backlog is gated on T-0007 golden postings (human).
- 2026-10-26T10:14:18.725Z claude: T-0072 → verifying
- 2026-10-26T10:24:08.696Z claude: release T-0072 → review
- 2026-10-26T10:28:04.344Z claude: T-0029 → verifying
- 2026-10-26T10:31:59.138Z claude: release T-0029 → review
- 2026-10-26T10:35:26.537Z claude: T-0071 → verifying
- 2026-10-26T10:39:35.286Z claude: release T-0071 → review
- 2026-10-26 claude (lead): round 8 merged (T-0072, T-0029, T-0071); final tree gates green (845 unit + LWC Jest / 916 db / 82 agent); verify 13/0/3 each (T-0072 after ticking its n/a evidence step) → review. No further claimable tasks: the backlog waits on T-0007 golden postings (human) and the Codex cross-reviews.
- 2026-10-26 claude (lead): correction — T-0082 and T-0092 became claimable once T-0029/T-0071 merged; round 9 claimed (DL-0224).
- 2026-10-26 14:4x claude (lead): both round-9 agents stopped by the usage limit (~11:3x); T-0082 has 1 commit, T-0092 uncommitted work only (kept in its worktree); resumed after the reset.
- 2026-10-26T15:08:42.545Z claude: T-0082 → verifying
- 2026-10-26T15:08:42.691Z claude: T-0092 → verifying
- 2026-10-26T15:18:10.447Z claude: release T-0082 → review
- 2026-10-26T15:18:10.589Z claude: release T-0092 → review
- 2026-10-26 claude (lead): round 9 merged (T-0092, T-0082; web router/sections/main conflicts resolved by keeping both sides); gates green (905 unit + LWC / 921 db / 82 agent); verify 13/0/3 each, including gate-9 e2e on the merged router → review.
- 2026-10-28T10:42:13.278Z codex: T-0112 → in_progress
- 2026-10-28T11:54:14.368Z codex: T-0112 → in_progress
- 2026-10-28T21:57:40.724Z codex: T-0112 → in_progress
- 2026-10-28T22:11:36.817Z codex: T-0103 → researching
- 2026-10-28T22:18:24.677Z codex: T-0103 → in_progress
- 2026-10-29T02:42:54.132Z codex: handover: Preparing requested independent review packet; validation failures remain
- 2026-10-29T02:44:47.523Z codex: release T-0103 → todo (WIP preserved for continuation: atomic throughput and full verification remain; independent review request prepared)
- 2026-10-29T02:58:02.525Z codex: T-0103 → in_progress
- 2026-10-29T03:04:15.041Z codex: release T-0103 → blocked (Pinned Windows atomic-reader test remains below unchanged >100 write threshold; immediate-retry experiments unreliable and reverted. Heartbeat fix preserved; full verification not green.)
- 2026-10-29T03:04:33.810Z codex: T-0113 → in_progress
- 2026-10-29T03:13:23.110Z codex: T-0113 → verifying
- 2026-10-29T07:41:19.208Z codex: release T-0113 → review (All CI checks pass at 405f794; full verifier 13 PASS/0 FAIL/3 PENDING. Await independent Claude review, no merge.)
- 2026-10-29T07:41:35.528Z codex: T-0095 → researching
- 2026-10-29T07:45:59.170Z codex: release T-0095 → blocked (human gate adr:security: accept ADR-0043 and explicitly authorize scoped new security workflow; no protected workflow changed)
- 2026-10-29T07:49:08.338Z codex: T-0114 → in_progress
- 2026-10-29T07:58:34.868Z codex: T-0114 → in_progress
- 2026-10-29T08:00:53.105Z codex: release T-0095 → todo (Owner accepted ADR-0043 and explicitly authorized scoped addition (DL-0241); continue after active T-0114.)
- 2026-10-29T08:04:07.167Z codex: T-0114 → verifying
- 2026-10-29T08:05:37.577Z codex: T-0095 → in_progress

- 2026-11-01 codex: reviewed pending T-0095 changes; released to todo for WIP continuation; workflow contract 1 PASS / 1 FAIL.
- 2026-10-31T23:03:26.689Z claude: T-0095 → in_progress
- 2026-10-31 claude: T-0095 workflow implemented (DL-0243); secrets gate red pending owner exception decision; vulnerability gate proof deferred to GitHub Actions.
- 2026-10-31T23:09:58.592Z claude: release T-0095 → blocked (human gate: owner to decide Gitleaks exception (evidence/T-0095/gitleaks-exception-proposal-claude-20261031.md) and to open a PR so security.yml runs in Actions (vulnerability gate unproven locally: grype.anchore.io denied). verify 11 PASS/2 FAIL/3 PENDING.)
- 2026-10-31T23:11:26.758Z claude: release T-0095 → todo
- 2026-10-31 claude: placeholders fixed (2391410), security.yml runs on push; .gitleaksignore pending owner OK.
- 2026-11-01T03:53:44.822Z claude: T-0095 → verifying
- 2026-11-01T04:02:01.598Z claude: release T-0095 → review (verify 13 PASS/0 FAIL/3 PENDING on 8f74387; security workflow run 41270568508 8/8 green; awaiting codex cross-review (security-relevant: ADR-0043, .gitleaksignore DL-0244/0247, runtime images DL-0248))
- 2026-11-01 claude: T-0095 → review (security run 41270568508 8/8 green; verify 13/0/3).
- 2026-11-01T04:03:48.203Z codex: release T-0113 → done (cross-review PASS by claude (.agent/evidence/T-0113/review-claude-20261101-040347.md))
- 2026-11-01T04:11:51.663Z codex: release T-0114 → done (verify 13/0/3; cross-review PASS by claude (.agent/evidence/T-0114/review-claude-20261101-041151.md))
- 2026-11-01T04:19:31.519Z codex: release T-0112 → done (cross-review PASS by claude (.agent/evidence/T-0112/review-claude-20261101-041931.md); Windows-only failures tracked in T-0103)
- 2026-11-01T04:19:56.516Z claude: T-0096 → researching
- 2026-11-01T04:21:25.116Z claude: release T-0096 → blocked (human gate adr:security: accept ADR-0044 (DAST job in security.yml); research RQ-0094 done, no workflow changed)
- 2026-11-01 claude: T-0096 researched (RQ-0094), ADR-0044 proposed, blocked on owner.
- 2026-11-01T04:27:37.263Z claude: T-0115 → researching
- 2026-11-01T04:35:49.708Z claude: T-0115 → verifying
- 2026-11-01T04:35:50.114Z claude: release T-0115 → review (docs-only: AASB research (RQ-0095, report), design §3.10/§12, postings research note; awaiting codex review and owner decisions)
- 2026-11-01T05:14:37.014Z human: release T-0007 → review (owner approved golden postings by instruction (DL-0256); codex cross-review of drafting pending)
- 2026-11-01T05:16:39.158Z claude: T-0031 → in_progress
- 2026-11-01T05:22:23.749Z claude: T-0031 → verifying
- 2026-11-01T05:29:17.010Z claude: release T-0031 → review (verify 14 PASS/0 FAIL/2 PENDING (gate 4 golden PASS first time); SS-PLAT-12 evidenced; 15 tables pinned for T-0116; awaiting codex review)
- 2026-11-01 claude: golden postings Approved (DL-0256); T-0031 runner → review (verify 14/0/2); T-0116 created.
- 2026-11-01T05:29:45.265Z claude: T-0116 → in_progress
- 2026-11-01T09:07:11.967Z claude: T-0116 → verifying
- 2026-11-01T09:30:58.010Z claude: release T-0116 → review (verify 14/0/2; golden runner replays 35/36 Approved tables (GP-019 → T-0032); migration 0031; awaiting codex review)
- 2026-11-01 claude: T-0116 → review (verify 14/0/2; 35/36 golden tables replay; DL-0258).
- 2026-11-01T09:32:28.424Z claude: T-0032 → in_progress
- 2026-11-01T09:36:58.587Z claude: T-0032 → verifying
- 2026-11-01T09:51:42.786Z claude: release T-0032 → review (verify 14/0/2; SS-UC10-09 green; golden runner replays all 36 Approved tables; awaiting codex review)
- 2026-11-01 claude: T-0032 → review (verify 14/0/2; SS-UC10-09 green; 36/36 golden tables replay; DL-0259).
- 2026-11-01T10:05:06.268Z claude: T-0034 → verifying
- 2026-11-01T10:10:35.368Z claude: release T-0034 → review (verify 14/0/2; SS-UC01-11 green (GP-023a/b); DB persistence split to T-0118; awaiting codex review)
- 2026-11-01 claude: T-0034 → review (verify 14/0/2; SS-UC01-11 green; T-0118 split; DL-0260).
- 2026-11-01T10:22:46.689Z claude: T-0118 → in_progress
- 2026-11-01T10:37:53.507Z claude: T-0118 → verifying
- 2026-11-01T10:43:09.286Z claude: release T-0118 → review (verify 14 PASS/0 FAIL/2 PENDING (coverage baseline, cross-review); awaiting codex cross-review)
- 2026-11-01T11:10:36.066Z claude: T-0033 → verifying
- 2026-11-01T11:18:39.042Z claude: release T-0033 → review (verify 14 PASS/0 FAIL/2 PENDING; awaiting codex cross-review)
- 2026-11-01T11:18:46.732Z claude: release T-0096 → todo (unblocked: owner accepted ADR-0044 (DL-0263))
- 2026-11-01T11:36:04.935Z claude: T-0035 → verifying
- 2026-11-01T11:44:17.985Z claude: release T-0035 → review (verify 14 PASS/0 FAIL/2 PENDING; awaiting codex cross-review)
- 2026-11-01T12:08:38.316Z claude: T-0038 → verifying
- 2026-11-01T12:16:44.238Z claude: release T-0038 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T12:25:18.490Z claude: T-0039 → verifying
- 2026-11-01T12:33:10.793Z claude: release T-0039 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T12:43:26.424Z claude: T-0040 → verifying
- 2026-11-01T12:51:26.821Z claude: release T-0040 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T19:09:44.064Z claude: T-0041 → verifying
- 2026-11-01T19:26:07.443Z claude: release T-0041 → review (verify 14/0/2; ADR-0045 Proposed (accepted on green CI + cross-review); awaiting codex cross-review)
- 2026-11-01T19:41:04.731Z claude: T-0042 → verifying
- 2026-11-01T19:48:46.370Z claude: release T-0042 → review (verify 14/0/2; ADR-0046 Proposed; awaiting codex cross-review)
- 2026-11-01T20:05:04.187Z claude: T-0043 → verifying
- 2026-11-01T20:12:12.825Z claude: release T-0043 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T20:23:30.584Z claude: T-0044 → verifying
- 2026-11-01T20:30:36.920Z claude: release T-0044 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T20:41:01.054Z claude: T-0045 → verifying
- 2026-11-01T20:47:48.984Z claude: release T-0045 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T20:54:45.409Z claude: T-0046 → verifying
- 2026-11-01T21:01:30.370Z claude: release T-0046 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T21:10:01.463Z claude: T-0047 → verifying
- 2026-11-01T21:17:10.930Z claude: release T-0047 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-01T21:23:44.716Z claude: T-0048 → verifying
- 2026-11-01T21:30:18.762Z claude: release T-0048 → review (verify 14/0/2; awaiting codex cross-review)
- 2026-11-11T10:08:01.351Z codex: T-0048 → in_progress
- 2026-11-11T22:35:12.349Z codex: T-0048 → verifying
- 2026-11-12T03:20:10.418Z codex: T-0048 → in_progress
- 2026-11-12T03:25:15.925Z codex: handover: Write-off and complete standalone DB suite pass; fixture clock fixed; coverage and inherited golden approval gates remain red; Claude review pending
- 2026-11-12T03:26:25.827Z codex: release T-0048 → blocked (Coverage timeout and inherited golden-approval guard unresolved (T-0121); full DB standalone 1178 pass, fixture fix 5 pass; Claude cross-review required)
- 2026-11-12T03:35:10.540Z codex: T-0121 → researching
- 2026-11-12T03:57:10.805Z codex: T-0121 → verifying
- 2026-11-12T11:15:15.743Z codex: handover: Owner requested main integration and Claude handover; verification and independent review remain incomplete
- 2026-11-12T11:17:11.733Z codex: release T-0121 → verifying (Handing off to Claude at owner request; full verification and security CI remain unresolved)
- 2026-11-12T11:24:27.587Z claude: T-0121 → in_progress
- 2026-11-12T11:36:31.049Z claude: T-0121 → verifying
- 2026-11-12T11:37:10.260Z claude: T-0121 → in_progress
- 2026-11-12T11:39:33.547Z claude: handover: parallel round in progress (DL-0286); lead merging agent branches
- 2026-11-12T11:41:44.298Z claude: release T-0121 → todo (usage limit; resume step 4a from saved patch)
- 2026-11-12T11:42:08.939Z claude: T-0121 → in_progress
- 2026-11-12T11:46:01.131Z claude: T-0121 → verifying
- 2026-11-12T11:53:57.809Z claude: release T-0121 → review (verify exit 0 at 6b2c4ce (15 PASS, gate 8 pending); security CI green at e15a4d0; awaiting codex cross-review of claude changes 4489329 + 6b2c4ce)
- 2026-11-12T23:54:13.935Z claude: T-0061 → verifying
- 2026-11-13T00:09:09.766Z claude: release T-0061 → review (verify 14 PASS at 11fe581; 2c/4 branch-wide (T-0128, owner merge); awaiting codex cross-review)
- 2026-11-13T00:14:49.931Z claude: T-0041 → verifying
- 2026-11-13T00:26:54.778Z claude: release T-0041 → review (verify 13 PASS at a487310; 2c/4 branch-wide; needs fresh codex review (prior codex review predates repairs))
- 2026-11-13T00:35:47.105Z claude: T-0068 → verifying
- 2026-11-13T00:47:44.225Z claude: release T-0068 → review (verify 14 PASS at 2344e0e; 2c/4 branch-wide; awaiting codex cross-review)
- 2026-11-13T00:58:26.005Z claude: T-0075 → verifying
- 2026-11-13T01:11:12.356Z claude: release T-0075 → review (verify 14 PASS at df9e094; 2c/4 branch-wide; awaiting codex cross-review)
- 2026-11-13T01:18:05.630Z claude: T-0078 → verifying
- 2026-11-13T01:33:48.181Z claude: release T-0078 → review (verify at ae59dc2; 2c/4 branch-wide (DL-0405); awaiting codex cross-review)
- 2026-11-13T03:16:14.443Z claude: release T-0083 → todo (split: T-0131 API first)
- 2026-11-13T03:26:04.884Z claude: T-0131 → verifying
- 2026-11-13T03:37:42.985Z claude: release T-0131 → review (verify 14 PASS at da9ede8; 2c/4 known; awaiting codex review)
- 2026-11-13T03:46:59.109Z claude: T-0083 → verifying
- 2026-11-13T04:00:10.167Z claude: release T-0083 → review (verify 15 PASS at 99d574f; 2c pending T-0128; awaiting codex review)
- 2026-11-13T09:33:22.094Z claude: release T-0117 → review (full verify 13 PASS; gate 12 failed only on an unrelated card's missing blocked_reason (fixed in 3f28cd3); 2c PENDING by design (main baseline measure); 8 awaits Codex)
- 2026-11-13T10:02:28.598Z claude: T-0129 → verifying
- 2026-11-13T10:02:35.218Z claude: release T-0129 → review (verify b7c39f3: 13 PASS; gate 9 (manifest) and 12 (status) fixed in 20404a2 without code change; 2c PENDING by measure; 8 awaits Codex)
- 2026-11-13T10:04:22.143Z claude: T-0147 → verifying
- 2026-11-13T10:53:07.761Z claude: release T-0079 → review (full verify at 0c342c8: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T10:53:07.892Z claude: release T-0147 → review (full verify at 0c342c8: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T10:53:24.989Z claude: T-0148 → verifying
- 2026-11-13T11:08:06.785Z claude: release T-0148 → review (full verify at e7e5b7b: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T11:15:19.289Z claude: T-0090 → verifying
- 2026-11-13T11:46:47.806Z claude: release T-0090 → review (full verify at 3c50abf: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T13:43:25.785Z claude: T-0120 → verifying
- 2026-11-13T14:01:15.099Z claude: release T-0120 → review (full verify at 38ccc90: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T15:45:58.544Z claude: release T-0085 → review (verify at ab32d00: every gate PASS except 12 (card had been set to review before this step was ticked; fixed now); 2c PENDING by measure; 8 awaits Codex)
- 2026-11-13T15:45:58.733Z claude: release T-0088 → review (verify at ab32d00: every gate PASS except 12 (card had been set to review before this step was ticked; fixed now); 2c PENDING by measure; 8 awaits Codex)
- 2026-11-13T15:46:05.448Z claude: T-0149 → verifying
- 2026-11-13T15:46:05.565Z claude: T-0151 → verifying
- 2026-11-13T16:21:10.524Z claude: release T-0149 → review (verify at 6556ec7: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T16:21:10.705Z claude: release T-0151 → review (verify at 6556ec7: every gate PASS except 12 (this verify step was unticked and lacked its phase marker; fixed now); 2c PENDING; 8 awaits Codex)
- 2026-11-13T16:26:35.701Z claude: T-0145 → verifying
- 2026-11-13T18:42:49.418Z claude: release T-0145 → review (full verify at a174907: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-13T20:07:49.344Z claude: release T-0153 → review (verify at ba72e04: VERIFY OK (2c PENDING by measure, 8 Codex))
- 2026-11-13T20:07:49.505Z claude: release T-0087 → review (verify at ba72e04: VERIFY OK (2c PENDING by measure, 8 Codex))
- 2026-11-13T20:07:49.633Z claude: release T-0136 → review (verify at ba72e04: every gate PASS except 12 (combined verify/review/finish step had no phase marker; split now); 2c PENDING; 8 Codex)
- 2026-11-13T20:07:49.768Z claude: release T-0123 → review (verify at ba72e04: every gate PASS except 12 (step 5 moved to T-0157 was unticked; marked superseded now); 2c PENDING; 8 Codex)
- 2026-11-13T20:11:20.519Z claude: T-0159 → verifying
- 2026-11-13T20:33:09.447Z claude: release T-0159 → review (verify at 05ab7ce: VERIFY OK (2c PENDING by measure, 8 Codex))
- 2026-11-13T21:28:46.227Z claude: release T-0150 → review (verify at a5ff609: every gate PASS except 12 (verify step text after phase marker; ticked now); 2c PENDING; 8 Codex)
- 2026-11-13T21:28:46.355Z claude: release T-0158 → review (verify at a5ff609: VERIFY OK (2c PENDING, 8 Codex))
- 2026-11-13T21:28:46.483Z claude: release T-0154 → review (verify at a5ff609: VERIFY OK (2c PENDING, 8 Codex); depends on blocked T-0057 for done)
- 2026-11-14T01:53:36.550Z claude: release T-0169 → review (verify at 0b1813e: VERIFY OK (2c PENDING by measure, 8 Codex))
- 2026-11-14T02:48:07.603Z claude: release T-0157 → review (verify at 15962e3: VERIFY OK (2c PENDING, 8 Codex))
- 2026-11-14T02:48:07.745Z claude: release T-0152 → review (verify at 15962e3: VERIFY OK (2c PENDING, 8 Codex))
- 2026-11-14T03:04:13.282Z claude: release T-0132 → review (verify at f50ab18: VERIFY OK (2c PENDING, 8 Codex))
- 2026-11-14T03:20:42.653Z claude: release T-0142 → review (full verify at 8f62a52: VERIFY OK (2c PENDING by measure, 8 Codex); ADR-0054 accepted under DL-0405/DL-0411a)
- 2026-11-14T03:29:59.736Z claude: T-0144 → verifying
- 2026-11-14T03:46:16.839Z claude: release T-0144 → review (verify at fd27adb: VERIFY OK (2c PENDING, 8 Codex))
- 2026-11-14T08:59:56.564Z claude: release T-0146 → todo (stopped for wrap-up: RED test draft saved in .agent/wip/T-0146; permission decided (settings.chart.manage); see card notes)
- 2026-11-15T03:26:20.269Z claude: T-0146 → verifying
- 2026-11-15T03:45:08.955Z claude: release T-0146 → review (verify at 895e443: VERIFY OK (2c PENDING, 8 Codex))
- 2026-11-15T08:21:34.017Z claude: release T-0091 → review (full verify at 2448dd5: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-15T08:21:34.442Z claude: release T-0160 → review (full verify at 2448dd5: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-15T08:21:34.601Z claude: release T-0161 → review (full verify at 2448dd5: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-15T08:21:34.767Z claude: release T-0164 → review (full verify at 2448dd5: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-15T08:21:34.916Z claude: release T-0165 → review (full verify at 2448dd5: VERIFY OK (2c PENDING by measure, 8 awaits Codex))
- 2026-11-15T20:23:20.985Z claude: release T-0176 → review
- 2026-11-15T20:23:21.104Z claude: release T-0177 → review
- 2026-11-15T21:08:28.000Z claude: release T-0180 → review
- 2026-11-15T21:08:28.123Z claude: release T-0187 → review
- 2026-11-15T21:24:53.893Z claude: release T-0188 → review
- 2026-11-16T07:44:34.142Z claude: release T-0172 → review
- 2026-11-17T04:41:42.020Z claude: release T-0185 → review
- 2026-11-17T04:41:42.137Z claude: release T-0186 → review
- 2026-11-17T04:41:42.250Z claude: release T-0191 → review
- 2026-11-17T19:07:26.991Z claude: release T-0197 → review
- 2026-11-17T19:07:27.154Z claude: release T-0127 → review
- 2026-11-22T03:04:04.353Z claude: release T-0192 → review
- 2026-11-22T08:12:17.629Z claude: release T-0183 → review
- 2026-11-22T08:12:17.788Z claude: release T-0196 → review
- 2026-11-22T08:12:17.954Z claude: release T-0193 → review
- 2026-12-06T03:08:25.146Z human: release T-0306 → done (Alpine OpenSSL 3.5.10; web image scan PASS (CI job 145930427724), DL-1241)
