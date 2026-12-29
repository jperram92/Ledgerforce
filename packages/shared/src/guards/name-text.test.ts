/**
 * Company names refuse control and text-direction characters (T-0516 security review I-1):
 * one check for POST /companies and PUT /setup/company.
 */
import { describe, expect, it } from 'vitest';
import { nameTextProblem } from './name-text.ts';

const ch = (cp: number) => String.fromCodePoint(cp);

describe('nameTextProblem [T-0516 I-1]', () => {
  it('accepts ordinary names, accents, other scripts and punctuation', () => {
    for (const n of [
      'Harbour Co Pty Ltd',
      'Café Société & Sons (Aust.) Pty Ltd',
      'Nguyễn Trading',
      'شركة المرفأ',
      'O’Brien <Holdings>',
      `Ma${ch(0x200d)}ri`, // a zero-width joiner some scripts need stays allowed
    ])
      expect(nameTextProblem(n), n).toBeNull();
  });

  it('refuses control characters (C0, DEL, C1), line breaks and text-direction characters', () => {
    for (const cp of [
      0x00, 0x07, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9f, 0x061c, 0x200e, 0x200f, 0x2028, 0x2029,
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff,
    ]) {
      const p = nameTextProblem(`Harbour${ch(cp)}Co`);
      expect(p, cp.toString(16)).toBe(
        'may not contain control characters, line breaks or text-direction characters',
      );
    }
  });
});
