#!/usr/bin/env node
/**
 * Test preflight: make sure better-sqlite3's native binding loads before the
 * suite runs. When node_modules was installed or built under a different Node
 * version (or the build step was skipped), every SQLite-backed test fails with
 * the same "Could not locate the bindings file" / NODE_MODULE_VERSION error,
 * which hides the real cause. This turns that into one clear line and stops.
 *
 * Used as the vitest globalSetup (vitest.config.ts) and runnable on its own:
 *   node scripts/check-sqlite.mjs
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const REBUILD_MESSAGE = 'better-sqlite3 was built for a different Node version: run npm rebuild better-sqlite3';

const require = createRequire(import.meta.url);

/** True for errors that mean "the native binary is missing or built for another ABI". */
export function isBindingError(err) {
  const msg = String((err && err.message) || err || '');
  return /Could not locate the bindings file|NODE_MODULE_VERSION|was compiled against a different Node\.js version|invalid ELF header|ERR_DLOPEN_FAILED/i.test(msg)
    || (err && err.code === 'ERR_DLOPEN_FAILED');
}

/** Opening a database is what actually loads the .node file; requiring the package alone does not. */
function defaultLoad() {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.close();
}

/**
 * @param {{ load?: () => void }} [opts] `load` is injectable for tests.
 * @returns {{ ok: true } | { ok: false, message: string, cause: unknown }}
 * Errors that are not binding problems are rethrown unchanged.
 */
export function checkSqlite({ load = defaultLoad } = {}) {
  try {
    load();
    return { ok: true };
  } catch (err) {
    if (isBindingError(err)) return { ok: false, message: REBUILD_MESSAGE, cause: err };
    throw err;
  }
}

/** vitest globalSetup entry: fail the whole run fast with the one-line message. */
export default function setup() {
  const result = checkSqlite();
  if (!result.ok) {
    // Exit instead of throwing: a thrown globalSetup error makes vitest also
    // print "No test files found" and a stack, which buries the real cause.
    console.error(result.message);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = checkSqlite();
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
  console.log('better-sqlite3 native binding OK (Node ' + process.version + ', ABI ' + process.versions.modules + ')');
}
