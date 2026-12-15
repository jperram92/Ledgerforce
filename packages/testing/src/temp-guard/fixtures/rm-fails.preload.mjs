/**
 * T-0424 (DL-1556): preloaded with `node --import` so that removing a security contract suite's
 * temp folder (lf-security-fixture-* or lf-dast-*) throws EACCES, as it would on a subfolder owned
 * by another user (the ZAP container). Every other removal behaves normally. `syncBuiltinESMExports`
 * makes the replaced function visible to `import { rmSync } from 'node:fs'` in the suites.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const realRmSync = fs.rmSync;
fs.rmSync = (path, options) => {
  if (/^lf-(security-fixture|dast)-/.test(basename(String(path)))) {
    const error = new Error(`EACCES: permission denied, rm '${String(path)}' (simulated, T-0424)`);
    error.code = 'EACCES';
    throw error;
  }
  return realRmSync(path, options);
};
syncBuiltinESMExports();
