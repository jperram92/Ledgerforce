/**
 * SS-PLAT-453 (T-0462, DL-1644, RQ-0250 addendum A3 finding 4; T-0441 security review L-2): a
 * return path is accepted only when the browser resolves it to a same-origin page whose pathname
 * does not start with `//`. Besides the T-0441 cases, `//` anywhere and dot segments (`.`, `..`
 * and the WHATWG `%2e` spellings) are refused, because `/..//evil.example` resolves to
 * `https://<lf>//evil.example`. The web copy (apps/web/src/return-to.ts) must decide every input
 * the same way.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sameOriginReturnPath as webSameOriginReturnPath } from '../../../web/src/return-to.ts';
import { RETURN_TO, sameOriginReturnPath } from './return-to.ts';

const ORIGIN = 'https://lf.example';
const INVOICE =
  '/sales/invoices/01900000-0000-7000-8000-000000044101?company_id=01900000-0000-7000-8000-000000044102';

describe('SS-PLAT-453 the return path refuses dot segments and `//` [T-0462]', () => {
  it('SS-PLAT-453 keeps ordinary same-origin paths', () => {
    for (const ok of [
      '/',
      INVOICE,
      '/sales/invoices',
      '/a/b?c=d&e=%2F',
      '/a.b/c..d/.e/f.',
      '/a/...',
      '/reports/gl-detail?from=2026-11-01&to=2026-11-30',
      '/a?x=..',
      '/a?x=./b',
    ]) {
      expect(sameOriginReturnPath(ok), ok).toBe(ok);
    }
  });

  it('SS-PLAT-453 refuses `//` anywhere and dot segments in every WHATWG spelling (L-2)', () => {
    for (const bad of [
      '/..//evil.example',
      '/.//evil.example',
      '/%2e%2e//evil.example',
      '/%2E.//evil.example',
      '/a//b',
      '/a/b//',
      '/a?x=//evil.example',
      '/..',
      '/.',
      '/a/..',
      '/a/../b',
      '/a/./b',
      '/a/%2e/b',
      '/a/%2E%2e/b',
      '/a/.%2e/b',
      '/a/%2e./b',
      '/a/..?x=1',
      '/a/.?x=1',
    ]) {
      expect(sameOriginReturnPath(bad), bad).toBeNull();
    }
  });

  it('SS-PLAT-453 fuzz: every accepted value resolves to this origin, unchanged, with no `//` pathname', () => {
    const alphabet = ['/', '.', '%', '2', 'e', 'E', 'a', '?', '\\', ':', '@', '#', ' ', 'f'];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...alphabet), { maxLength: 14 }).map((cs) => `/${cs.join('')}`),
        (candidate) => {
          const accepted = sameOriginReturnPath(candidate);
          if (accepted === null) return;
          const url = new URL(accepted, ORIGIN);
          expect(url.origin, candidate).toBe(ORIGIN);
          expect(url.pathname.startsWith('//'), candidate).toBe(false);
          // No dot segment was removed: the browser's path is the one that was checked.
          const emptyQuery = accepted.indexOf('?') === accepted.length - 1;
          expect(url.pathname + url.search, candidate).toBe(
            emptyQuery ? accepted.slice(0, -1) : accepted,
          );
        },
      ),
      { numRuns: 5000, seed: 462 },
    );
  });

  it('SS-PLAT-453 the web copy decides every input like the API', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc
            .array(fc.constantFrom('/', '.', '%2e', '%2E', 'a', '?', '\\', '#', '='), {
              maxLength: 12,
            })
            .map((cs) => `/${cs.join('')}`),
        ),
        (candidate) => {
          expect(webSameOriginReturnPath(candidate), candidate).toBe(
            sameOriginReturnPath(candidate),
          );
        },
      ),
      { numRuns: 5000, seed: 4620 },
    );
  });

  it('SS-PLAT-453 the step-up route uses the same rule (RETURN_TO)', () => {
    expect(RETURN_TO.test('/..//evil.example')).toBe(false);
    expect(RETURN_TO.test(INVOICE)).toBe(true);
  });
});
