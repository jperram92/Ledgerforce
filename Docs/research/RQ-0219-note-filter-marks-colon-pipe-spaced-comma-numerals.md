---
id: RQ-0219
title: Which of the remaining note-filter gaps (combining marks, colon and pipe, long space runs, spaced commas, non-decimal numerals) should the acknowledgement note filter catch, and how are times kept?
status: answered
opened: 2026-12-06
resolved: 2026-12-06
opened_by: claude
linked_tasks: [T-0322]
linked_adrs: [ADR-0129]
superseded_by:
---

# RQ-0219 — Note filter: combining marks, `:` and `|`, space runs, spaced commas, non-decimal numerals

## Question

The T-0315 security review (LOW-2, `.agent/evidence/T-0315/security-review-1.md`, DL-1301) found
numbers that pass both `noteHoldsNumber` (`packages/shared/src/guards/note-number.ts`) and
`app.note_holds_number` (migration 0099):

- **Q1.** Combining marks between digits: `1̲2̲3̲4̲5̲6̲` (U+0332), `1́2́3́…` (U+0301).
- **Q2.** `:` and `|` between digit groups: "BSB 062:000 acct 1234:5678", `12|34|56|78`.
- **Q3.** Four or more spaces between groups: `12    34    56`.
- **Q4.** A comma with spaces round it: `12 , 345 , 678`.
- **Q5.** Numerals that are not Unicode decimal digits (`Nd`): CJK `一二三四五六`, Kharoshthi
  `𐩀𐩁𐩂𐩃`.

Which should be caught under ADR-0129's scope (stop an **accidental paste**, not a determined
insider), without refusing ordinary notes such as times ("10:30"), "ext 204, 205" and dates?

## Why it matters

The note is shown to every reader of the acknowledgement list (Auditors, API tokens). A bank
account or phone number pasted into it leaks to readers who do not need it (ADR-0129). A filter
that refuses ordinary prose would make the fallback check unusable, so each extension must be
weighed against false positives.

## Sources consulted

| # | Source (URL or command) | Accessed | Kind | What it says (short quote or paraphrase) |
|---|---|---|---|---|
| S1 | `.agent/evidence/T-0315/security-review-1.md` LOW-2 and probe; re-probe `node --experimental-strip-types probe.ts` on the base commit 98ef0d1 | 2026-12-06 | experiment | All five gap families return `false` in TypeScript. Also: "Phoned 30/11/2026 10:30" and "Called 2026-11-30 10:30" return `true` today: a date followed by a time is not a date (more digits touch it), so its 8 digits plus the hour form a number — an existing false positive. |
| S2 | Unicode Standard ch. 2.11 and 7.9 (combining characters; Combining Diacritical Marks U+0300-036F, Extended U+1AB0-1AFF, Supplement U+1DC0-1DFF, for Symbols U+20D0-20FF, Half Marks U+FE20-FE2F), from knowledge (unicode.org not reachable here) | 2026-12-06 | standard (not re-read) | These five blocks are the script-independent combining marks: they may follow any base character, digits included. Script-specific marks (Devanagari vowel signs etc.) are in their scripts' blocks. |
| S3 | Node 22, `process.versions.unicode` = 17.0; scan of the five blocks with `\p{Mn}` `\p{Me}` `\p{Mc}` `\p{Cn}` | 2026-12-06 | experiment | Every assigned code point in the five blocks is `Mn` or `Me`; unassigned: U+1ADE-1ADF, U+1AEC-1AFF and U+20F1-20FF. Already removed by 0099: U+034F (CGJ), U+1ABE and U+20DD-20E0, U+20E2-20E4 (`Me`). |
| S4 | "Underline/strikethrough text generators" and plain-text export of rich-text underline (U+0332 COMBINING LOW LINE, U+0336 COMBINING LONG STROKE OVERLAY, U+0338), from knowledge | 2026-12-06 | common practice (not re-read) | Text "formatted" for plain-text channels (chat, social media) is produced by inserting one generic combining mark after every character, spaces included. |
| S5 | ISO 8601-1:2019 §5.3 (local time `hh:mm`, `hh:mm:ss`, colon as time separator) and Unicode CLDR time patterns (`H:mm`, `h:mm a`, `HH:mm:ss`), from knowledge | 2026-12-06 | standard (not re-read) | The colon is the time separator in most locales; hours 0-23 (00-24 in ISO), minutes and seconds 00-59. A time is at most 6 digits (`hh:mm:ss`). |
| S6 | Google libphonenumber `PhoneNumberUtil.VALID_PUNCTUATION` and digit normalisation (via Microsoft Presidio's phone recognizer; RQ-0214 S6), from knowledge | 2026-12-06 | source code (comparable OSS) | Valid phone punctuation: hyphens and dashes, spaces, dots, slashes, brackets, tildes; colon and pipe are not phone punctuation. Digits are normalised from any Unicode `Nd`; CJK ideographic numerals are **not** digits to it. |
| S7 | Microsoft Purview sensitive information types (credit card number, ABA routing number, Australia bank account number) and Google Cloud DLP built-in infoTypes (`CREDIT_CARD_NUMBER`, `PHONE_NUMBER`, `AUSTRALIA_…`), from knowledge | 2026-12-06 | vendor docs (commercial DLP, not re-read) | Patterns are ASCII digit runs with optional space or dash grouping plus keyword proximity; none matches numbers written in ideographs or historic scripts. |
| S8 | UAX #44 `Numeric_Type` (`Decimal`, `Digit`, `Numeric`) and Unihan `kPrimaryNumeric` (一 = 1, 二 = 2, 〇 = 0, 十 = 10, 百 = 100), from knowledge | 2026-12-06 | standard (not re-read) | CJK numerals and Kharoshthi `𐩀-𐩃` (1-4; 𐩄-𐩇 are 10, 20, 100, 1000) are `Numeric_Type=Numeric`, not `Decimal`: they are not positional digits. Kharoshthi is a historic script (no living users). |
| S9 | PostgreSQL 16 docs §9.7.3 (ARE: bracket expressions, lookbehind `(?<!re)` with variable length), checked by the existing 0099 patterns and the db test | 2026-12-06 | primary + experiment | `[-/.:\| ]` and `(?<![0-9][:\|.]?)` are valid in both ARE and ECMAScript and mean the same. |
| S10 | AU bank details on remittance and invoices ("BSB: 062-000 Account: 1234 5678"), Australian Payments Network BSB format `NNN-NNN`, from knowledge | 2026-12-06 | industry practice (not re-read) | A colon follows the label ("BSB:"), not the digits; `062:000` is a typing or OCR slip, which is exactly an accidental paste. |

## Findings

1. **Combining marks (Q1).** A generic combining mark renders on top of the digit, so the reader
   still sees adjacent digits; the only realistic source is an "underlined" or "struck" paste
   (S4), which puts a mark after every character, spaces included. Removing all marks of the five
   generic blocks (S2, S3) everywhere — not only after a digit — handles that, and removing a mark
   can only join what the reader already sees as adjacent. 9 ranges (the five blocks minus the
   code points 0099 already removes, so the fold tables stay disjoint). Script-specific marks after
   a digit (e.g. a Thai vowel sign) are not produced by any paste path and stay out of scope.
2. **`:` and `|` (Q2).** Both become separators (in the number class and in the date patterns'
   "touching digits" lookarounds). Fullwidth and look-alike forms an accidental paste could carry
   are folded to them: `：` U+FF1A, `﹕` U+FE55, `∶` U+2236, `꞉` U+A789 (used for `:` in Windows
   file names) to `:`; `｜` U+FF5C, `¦` U+00A6, `∣` U+2223, `│` U+2502, `┃` U+2503 (table pastes)
   to `|`. **Times are kept**: before the date step, a clock time `H:MM` or `HH:MM[:SS]` (hour
   0-23, minutes and seconds 00-59, S5) that no digit touches through `:`, `|` or `.` becomes `x`.
   "10:30", "10:30-11:45", "2:15 pm", "10:30:15" stay prose; "062:000" (3-digit hour),
   "1234:5678" and "12:34:56:78" (a digit touches through `:`) are not times. Doing times first
   also fixes the existing false positive of S1 ("30/11/2026 10:30" becomes "30/11/2026 x", then
   a date). Cost: six digits written exactly as a valid `HH:MM:SS` (`12:34:56`) read as a time and
   pass; `24:34:56` or `12:34:56:78` do not. Accepted and pinned as a case.
3. **Space runs (Q3).** Collapsing every run of spaces (after folding, so tabs, line breaks and
   Unicode spaces too) to one space lets `{0,3}` count separators, not padding. `12    34    56`
   and `12  -  34 …` are numbers. Prose loses nothing: digits separated only by whitespace were
   already a number with up to three spaces.
4. **Spaced commas (Q4).** English (and the CLDR locales of S6/RQ-0216 S6) writes a list comma
   as `, ` — comma then space. A comma **preceded** by a space between digits (`12 ,345`,
   `12 , 345`) is not list punctuation in those locales, so the joiner of step 1b also accepts
   ` ,` and ` , ` directly between digits. `ext 204, 205` (comma then space only) stays prose.
   French typography puts a (narrow) space before `;:!?`, not before a comma.
5. **Non-decimal numerals (Q5).** Not caught. CJK ideographic numerals are not positional digits
   (S8): 一 is also "one/a" in ordinary words, 十/百 change place value, and no phone or bank
   system writes account numbers in them (S6, S7); a number written that way is a deliberate
   transcription, not a paste. Kharoshthi has no living users and only the values 1-4 as single
   characters. Folding them would add false positives on CJK prose for no accidental-paste case.
   The same holds for the other `Numeric_Type=Numeric` letters (Roman numerals Ⅰ-Ⅻ, Tamil
   numbers, etc.). Recorded as a deliberate limit in the ADR-0129 amendment, and pinned by
   `false` cases in the shared case list so a change is a visible decision.
6. **Cost.** All new work is one more fold table (about 330 code points), two `regexp_replace`
   calls in PostgreSQL and two in TypeScript; the separator class stays disjoint from the digit
   class, so the number pattern still backtracks linearly per start (T-0315 review ReDoS check).

## Conclusion / decision

- Catch Q1-Q4; document Q5 as not caught (ADR-0129 amendment, DL-1320).
- Step 1 also removes the generic combining marks (`NOTE_COMBINING_RANGES`) and folds colon and
  bar look-alikes (`NOTE_COLONS`, `NOTE_BARS`); step 1a collapses space runs; step 1b joins digits
  across `,`, ` ,` or ` , `; step 2a turns clock times into `x`; the date lookarounds and the
  number class gain `:` and `|` (DL-1321).
- Same tables and patterns in `note-number.ts` and a forward-only migration replacing the body of
  `app.note_holds_number(text)` (same signature, IMMUTABLE STRICT PARALLEL SAFE). Reserved number
  0102; local number 0101 because the runner refuses gaps (DL-1322).

## Confidence

`high` for the character sets and behaviour (executed scans and the PG/TS parity test); the
Unicode, ISO, libphonenumber and DLP documents were not re-read (from knowledge; external hosts
are not reachable from this environment). `medium` that no common locale writes ` , ` between
digit groups — the filter's error message tells the approver what to remove if it ever does.

## Follow-ups

- When Node's Unicode version changes, the unit test names any new mark in the five blocks.
- Out of scope, as before: look-alike letters (`O`, `l`), `·`, `×`, script-specific marks, and
  `Numeric_Type=Numeric` numerals (Q5).

**Affects:** packages/shared (guards), packages/db migration 0101 (reserved 0102),
packages/modules/email (parity test), ADR-0129 (amendment).
