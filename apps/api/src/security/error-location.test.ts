/**
 * T-0478 (T-0458 security review L4, DL-1723): the redacted line for an unexpected error adds where
 * it was raised, as up to two application stack frames `path:line`, and the constraint name of a
 * database error on one of our schemas. A path or line never carries request data: frames are read
 * only after the error's own header (`<name>: <message>`, which may hold request text and fake
 * frames), only under the application root, and only through a strict path pattern.
 *
 * T-0486 security review L1 and L2 (DL-1731): `errorLocation` never throws (a malformed `%` in a
 * `file://` frame, a throwing `stack` getter), and a frame counts only for a file that exists under
 * the root with at least that many lines, without `.` or `..` segments, so a frame forged in a
 * message that was cut back after the stack was built names nothing.
 *
 * SS-PLAT-460 (extended by T-0478 and T-0486 review, unit part). The application root is a
 * temporary folder holding the files the frames name; it is removed afterwards.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  errorConstraint,
  errorLocation,
  unexpectedErrorLine,
} from './redacting-exception.filter.ts';

let ROOT = '/app';
/** Files the frames name, with their line counts. */
const FILES: Record<string, number> = {
  'packages/modules/ar/src/invoices.ts': 200,
  'apps/api/src/ar/invoices.controller.ts': 60,
  'apps/api/src/app.ts': 20,
  'apps/api/dist/ar/invoices.controller.js': 40,
  'apps/api/src/x.ts': 5,
  'apps/secret/x.ts': 5,
  'scripts/k.ts': 10,
};
beforeAll(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'lf-t0486-root-'));
  for (const [rel, n] of Object.entries(FILES)) {
    mkdirSync(dirname(join(ROOT, rel)), { recursive: true });
    writeFileSync(join(ROOT, rel), 'x\n'.repeat(n - 1) + 'x');
  }
});
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});
const RAW = ['company', '0190aaaa', 'beef', 'amount', '123.45'].join(' ');

const withStack = (e: Error, frames: string[]) => {
  e.stack = [String(e), ...frames.map((f) => `    at ${f.replaceAll('/app/', `${ROOT}/`)}`)].join(
    '\n',
  );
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
    const forged = new Error(`${RAW}\n    at ${ROOT}/apps/api/src/x.ts:1:1`);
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

  it('T-0486 review L1: never throws — a malformed % in a file:// frame or a throwing stack getter gives no location', () => {
    const e = withStack(new Error('x'), [
      `f (file://${'/app/'}apps/api/src/a%E0%A4%A.ts:1:1)`,
      'g (/app/apps/api/src/x.ts:2:1)',
    ]);
    expect(() => errorLocation(e, ROOT)).not.toThrow();
    expect(errorLocation(e, ROOT)).toEqual([]);
    const getter = new Error('x');
    Object.defineProperty(getter, 'stack', {
      get() {
        throw new Error(RAW);
      },
    });
    expect(errorLocation(getter, ROOT)).toEqual([]);
    // The redacted line is still logged, with no location.
    expect(unexpectedErrorLine(e, undefined)).toBe('unexpected error Error on - - (request -)');
    expect(unexpectedErrorLine(getter, undefined)).toBe(
      'unexpected error Error on - - (request -)',
    );
  });

  it('T-0486 review L2: a frame forged in a message that was cut back after the stack was built names nothing', () => {
    const secret = `apps/api/src/SECRET_${RAW.replace(/[ .]/g, '_')}.ts`;
    const e = new Error(`x\n    at f (${ROOT}/${secret}:1:1)`);
    void e.stack;
    e.message = 'x';
    expect(errorLocation(e, ROOT)).toEqual([]);
    // A forged frame naming a real file but a line past its end, and `.` segments, count neither.
    const past = withStack(new Error('x'), [
      'f (/app/apps/api/src/x.ts:1234567:1)',
      'g (/app/apps/./secret/x.ts:1:1)',
      'h (/app/apps/secret/./x.ts:1:1)',
    ]);
    expect(errorLocation(past, ROOT)).toEqual([]);
    // The same file within its length still counts.
    expect(
      errorLocation(withStack(new Error('x'), ['f (/app/apps/api/src/x.ts:5:1)']), ROOT),
    ).toEqual(['apps/api/src/x.ts:5']);
  });

  it('T-0486 re-review 1 R4 (DL-1748): only the first 50 frames are looked at', () => {
    const missing = Array.from(
      { length: 50 },
      (_, i) => `f${String(i)} (/app/apps/api/src/no${String(i)}.ts:1:1)`,
    );
    // A real file as the 51st frame is never reached; as the 50th it is.
    expect(
      errorLocation(
        withStack(new Error('x'), [...missing, 'g (/app/apps/api/src/x.ts:2:1)']),
        ROOT,
      ),
    ).toEqual([]);
    expect(
      errorLocation(
        withStack(new Error('x'), [...missing.slice(0, 49), 'g (/app/apps/api/src/x.ts:2:1)']),
        ROOT,
      ),
    ).toEqual(['apps/api/src/x.ts:2']);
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
