import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { localWorkAtRisk } from '../updater.js';

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (dir: string, file: string, text: string) => {
  fs.writeFileSync(path.join(dir, file), text);
  sh(`git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m "${file}"`, dir);
  return sh('git rev-parse HEAD', dir);
};

describe('localWorkAtRisk (update must not overwrite unpushed work)', () => {
  let root: string;
  let remote: string;
  let repo: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-upd-'));
    remote = path.join(root, 'remote.git');
    repo = path.join(root, 'repo');
    sh(`git init -q --bare "${remote}"`, root);
    sh(`git clone -q "${remote}" repo`, root);
    sh('git checkout -q -b main', repo);
    commit(repo, 'a.txt', 'one');
    sh('git push -q -u origin main', repo);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('allows a clean checkout that matches the update branch', () => {
    expect(localWorkAtRisk(repo, sh('git rev-parse HEAD', repo))).toBeNull();
  });

  it('allows an install that is not a git checkout', () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    expect(localWorkAtRisk(plain, 'abc1234')).toBeNull();
  });

  it('blocks when HEAD has commits the update branch lacks (known sha)', () => {
    const latest = sh('git rev-parse HEAD', repo);
    commit(repo, 'b.txt', 'local fix');
    expect(localWorkAtRisk(repo, latest)).toMatch(/1 commit that the update branch doesn't have/);
  });

  it('blocks unpushed commits when the update sha is not known locally', () => {
    commit(repo, 'b.txt', 'local fix');
    expect(localWorkAtRisk(repo, 'f'.repeat(40))).toMatch(/1 commit/);
    expect(localWorkAtRisk(repo, null)).toMatch(/1 commit/);
  });

  it('allows an update that is ahead of the checkout', () => {
    const old = sh('git rev-parse HEAD', repo);
    const newer = commit(repo, 'b.txt', 'upstream');
    sh(`git reset -q --hard ${old}`, repo);
    expect(localWorkAtRisk(repo, newer)).toBeNull();
  });

  it('blocks uncommitted changes to tracked files but ignores package.json version bumps', () => {
    commit(repo, 'package.json', '{"version":"0.1.0"}');
    sh('git push -q', repo);
    fs.writeFileSync(path.join(repo, 'package.json'), '{"version":"0.1.1"}');
    expect(localWorkAtRisk(repo, sh('git rev-parse HEAD', repo))).toBeNull();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'edited');
    expect(localWorkAtRisk(repo, sh('git rev-parse HEAD', repo))).toMatch(/uncommitted changes \(a\.txt\)/);
  });
});
