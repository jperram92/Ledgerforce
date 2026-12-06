---
id: RQ-0214
title: Which hosts may an "Open in Salesforce" link point to, and how should the acknowledgement-note number filter treat separators, Unicode digits and dates?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0300, T-0304]
linked_adrs: [ADR-0127, ADR-0129]
superseded_by:
---

# RQ-0214 — Salesforce link hosts and the note number filter

## Question

- **Q1 (T-0300 m-4).** The no-recipient notice list links a supplier to its Account in Salesforce
  as `<salesforce_connection.instance_url>/<18-char id>`. The 0017 CHECK only requires
  `https://host[:port]`. Which hosts should the server and the web accept before a link is shown?
- **Q2 (T-0304 LOW-2).** The acknowledgement note refuses 6 or more digits "alone or split by
  single spaces or hyphens" (`[0-9]([ -]?[0-9]){5,}`, migration 0096, the module and the web).
  Re-review 2 found that `123.456.78`, `12/34/56/78`, double spaces, fullwidth and Arabic-Indic
  digits pass, and that the ISO date `2026-11-30` is refused. What should the filter be, and how
  can PostgreSQL, the module and the web give the same answer?

## Why it matters

Q1: a poisoned `instance_url` (a compromised or misconfigured OAuth token response) would show an
administrator an "Open <supplier> in Salesforce" link to another host while they are checking a bank
change, which is a phishing step at the worst moment (security review r16 m-4, design §6.9).
Q2: the note is shown to every reader of the list (Auditor, API tokens with
`security_notices.read`); the filter stops an administrator from pasting an account or phone
number by accident (ADR-0129, RQ-0211). It is not meant to stop a determined insider, who already
sees the unmasked data.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | https://raw.githubusercontent.com/forcedotcom/sfdx-core/main/src/util/sfdcUrl.ts (`isSalesforceDomain`, `toLightningDomain`) | 2026-12-06 | source code (vendor, Salesforce CLI) | Allowlist of Salesforce-owned suffixes, citing Salesforce help article 000003652: `.cloudforce.com`, `.content.force.com`, `.force.com`, `.salesforce.com`, `.salesforceliveagent.com`, `.salesforce.mil`, `.secure.force.com`, `.crmforce.mil`, `.sfcrmproducts.cn`. My Domain instance URLs end in `.my.salesforce.com` (enhanced domains: `sandbox.my.salesforce.com`, `scratch.my.salesforce.com`); Lightning hosts end in `.lightning.force.com`; government `.my.salesforce.mil`; China `.my.sfcrmproducts.cn`. |
| S2 | `packages/db/migrations/0017_*.sql:38` (instance_url CHECK), `0011:46` (`salesforce_account_id` CHECK), security review r16 (`.agent/evidence/T-0223/security-review-r16.md`) | 2026-12-06 | primary (project) | The href is always `https://host[:port]/<18 alnum>`; the host is not restricted to Salesforce. |
| S3 | help.salesforce.com, developer.salesforce.com (`curl` → no connection) | 2026-12-06 | — | Not reachable from this environment; the vendor CLI source (S1) is used instead and cites the same help article. |
| S4 | Node 22.23.4 `process.versions.unicode` = 17.0; scan of U+0000..U+10FFFF with `/\p{Nd}/u` (command in Findings 3) | 2026-12-06 | experiment | 770 decimal digits in 77 runs of exactly ten, each run starting at its digit zero. |
| S5 | Unicode Standard, ch. 4.6 "Numeric Value" and the Unicode stability policy (unicode.org not reachable today; from knowledge) | 2026-12-06 | standard (not re-read) | `Nd` characters are encoded in contiguous ranges of ten with values 0–9 in order; this is why the S4 scan finds only runs of ten. S4 is the executed check. |
| S6 | https://raw.githubusercontent.com/microsoft/presidio/main/presidio-analyzer/presidio_analyzer/predefined_recognizers/generic/credit_card_recognizer.py | 2026-12-06 | source code (comparable OSS PII detector) | Card numbers are matched with optional `[- ]` separators between digit groups (`(\d{3,4})[- ]?(\d{3,4})…`), i.e. ASCII digits and one separator, then a checksum. Pattern detectors accept a bounded number of separators and do not try to catch every obfuscation. |
| S7 | PostgreSQL 16 documentation §9.7.3 (Advanced Regular Expressions: lookahead and lookbehind constraints, back references), §9.4 `translate` (from knowledge; checked by experiment on the local PostgreSQL 16 cluster through the db test) | 2026-12-06 | primary (vendor doc) + experiment | ARE supports `(?=…)`, `(?!…)`, `(?<=…)`, `(?<!…)` (constraints may not contain back references) and `\1` back references; `translate(s, from, to)` deletes characters of `from` that have no counterpart in `to`. |

## Findings

1. Salesforce's own CLI decides "is this a Salesforce domain" by a suffix allowlist (S1). Every
   instance URL a production, sandbox or scratch org hands out under enhanced domains ends in
   `.my.salesforce.com`; legacy instance hosts end in `.salesforce.com` (e.g. `na1.salesforce.com`)
   and Lightning / Visualforce / Experience hosts in `.force.com` (S1). Government Cloud (`.mil`)
   and the Alibaba-hosted China instance (`.sfcrmproducts.cn`) are separate realms (S1) that the
   design (AU SMB, §1) does not target.
2. A hostname check must use the parsed URL (`new URL(u).hostname`, lower-cased by the parser) and
   compare a dot-prefixed suffix, so `evilsalesforce.com` and `x.salesforce.com.evil.example` do
   not match (inference, standard practice; S1 uses `endsWith` on dot-prefixed suffixes).
   Salesforce never serves an org on a non-default port (inference from S1: no port in any
   pattern), so a port is refused too.
3. `node -e` scan (S4): 77 runs of ten digits, zero code points listed in
   `packages/shared/src/guards/note-number.ts`. Fullwidth digits (U+FF10) and Arabic-Indic digits
   (U+0660, U+06F0) are among them. NFKC would fold fullwidth and mathematical digits but not
   Arabic-Indic ones, so a digit table is needed in any case.
4. PostgreSQL has no portable "Unicode digit" class: `[[:digit:]]` follows the database's
   `LC_CTYPE`, which differs between clusters (inference; S7). An explicit table, given to
   `translate()`, behaves the same everywhere; the module and the web use the same table from
   `@ledgerforce/shared`, and a db test runs one corpus through both (parity).
5. The existing hint advertises dates (`30/11/2026` works). Treating `.` and `/` as separators
   would refuse `30/11/2026` unless dates are recognised first. Recognising a date shape
   (`YYYY-MM-DD`, `D/M/YYYY`, `D.M.YY`, with day and month 1–31 and month-first 1–12) and replacing
   it before the digit test keeps dates usable. A date that touches more digits (`04-12-26-37-89`,
   a phone number in date clothing) is not a date: the shape must not be preceded or followed by up
   to three separators and a digit.
6. Comparable detectors (S6) accept a bounded separator run and do not chase every obfuscation;
   ADR-0129 states the same threat model (accidental disclosure, not a determined insider).

## Conclusion / decision

- **Q1.** Show and return a Salesforce link only when `new URL(u)` parses, `protocol === 'https:'`,
  there is no username, password or port, and the hostname ends in `.salesforce.com` or
  `.force.com` (which covers `.my.salesforce.com`, `.lightning.force.com`, sandboxes and scratch
  orgs). Apply it in the module (`listNoRecipientSecurityNotices` returns null otherwise) and in
  the web (defence in depth; a refused non-null URL shows "The Salesforce address on file is not
  a Salesforce domain…" instead of a link). Government and China realms stay out until a tenant
  needs them (a new card, not a silent widening). One function in `@ledgerforce/shared/guards`.
- **Q2.** `noteHoldsNumber(note)`:
  1. map every `Nd` digit to its ASCII digit; Unicode spaces, tabs and line breaks to a space;
     Unicode dashes and the minus sign to `-`; fullwidth `．` to `.`; fullwidth `／`, fraction
     slash and division slash to `/`; delete soft hyphens and zero-width characters;
  2. replace each date (ISO `YYYY[-/.]M[-/.]D`, and `D[-/.]M[-/.]YY(YY)` with day and month 1–31,
     the same separator twice, 4-digit years 19xx/20xx) that is not next to more digits with `x`;
  3. refuse when `[0-9](?:[-/. ]{0,3}[0-9]){5,}` matches.
  The database guard calls `app.note_holds_number(text)` (migration 0098, IMMUTABLE SQL function,
  `CREATE OR REPLACE` of the 0096 guard with only that line changed); the module and the web call
  the shared function. Decision-log entry DL-1263; no ADR (no new runtime dependency, no API
  contract change; ADR-0129 behaviour tightened as its review asked).

## Confidence

Q1 `high` for the suffixes (vendor source code S1); the help article itself could not be re-read
(S3). Q2 `high` for the digit table (executed scan S4, parity test against PostgreSQL); the date
heuristic is a product choice with tests for each example in the review.

## Follow-ups

- If a tenant on Government Cloud or the China realm appears, widen the allowlist with a DL entry.
- Re-run the digit scan test when Node's Unicode version changes (the unit test fails if a new
  digit block appears; add its zero to the table and a forward-only migration).

**Affects:** packages/shared (guards), packages/modules/email, apps/web notices, migration 0098, ADR-0127, ADR-0129
