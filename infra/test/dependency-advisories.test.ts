/**
 * T-0316: the seroval that apps/web actually loads (through @tanstack/react-router →
 * @tanstack/router-core, pinned by the root pnpm.overrides) has the fixes for GHSA-9wx9-5pv9-3349
 * (fixed 1.6.10: `<` in a RegExp source written unescaped) and GHSA-f86p-h4j2-7qgj (fixed 1.6.11:
 * a typed array's own `constructor` property written as code). Proofs of concept from the
 * advisories. LedgerForce's web is a client-only SPA and never calls the router's SSR serializer
 * (router-core imports seroval only under dist/esm/ssr), so neither was reachable (DL-1291); this
 * test pins the fixed version for the day a server-rendered path appears.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const webPkg = fileURLToPath(new URL('../../apps/web/package.json', import.meta.url));
const routerPkg = createRequire(webPkg).resolve('@tanstack/react-router/package.json');
const corePkg = createRequire(routerPkg).resolve('@tanstack/router-core/package.json');
const fromCore = createRequire(corePkg);
const seroval = fromCore('seroval') as { serialize: (v: unknown) => string };

describe('seroval as loaded by the web router', () => {
  it('SS-PLAT-276 GHSA-9wx9-5pv9-3349: a RegExp source never puts a raw "<" into serialized output', () => {
    const out = seroval.serialize(new RegExp('<!--<script>alert(1)</script>'));
    expect(out).not.toContain('<');
  });

  it("SS-PLAT-276 GHSA-f86p-h4j2-7qgj: a typed array's own constructor property is not written as code", () => {
    const a = new Uint8Array([1, 2]);
    Object.defineProperty(a, 'constructor', { value: { name: 'globalThis.pwned=1,Uint8Array' } });
    const out = seroval.serialize(a);
    expect(out).not.toContain('pwned');
    expect(out.startsWith('new Uint8Array(')).toBe(true);
  });
});
