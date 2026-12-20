# Security review: T-0442 (stored-PDF download hardening, ADR-0143 amendment 1)

- Reviewer: claude (security-reviewer role, independent of the builder session)
- Branch `feat/T-0442-pdf-download-hardening`, head `62c86f0d`. Diff `origin/claude/loving-lovelace-nozqpk...62c86f0d`
- Date: 2026-12-20

## Verdict: FAIL (the only blocking item is documentation; the code is sound)

The code is correct for all three changes: the Fetch Metadata check, the encoder, and the pdfOrigin check. The fail is for question 4. ADR-0143 amendment 1, RQ-0250 A1 and the code comments say that each probe needs a fresh user activation ("one probe per click"). A real-browser probe shows this is wrong. One click opens a window of about 5 seconds, and in that window a page can run several probes (9 in my test). The accepted residual risk must be restated before this security ADR amendment counts as accepted on honest grounds. No code change is required.

## Findings (ranked)

### F-1 (Low impact; blocks on documentation): the residual risk claims one probe per click, but one click gives a burst of about 5 seconds
- Where:
  - `Docs/adr/0143-stored-pdf-download-and-salesforce-pdf-link.md:125-126` says "once per real user click it lures (each probe needs a fresh user activation)".
  - `Docs/research/RQ-0250-stored-pdf-download-and-salesforce-link.md:176` says "turns 'one click → unlimited probes' into 'one probe per click'". Line 190 repeats it.
  - Similar wording in `apps/api/src/security/fetch-metadata.test.ts:6-7` ("cannot probe invoice existence in a loop") and in DL-1587.
- Evidence: `scratchpad/probe/probe.cjs` runs Chromium 158 (Playwright, `/opt/pw-browsers`). The attacker page is on `127.0.0.1` and the target on `localhost` (cross-site, both potentially trustworthy, so the browser sends Fetch Metadata). The target uses an exact copy of `isSameOriginOrUserNavigation` and a `SameSite=Lax` session cookie. There is **one** trusted click. The page then opens a popup and re-navigates it with `w.location = …` from script:
  - Run 1: 6/6 probes got `cross-site / navigate / document / ?1`, the cookie was sent, all were allowed, and the page told every existing id from every missing one correctly, in about 2.6 s.
  - Run 2: 9 probes were allowed with `?1` within about 4.4 s of the click. From about 5.1 s on, `Sec-Fetch-User` is absent and every probe gets the identical 404.

  Chromium bases `Sec-Fetch-User` on the initiator's *transient* activation, which lasts about 5 s and is not used up by a location assignment. My loop waited 400 ms per probe without trying to be fast. A tuned loop would get more probes per click, and pages can lure repeated clicks (games, "click to continue").
- Impact is still Low, as in the T-0391 review L-2. Both UUIDs (UUIDv7) must already be known, the leak is one existence bit per probe, and no content is disclosed. Each real hit also starts a visible download on the victim's machine. The fix is still a big improvement: without activation the number of probes is zero instead of unlimited.
- Required: restate the residual in ADR-0143 amendment 1, item 2, as "a page that knows both UUIDs can run a burst of probes inside the ~5 s transient-activation window of each user click it lures (measured: 9 in one click on Chromium 158)". Correct RQ-0250 A1 finding 2 and the conclusion, DL-1587 (add a superseding or correcting DL entry; do not edit history), and the test and module comments. Record this probe as evidence.
- Optional, to close the leak fully: answer a cross-site request with `Sec-Fetch-User: ?1` with a same-origin "Download invoice" page that is the same for every id, whether it exists or not. The XS-Leaks Navigation Isolation guidance suggests user confirmation. The real download then comes from a same-origin click. The cost is one extra click from Salesforce. This is a product decision; F-1 needs only the doc fix.

### F-2 (Info): pdfUrl is checked on its parsed origin but stored as the raw string
- Where: `packages/connectors/salesforce/src/writeback/mapping.ts:234-268`.
- These values are accepted and sent to Salesforce unchanged, because the WHATWG origin equals the configured origin:
  - `https://evil.example@ledgerforce.harbour.example/x` (userinfo)
  - `https://user:pw@…`
  - `https://ledgerforce.harbour.example\@evil.example/x`
  - `https://ｌedgerforce…` (fullwidth letter, IDNA-mapped)
  - `https://…exam%70le/x`
  - `:443` and `:0443`
  - `…example#@evil.example` and `…example?@evil.example`
- Browsers use WHATWG parsing too, so the click lands on the LedgerForce origin: **no bypass in a browser**. A parser that does not follow WHATWG (Python `urlsplit` takes the host after the last `@` and gives `evil.example` for the backslash case), Apex, or a report or e-mail consumer could resolve these differently, and the text Salesforce shows looks misleading.
- Correctly refused:
  - a different host or port
  - a trailing dot (`example.`)
  - `HTTPS://` in upper case (the `url` kind regex)
  - `http:`, `javascript:` and `data:`
  - `@evil.example` after the host
  - `%2e` in the host
  - any explicit link when no origin is configured, including the nightly re-push
- Suggestion: refuse userinfo and require `raw === new URL(raw).href`, or write `href` instead of the raw string. No producer sets `pdfUrl` today.

### F-3 (Info, outside T-0442 scope): LF_Payment_Link__c (`paymentUrl`) has no origin restriction
- Where: `mapping.ts` FIELD_MAP `paymentUrl` → `LF_Payment_Link__c`, kind `url`. I checked: `paymentUrl: 'https://evil.example/pay'` is written as is.
- This is the same phishing class as I-3, and for a *payment* link it matters more. Suggest a follow-up card that limits it to the deployment origin or a Stripe Checkout allow-list.

### F-4 (Info, forward-looking for T-0441): the sign-in return trip must keep `Sec-Fetch-User`
- Today a new login returns to `/` (`apps/api/src/auth/login.controller.ts:73`), so nothing breaks. Once T-0441 returns a signed-out Salesforce click to the PDF through the IdP, the chain will be cross-site.
- A 302/303 chain that starts with a user click keeps `?1`. An IdP that auto-submits a form from script (`form_post` or SAML POST) starts a new navigation without activation, and the user would get the refusal 404.
- T-0441 should have a test for this path, or should land on a same-origin page.

### F-5 (Info): verify-1.txt shows gate 4 (golden-postings) FAIL
- `.agent/evidence/T-0442/verify-1.txt`. The T-0442 diff does not touch `Docs/accounting/postings.md`, so the fail comes from the base branch compared with main. It is not caused by this change, but the card cannot claim a green verify.

## Answers to the questions

### Q1: fetch-metadata.ts (`apps/api/src/security/fetch-metadata.ts:22-31`, called at `invoices.controller.ts:256`)
- **Is the policy sound?** Yes. It is the hardening the T-0391 review suggested. It fails closed on unknown or duplicated values (Node joins duplicates with `, `) and on mixed case. It runs after the permission check and before the lookup. Every request that is not user-activated and not same-origin or `none` is refused, whether or not the invoice exists.
- **Can a hostile page tell a download from a 404?**
  - `window.open` plus a click: yes, during the activation window (F-1).
  - `<a download>`: Chromium ignores `download` on cross-origin links and makes it a plain navigation, so a click sends `?1` and it is the same as F-1. Without a click it is refused.
  - Form GET: a submit from script has no `?1` and is refused. A submit from a click is the same as F-1.
  - Prerender: cross-site prerender is not allowed. Same-site prerender sends no `Sec-Fetch-User` and is refused.
  - Iframe, embed, object: the dest is not `document`, so it is refused, and the Lax cookie is not sent anyway.
  - Prefetch or a subresource: refused, and no cookie is sent.
  - A same-origin open redirect does not help, because `Sec-Fetch-Site` takes the whole redirect chain into account.
- **Can a missing or `none` header be forged?** Not from page script: `Sec-` headers are forbidden request headers. `none` comes only from navigations the browser starts itself (address bar, bookmark, drag to the tab strip), and each needs a user action. The header is missing only in browsers older than Fetch Metadata (accepted residual), or when the URL is not potentially trustworthy (plain `http:`). A deployment served over http without HSTS and with non-Secure cookies would lose the check. That is a deployment precondition (`secureCookies`), not a code defect.
- **Is the 404 identical?** Yes by construction: one `notFound()` factory, with no headers set before the throw. The db test checks status, content-type, disposition and body for existing+scripted, missing+scripted and missing+same-origin. The only timing difference is between "refused" and "looked up". All scripted cross-site requests are refused, so there is no oracle inside that class.
- **Does the Salesforce click still work?** No break. The Chromium probe confirms that a user-activated cross-site link navigation sends `cross-site / navigate / document / ?1` and the Lax cookie. Lightning's `target=_blank` links, and Lightning's `window.open` inside its click handler, both fall into this case. I did not check right-click "Open in new tab" or Salesforce mobile in-app browsers; the latter probably send `none`.

### Q2: content-disposition.ts (`content-disposition.ts:19`)
Yes, the guarantees hold.
- `filename="…"` is built code point by code point with the ASCII-only allow-list, so lone surrogates, astral characters and combining marks all become `_`.
- `filename*` appears at most once and is fully percent-encoded with RFC 8187 attr-char. Lone surrogates become U+FFFD (`%EF%BF%BD`).
- A random fuzz of 200,000 strings (BMP, astral, lone surrogates, ASCII) gave 0 violations: always printable ASCII, the exact grammar, at most one `filename*`, and no Cc, Cf, Zl, Zp, `/` or `\` left after decoding.
- Long names: `document_rendition.file_name` is limited to 255 characters (migration 0103), so the header is at most about 3 KB. A test with 11,000 characters stays well-formed.
- Still allowed in `filename*`, by design: combining marks (Mn, Me), Zs spaces such as NBSP, and invisible Lo fillers (U+3164, U+115F). These cannot change the header and are a minor display concern. The real extension is always `.pdf`.

### Q3: pdfOrigin (`mapping.ts:234-268`, `:338-346`)
- Case: the `url` regex refuses an upper-case scheme. The host is normalised and matched correctly.
- Trailing dot: refused (fail-closed).
- Default port `:443`: accepted and equal. `:8443`: refused.
- Userinfo: accepted, but it cannot change the origin (F-2).
- IDN and punycode: compared after IDNA mapping. A different punycode host is refused.
- `javascript:` and `data:`: refused.
- So there is no origin bypass for a WHATWG consumer.
- The nightly re-push (`stale-writebacks.ts:73`) calls `mapToRecords` without an origin, so any explicit `pdfUrl` is unmappable. It also never adds the derived link. It therefore cannot send a foreign PDF link. It can still send a foreign `paymentUrl` (F-3).

### Q4: ADR-0143 amendment 1
Mostly accurate. Items 1, 3, 4 and 5 match the code and the tests. Item 2's residual is understated (F-1): it is a burst of about 5 seconds per lured click, not one probe per click. Fix this before treating the amendment as accepted.

## Hard-rule checks
- No `.skip`, `.only` or weakened assertions in the diff.
- No deletions, migrations, ledger writes or float money.
- No `.env` reads. No new runtime dependency.
- The front-matter change Proposed → Accepted matches the existing Status section and DL-1581 (DL-1589).

## Commands run
```
git fetch origin feat/T-0442-pdf-download-hardening        # head 62c86f0d
git diff origin/claude/loving-lovelace-nozqpk...62c86f0d [--stat | -- apps packages | -- Docs/...]
git worktree add <scratchpad>/rr442 62c86f0d && pnpm install --offline
npx vitest run --project unit --project api-unit apps/api/src/security \
   packages/connectors/salesforce/src/writeback/pdf-link.contract.test.ts \
   packages/connectors/salesforce/src/reconcile/stale-writebacks.test.ts      # 8 files, 88/88 pass
npx vitest run --project api-db apps/api/src/ar/invoice-pdf.db.test.ts         # local initdb PG, 8/8 pass
node scratchpad/probe/probe.cjs e1,nx1,e2,nx2,e3,nx3 0                         # Chromium 158: 6/6 probes ?1, oracle correct
node scratchpad/probe/probe.cjs nx1,e1,...,e2 0                                # 9 probes with ?1 within ~4.4 s; none after ~5.1 s
node --experimental-strip-types scratchpad/probe/cd-fuzz.mts                   # 200k fuzz, 0 violations
node --experimental-strip-types scratchpad/probe/map.mts                       # origin edge cases (F-2, F-3)
pnpm audit --prod: not re-run (no dependency change; verify-1.txt records clean)
git worktree remove <scratchpad>/rr442
```

---

## Re-review (2026-12-20): F-1 documentation correction in 3b9892a1

Scope: F-1 only. Commit `3b9892a1` on `origin/claude/loving-lovelace-nozqpk`. The T-0442 head `62c86f0d` is an ancestor of it. I worked read-only and committed nothing.

### Verdict: PASS. F-1 is resolved.

What I checked:
- **ADR-0143 amendment 1, item 5** (lines 141-149). It states the residual correctly as "a short burst of existence checks (about five seconds) per lured user click". It gives the measurement (9 probes in about 4.4 s, then the uniform 404), keeps the preconditions (both UUIDs needed, no content disclosed, a visible download per hit) and points to T-0449 for the interstitial. This matches the probe.
- **RQ-0250, correction note to A1** (lines 193-199). It names the wrong statements (finding 2 and the conclusion), the method (Chromium 158 against an exact copy of the policy) and the corrected residual. The original text is left in place, which follows the rule against deleting records.
- **DL-1596.** It supersedes the residual stated in DL-1587 without editing that entry. It records the FAIL-on-F-1 verdict, that the code is unchanged and why, the decision to card the full fix, and the dispositions of F-2 to F-5. Category is security, and the delegation under DL-0691 is met.
- **`fetch-metadata.test.ts:6-8`.** The comment now says "refused without fresh user activation" and adds the 5 s burst correction. This is a comment-only change.
- **T-0449.** AC-1 is the interstitial: decide it, or record why the burst residual stays, with db and Playwright tests if it is built. AC-2 is the canonical-form and userinfo rule (F-2), with the cases I found. AC-3 is the paymentUrl allow-list (F-3). AC-4 is F-5. The card depends on T-0442, and the index is updated.
- **T-0441 note (F-4).** The sign-in round trip must land on a same-origin page before the download, and that path must be tested. This is correct.
- **`.agent/evidence/T-0442/security-review-1.md`.** It is byte-identical to the first part of this report (`diff` is empty).

Non-blocking nits for the next edit of these files:
1. The ADR amendment now has two items numbered `5.` (lines 141 and 150). The I-4/I-5 item should be `6.`.
2. Amendment item 2 (lines 125-126) still says "each probe needs a fresh user activation" and has no inline pointer. A reader who stops at item 2 is misled until they reach item 5. Add a short "(corrected by item 5)" at the end of the residual bullet.
3. The RQ note calls ~5 s "the lifetime of transient user activation in the HTML specification". The HTML standard leaves the activation duration to the browser (it only says it should be at most a few seconds). The 5 s figure is Chromium's measured value. Reword as "the browser-defined transient-activation duration (about 5 s in Chromium, measured)".
4. The header of `apps/api/src/ar/invoice-pdf.db.test.ts:18` says "cannot be used as an existence oracle". This is true only for navigations without activation, which is what the sentence describes, but adding "without user activation (see ADR-0143 amendment 1 item 5)" would keep all the wording consistent.

Commands run:
```
git fetch origin claude/loving-lovelace-nozqpk
git show --stat 3b9892a1; git show 3b9892a1 -- Docs apps .agent/backlog
git merge-base --is-ancestor 62c86f0d 3b9892a1                     # yes
git grep -n -i "one probe|per click|existence oracle|in a loop|fresh user activation" 3b9892a1 -- apps/api/src Docs/adr/0143* Docs/research/RQ-0250*
diff <(git show 3b9892a1:.agent/evidence/T-0442/security-review-1.md) secreview-T-0442.md   # identical
```
