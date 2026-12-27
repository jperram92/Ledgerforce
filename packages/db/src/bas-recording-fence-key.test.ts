/**
 * T-0482 (DL-1769): the BAS recording fence key is built in one place. A recorder or writer that
 * locks the key text by itself (as `recordBasLodgement` did with raw SQL before the tenant was
 * added) would lock something nobody else holds, and the fence would stop working without any
 * other test noticing. So the key's text may appear in product code only in
 * packages/db/src/bas-recording-fence.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
// Built from parts so this file does not hold the text it looks for.
const KEY = ['lf', 'bas-lodgement:'].join('.');
const HOME = 'packages/db/src/bas-recording-fence.ts';

/** Product source files: .ts/.tsx/.sql under packages and apps, without tests, fixtures or builds. */
function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'coverage', 'testing', 'test', 'tests'].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(ts|tsx|sql)$/.test(e.name) && !/\.(test|spec|itest)\.tsx?$/.test(e.name)) yield p;
  }
}

describe('SS-PLAT-537 the fence key is built only in @ledgerforce/db [T-0482]', () => {
  it('SS-PLAT-537: the key text appears in product code only in bas-recording-fence.ts', () => {
    const found: string[] = [];
    for (const top of ['packages', 'apps']) {
      for (const f of sources(join(ROOT, top))) {
        if (readFileSync(f, 'utf8').includes(KEY)) found.push(relative(ROOT, f));
      }
    }
    expect(found).toEqual([HOME]);
  });
});
