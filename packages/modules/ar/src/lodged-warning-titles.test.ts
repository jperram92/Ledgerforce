/**
 * T-0464 accounting re-review 4 u2 (DL-1840): every lodged-BAS warning code the server sends has a
 * heading on the BAS page and is in the page client's code list, so no warning shows without a
 * heading. Reads the web sources as text (the web app does not depend on this module).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LODGED_BAS_WARNING_CODES } from './single-supply-bas.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', '..', 'apps', 'web', 'src', 'reports');
const read = (f: string) => readFileSync(join(WEB, f), 'utf8');

describe('SS-PLAT-561: every lodged-BAS warning has a heading on the page [T-0464 re-review 4 u2]', () => {
  it('each code is in the client list and has a non-empty heading in LODGED_TITLES', () => {
    const client = read('client.ts');
    const union = /export interface LodgedBasWarning[^{]*\{\s*code:([^;]+);/.exec(client)?.[1] ?? '';
    const page = read('BasPreparationPage.tsx');
    const titles = /const LODGED_TITLES[^{]*\{([\s\S]*?)\n\};/.exec(page)?.[1] ?? '';
    const missing = LODGED_BAS_WARNING_CODES.filter(
      (code) =>
        !union.includes(`'${code}'`) ||
        !new RegExp(`\\b${code}:\\s*\\n?\\s*'[^']+'`).test(titles),
    );
    expect(missing).toEqual([]);
  });
});
