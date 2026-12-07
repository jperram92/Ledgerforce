/**
 * SS-PLAT-264 (T-0304 LOW-2, security re-review 2 of T-0289, RQ-0214 Q2, DL-1263): an
 * acknowledgement note may not hold an account or phone number. Six or more digits — any Unicode
 * decimal digits — joined by up to three spaces, hyphens, dots or slashes (Unicode spaces and
 * dashes included) are refused; a date (ISO or day/month/year) that does not touch more digits is
 * not a number. The database (migration 0098) mirrors this exactly: NOTE_NUMBER_CASES is run
 * through both in packages/modules/email/src/security-notice-acknowledgement.db.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  NOTE_BARS,
  NOTE_COLONS,
  NOTE_COMBINING_RANGES,
  NOTE_DASHES,
  NOTE_DIGIT_FORMS,
  NOTE_DOTS,
  NOTE_ACCEPTED_ENCODING_CASES,
  NOTE_GROUP_SEPARATORS,
  NOTE_NUMBER_CASES,
  NOTE_REMOVED_RANGES,
  NOTE_SLASHES,
  NOTE_SPACES,
  UNICODE_DIGIT_ZEROS,
  foldNote,
  noteHoldsNumber,
} from './note-number.ts';

describe('SS-PLAT-264 the note number filter [T-0304]', () => {
  it('SS-PLAT-264 refuses the bypasses found by re-review 2 and keeps refusing the old cases [T-0304]', () => {
    for (const note of [
      'Called Jo, confirmed account 12345678 is theirs.',
      'Phoned 0412 345 678 and they confirmed it.',
      'BSB 062-000 confirmed by phone with Jo.',
      'Account 123.456.78 confirmed.',
      'Account 12/34/56/78 confirmed.',
      'Account 12  34  56  78 confirmed.',
      'Account １２３４５６７８ confirmed.',
      'Account ٠١٢٣٤٥٦٧ confirmed.',
      'Account ۰۱۲۳۴۵۶۷ confirmed.',
      'Account १२३४५६७८ confirmed.',
      'Phone 0412 345 678 confirmed.',
      'BSB 062–000 confirmed.',
      'Account 1234​5678 confirmed.',
      'Account 12\n34\n56 confirmed.',
      'Phone 04-12-26-37-89 confirmed.',
      'Called 30/11/2026 1234 confirmed.',
    ]) {
      expect(noteHoldsNumber(note), note).toBe(true);
    }
  });

  it('SS-PLAT-264 accepts dates (ISO and day/month/year), times and short numbers [T-0304]', () => {
    for (const note of [
      'Phoned on 30/11/2026 at 2:15 pm; ext 204 confirmed.',
      'Phoned on 2026-11-30 and the supplier confirmed it.',
      'Phoned on 30.11.2026 and the supplier confirmed it.',
      'Phoned on 1/12/26 and the supplier confirmed it.',
      'Letter dated 2026/11/30 matched the change.',
      'Phoned on ２０２６-１１-３０ and they confirmed it.',
      'Called Jo at 10.30 am, ext 204, ref 12345.',
      'Phoned them on the number on file.',
    ]) {
      expect(noteHoldsNumber(note), note).toBe(false);
    }
  });

  it('SS-PLAT-264 the shared case list agrees with the function (the db parity test uses it) [T-0304]', () => {
    expect(NOTE_NUMBER_CASES.length).toBeGreaterThan(20);
    for (const [note, holds] of NOTE_NUMBER_CASES) expect(noteHoldsNumber(note), note).toBe(holds);
  });

  it('SS-PLAT-264 the digit table holds every Unicode decimal digit this runtime knows [T-0304]', () => {
    const zeros: number[] = [];
    for (let c = 1; c <= 0x10ffff; c += 1) {
      if (/\p{Nd}/u.test(String.fromCodePoint(c)) && !/\p{Nd}/u.test(String.fromCodePoint(c - 1)))
        zeros.push(c);
    }
    // Runs of ten that follow each other directly (U+1D7CE..U+1D7FF) start every ten code points.
    const all = UNICODE_DIGIT_ZEROS.flatMap((z) =>
      Array.from({ length: 10 }, (_, k) => String.fromCodePoint(z + k)),
    );
    expect(all.every((ch) => /\p{Nd}/u.test(ch))).toBe(true);
    let count = 0;
    for (let c = 0; c <= 0x10ffff; c += 1) if (/\p{Nd}/u.test(String.fromCodePoint(c))) count += 1;
    expect(all.length).toBe(count);
    expect(zeros.every((z) => UNICODE_DIGIT_ZEROS.includes(z))).toBe(true);
  });
});

/** Every code point of [lo, hi] ranges. */
function expand(ranges: readonly (readonly [number, number])[]): number[] {
  return ranges.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, k) => lo + k));
}

describe('SS-PLAT-268 the note filter removes format characters and folds separators and digit forms [T-0315]', () => {
  it('SS-PLAT-268 refuses each bypass string of the review (LOW-A) [T-0315]', () => {
    for (const note of [
      'Acct 12‎3456',
      'Acct 12‏3456',
      '12‪34‫56‬78‭90‮12',
      '12⁦34⁧56⁨78⁩',
      '12᠎3456',
      '12͏3456',
      '12︀3456',
      '12️3456',
      '1٫2٫3٫4٫5٫6',
      '1٬2٬3٬4٬5٬6',
      '12,345,678',
      '0412_345_678',
      '¹²³⁴⁵⁶⁷⁸',
      '①②③④⑤⑥⑦⑧',
    ]) {
      expect(noteHoldsNumber(note), JSON.stringify(note)).toBe(true);
    }
  });

  it('SS-PLAT-268 every Unicode format character (Cf), default-ignorable code point and enclosing mark this runtime knows is removed [T-0315]', () => {
    const removed = new Set(expand(NOTE_REMOVED_RANGES));
    const known = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Me}]/u;
    for (let c = 0; c <= 0x10ffff; c += 1) {
      const ch = String.fromCodePoint(c);
      if (known.test(ch)) expect(removed.has(c), c.toString(16)).toBe(true);
    }
    // Nothing else is removed (an older runtime may not know a newer character: unassigned).
    for (const c of removed)
      expect(
        /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Me}\p{Cn}]/u.test(String.fromCodePoint(c)),
      ).toBe(true);
    for (const c of removed) expect(foldNote(`1${String.fromCodePoint(c)}2`)).toBe('12');
  });

  it('SS-PLAT-268 every superscript, subscript, circled or parenthesised digit form folds to its digits [T-0315]', () => {
    const forms = new Map<number, string>();
    for (const [first, value, count] of NOTE_DIGIT_FORMS)
      for (let k = 0; k < count; k += 1) forms.set(first + k, String(value + k));
    // Every "other number" whose compatibility form is digits (with a bracket, stop or comma).
    for (let c = 0; c <= 0x10ffff; c += 1) {
      const ch = String.fromCodePoint(c);
      if (!/\p{No}/u.test(ch)) continue;
      const m = /^\(?([0-9]+)[).,]?$/.exec(ch.normalize('NFKC'));
      if (m) expect(forms.get(c), c.toString(16)).toBe(m[1]);
    }
    for (const [c, digits] of forms) {
      expect(/[\p{No}\p{Cn}]/u.test(String.fromCodePoint(c)), c.toString(16)).toBe(true);
      expect(foldNote(String.fromCodePoint(c))).toBe(digits);
    }
    // The enclosed digits without a compatibility form are in the table too.
    for (const s of ['⓿', '⓵', '⓾', '⓫', '⓴', '❶', '❿', '➀', '➉', '➊', '➓', '🄋', '🄌'])
      expect(foldNote(s), s).toMatch(/^[0-9]+$/);
    expect(foldNote('⓾⓴❿➉➓🄌')).toBe('10201010100');
  });

  it('SS-PLAT-268 group separators join digits only directly between two digits [T-0315]', () => {
    for (const c of [',', '_', '٫', '٬', '،', '，', '﹐', '＿', "'", '’'])
      expect(foldNote(`1${c}2`), JSON.stringify(c)).toBe('1,2');
    expect(noteHoldsNumber('123, 456')).toBe(false);
    expect(noteHoldsNumber('123,456')).toBe(true);
  });

  it('SS-PLAT-268 the folding tables do not overlap [T-0315]', () => {
    const seen = new Map<number, string>();
    const add = (c: number, table: string) => {
      expect(seen.get(c), `${c.toString(16)} in ${table}`).toBeUndefined();
      seen.set(c, table);
    };
    for (const c of expand(NOTE_REMOVED_RANGES)) add(c, 'removed');
    for (const c of expand(NOTE_COMBINING_RANGES)) add(c, 'combining');
    for (const [first, , count] of NOTE_DIGIT_FORMS)
      for (let k = 0; k < count; k += 1) add(first + k, 'digit forms');
    for (const z of UNICODE_DIGIT_ZEROS) for (let k = 0; k < 10; k += 1) add(z + k, 'digits');
    for (const [name, s] of Object.entries({
      NOTE_SPACES,
      NOTE_DASHES,
      NOTE_DOTS,
      NOTE_SLASHES,
      NOTE_GROUP_SEPARATORS,
      NOTE_COLONS,
      NOTE_BARS,
    }))
      for (const ch of s) add(ch.codePointAt(0) ?? -1, name);
  });
});

/** Underline (U+0332) after every character, as a plain-text "underlined" paste produces. */
const underline = (s: string): string => [...s].map((ch) => `${ch}̲`).join('');

describe('SS-PLAT-286 the note filter catches combining marks, : and | separators, space runs and spaced commas [T-0322]', () => {
  it('SS-PLAT-286 refuses each LOW-2 string of the T-0315 review and their look-alikes [T-0322]', () => {
    for (const note of [
      'BSB 062:000 acct 1234:5678',
      'Account 12:34:56:78 confirmed.',
      'Phone 0412:345:678 confirmed.',
      'Account 12|34|56|78 confirmed.',
      'Account | 1234 | 5678 | confirmed.',
      'Account 12    34    56 confirmed.',
      'Account 12\t\t\t\t34\t\t\t\t56 confirmed.',
      'Account 12  -  34  -  56 confirmed.',
      'Account 12 , 345 , 678 confirmed.',
      'Account 12 ,345 ,678 confirmed.',
      '1̲2̲3̲4̲5̲6̲',
      '1́2́3́4́5́6́',
      '1̶2̶3̶4̶5̶6̶',
      `Account ${underline('0412 345 678')} confirmed.`,
      'Account 1᪰2᷀3⃐4︠5ͯ6 confirmed.',
      'Account １２：３４：５６：７８ confirmed.',
      'Account 12∶34꞉56﹕78 confirmed.',
      'Account 12｜34¦56∣78│90┃12 confirmed.',
    ]) {
      expect(noteHoldsNumber(note), JSON.stringify(note)).toBe(true);
    }
  });

  it('SS-PLAT-286 times, time ranges, a date with a time, lists and accented prose still pass [T-0322]', () => {
    for (const note of [
      'Called Jo at 10:30, ext 204.',
      'Called 10:30-11:45 on 30/11/2026.',
      'Called 10:30–11:45, then 14:00 - 14:20.',
      'Phoned on 30/11/2026 10:30 and they confirmed it.',
      'Phoned on 2026-11-30 10:30:15 and they confirmed it.',
      'Called at 9:05 am and 2:15 pm; ext 204.',
      'Rang ext 204, 205 and 206 in turn.',
      'Ref: 12345 | status: confirmed.',
      'Café owner Jó confirmed on 1/12/26.',
      'Steps: 1 | 2 | 3 done.',
    ]) {
      expect(noteHoldsNumber(note), JSON.stringify(note)).toBe(false);
    }
  });

  it('SS-PLAT-286 every mark of the five generic combining blocks is removed, and nothing else [T-0322]', () => {
    const removed = new Set([...expand(NOTE_REMOVED_RANGES), ...expand(NOTE_COMBINING_RANGES)]);
    for (const [lo, hi] of [
      [0x300, 0x36f],
      [0x1ab0, 0x1aff],
      [0x1dc0, 0x1dff],
      [0x20d0, 0x20ff],
      [0xfe20, 0xfe2f],
    ] as const)
      for (let c = lo; c <= hi; c += 1) expect(removed.has(c), c.toString(16)).toBe(true);
    for (const c of expand(NOTE_COMBINING_RANGES)) {
      const ch = String.fromCodePoint(c);
      expect(/[\p{Mn}\p{Cn}]/u.test(ch), c.toString(16)).toBe(true);
      expect(foldNote(`1${ch}2`), c.toString(16)).toBe('12');
    }
  });

  it('SS-PLAT-286 colon and bar look-alikes fold to : and | [T-0322]', () => {
    for (const c of NOTE_COLONS) expect(foldNote(`1${c}2`), JSON.stringify(c)).toBe('1:2');
    for (const c of NOTE_BARS) expect(foldNote(`1${c}2`), JSON.stringify(c)).toBe('1|2');
    expect([...NOTE_COLONS].length).toBe(4);
    expect([...NOTE_BARS].length).toBe(5);
  });

  it('SS-PLAT-286 a six-digit number written exactly as a clock time HH:MM:SS passes (documented limit) [T-0322]', () => {
    expect(noteHoldsNumber('Account 12:34:56 confirmed.')).toBe(false);
    expect(noteHoldsNumber('Account 12:34:56:78 confirmed.')).toBe(true);
    expect(noteHoldsNumber('Account 24:34:56 confirmed.')).toBe(true);
  });

  it('SS-PLAT-286 non-decimal numerals stay out of scope (ADR-0129 amendment, RQ-0219 Q5) [T-0322]', () => {
    for (const note of [
      'Account 一二三四五六 confirmed.',
      'Account \u{10a40}\u{10a41}\u{10a42}\u{10a43}\u{10a40}\u{10a41} confirmed.',
      'Account ⅠⅡⅢⅣⅤⅥ confirmed.',
    ]) {
      expect(noteHoldsNumber(note), JSON.stringify(note)).toBe(false);
    }
  });
});

describe('SS-PLAT-292 the documented accidental-paste scope is pinned [T-0334]', () => {
  it('SS-PLAT-292 time-shaped groups next to digits and unfolded colon look-alikes are accepted, and are in the shared case list [T-0334]', () => {
    expect(NOTE_ACCEPTED_ENCODING_CASES.map(([note]) => note)).toEqual(
      expect.arrayContaining([
        '12:34 56:78',
        'Acct 12345 1:23',
        'Account 12ː34ː56ː78 confirmed.',
        'Account 12˸34˸56˸78 confirmed.',
        'Account 12׃34׃56׃78 confirmed.',
        'Account 12⁚34⁚56⁚78 confirmed.',
      ]),
    );
    for (const pinned of NOTE_ACCEPTED_ENCODING_CASES) {
      expect(NOTE_NUMBER_CASES, pinned[0]).toContainEqual(pinned);
      expect(noteHoldsNumber(pinned[0]), pinned[0]).toBe(false);
    }
  });
});
