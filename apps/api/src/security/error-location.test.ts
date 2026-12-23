/**
 * T-0478 (T-0458 security review L4, DL-1721): the redacted line for an unexpected error adds where
 * it was raised, as up to two application stack frames `path:line`, and the constraint name of a
 * database error on one of our schemas. A path or line never carries request data: frames are read
 * only after the error's own header (`<name>: <message>`, which may hold request text and fake
 * frames), only under the application root, and only through a strict path pattern.
 *
 * SS-PLAT-460 (extended by T-0478, unit part).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { errorConstraint, errorLocation } from './redacting-exception.filter.ts';

const ROOT = '/app';
const RAW = ['company', '0190aaaa', 'beef', 'amount', '123.45'].join(' ');

const withStack = (e: Error, frames: string[]) => {
  e.stack = [String(e), ...frames.map((f) => `    at ${f}`)].join('\n');
  return e;
};

describe('SS-PLAT-460 T-0478 errorLocation', () => {
  it('names the first two application frames as path:line, skipping node_modules and node internals', () => {
    const e = withStack(new TypeError(RAW), [
      'Object.parse (node:internal/x:1:2)',
      'readTotals (/app/node_modules/.pnpm/pkg/index.js:10:3)',
      'InvoicesService.total (/app/packages/modules/ar/src/invoices.ts:120:15)',
      'async InvoicesController.get (file:///app/apps/api/src/ar/invoices.controller.ts:44:7)',
      '/app/apps/api/src/app.ts:9:1',
    ]);
    expect(errorLocation(e, ROOT)).toEqual([
      'packages/modules/ar/src/invoices.ts:120',
      'apps/api/src/ar/invoices.controller.ts:44',
    ]);
  });

  it('keeps built-image frames (dist .js) useful', () => {
    const e = withStack(new Error('x'), ['f (/app/apps/api/dist/ar/invoices.controller.js:31:9)']);
    expect(errorLocation(e, ROOT)).toEqual(['apps/api/dist/ar/invoices.controller.js:31']);
  });

  it('never reads frames out of the message, and drops frames outside the root or off-pattern', () => {
    const forged = new Error(`${RAW}\n    at /app/apps/api/src/${RAW.replace(/ /g, '_')}.ts:1:1`);
    // Its real frames are outside /app; the forged one sits in the message and is never read.
    expect(errorLocation(forged, ROOT)).toEqual([]);
    const e = withStack(new Error(RAW), [
      'eval (eval at f (/app/apps/api/src/x.ts:1:2), <anonymous>:1:1)',
      'g (/tmp/apps/api/src/y.ts:2:2)',
      'h (/app/apps/../etc/z.ts:3:3)',
      'i (/app/apps/api/src/a b.ts:4:4)',
      'j (/app/scripts/k.ts:5:5)',
    ]);
    expect(errorLocation(e, ROOT)).toEqual([]);
    // A header that no longer matches the stack (message changed later): no frames at all.
    const changed = withStack(new Error('before'), ['f (/app/apps/api/src/x.ts:1:1)']);
    changed.message = RAW;
    expect(errorLocation(changed, ROOT)).toEqual([]);
    expect(errorLocation(RAW, ROOT)).toEqual([]);
    expect(errorLocation({ stack: RAW }, ROOT)).toEqual([]);
  });

  it('a real error raised here is located in this file', () => {
    const at = errorLocation(new Error(RAW));
    expect(at[0]).toMatch(/^apps\/api\/src\/security\/error-location\.test\.ts:\d+$/);
  });
});

describe('SS-PLAT-460 T-0478 errorConstraint', () => {
  it('names a constraint on our schemas only, through a strict pattern', () => {
    const pg = (o: Record<string, unknown>) =>
      Object.assign(new Error(RAW), { name: 'error', ...o });
    expect(
      errorConstraint(pg({ code: '23505', schema: 'app', constraint: 'invoice_number_uq' })),
    ).toBe('invoice_number_uq');
    expect(
      errorConstraint(pg({ code: '23503', schema: 'audit', constraint: 'audit_event_fk' })),
    ).toBe('audit_event_fk');
    expect(
      errorConstraint(pg({ code: '23505', schema: 'pgboss', constraint: 'job_pkey' })),
    ).toBeNull();
    expect(errorConstraint(pg({ code: '23505', constraint: 'invoice_number_uq' }))).toBeNull();
    expect(errorConstraint(pg({ code: '23505', schema: 'app', constraint: RAW }))).toBeNull();
    expect(errorConstraint(RAW)).toBeNull();
  });
});

describe('SS-PLAT-460 T-0478 the built image maps locations to the source', () => {
  it('the api image and `pnpm start` run node with --enable-source-maps (dist .js lines become src .ts lines)', () => {
    const dockerfile = readFileSync(
      new URL('../../../../infra/docker/Dockerfile', import.meta.url),
      'utf8',
    );
    const api = dockerfile.slice(dockerfile.indexOf('AS api\n'));
    expect(
      api.slice(0, api.indexOf('\nFROM ') === -1 ? undefined : api.indexOf('\nFROM ')),
    ).toContain('CMD ["node", "--enable-source-maps", "apps/api/dist/main.js"]');
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['start']).toBe('node --enable-source-maps dist/main.js');
  });
});
