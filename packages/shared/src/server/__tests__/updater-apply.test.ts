import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import AdmZip from 'adm-zip';
import { applyUpdates, localWorkAtRisk, type UpdateSource } from '../updater.js';

const sh = (cmd: string, cwd: string) => execSync(cmd, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (dir: string, file: string, data: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), data);
};
const commitAll = (dir: string, msg: string) => {
  sh(`git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m "${msg}"`, dir);
  return sh('git rev-parse HEAD', dir);
};

// The build fails on purpose, so applyUpdates never schedules a self-restart.
const PKG = JSON.stringify({ name: 'fixture', private: true, scripts: { 'build:hive': 'exit 1' } });

/**
 * An in-app update copies the update branch's files over the install. Over a
 * git checkout it used to leave HEAD at the old commit, so the next update
 * refused to run: its guard saw the previous update's own files as uncommitted
 * changes (2026-12-23).
 */
describe('applyUpdates over a git checkout', () => {
  let root: string;
  let repo: string;
  let latest: string;
  let source: UpdateSource;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-apply-'));
    const remote = path.join(root, 'remote.git');
    repo = path.join(root, 'repo');
    const upstream = path.join(root, 'upstream');
    sh(`git init -q --bare -b main "${remote}"`, root);
    sh(`git clone -q "${remote}" repo`, root);
    sh('git checkout -q -b main', repo);
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.hive-version\n.hive-update-files.json\n');
    write(repo, 'package.json', PKG);
    write(repo, 'apps/a.txt', 'one');
    // The updater rejects archives under 100 KB as partial downloads.
    write(repo, 'apps/pad.bin', randomBytes(150_000));
    commitAll(repo, 'base');
    sh('git push -q -u origin main', repo);

    // The update branch moves on in another clone.
    sh(`git clone -q "${remote}" upstream`, root);
    write(upstream, 'apps/a.txt', 'two');
    write(upstream, 'apps/b.txt', 'new');
    latest = commitAll(upstream, 'upstream change');
    sh('git push -q origin main', upstream);

    const zip = new AdmZip();
    for (const f of ['package.json', 'apps/a.txt', 'apps/b.txt', 'apps/pad.bin']) {
      zip.addFile(f, fs.readFileSync(path.join(upstream, f)));
    }
    const archive = zip.toBuffer();
    source = {
      getLatestCommit: async () => latest,
      listCommits: async () => [],
      downloadArchive: async () => archive,
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const update = () => applyUpdates({ repoDir: repo, serverEntry: path.join(repo, 'index.ts'), getSource: () => source });

  it('moves HEAD to the installed commit, leaving a clean checkout', async () => {
    await update();
    expect(fs.readFileSync(path.join(repo, 'apps/a.txt'), 'utf-8')).toBe('two');
    expect(sh('git rev-parse HEAD', repo)).toBe(latest);
    expect(sh('git status --porcelain', repo)).toBe('');
    expect(localWorkAtRisk(repo, latest)).toBeNull();
  }, 60_000);

  it('when HEAD cannot move (fetch fails), the next update still is not blocked by its own files', async () => {
    const before = sh('git rev-parse HEAD', repo);
    sh(`git remote set-url origin "${path.join(root, 'gone.git')}"`, repo);
    await update();
    expect(sh('git rev-parse HEAD', repo)).toBe(before);
    expect(sh('git diff --name-only HEAD', repo)).toContain('apps/a.txt');
    expect(localWorkAtRisk(repo, latest)).toBeNull();
    expect(localWorkAtRisk(repo, 'f'.repeat(40))).toBeNull();

    // A real edit on top of the update's files is still protected.
    write(repo, 'apps/a.txt', 'hand edit');
    expect(localWorkAtRisk(repo, 'f'.repeat(40))).toMatch(/uncommitted changes \(apps\/a\.txt\)/);
  }, 60_000);
});
