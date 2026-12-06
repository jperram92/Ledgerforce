---
id: RQ-0216
title: Which invisible characters, separators and digit forms must the note number filter fold; how should a delivery receipt be guarded at insert; how is the SoD replay hook made an explicit opt-in?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0315]
linked_adrs: [ADR-0129, ADR-0026]
superseded_by:
---

# RQ-0216 — Note filter format characters, insert-time receipt guard, opt-in SoD replay

## Question

- **Q1 (LOW-A).** The note filter (`packages/shared/src/guards/note-number.ts`, migration 0098)
  lets a number through when its digits are separated by LRM/RLM, bidi controls, U+180E, CGJ,
  variation selectors, the Arabic decimal/thousands separators U+066B/U+066C, `,` or `_`, or
  written as superscript or circled digits (`.agent/evidence/T-0300/security-review-1.md`). Which
  characters exactly should be removed or folded, how is the set kept the same in PostgreSQL and
  TypeScript, and what does it cost in false positives?
- **Q2 (INFO-C).** Migration 0097 guards UPDATE of `app.inbound_delivery_receipt`; an INSERT may
  carry a link and any `received_at`. What should an insert-time guard enforce?
- **Q3 (INFO-D).** `SodSubject.performedBy` lets the interceptor skip `checkSod` on any route
  whose `SubjectFrom` sets it. How do comparable systems make such an exemption explicit?

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | Unicode Standard Annex #44 "Unicode Character Database", General_Category values (`Cf` = "a format control character", `Me` = enclosing mark, `No` = other number); unicode.org not reachable from this environment (curl: no connection), from knowledge | 2026-12-06 | standard (not re-read) | `Cf` contains the bidi embedding/override/isolate controls U+202A-202E and U+2066-2069, LRM/RLM U+200E/U+200F, ALM U+061C, ZWSP/ZWNJ/ZWJ, word joiner and invisible operators U+2060-2064, BOM U+FEFF, soft hyphen, U+180E, the tag characters U+E0001 and U+E0020-E007F. |
| S2 | Unicode `DerivedCoreProperties.txt`, property `Default_Ignorable_Code_Point` (UAX #44 §5.3; not re-read, from knowledge) | 2026-12-06 | standard (not re-read) | Characters that "should be ignored in rendering" unless explicitly supported: most `Cf`, plus CGJ U+034F, variation selectors U+FE00-FE0F and U+E0100-E01EF, Mongolian free variation selectors U+180B-180F, Hangul fillers U+115F/U+1160/U+3164/U+FFA0, U+17B4/U+17B5, and the whole reserved block U+E0000-E0FFF. The property is stable for unassigned code points. |
| S3 | Node 22.23.4, `process.versions.unicode` = 17.0, ICU 78.3; scan of U+0000..U+10FFFF with `/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Me}]/u` and `/\p{No}/u` + `String.prototype.normalize('NFKC')` (script in Findings 1, 3) | 2026-12-06 | experiment | 33 ranges (listed in note-number.ts `NOTE_REMOVED_RANGES`). 142 `No` characters whose NFKC form holds ASCII digits: superscripts, subscripts, ①-⑳, ⑴-⒇, ⒈-⒛, ⓪, ㉑-㊿, 🄀-🄊 and the vulgar fractions. 52 enclosed digits have no decomposition: ⓫-⓴, ⓵-⓾, ⓿, ❶-❿, ➀-➉, ➊-➓, 🄋, 🄌. |
| S4 | CVE-2021-42574 "Trojan Source" (Boucher & Anderson, 2021) and Unicode Technical Standard #39 / Technical Report #36 (security considerations), from knowledge | 2026-12-06 | security advisory / standard (not re-read) | Bidi controls and other invisible format characters change how text displays without changing visible content; mitigations remove or flag `Cf`/default-ignorable characters before comparison. |
| S5 | Microsoft Presidio `credit_card_recognizer.py` and `phone_recognizer` (via `phonenumbers`, the Python port of Google libphonenumber); RQ-0214 S6 | 2026-12-06 | source code (comparable OSS PII detectors), earlier fetch | Detectors normalise to ASCII digits and accept a bounded set of group separators (space, hyphen, dot; libphonenumber also strips "punctuation" and converts any Unicode `Nd`). Commas appear in amount formats and are not phone separators; neither treats a comma followed by a space as a joiner. |
| S6 | Unicode CLDR number symbols (`group` symbol per locale: `,` en, `.` de, U+066C ar, `'` de-CH, narrow no-break space fr); from knowledge | 2026-12-06 | standard (not re-read) | Thousands separators in common locales: `,` `.` `'` U+2019 U+066C U+202F; decimal separators `.` `,` U+066B. |
| S7 | PostgreSQL 16 docs §9.7.3.3 (ARE lookbehind constraints), §9.4 (`regexp_split_to_table`, `ascii`, `chr`, `string_agg`); §43 PL/pgSQL triggers (`BEFORE INSERT` may change `NEW`); checked on the local PostgreSQL 16 cluster by the db tests | 2026-12-06 | primary (vendor doc, from knowledge) + experiment | PostgreSQL has no Unicode general-category class in regular expressions (only locale-dependent `[[:digit:]]` etc.), so the category sets must be listed explicitly. `ascii()` returns the code point in a UTF8 database. A BEFORE ROW trigger may assign `NEW.col` and raise. |
| S8 | NestJS `SetMetadata`/`Reflector`, Spring Security `@PreAuthorize`, ASP.NET Core `[AllowAnonymous]` (from knowledge); project files `apps/api/src/sod/sod.decorator.ts`, `apps/api/src/tenancy/tenant.interceptor.ts:247-264`, `apps/api/src/authz/routes.test.ts` | 2026-12-06 | framework docs + project code | Exemptions from an authorisation check are declared on the route as metadata (`[AllowAnonymous]`, `@Public()`), never inferred from data the handler returns, and a static test enumerates the routes carrying them (the project already does this for access declarations, SS-PLAT-49). |

## Findings

1. **Removed set.** `Cf` alone (S1) misses CGJ and the variation selectors the review lists (they
   are `Mn`), and keycap/enclosing marks (`Me`, U+20DD-20E4) can wrap each digit (`1⃣2⃣3⃣`).
   The union `Cf ∪ Default_Ignorable_Code_Point ∪ Me` (S2, S3) covers every character of the
   review and is 33 ranges. Removing a character that renders as nothing (or as a frame) cannot
   turn a non-number into a number except by joining digits the reader already sees as adjacent,
   which is the point. The scan (S3) is the executed check; a unit test repeats it so a newer
   runtime with new `Cf` characters fails until the table and a migration follow.
2. **Group separators.** Folding `,` `_` U+066B U+066C (and the fullwidth/small comma, fullwidth
   low line, `'` and U+2019 used by de-CH, S6) into the general separator set would refuse ordinary
   prose such as "Called on 30/11/2026, 10.30 am" or "ext 204, 205" (a comma and a space between
   short numbers). Treating them as joiners only **directly between two digits** catches
   `12,345,678`, `0412_345_678`, `1٫2٫3٫4٫5٫6` and `12'345'678` and leaves the prose alone. They
   are folded to `,` and then `(?<=[0-9]),(?=[0-9])` becomes `.` — the same lookbehind syntax works
   in PostgreSQL ARE and ECMAScript (S7).
3. **Digit forms.** NFKC would fold most of S3's `No` digits but not the 52 without a
   decomposition, and PostgreSQL's `normalize()` follows its own Unicode version and needs a UTF8
   server encoding (S7). An explicit table `[first code point, first value, count]` is used in
   both copies: superscripts/subscripts, circled ①-⑳ and ㉑-㊿ (multi-digit values become their
   digits, e.g. ⑩ → `10`), parenthesised ⑴-⒇, digit-full-stop ⒈-⒛ and digit-comma 🄀-🄊 (the
   punctuation is dropped), and the dingbat/negative/double circled digits. Vulgar fractions are
   left alone (½ in prose is not a number to protect). A unit test checks every NFKC-digit `No`
   character of the runtime is in the table with the same digits.
4. **Parity.** PostgreSQL's `translate()` maps one character to one character, so ⑩ → `10` needs
   a per-character map: split the note into characters with ordinality, look each up (removed
   range → '', Nd → digit, digit form → digits, space/dash/dot/slash/group → its fold), and
   re-aggregate in order. The TypeScript copy builds the same map. The shared case list
   `NOTE_NUMBER_CASES` keeps every previous case and adds each review string; the db test runs
   it through both.
5. **Receipt insert guard (Q2).** The ingest (`packages/modules/ap/src/sendgrid-inbound.ts:191`)
   inserts `company_id, provider, replay_sha256` only and links once with an UPDATE that 0097
   guards. A BEFORE INSERT trigger that refuses `inbox_item_id IS NOT NULL` (23514, constraint
   `inbound_delivery_receipt_unlinked_insert`) and sets `received_at := clock_timestamp()` unless
   the session is a superuser (`app.sod_is_superuser()`, as 0094/0098 do for `acknowledged_at`)
   closes INFO-C without changing the ingest. Mailgun records `app.inbound_webhook_receipt`, not
   this table, and is unaffected; its api-db test is rerun anyway.
6. **Opt-in (Q3).** Following S8, the route declares `@SoD(step, subjectFrom, { replayBy:
   'stored' })`; the interceptor compares `performedBy` with the actor only when the declaration
   says so, and otherwise always runs `checkSod`. A static unit test over `API_CONTROLLERS` lists
   every `@SoD` route and asserts the only one declaring `replayBy` is
   `SecurityNoticesController.acknowledge` (`security_notice.acknowledge`); a db test shows that a
   route without the option whose subject reports the actor as `performedBy` is still refused.

## Conclusion / decision

- **Q1.** Remove every character of `Cf ∪ Default_Ignorable_Code_Point ∪ Me` (Unicode 17, 33
  ranges); fold `,` `_` U+066B U+066C U+060C U+FF0C U+FE50 U+FF3F `'` U+2019 to `,` and treat a
  `,` directly between two digits as `.`; fold the superscript, subscript and enclosed digit forms
  to their digits. Same tables in `note-number.ts` and a forward-only migration that replaces the
  body of `app.note_holds_number(text)` (same signature, still IMMUTABLE STRICT); the guard is
  unchanged because it already calls the function. Decision DL-1285.
- **Q2.** BEFORE INSERT trigger `inbound_delivery_receipt_insert_unlinked`, its own forward-only
  migration. DL-1286. (Local numbers 0099 and 0100 because the runner refuses gaps; reserved
  0100/0101, the lead renumbers at merge.)
- **Q3.** `@SoD(..., { replayBy: 'stored' })`, interceptor honours `performedBy` only then; static
  enumeration test + db regression test. DL-1287. No ADR: no new dependency, no public API or data
  model change; ADR-0026/ADR-0129 behaviour is tightened, as the review asked.

## Confidence

`high` for the character sets (executed scans S3 and a test that repeats them); the Unicode
documents themselves could not be re-read (S1, S2 from knowledge — unicode.org unreachable).
`high` for Q2 and Q3 (project code read, tests).

## Follow-ups

- When Node's Unicode version changes, the unit tests name any new `Cf`/`Me`/digit-form
  character; add it with a forward-only migration.
- Characters outside these sets that could still split digits (e.g. `·`, `×`, letters used as
  look-alikes such as `O`/`l`) stay out of scope: ADR-0129 targets accidental paste.

**Affects:** packages/shared (guards), packages/db migrations 0099/0100 (reserved 0100/0101), apps/api sod decorator and
tenant interceptor, packages/modules/email (parity test), apps/api ap tests.
