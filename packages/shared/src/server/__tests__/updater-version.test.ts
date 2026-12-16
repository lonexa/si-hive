import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getLocalCommit, localWorkAtRisk } from '../updater.js';

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (dir: string, file: string, text: string) => {
  fs.writeFileSync(path.join(dir, file), text);
  sh(`git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m "${file}"`, dir);
  return sh('git rev-parse HEAD', dir);
};
const versionFile = (dir: string) => path.join(dir, '.hive-version');
const readVersionFile = (dir: string) => fs.readFileSync(versionFile(dir), 'utf-8').trim();

describe('getLocalCommit (installed version)', () => {
  let root: string;
  let repo: string;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-ver-'));
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    sh('git init -q -b main', repo);
    // Like the real checkout, .hive-version is never committed.
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.hive-version\n');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('git install with a stale .hive-version (updated by git pull): uses HEAD and rewrites the file', () => {
    const old = commit(repo, 'a.txt', 'one');
    fs.writeFileSync(versionFile(repo), old);
    const head = commit(repo, 'b.txt', 'pulled');
    expect(getLocalCommit(repo)).toBe(head);
    expect(readVersionFile(repo)).toBe(head);
  });

  it('git install with a stale file whose commit is not in the local history: clean tree still means HEAD', () => {
    const head = commit(repo, 'a.txt', 'one');
    fs.writeFileSync(versionFile(repo), 'f'.repeat(40));
    expect(getLocalCommit(repo)).toBe(head);
    expect(readVersionFile(repo)).toBe(head);
  });

  it('git install with no .hive-version: uses HEAD and does not create the file', () => {
    const head = commit(repo, 'a.txt', 'one');
    expect(getLocalCommit(repo)).toBe(head);
    expect(fs.existsSync(versionFile(repo))).toBe(false);
  });

  it('non-git install with .hive-version: uses the file', () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(versionFile(plain), 'abc1234def5678\n');
    expect(getLocalCommit(plain)).toBe('abc1234def5678');
    expect(readVersionFile(plain)).toBe('abc1234def5678');
  });

  it('non-git install nested inside another repo: still uses its own file, not the outer HEAD', () => {
    commit(repo, 'a.txt', 'one');
    const nested = path.join(repo, 'install');
    fs.mkdirSync(nested);
    fs.writeFileSync(versionFile(nested), 'abc1234');
    expect(getLocalCommit(nested)).toBe('abc1234');
  });

  it('HEAD equal to .hive-version: returns it and leaves the file alone', () => {
    const head = commit(repo, 'a.txt', 'one');
    fs.writeFileSync(versionFile(repo), `${head}\n`);
    const before = fs.statSync(versionFile(repo)).mtimeMs;
    expect(getLocalCommit(repo)).toBe(head);
    expect(fs.readFileSync(versionFile(repo), 'utf-8')).toBe(`${head}\n`);
    expect(fs.statSync(versionFile(repo)).mtimeMs).toBe(before);
  });

  it('keeps the file after an in-app update over an older checkout (files changed, HEAD not moved)', () => {
    commit(repo, 'a.txt', 'one');
    const updated = 'e'.repeat(40);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'copied in by the updater');
    fs.writeFileSync(versionFile(repo), updated);
    expect(getLocalCommit(repo)).toBe(updated);
    expect(readVersionFile(repo)).toBe(updated);
  });

  it('uncommitted edits do not hide a git pull: an older file commit still yields HEAD', () => {
    const old = commit(repo, 'a.txt', 'one');
    fs.writeFileSync(versionFile(repo), old);
    const head = commit(repo, 'b.txt', 'pulled');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'local edit');
    expect(getLocalCommit(repo)).toBe(head);
    expect(readVersionFile(repo)).toBe(head);
  });

  it('rewriting the file does not weaken the update guard (unpushed commits still block)', () => {
    const remote = path.join(root, 'remote.git');
    sh(`git init -q --bare "${remote}"`, root);
    commit(repo, 'a.txt', 'one');
    sh(`git remote add origin "${remote}" && git push -q -u origin main`, repo);
    const pushed = sh('git rev-parse HEAD', repo);
    fs.writeFileSync(versionFile(repo), pushed);
    const local = commit(repo, 'b.txt', 'unpushed fix');
    expect(getLocalCommit(repo)).toBe(local);
    expect(localWorkAtRisk(repo, pushed)).toMatch(/1 commit that the update branch doesn't have/);
    expect(localWorkAtRisk(repo, null)).toMatch(/1 commit/);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'edited');
    expect(localWorkAtRisk(repo, pushed)).toMatch(/uncommitted changes \(a\.txt\)/);
  });
});
