#!/usr/bin/env node
/**
 * dup-sessions: report Claude Code processes that are working the same
 * conversation or the same folder at once.
 *
 * Why: when a web terminal disconnects, Hive used to start a second
 * `claude --resume` next to the one still running (see 7ee86a2 / 7572236).
 * Two agents then wrote one transcript and one repository, each unaware of
 * the other. This script is a read-only detector so a dashboard can notice
 * if it ever happens again. It never signals or changes any process.
 *
 * Two (or more) interactive claude processes are reported together when they
 *   - hold the same session id, or
 *   - have the same transcript (.jsonl) file, or
 *   - share a working directory and both wrote their transcript within the
 *     window (default 10 minutes).
 *
 * Never counted:
 *   - headless runs (`-p`/`--print` together with `--no-session-persistence`):
 *     they have no resumable conversation, so a "second copy" cannot happen;
 *   - processes in a cgroup named with `--ignore-cgroup <unit>` (repeatable),
 *     e.g. the service that runs your own batch jobs.
 *
 * Sources (Linux): `ps -eo pid=,ppid=,etimes=,args=`, /proc/<pid>/{cwd,
 * cgroup,stat,fd}, Claude's registry ~/.claude/sessions/<pid>.json, and
 * transcript mtimes under ~/.claude/projects.
 *
 * Usage:
 *   node scripts/dup-sessions.mjs [--json] [--ignore-cgroup <unit>]...
 *        [--window-min 10]
 *   Test-only: --proc-root <dir> --home <dir> --ps-file <file> --now <ms>
 *
 * Exit code is 0 whether or not duplicates exist (the report is data);
 * 2 on an internal error.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_WINDOW_MS = 10 * 60_000;

/** Ancestors whose command line marks a Hive web terminal. */
const HIVE_SERVER = /(?:scripts\/startup\.cjs\b.*--app=hive|apps\/hive\/server\/index\.ts)/;

// ---------------------------------------------------------------- parsing

/** Parse `ps -eo pid=,ppid=,etimes=,args=` output. */
export function parsePs(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), etimes: Number(m[3]), args: m[4].trim() });
  }
  return rows;
}

/** Split a ps args string into words (ps does not quote, so this is best effort). */
function words(args) {
  return args.split(/\s+/).filter(Boolean);
}

/** True for the Claude Code CLI itself (not shells or tools it spawned). */
export function isClaudeCli(args) {
  const w = words(args);
  if (!w.length) return false;
  const argv0 = path.basename(w[0]);
  if (argv0 === 'claude') return true;
  if ((argv0 === 'node' || argv0 === 'bun') && w[1] && /@anthropic-ai\/claude-code\/cli\.(?:m?js)$/.test(w[1])) return true;
  return false;
}

/** Headless one-shot runs: print mode without a saved session. */
export function isHeadless(args) {
  const w = words(args);
  return (w.includes('-p') || w.includes('--print')) && w.includes('--no-session-persistence');
}

/** Session id named on the command line (`--resume <id>`, `-r <id>`, `--session-id <id>`). */
export function sessionFromArgs(args) {
  const m = args.match(/(?:^|\s)(?:--resume|-r|--session-id)(?:\s+|=)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** Field 22 (starttime, clock ticks since boot) of /proc/<pid>/stat. */
export function procStartFromStat(stat) {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  return fields[19] ?? null; // fields[0] is field 3 (state)
}

/** The leaf unit of a cgroup v2 path, e.g. "foo.service". */
export function cgroupUnit(cgroupText) {
  const line = String(cgroupText).split('\n').find((l) => l.startsWith('0::')) ?? String(cgroupText).split('\n')[0] ?? '';
  const p = line.replace(/^[^:]*:[^:]*:/, '');
  const units = p.split('/').filter((s) => /\.(service|scope|slice)$/.test(s));
  const leaf = [...units].reverse().find((s) => /\.(service|scope)$/.test(s));
  return { path: p, unit: leaf ?? null, units };
}

/** Claude's folder name for a cwd under ~/.claude/projects. */
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

// ---------------------------------------------------------------- collection

function readSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
function readlinkSafe(file) {
  try { return fs.readlinkSync(file); } catch { return null; }
}
function mtimeMs(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

/**
 * Gather everything we know about each running claude CLI process.
 * Pure in the sense that every path comes from `opts` (tests use fixtures).
 */
export function collect({ psText, procRoot = '/proc', home = os.homedir(), now = Date.now() }) {
  const rows = parsePs(psText);
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const projectsDir = path.join(home, '.claude', 'projects');
  const out = [];

  for (const row of rows) {
    if (!isClaudeCli(row.args)) continue;
    const base = path.join(procRoot, String(row.pid));
    const cwd = readlinkSafe(path.join(base, 'cwd'));
    const cg = cgroupUnit(readSafe(path.join(base, 'cgroup')) ?? '');
    const stat = readSafe(path.join(base, 'stat'));
    const procStart = stat ? procStartFromStat(stat) : null;

    // Open transcripts.
    const transcripts = [];
    try {
      for (const fd of fs.readdirSync(path.join(base, 'fd'))) {
        const target = readlinkSafe(path.join(base, 'fd', fd));
        if (target && target.endsWith('.jsonl') && target.startsWith(projectsDir + path.sep)) transcripts.push(target);
      }
    } catch { /* gone, or not ours to read */ }

    // Session id: Claude's registry (only when it really describes this
    // process: a recycled pid would carry a stale file), then argv, then the
    // open transcript's name.
    let sessionId = null;
    let registry = null;
    const reg = readSafe(path.join(home, '.claude', 'sessions', `${row.pid}.json`));
    if (reg) {
      try { registry = JSON.parse(reg); } catch { registry = null; }
      if (registry && (procStart == null || registry.procStart == null || String(registry.procStart) === String(procStart))) {
        sessionId = typeof registry.sessionId === 'string' ? registry.sessionId : null;
      } else registry = null;
    }
    if (!sessionId) sessionId = sessionFromArgs(row.args);
    if (!sessionId && transcripts.length) sessionId = path.basename(transcripts[0], '.jsonl');

    // Transcript: open fd, else where Claude writes it for this cwd/session.
    let transcript = transcripts[0] ?? null;
    const effCwd = cwd ?? registry?.cwd ?? null;
    if (!transcript && sessionId && effCwd) {
      const guess = path.join(projectsDir, encodeProjectDir(effCwd), `${sessionId}.jsonl`);
      if (mtimeMs(guess) != null) transcript = guess;
    }
    const lastWriteMs = transcript ? mtimeMs(transcript) : null;

    // Parent: a Hive web terminal when Hive's server is an ancestor.
    let parent = cg.unit ?? 'other';
    let cur = byPid.get(row.ppid);
    for (let depth = 0; cur && depth < 20; depth++) {
      if (HIVE_SERVER.test(cur.args)) { parent = 'hive-terminal'; break; }
      cur = byPid.get(cur.ppid);
    }

    out.push({
      pid: row.pid,
      ppid: row.ppid,
      startedAtMs: now - row.etimes * 1000,
      procStart,
      cwd: effCwd,
      sessionId,
      transcript,
      lastWriteMs,
      parent,
      cgroup: cg.path,
      cgroupUnits: cg.units,
      headless: isHeadless(row.args),
      entrypoint: registry?.entrypoint ?? null,
      args: row.args.length > 300 ? row.args.slice(0, 300) + '…' : row.args,
    });
  }
  return out;
}

// ---------------------------------------------------------------- logic

/** Should this process be left out entirely? */
export function isIgnored(p, ignoreCgroups = []) {
  if (p.headless) return true;
  return ignoreCgroups.some((u) => (p.cgroupUnits ?? []).includes(u) || (p.cgroup ?? '').split('/').includes(u));
}

/**
 * Group processes that are duplicates of one another. Each group lists its
 * processes oldest first, with the reasons that joined them.
 */
export function findDuplicates(procs, { now = Date.now(), windowMs = DEFAULT_WINDOW_MS, ignoreCgroups = [] } = {}) {
  const live = procs.filter((p) => !isIgnored(p, ignoreCgroups));
  const parent = live.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const reasons = new Map(); // root-agnostic: collected after union
  const links = [];
  const fresh = (p) => p.lastWriteMs != null && now - p.lastWriteMs <= windowMs;

  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i], b = live[j];
      const why = [];
      if (a.sessionId && a.sessionId === b.sessionId) why.push('same-session');
      if (a.transcript && a.transcript === b.transcript) why.push('same-transcript');
      if (a.cwd && a.cwd === b.cwd && fresh(a) && fresh(b)) why.push('same-cwd-active');
      if (why.length) {
        parent[find(i)] = find(j);
        links.push({ i, j, why });
      }
    }
  }

  const groups = new Map();
  for (const { i, why } of links) {
    const r = find(i);
    if (!reasons.has(r)) reasons.set(r, new Set());
    for (const w of why) reasons.get(r).add(w);
  }
  for (let i = 0; i < live.length; i++) {
    const r = find(i);
    if (!reasons.has(r)) continue;
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(live[i]);
  }

  return [...groups.entries()].map(([r, members]) => {
    members.sort((a, b) => a.startedAtMs - b.startedAtMs || a.pid - b.pid);
    const sessionIds = [...new Set(members.map((m) => m.sessionId).filter(Boolean))];
    const cwds = [...new Set(members.map((m) => m.cwd).filter(Boolean))];
    return {
      reasons: [...reasons.get(r)],
      sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
      cwd: cwds.length === 1 ? cwds[0] : (cwds[0] ?? null),
      count: members.length,
      older: members[0],
      newer: members[members.length - 1],
      processes: members,
    };
  }).sort((a, b) => a.older.startedAtMs - b.older.startedAtMs);
}

// ---------------------------------------------------------------- CLI

function parseArgv(argv) {
  const o = { json: false, ignoreCgroups: [], windowMs: DEFAULT_WINDOW_MS, procRoot: '/proc', home: os.homedir(), psFile: null, now: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--ignore-cgroup') o.ignoreCgroups.push(argv[++i]);
    else if (a === '--window-min') o.windowMs = Number(argv[++i]) * 60_000;
    else if (a === '--proc-root') o.procRoot = argv[++i];
    else if (a === '--home') o.home = argv[++i];
    else if (a === '--ps-file') o.psFile = argv[++i];
    else if (a === '--now') o.now = Number(argv[++i]);
    else if (a === '-h' || a === '--help') { o.help = true; }
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function iso(ms) {
  return ms == null ? '—' : new Date(ms).toISOString();
}

export function formatText(report) {
  if (!report.duplicates.length) return `No duplicate Claude sessions (${report.checked} interactive process(es) checked).`;
  const lines = [];
  for (const d of report.duplicates) {
    lines.push(`${d.count} processes on ${d.sessionId ? `session ${d.sessionId}` : `folder ${d.cwd}`} (${d.reasons.join(', ')})`);
    for (const p of d.processes) {
      lines.push(`  pid ${p.pid}  started ${iso(p.startedAtMs)}  last write ${iso(p.lastWriteMs)}  parent ${p.parent}  cwd ${p.cwd ?? '?'}`);
    }
  }
  return lines.join('\n');
}

export function run(argv) {
  const o = parseArgv(argv);
  if (o.help) return { text: 'usage: dup-sessions.mjs [--json] [--ignore-cgroup <unit>]... [--window-min N]' };
  const now = o.now ?? Date.now();
  const psText = o.psFile
    ? fs.readFileSync(o.psFile, 'utf8')
    : execFileSync('ps', ['-eo', 'pid=,ppid=,etimes=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const procs = collect({ psText, procRoot: o.procRoot, home: o.home, now });
  const duplicates = findDuplicates(procs, { now, windowMs: o.windowMs, ignoreCgroups: o.ignoreCgroups });
  const checked = procs.filter((p) => !isIgnored(p, o.ignoreCgroups)).length;
  const report = { at: new Date(now).toISOString(), windowMs: o.windowMs, checked, ignored: procs.length - checked, duplicates };
  return { report, text: o.json ? JSON.stringify(report) : formatText(report) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(run(process.argv.slice(2)).text + '\n');
  } catch (err) {
    process.stderr.write(`dup-sessions: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}
