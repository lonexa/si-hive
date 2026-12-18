import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSqlite, isBindingError, REBUILD_MESSAGE } from '../check-sqlite.mjs';

const SCRIPT = fileURLToPath(new URL('../check-sqlite.mjs', import.meta.url));

describe('check-sqlite preflight', () => {
  it('passes when the real binding loads', () => {
    expect(checkSqlite()).toEqual({ ok: true });
  });

  it('reports the rebuild message for a missing bindings file', () => {
    const r = checkSqlite({ load: () => { throw new Error('Could not locate the bindings file. Tried:\n → /x/build/better_sqlite3.node'); } });
    expect(r.ok).toBe(false);
    expect(r.message).toBe(REBUILD_MESSAGE);
  });

  it('reports the rebuild message for a NODE_MODULE_VERSION mismatch', () => {
    const err = new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 115. This version of Node.js requires NODE_MODULE_VERSION 127.');
    err.code = 'ERR_DLOPEN_FAILED';
    expect(checkSqlite({ load: () => { throw err; } }).message).toBe(REBUILD_MESSAGE);
  });

  it('rethrows unrelated errors', () => {
    expect(isBindingError(new Error('SQLITE_CORRUPT'))).toBe(false);
    expect(() => checkSqlite({ load: () => { throw new Error('boom'); } })).toThrow('boom');
  });

  it('prints exactly one line and exits 1 when the binding is missing', () => {
    // A throwaway copy of the script next to a fake better-sqlite3 without a build.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-sqlite-'));
    try {
      const pkg = path.join(dir, 'node_modules', 'better-sqlite3');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"better-sqlite3","main":"index.js"}');
      fs.writeFileSync(path.join(pkg, 'index.js'),
        "module.exports = function Database() { throw new Error('Could not locate the bindings file. Tried:\\n → ' + __dirname + '/build/better_sqlite3.node'); };");
      const copy = path.join(dir, 'check-sqlite.mjs');
      fs.copyFileSync(SCRIPT, copy);
      const res = spawnSync(process.execPath, [copy], { encoding: 'utf-8' });
      expect(res.status).toBe(1);
      expect(res.stderr.trim()).toBe(REBUILD_MESSAGE);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
