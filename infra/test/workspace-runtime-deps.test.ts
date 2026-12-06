/**
 * The images install production dependencies only and keep the pnpm workspace layout
 * (infra/docker/Dockerfile, `pnpm install --prod`), so a package can load another workspace
 * package at runtime only if it lists it under `dependencies`. A workspace import declared only
 * as a devDependency passes every test and typecheck but fails the image at start with
 * ERR_MODULE_NOT_FOUND (DL-1238: api → tax, worker → ledger/shared; DL-1271: email → shared).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..');

function packageDirs(): string[] {
  const out: string[] = [];
  const add = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory() && safeExists(join(p, 'package.json'))) out.push(p);
    }
  };
  add(join(root, 'apps'));
  add(join(root, 'packages'));
  add(join(root, 'packages', 'modules'));
  return out;
}

function safeExists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

function sourceFiles(dir: string): string[] {
  if (!safeExists(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules' && name !== 'testing') out.push(...sourceFiles(p));
    } else if (/\.tsx?$/.test(name) && !/\.(test|spec|prop|golden|itest)\./.test(name)) {
      out.push(p);
    }
  }
  return out;
}

/** Workspace packages imported by a package's runtime source but not listed in `dependencies`. */
export function undeclaredRuntimeImports(): string[] {
  const problems: string[] = [];
  for (const dir of packageDirs()) {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    const declared = new Set(Object.keys(pkg.dependencies ?? {}));
    const used = new Set<string>();
    for (const file of sourceFiles(join(dir, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"](@ledgerforce\/[a-z-]+)/g)) {
        if (m[1] && m[1] !== pkg.name) used.add(m[1]);
      }
    }
    for (const name of [...used].sort()) {
      if (!declared.has(name))
        problems.push(`${pkg.name} imports ${name} (${dirname(dir).replace(root, '.')})`);
    }
  }
  return problems;
}

describe('workspace runtime dependencies (DL-1271)', () => {
  it('every workspace package imported by runtime source is a declared dependency', () => {
    expect(undeclaredRuntimeImports()).toEqual([]);
  });
});
