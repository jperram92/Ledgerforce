/**
 * Does a free-text note hold an account or phone number? (T-0304, re-review 2 LOW-2 of T-0289,
 * RQ-0214 Q2, DL-1263; first version T-0289 MINOR-1, ADR-0129; T-0315 LOW-A, RQ-0216, DL-1285.)
 *
 * An acknowledgement note is shown to every reader of the list (Auditor, API tokens), so the
 * database, the module and the web refuse a note that holds one. The check stops an accidental
 * paste, not a determined insider (ADR-0129). It runs in these steps, mirrored exactly by
 * `app.note_holds_number(text)` (migration 0098; folding extended by migration 0099, T-0315;
 * combining marks, `:`/`|`, space runs, spaced commas and times by migration 0101, T-0322):
 *
 *  1. Fold, character by character: every Unicode format character (`Cf`), default-ignorable
 *     code point and enclosing mark is removed (`NOTE_REMOVED_RANGES`: bidi controls, LRM/RLM,
 *     zero-width characters, CGJ, variation selectors, tags, keycaps), and so is every generic
 *     combining mark (`NOTE_COMBINING_RANGES`: underline, strike-through, accents); every Unicode
 *     decimal digit (`Nd`) becomes its ASCII digit; superscript, subscript, circled, parenthesised
 *     and similar digit forms become their digits (`NOTE_DIGIT_FORMS`, ⑩ → `10`); Unicode spaces,
 *     tabs and line breaks become a space; Unicode dashes and the minus sign `-`; fullwidth full
 *     stop `.`; fullwidth, fraction and division slashes `/`; colon look-alikes `:`; vertical bar
 *     look-alikes `|`; group separators (comma, underscore, apostrophe, Arabic decimal and
 *     thousands separators) `,`.
 *  1a. A run of spaces becomes one space (padding is not a separator count).
 *  1b. A `,`, ` ,` or ` , ` directly between two digits joins them (becomes `.`); a comma followed
 *     by a space only (`, `) does not, so "ext 204, 205" and "30/11/2026, 10.30 am" stay prose.
 *  2a. Clock times are not numbers: `H:MM` or `HH:MM:SS` (hour 0–23, minutes and seconds 00–59)
 *     become `x` unless a digit touches them through at most one `:`, `|` or `.`
 *     ("10:30-11:45" is two times; "12:34:56:78" and "062:000" are not times).
 *  2. Dates are not numbers: `YYYY-MM-DD` (19xx/20xx) and `D/M/YY` or `D/M/YYYY` (day and month
 *     1–31; separators `-`, `/` or `.`, the same one twice) become `x` — unless more digits touch
 *     them (up to three separators and a digit), which makes them part of a longer number.
 *  3. Six or more digits joined by up to three spaces, hyphens, dots, slashes, colons or bars are
 *     a number.
 *
 * Deliberately not caught (ADR-0129 amendment for T-0322, RQ-0219): numerals that are not decimal
 * digits (CJK 一二三, Kharoshthi, Roman Ⅻ), script-specific marks between digits, look-alike
 * letters (`O`, `l`) and other punctuation (`·`, `×`) — a determined insider, not a paste.
 * Also accepted (ADR-0129 amendment for T-0334, NOTE_ACCEPTED_ENCODING_CASES): a clock time next
 * to other digits through a space, `-` or `/` (`'12:34 56:78'`), and colon look-alikes that are
 * not folded (U+02D0, U+02F8, U+05C3, U+205A).
 */

/**
 * The digit zero of every run of ten Unicode decimal digits (Unicode 17, Node 22; RQ-0214 S4).
 * Each run holds 0–9 in order (Unicode ch. 4.6). Migration 0098 holds the same list.
 */
export const UNICODE_DIGIT_ZEROS: readonly number[] = Object.freeze([
  0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6,
  0xe50, 0xed0, 0xf20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50,
  0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0,
  0x10d30, 0x10d40, 0x11066, 0x110f0, 0x11136, 0x111d0, 0x112f0, 0x11450, 0x114d0, 0x11650, 0x116c0,
  0x116d0, 0x116da, 0x11730, 0x118e0, 0x11950, 0x11bf0, 0x11c50, 0x11d50, 0x11da0, 0x11de0, 0x11f50,
  0x16130, 0x16a60, 0x16ac0, 0x16b50, 0x16d70, 0x1ccf0, 0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6,
  0x1e140, 0x1e2f0, 0x1e4f0, 0x1e5f1, 0x1e950, 0x1fbf0,
]);

/** Characters folded to a space (step 1). Migration 0098 holds the same list. */
export const NOTE_SPACES = '\t\n\v\f\r\u0085                 　';
/** Characters folded to `-` (step 1). */
export const NOTE_DASHES = '‐‑‒–—―−﹘﹣－';
/** Characters folded to `.` (step 1). */
export const NOTE_DOTS = '．';
/** Characters folded to `/` (step 1). */
export const NOTE_SLASHES = '／⁄∕';
/**
 * Characters removed by 0098 (soft hyphen, zero-width characters, word joiner, BOM). Kept for
 * reference: since T-0315 they are all inside NOTE_REMOVED_RANGES.
 */
export const NOTE_INVISIBLES = '­​‌‍⁠﻿';

/**
 * Code point ranges [first, last] removed (step 1): every Unicode format character (`Cf`),
 * default-ignorable code point and enclosing mark (`Me`) of Unicode 17 (Node 22; RQ-0216 S3).
 * Migration 0099 holds the same list; the unit test checks it against the runtime.
 */
export const NOTE_REMOVED_RANGES: readonly (readonly [number, number])[] = Object.freeze([
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x488, 0x489],
  [0x600, 0x605],
  [0x61c, 0x61c],
  [0x6dd, 0x6dd],
  [0x70f, 0x70f],
  [0x890, 0x891],
  [0x8e2, 0x8e2],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x1abe, 0x1abe],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x20dd, 0x20e0],
  [0x20e2, 0x20e4],
  [0x3164, 0x3164],
  [0xa670, 0xa672],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfffb],
  [0x110bd, 0x110bd],
  [0x110cd, 0x110cd],
  [0x13430, 0x1343f],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff],
]);

/**
 * Digit forms folded to their digits (step 1), as [first code point, its value, count]: code
 * points first..first+count-1 have the values value..value+count-1 (⑩ is `10`). Superscripts,
 * subscripts, circled, parenthesised, full-stop, comma, negative, double and dingbat circled
 * digits (RQ-0216 S3). Migration 0099 holds the same list.
 */
export const NOTE_DIGIT_FORMS: readonly (readonly [number, number, number])[] = Object.freeze([
  [0xb2, 2, 2],
  [0xb9, 1, 1],
  [0x2070, 0, 1],
  [0x2074, 4, 6],
  [0x2080, 0, 10],
  [0x2460, 1, 20],
  [0x2474, 1, 20],
  [0x2488, 1, 20],
  [0x24ea, 0, 1],
  [0x24eb, 11, 10],
  [0x24f5, 1, 10],
  [0x24ff, 0, 1],
  [0x2776, 1, 10],
  [0x2780, 1, 10],
  [0x278a, 1, 10],
  [0x3251, 21, 15],
  [0x32b1, 36, 15],
  [0x1f100, 0, 1],
  [0x1f101, 0, 10],
  [0x1f10b, 0, 1],
  [0x1f10c, 0, 1],
]);

/**
 * Group separators folded to `,` (step 1): comma, underscore, Arabic decimal and thousands
 * separators, Arabic comma, fullwidth and small commas, fullwidth low line, apostrophe and right
 * single quotation mark (de-CH). Step 1b joins digits across one of them. Migration 0099.
 */
export const NOTE_GROUP_SEPARATORS = ",_٫٬،，﹐＿'’";

/**
 * Code point ranges [first, last] of the generic (script-independent) combining marks removed in
 * step 1: Combining Diacritical Marks (U+0300-036F), Extended (U+1AB0-1AFF), Supplement
 * (U+1DC0-1DFF), for Symbols (U+20D0-20FF) and Half Marks (U+FE20-FE2F), without the code points
 * NOTE_REMOVED_RANGES already holds (CGJ, U+1ABE, the enclosing marks). An "underlined" paste puts
 * U+0332 after every character (T-0322, RQ-0219 Q1). Migration 0101 holds the same list.
 */
export const NOTE_COMBINING_RANGES: readonly (readonly [number, number])[] = Object.freeze([
  [0x300, 0x34e],
  [0x350, 0x36f],
  [0x1ab0, 0x1abd],
  [0x1abf, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20dc],
  [0x20e1, 0x20e1],
  [0x20e5, 0x20ff],
  [0xfe20, 0xfe2f],
]);

/** Colon look-alikes folded to `:` (step 1): fullwidth, small, ratio, modifier letter colon. */
export const NOTE_COLONS = '：﹕∶꞉';
/** Vertical bar look-alikes folded to `|` (step 1): fullwidth, broken bar, divides, box lines. */
export const NOTE_BARS = '｜¦∣│┃';

const FOLD = new Map<string, string>();
for (const [first, last] of NOTE_REMOVED_RANGES)
  for (let c = first; c <= last; c += 1) FOLD.set(String.fromCodePoint(c), '');
for (const [first, last] of NOTE_COMBINING_RANGES)
  for (let c = first; c <= last; c += 1) FOLD.set(String.fromCodePoint(c), '');
for (const [first, value, count] of NOTE_DIGIT_FORMS)
  for (let k = 0; k < count; k += 1) FOLD.set(String.fromCodePoint(first + k), String(value + k));
for (const zero of UNICODE_DIGIT_ZEROS)
  for (let k = 0; k < 10; k += 1) FOLD.set(String.fromCodePoint(zero + k), String(k));
for (const c of NOTE_SPACES) FOLD.set(c, ' ');
for (const c of NOTE_DASHES) FOLD.set(c, '-');
for (const c of NOTE_DOTS) FOLD.set(c, '.');
for (const c of NOTE_SLASHES) FOLD.set(c, '/');
for (const c of NOTE_GROUP_SEPARATORS) FOLD.set(c, ',');
for (const c of NOTE_COLONS) FOLD.set(c, ':');
for (const c of NOTE_BARS) FOLD.set(c, '|');

/** Step 1a (migration 0101). */
export const NOTE_SPACE_RUN = ' {2,}';
/** Step 1b (migration 0099; ` ,` and ` , ` added by migration 0101). */
export const NOTE_GROUP_JOIN = '(?<=[0-9])(?:,| ,| , )(?=[0-9])';
/** Step 2a (migration 0101). */
export const NOTE_TIME =
  '(?<![0-9][:|.]?)(?:[01]?[0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?(?![:|.]?[0-9])';
/**
 * Step 2 patterns (migration 0098; `:` and `|` added to the touching-digit lookarounds by
 * migration 0101). PostgreSQL ARE and JS agree on them.
 */
export const NOTE_ISO_DATE =
  '(?<![0-9][-/.:| ]{0,3})(?:19|20)[0-9]{2}([-/.])(?:0?[1-9]|1[0-2])\\1(?:0?[1-9]|[12][0-9]|3[01])(?![-/.:| ]{0,3}[0-9])';
export const NOTE_DMY_DATE =
  '(?<![0-9][-/.:| ]{0,3})(?:0?[1-9]|[12][0-9]|3[01])([-/.])(?:0?[1-9]|[12][0-9]|3[01])\\1(?:(?:19|20)[0-9]{2}|[0-9]{2})(?![-/.:| ]{0,3}[0-9])';
/** Step 3 (`:` and `|` added by migration 0101). */
export const NOTE_NUMBER = '[0-9](?:[-/.:| ]{0,3}[0-9]){5,}';

const SPACE_RUN = new RegExp(NOTE_SPACE_RUN, 'g');
const GROUP_JOIN = new RegExp(NOTE_GROUP_JOIN, 'g');
const TIME = new RegExp(NOTE_TIME, 'g');
const ISO = new RegExp(NOTE_ISO_DATE, 'g');
const DMY = new RegExp(NOTE_DMY_DATE, 'g');
const NUMBER = new RegExp(NOTE_NUMBER);

/** Step 1 alone (for tests and diagnostics). */
export function foldNote(note: string): string {
  let out = '';
  for (const c of note) out += FOLD.get(c) ?? c;
  return out;
}

/** True when the note holds an account or phone number (6 or more digits, see above). */
export function noteHoldsNumber(note: string): boolean {
  const withoutDates = foldNote(note)
    .replace(SPACE_RUN, ' ')
    .replace(GROUP_JOIN, '.')
    .replace(TIME, 'x')
    .replace(ISO, 'x')
    .replace(DMY, 'x');
  return NUMBER.test(withoutDates);
}

/**
 * The documented accidental-paste scope (T-0334; T-0322 security review LOW-3 and INFO-4,
 * DL-1327, ADR-0129 amendment for T-0334): encodings that need deliberate typing and are accepted
 * on purpose. A clock time joins a number only when a digit touches it through `:`, `|` or `.`;
 * a time next to other digits through a space, `-` or `/` reads as a time, so the accounts below
 * get through. Colon look-alikes other than `：﹕∶꞉` (U+02D0 ː, U+02F8 ˸, U+05C3 ׃, U+205A ⁚)
 * are not folded, like `;` or `~`. Pinned as accepted (`false`) in NOTE_NUMBER_CASES, so the unit
 * test and the PostgreSQL parity test fail if either copy starts refusing them: tightening the
 * filter is then a visible decision with its own record.
 */
export const NOTE_ACCEPTED_ENCODING_CASES: readonly (readonly [string, false])[] = Object.freeze([
  ['12:34 56:78', false],
  ['Acct 12345 1:23', false],
  ['Account 12:34 56:78 confirmed.', false],
  ['Acct 12345 1:23 confirmed.', false],
  ['Account 12ː34ː56ː78 confirmed.', false],
  ['Account 12˸34˸56˸78 confirmed.', false],
  ['Account 12׃34׃56׃78 confirmed.', false],
  ['Account 12⁚34⁚56⁚78 confirmed.', false],
]);

/**
 * Cases both implementations must agree on (unit test here; parity with PostgreSQL in
 * packages/modules/email/src/security-notice-acknowledgement.db.test.ts). `true`: refused.
 */
export const NOTE_NUMBER_CASES: readonly (readonly [string, boolean])[] = Object.freeze([
  // T-0289 cases, unchanged.
  ['Called Jo, confirmed account 12345678 is theirs.', true],
  ['Phoned 0412 345 678 and they confirmed it.', true],
  ['BSB 062-000 confirmed by phone with Jo.', true],
  ['Phoned on 30/11/2026 at 2:15 pm; ext 204 confirmed.', false],
  ['Phoned them on the number on file.', false],
  ['Ref 12345 only.', false],
  // Re-review 2 bypasses (LOW-2).
  ['Account 123.456.78 confirmed.', true],
  ['Account 12/34/56/78 confirmed.', true],
  ['Account 12  34  56  78 confirmed.', true],
  ['Account １２３４５６７８ confirmed.', true],
  ['Account ٠١٢٣٤٥٦٧ confirmed.', true],
  ['Account ۰۱۲۳۴۵۶۷ confirmed.', true],
  ['Account १२३४५६७८ confirmed.', true],
  ['Account \u{1d7ce}\u{1d7cf}\u{1d7d0}\u{1d7d1}\u{1d7d2}\u{1d7d3} confirmed.', true],
  ['Phone 0412 345 678 confirmed.', true],
  ['BSB 062–000 confirmed.', true],
  ['Account 1234​5678 confirmed.', true],
  ['Account 12\n34\n56 confirmed.', true],
  ['Account 1 - 2 - 3 - 4 - 5 - 6 confirmed.', true],
  // A date that touches more digits is part of a number.
  ['Phone 04-12-26-37-89 confirmed.', true],
  ['Called 30/11/2026 1234 confirmed.', true],
  ['Account 12/34/5678 confirmed.', true],
  // Dates and short numbers pass.
  ['Phoned on 2026-11-30 and the supplier confirmed it.', false],
  ['Phoned on 30.11.2026 and the supplier confirmed it.', false],
  ['Phoned on 1/12/26 and the supplier confirmed it.', false],
  ['Letter dated 2026/11/30 matched the change.', false],
  ['Phoned on ２０２６-１１-３０ and they confirmed it.', false],
  ['Called Jo at 10.30 am, ext 204, ref 12345.', false],
  ['Between 2026-11-30 and 2026-12-01 we called twice.', false],
  // T-0315 (security review of T-0300/T-0304 LOW-A, RQ-0216): format characters, group
  // separators between digits and superscript, subscript or enclosed digits.
  ['Acct 12‎3456 confirmed.', true],
  ['Acct 12‏34‏56 confirmed.', true],
  ['Account ‫12‬34‮56‬78 confirmed.', true],
  ['Account ⁦12⁩34⁧56⁩ confirmed.', true],
  ['Account 12᠎34؜56 confirmed.', true],
  ['Account 12͏34͏56 confirmed.', true],
  ['Account 1️2️3️4️5️6 confirmed.', true],
  ['Account 1⃣2⃣3⃣4⃣5⃣6⃣ confirmed.', true],
  ['Account 12\u{e0020}34\u{e0101}56 confirmed.', true],
  ['Account 1٫2٫3٫4٫5٫6 confirmed.', true],
  ['Account 12٬345٬678 confirmed.', true],
  ['Account 12,345,678 confirmed.', true],
  ['Phone 0412_345_678 confirmed.', true],
  ["Account 12'345'678 confirmed.", true],
  ['Account １２，３４５，６７８ confirmed.', true],
  ['Account ¹²³⁴⁵⁶⁷⁸ confirmed.', true],
  ['Account ₀₄₁₂₃₄₅₆ confirmed.', true],
  ['Account ①②③④⑤⑥ confirmed.', true],
  ['Account ⑩⑪⑫ confirmed.', true],
  ['Account ❶❷❸➀➁➂ confirmed.', true],
  ['Account ⒈⒉⒊⒋⒌⒍ confirmed.', true],
  ['Account ⓵⓶⓷ ⓫ ㉑ confirmed.', true],
  // Prose with commas, short numbers, enclosed list markers and invisible marks still passes.
  ['Called on 30/11/2026, 10.30 am; ext 204.', false],
  ['Rang ext 204, 205 and 206 in turn.', false],
  ['Paid 12,345 on the invoice.', false],
  ['Step ① of ③ is done.', false],
  ["Jo's ½ hour call, ref 12345.", false],
  ['Confirmed with ‏Jo‎ on 1/12/26.', false],
  // T-0322 (T-0315 security review LOW-2, RQ-0219): combining marks, `:` and `|` separators,
  // space runs and spaced commas are caught; times, time ranges and a date with a time pass.
  ['BSB 062:000 acct 1234:5678', true],
  ['Account 12:34:56:78 confirmed.', true],
  ['Phone 0412:345:678 confirmed.', true],
  ['Account 12|34|56|78 confirmed.', true],
  ['Account | 1234 | 5678 | confirmed.', true],
  ['Account 12    34    56 confirmed.', true],
  ['Account 12\t\t\t\t34\t\t\t\t56 confirmed.', true],
  ['Account 12  -  34  -  56 confirmed.', true],
  ['Account 12 , 345 , 678 confirmed.', true],
  ['Account 12 ,345 ,678 confirmed.', true],
  ['1̲2̲3̲4̲5̲6̲', true],
  ['1́2́3́4́5́6́', true],
  ['0̲4̲1̲2̲ ̲3̲4̲5̲', true],
  ['Account 1᪰2᷀3⃐4︠5ͯ6 confirmed.', true],
  ['Account １２：３４：５６：７８ confirmed.', true],
  ['Account 12∶34꞉56﹕78 confirmed.', true],
  ['Account 12｜34¦56∣78│90┃12 confirmed.', true],
  ['Called Jo at 10:30, ext 204.', false],
  ['Called 10:30-11:45 on 30/11/2026.', false],
  ['Called 10:30–11:45, then 14:00 - 14:20.', false],
  ['Phoned on 30/11/2026 10:30 and they confirmed it.', false],
  ['Phoned on 2026-11-30 10:30:15 and they confirmed it.', false],
  ['Called at 9:05 am and 2:15 pm; ext 204.', false],
  ['Ref: 12345 | status: confirmed.', false],
  ['Café owner Jó confirmed on 1/12/26.', false],
  // Deliberately not caught (ADR-0129 amendment T-0322, RQ-0219 Q5): numerals that are not
  // decimal digits (CJK, Kharoshthi, Roman). Pinned so a change is a visible decision.
  ['Account 一二三四五六 confirmed.', false],
  ['Account \u{10a40}\u{10a41}\u{10a42}\u{10a43}\u{10a40}\u{10a41} confirmed.', false],
  ['Account ⅠⅡⅢⅣⅤⅥ confirmed.', false],
  // Six digits written exactly as a valid clock time (HH:MM:SS) read as a time.
  ['Account 12:34:56 confirmed.', false],
  ['Account 24:34:56 confirmed.', true],
  // T-0334: the documented accidental-paste scope (see NOTE_ACCEPTED_ENCODING_CASES).
  ...NOTE_ACCEPTED_ENCODING_CASES,
]);
