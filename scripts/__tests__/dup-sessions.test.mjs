import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  run, collect, findDuplicates, parsePs, isClaudeCli, isHeadless, sessionFromArgs,
  procStartFromStat, cgroupUnit, encodeProjectDir,
} from '../dup-sessions.mjs';

const NOW = Date.parse('2026-12-10T08:00:00Z');
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';

let root, proc, home;
const psLines = [];

function addPs(pid, ppid, etimes, args) {
  psLines.push(`${String(pid).padStart(7)} ${String(ppid).padStart(7)} ${String(etimes).padStart(8)} ${args}`);
}

/** A fake /proc/<pid> plus Claude's registry and transcript. */
function addClaude({ pid, ppid = 1, etimes = 600, args = 'claude', cwd, cgroup = '0::/user.slice/user-1000.slice/session-1.scope',
  sessionId, registry = true, writeAgoMs = 60_000, openFd = false, transcript }) {
  addPs(pid, ppid, etimes, args);
  const d = path.join(proc, String(pid));
  fs.mkdirSync(path.join(d, 'fd'), { recursive: true });
  fs.symlinkSync(cwd, path.join(d, 'cwd'));
  fs.writeFileSync(path.join(d, 'cgroup'), cgroup + '\n');
  const start = String(1000 + pid);
  fs.writeFileSync(path.join(d, 'stat'), `${pid} (claude) S ${ppid} ${'0 '.repeat(17)}${start} 0 0\n`);
  if (sessionId && registry) {
    fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, procStart: start, entrypoint: 'cli' }));
  }
  const file = transcript ?? (sessionId ? path.join(home, '.claude', 'projects', encodeProjectDir(cwd), `${sessionId}.jsonl`) : null);
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, '{}\n');
    const t = (NOW - writeAgoMs) / 1000;
    fs.utimesSync(file, t, t);
    if (openFd) fs.symlinkSync(file, path.join(d, 'fd', '3'));
  }
  fs.symlinkSync('/dev/null', path.join(d, 'fd', '0'));
}

function report(extra = []) {
  const psFile = path.join(root, 'ps.txt');
  fs.writeFileSync(psFile, psLines.join('\n') + '\n');
  return run(['--json', '--proc-root', proc, '--home', home, '--ps-file', psFile, '--now', String(NOW), ...extra]).report;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-sessions-'));
  proc = path.join(root, 'proc');
  home = path.join(root, 'home', 'user');
  fs.mkdirSync(proc, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  psLines.length = 0;
  addPs(1, 0, 99999, '/sbin/init');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('parsing helpers', () => {
  it('reads ps rows', () => {
    expect(parsePs('  12   1  30 /usr/bin/claude --resume x\n')).toEqual([{ pid: 12, ppid: 1, etimes: 30, args: '/usr/bin/claude --resume x' }]);
  });
  it('recognises the CLI but not its children', () => {
    expect(isClaudeCli('/home/user/.local/bin/claude --resume abc')).toBe(true);
    expect(isClaudeCli('node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toBe(true);
    expect(isClaudeCli('/bin/bash -c source /home/user/.claude/shell-snapshots/x.sh')).toBe(false);
    expect(isClaudeCli('grep claude')).toBe(false);
  });
  it('spots headless runs', () => {
    expect(isHeadless('claude -p --model opus --no-session-persistence')).toBe(true);
    expect(isHeadless('claude -p --model opus')).toBe(false);
    expect(isHeadless('claude --resume x')).toBe(false);
  });
  it('reads a session id from argv', () => {
    expect(sessionFromArgs(`claude --resume ${S1} --model opus`)).toBe(S1);
    expect(sessionFromArgs(`claude --session-id=${S2}`)).toBe(S2);
    expect(sessionFromArgs('claude --continue')).toBeNull();
  });
  it('reads procStart even when the command name has spaces and parens', () => {
    expect(procStartFromStat(`5 (a b) c) S 1 ${'0 '.repeat(17)}4242 0`)).toBe('4242');
  });
  it('finds the leaf unit', () => {
    expect(cgroupUnit('0::/system.slice/si-hive.service\n').unit).toBe('si-hive.service');
    expect(cgroupUnit('0::/user.slice/user-1000.slice/session-3.scope').unit).toBe('session-3.scope');
  });
});

describe('findDuplicates on fake /proc', () => {
  it('reports nothing for one process per session', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 200, cwd: '/home/user/projects/other', sessionId: S2 });
    const r = report();
    expect(r.checked).toBe(2);
    expect(r.duplicates).toEqual([]);
  });

  it('reports two processes on the same session id, older first', () => {
    // One shared transcript: the newer copy wrote last.
    addClaude({ pid: 100, etimes: 5000, cwd: '/home/user/projects/app', sessionId: S1, writeAgoMs: 3_600_000 });
    addClaude({ pid: 300, etimes: 100, cwd: '/home/user/projects/app', sessionId: S1, args: `claude --resume ${S1}` });
    const [d] = report().duplicates;
    expect(d.reasons).toContain('same-session');
    expect(d.sessionId).toBe(S1);
    expect(d.count).toBe(2);
    expect(d.older.pid).toBe(100);
    expect(d.newer.pid).toBe(300);
    expect(d.older.startedAtMs).toBe(NOW - 5000 * 1000);
    expect(d.older.procStart).toBe('1100');
    expect(d.newer.lastWriteMs).toBe(NOW - 60_000);
  });

  it('reports a shared transcript seen only through open fds', () => {
    const t = path.join(home, '.claude', 'projects', '-home-user-projects-app', `${S3}.jsonl`);
    addClaude({ pid: 100, cwd: '/home/user/projects/app', registry: false, transcript: t, openFd: true });
    addClaude({ pid: 101, cwd: '/home/user/projects/app/sub', registry: false, transcript: t, openFd: true });
    const [d] = report().duplicates;
    expect(d.reasons).toEqual(expect.arrayContaining(['same-transcript', 'same-session']));
    expect(d.older.transcript).toBe(t);
  });

  it('reports a shared cwd when both wrote in the last 10 minutes', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1, writeAgoMs: 2 * 60_000 });
    addClaude({ pid: 101, cwd: '/home/user/projects/app', sessionId: S2, writeAgoMs: 9 * 60_000 });
    const [d] = report().duplicates;
    expect(d.reasons).toEqual(['same-cwd-active']);
    expect(d.sessionId).toBeNull();
    expect(d.cwd).toBe('/home/user/projects/app');
  });

  it('does not report a shared cwd when one is idle', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1, writeAgoMs: 60_000 });
    addClaude({ pid: 101, cwd: '/home/user/projects/app', sessionId: S2, writeAgoMs: 11 * 60_000 });
    expect(report().duplicates).toEqual([]);
  });

  it('does not report separate worktrees of one repo', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 101, cwd: '/home/user/worktrees/app-p1', sessionId: S2 });
    addClaude({ pid: 102, cwd: '/home/user/worktrees/app-p2', sessionId: S3 });
    expect(report().duplicates).toEqual([]);
  });

  it('ignores processes in an --ignore-cgroup unit', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 101, cwd: '/home/user/projects/app', sessionId: S2, cgroup: '0::/system.slice/batch.service' });
    expect(report(['--ignore-cgroup', 'batch.service']).duplicates).toEqual([]);
    expect(report().duplicates).toHaveLength(1);
  });

  it('ignores headless runs even without a cgroup rule', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 101, cwd: '/home/user/projects/app', sessionId: S1, args: 'claude -p --model opus --no-session-persistence --output-format stream-json' });
    const r = report();
    expect(r.duplicates).toEqual([]);
    expect(r.ignored).toBe(1);
  });

  it('marks processes under the Hive server as hive-terminal', () => {
    addPs(50, 1, 90000, '/usr/bin/node scripts/startup.cjs --app=hive');
    addPs(51, 50, 90000, '/usr/bin/node /opt/hive/node_modules/tsx/dist/cli.mjs /opt/hive/apps/hive/server/index.ts');
    addPs(60, 51, 800, '/bin/bash -l');
    addClaude({ pid: 100, ppid: 60, etimes: 800, cwd: '/home/user/projects/app', sessionId: S1, cgroup: '0::/system.slice/hive.service' });
    addClaude({ pid: 101, ppid: 1, etimes: 20, cwd: '/home/user/projects/app', sessionId: S1 });
    const [d] = report().duplicates;
    expect(d.older.parent).toBe('hive-terminal');
    expect(d.newer.parent).toBe('session-1.scope');
  });

  it('ignores a stale registry file from a recycled pid', () => {
    addClaude({ pid: 100, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 101, cwd: '/home/user/projects/other', sessionId: S2 });
    // pid 101's registry claims S1 but with another process's start time.
    fs.writeFileSync(path.join(home, '.claude', 'sessions', '101.json'), JSON.stringify({ sessionId: S1, procStart: '9' }));
    expect(report().duplicates).toEqual([]);
  });

  it('groups three copies into one entry', () => {
    addClaude({ pid: 100, etimes: 300, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 101, etimes: 200, cwd: '/home/user/projects/app', sessionId: S1 });
    addClaude({ pid: 102, etimes: 100, cwd: '/home/user/projects/app', sessionId: S1 });
    const r = report();
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0].count).toBe(3);
    expect(r.duplicates[0].older.pid).toBe(100);
    expect(r.duplicates[0].newer.pid).toBe(102);
  });

  it('is pure over collected records', () => {
    const procs = collect({ psText: '', procRoot: proc, home, now: NOW });
    expect(findDuplicates(procs, { now: NOW })).toEqual([]);
  });
});
