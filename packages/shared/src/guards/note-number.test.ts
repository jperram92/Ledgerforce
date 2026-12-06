/**
 * SS-PLAT-264 (T-0304 LOW-2, security re-review 2 of T-0289, RQ-0214 Q2, DL-1263): an
 * acknowledgement note may not hold an account or phone number. Six or more digits — any Unicode
 * decimal digits — joined by up to three spaces, hyphens, dots or slashes (Unicode spaces and
 * dashes included) are refused; a date (ISO or day/month/year) that does not touch more digits is
 * not a number. The database (migration 0098) mirrors this exactly: NOTE_NUMBER_CASES is run
 * through both in packages/modules/email/src/security-notice-acknowledgement.db.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { NOTE_NUMBER_CASES, UNICODE_DIGIT_ZEROS, noteHoldsNumber } from './note-number.ts';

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
