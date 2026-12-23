/**
 * Shared update mechanism for installed Hive instances.
 *
 * Checks for and downloads new source from an UpdateSource — in the app this
 * is a repo/branch on one of the user's connected git hosts (Settings →
 * Updates), fetched through the integration layer. No git CLI required.
 */

import { execSync, spawn } from 'node:child_process';
import {
  existsSync, readFileSync, writeFileSync, unlinkSync,
  cpSync, rmSync, readdirSync, statSync, mkdirSync, realpathSync,
} from 'node:fs';
import { join, resolve, dirname, sep, delimiter as pathDelimiter } from 'node:path';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';

function log(msg: string) {
  console.log(`[updater] ${new Date().toISOString()} ${msg}`);
}

function run(cmd: string, cwd: string): string | null {
  return runWithTimeout(cmd, cwd, 300000);
}

function runWithTimeout(cmd: string, cwd: string, timeout: number): string | null {
  const nodeDir = resolve(join(process.execPath, '..'));
  const env = { ...process.env, PATH: `${nodeDir}${pathDelimiter}${process.env.PATH ?? ''}` };
  try {
    // shell: true is required on Windows so .cmd files (npm, npx) resolve correctly
    return execSync(cmd, { cwd, encoding: 'utf-8', timeout, env, shell: true as unknown as string }).trim();
  } catch (err) {
    log(`Command failed: ${cmd.slice(0, 80)}… — ${(err as Error).message}`);
    return null;
  }
}

function hashFile(filePath: string): string {
  if (!existsSync(filePath)) return '';
  const content = readFileSync(filePath, 'utf-8');
  return createHash('md5').update(content).digest('hex');
}

export interface UpdateStatus {
  upToDate: boolean;
  currentVersion: string;
  latestVersion: string;
  lastChecked: string;
  authConfigured: boolean;
}

export interface UpdateResult {
  success: boolean;
  message: string;
  previousVersion: string;
  newVersion: string;
  dependenciesUpdated: boolean;
  rebuilt: boolean;
  restarting: boolean;
}

/** Where updates come from (a branch of a repo on some git host). */
export interface UpdateSource {
  /** Latest commit sha on the update branch, or null if unavailable. */
  getLatestCommit(): Promise<string | null>;
  /** Most recent commits on the update branch, newest first. */
  listCommits(limit: number): Promise<ChangelogEntry[]>;
  /** Zip archive of the update branch. */
  downloadArchive(): Promise<Buffer>;
}

export interface UpdaterConfig {
  /** Absolute path to the monorepo root */
  repoDir: string;
  /** Absolute path to the server entry (e.g. index.ts) for self-restart */
  serverEntry: string;
  /** Resolves the configured update source; null when updates are off / not configured. */
  getSource: () => UpdateSource | null | Promise<UpdateSource | null>;
}

/** Progress callback for streaming updates to the client */
export type ProgressCallback = (step: string, detail?: string) => void;

/** Runs git in `cwd`; the trimmed stdout, or null if git fails (not a repo, unknown ref, no git). */
function git(args: string, cwd: string): string | null {
  try {
    return execSync(`git ${args}`, { cwd, encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function realDir(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** True when `repoDir` is the top of its own git checkout (not merely inside some other repo). */
function isCheckoutRoot(repoDir: string): boolean {
  const top = git('rev-parse --show-toplevel', repoDir);
  return !!top && realDir(top) === realDir(repoDir);
}

/**
 * Tracked files that differ from HEAD, staged or not. package.json files are
 * ignored: every `npm run build:hive` bumps their version.
 */
function dirtyTrackedFiles(repoDir: string): string[] {
  return (git('diff --name-only HEAD', repoDir) ?? '')
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f && !/(^|\/)package\.json$/.test(f));
}

/**
 * Files the last in-app update wrote into a git checkout, with their git blob
 * ids. An update copies files over the checkout. When it cannot also move HEAD
 * to the commit it installed (see alignCheckoutHead), those files show up as
 * uncommitted changes, and the next update refused to run because of
 * them: on 2026-12-23 an install was blocked by exactly the files the previous
 * update had copied in. A dirty file whose content still matches what was
 * recorded here is the updater's own output, not someone's work.
 */
const UPDATE_MANIFEST = '.hive-update-files.json';

/** Git blob ids of `files` as they are on disk now. Files that are missing or can't be hashed are left out. */
function worktreeBlobIds(repoDir: string, files: string[]): Map<string, string> {
  const ids = new Map<string, string>();
  const present = files.filter((f) => existsSync(join(repoDir, f)));
  if (!present.length) return ids;
  try {
    const out = execSync('git hash-object --stdin-paths', {
      cwd: repoDir, input: present.join('\n') + '\n', encoding: 'utf-8', timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'],
    }).trim().split('\n');
    if (out.length === present.length) present.forEach((f, i) => ids.set(f, out[i].trim()));
  } catch { /* git missing or a file unreadable: nothing is vouched for */ }
  return ids;
}

function readUpdateManifest(repoDir: string): Map<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(join(repoDir, UPDATE_MANIFEST), 'utf-8')) as { files?: Record<string, unknown> };
    return new Map(Object.entries(parsed.files ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return new Map();
  }
}

/**
 * Records the tracked files that differ from HEAD right after an update, so that
 * localWorkAtRisk knows they came from the updater. Removes the record when
 * nothing differs.
 */
function recordUpdatedFiles(repoDir: string, commit: string | null): void {
  if (!isCheckoutRoot(repoDir)) return;
  const manifestPath = join(repoDir, UPDATE_MANIFEST);
  const changed = (git('diff --name-only HEAD', repoDir) ?? '').split('\n').map((f) => f.trim()).filter(Boolean);
  const files = Object.fromEntries(worktreeBlobIds(repoDir, changed));
  try {
    if (Object.keys(files).length) {
      writeFileSync(manifestPath, JSON.stringify({ commit, files }, null, 2) + '\n', 'utf-8');
    } else if (existsSync(manifestPath)) {
      unlinkSync(manifestPath);
    }
  } catch (err) {
    log(`Failed to record updated files: ${(err as Error).message}`);
  }
}

/**
 * After an update has copied `sha`'s files over a git checkout, moves HEAD to
 * `sha` so that git matches what is on disk. Without this the checkout stayed
 * at the old commit with the whole update showing as uncommitted changes, which
 * blocked the next update and `git pull`. Fetches from the branch's remote when
 * `sha` isn't known locally. It moves HEAD only forward, from an ancestor of
 * `sha`. `reset --mixed` leaves the working tree as the update wrote it.
 * Best-effort: returns false when it can't move HEAD (offline, no git
 * credentials, HEAD moved meanwhile).
 */
function alignCheckoutHead(repoDir: string, sha: string | null): boolean {
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha) || !isCheckoutRoot(repoDir)) return false;
  const known = () => git(`cat-file -e ${sha}^{commit}`, repoDir) !== null;
  if (!known()) {
    const branch = git('symbolic-ref -q --short HEAD', repoDir);
    const remote = (branch && git(`config branch.${branch}.remote`, repoDir)) || 'origin';
    try {
      execSync(`git fetch -q ${remote}`, {
        cwd: repoDir, timeout: 60000, stdio: ['ignore', 'ignore', 'ignore'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch {
      log(`Could not fetch ${sha.slice(0, 8)} from ${remote}; git HEAD stays where it was`);
      return false;
    }
    if (!known()) return false;
  }
  if (git(`merge-base --is-ancestor HEAD ${sha}`, repoDir) === null) return false;
  if (git(`reset -q --mixed ${sha}`, repoDir) === null) return false;
  log(`Moved git HEAD to ${sha.slice(0, 8)} to match the installed files`);
  return true;
}

/**
 * The installed version (a commit sha).
 *
 * - Not a git checkout (installer / zip install): `.hive-version`, written by
 *   the installer and by applyUpdates.
 * - Git checkout: git HEAD. An install updated with `git pull` instead of the
 *   in-app updater leaves `.hive-version` at the old commit, and Hive then kept
 *   offering an update it already had. When the file disagrees with HEAD, HEAD
 *   wins and the file is rewritten so the two agree again.
 *   One exception keeps the file: the tracked files differ from HEAD and the
 *   file's commit is not an ancestor of HEAD. That is what an in-app update
 *   over an older checkout leaves behind (new files copied in, HEAD unmoved),
 *   so there the file names what is actually on disk.
 */
function getLocalVersion(repoDir: string): string {
  const versionFile = join(repoDir, '.hive-version');
  let fileVersion: string | null = null;
  if (existsSync(versionFile)) {
    try { fileVersion = readFileSync(versionFile, 'utf-8').trim() || null; } catch { /* unreadable: treat as missing */ }
  }

  if (isCheckoutRoot(repoDir)) {
    const head = git('rev-parse HEAD', repoDir);
    if (head && /^[0-9a-f]{40}$/i.test(head)) {
      if (!fileVersion || fileVersion === head) return head;
      const fileIsOlderCommit = /^[0-9a-f]{7,40}$/i.test(fileVersion)
        && git(`merge-base --is-ancestor ${fileVersion} HEAD`, repoDir) !== null;
      if (fileIsOlderCommit || dirtyTrackedFiles(repoDir).length === 0) {
        log(`.hive-version (${fileVersion.slice(0, 8)}) disagrees with git HEAD (${head.slice(0, 8)}); using HEAD and rewriting the file`);
        try {
          writeFileSync(versionFile, head, 'utf-8');
        } catch (err) {
          log(`Failed to rewrite version file: ${(err as Error).message}`);
        }
        return head;
      }
      return fileVersion;
    }
  }

  if (fileVersion) return fileVersion;
  // No file and not the root of a checkout: keep the old best-effort fallback.
  return git('rev-parse HEAD', repoDir) ?? 'unknown';
}

/**
 * The local commit hash for this install (git HEAD for a checkout, else .hive-version; see getLocalVersion). This is the
 * reliable identity for staleness checks — unlike the semver in package.json, it
 * is identical across every machine that pulled the same source.
 */
export function getLocalCommit(repoDir: string): string {
  return getLocalVersion(repoDir);
}

function selfRestart(cfg: UpdaterConfig): void {
  log('Restarting process...');

  if (process.env.HIVE_SERVICE === '1') {
    log('Running under service manager (HIVE_SERVICE=1), exiting for auto-restart...');
    process.exit(0);
    return;
  }

  // Standalone: spawn a new server process, then exit
  const tsxCli = join(cfg.repoDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const nodeExe = process.execPath;

  log(`Re-launching: ${nodeExe} ${tsxCli} ${cfg.serverEntry}`);

  const child = spawn(nodeExe, [tsxCli, cfg.serverEntry], {
    cwd: join(cfg.repoDir, 'apps', 'hive'),
    stdio: 'inherit',
    detached: true,
    env: { ...process.env },
  });

  child.unref();

  setTimeout(() => {
    log('Old process exiting.');
    process.exit(0);
  }, 1500);
}

export async function checkForUpdates(cfg: UpdaterConfig): Promise<UpdateStatus> {
  log('Checking for updates...');

  const source = await cfg.getSource();
  const currentVersion = getLocalVersion(cfg.repoDir);
  const status = (latestVersion: string, upToDate = true): UpdateStatus => ({
    upToDate,
    currentVersion,
    latestVersion,
    lastChecked: new Date().toISOString(),
    authConfigured: !!source,
  });

  if (!source) return status('unknown');

  try {
    const latestVersion = await source.getLatestCommit();
    if (!latestVersion) return status('error');
    const upToDate = currentVersion === latestVersion;
    log(`Current: ${currentVersion.slice(0, 8)}, Latest: ${latestVersion.slice(0, 8)}, Up to date: ${upToDate}`);
    return status(latestVersion, upToDate);
  } catch (err) {
    log(`Error checking for updates: ${(err as Error).message}`);
    return status('error');
  }
}

export interface ChangelogEntry {
  commitId: string;
  message: string;
  author: string;
  date: string;
}

export async function getChangelog(cfg: UpdaterConfig): Promise<ChangelogEntry[]> {
  const source = await cfg.getSource();
  const currentVersion = getLocalVersion(cfg.repoDir);
  if (!source || currentVersion === 'unknown') return [];

  try {
    // Commits up to (but not including) the installed version
    const entries: ChangelogEntry[] = [];
    for (const c of await source.listCommits(50)) {
      if (c.commitId === currentVersion) break;
      entries.push({ ...c, message: c.message.split(/\r?\n/)[0] });
    }
    return entries;
  } catch (err) {
    log(`Error fetching changelog: ${(err as Error).message}`);
    return [];
  }
}

/**
 * Files whose absence would leave a broken or stale install. Anything outside
 * these prefixes may fail to extract without aborting the update.
 *
 * `installer/` is deliberately NOT critical: it holds third-party binaries
 * (nssm.exe) that endpoint protection may quarantine the moment they are
 * written, and none of them are needed to run the app — the installed service
 * uses its own copy outside the app directory.
 */
export function isCriticalEntry(entryName: string): boolean {
  const p = entryName.replace(/\\/g, '/');
  if (p.startsWith('apps/') || p.startsWith('packages/') || p.startsWith('scripts/')) return true;
  // Root-level files (package.json, package-lock.json, config templates).
  return !p.includes('/');
}

interface ExtractionResult {
  written: number;
  failedCritical: Array<{ entry: string; reason: string }>;
  failedOptional: Array<{ entry: string; reason: string }>;
}

/**
 * Extract a zip entry-by-entry, tolerating per-file failures.
 *
 * Replaces AdmZip.extractAllTo, which aborts the whole extraction on the first
 * failed file. Worse, its writeFileTo() reports such failures misleadingly: it
 * chmods the path in a catch block, so a blocked or externally-deleted file
 * surfaces as "ENOENT ... chmod <path>" rather than the real cause. Writing the
 * bytes ourselves keeps the actual error and lets a non-essential file be
 * skipped instead of failing the update.
 */
export function extractTolerantly(
  zip: AdmZip,
  targetDir: string,
  logFn: (msg: string) => void,
): ExtractionResult {
  const result: ExtractionResult = { written: 0, failedCritical: [], failedOptional: [] };
  const resolvedTarget = resolve(targetDir);

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const entryName = entry.entryName.replace(/\\/g, '/');
    const destPath = resolve(resolvedTarget, entryName);

    // Zip-slip guard: never write outside the target directory.
    if (destPath !== resolvedTarget && !destPath.startsWith(resolvedTarget + sep)) {
      result.failedCritical.push({ entry: entryName, reason: 'path escapes the extract directory' });
      continue;
    }

    try {
      const content = entry.getData();
      if (!content) throw new Error('entry has no data');
      mkdirSync(dirname(destPath), { recursive: true });
      writeFileSync(destPath, content);
      result.written++;
    } catch (err) {
      const reason = (err as Error).message;
      if (isCriticalEntry(entryName)) {
        result.failedCritical.push({ entry: entryName, reason });
        logFn(`Failed to extract required file ${entryName}: ${reason}`);
      } else {
        result.failedOptional.push({ entry: entryName, reason });
        logFn(`Skipping ${entryName}: ${reason}`);
      }
    }
  }
  return result;
}

/**
 * Why an update must NOT overwrite this install, or null when it is safe.
 *
 * An update copies the update branch's files over the install. When the install
 * is a git checkout someone develops in, that silently throws away work that
 * isn't on the update branch yet. It happened: a fix committed locally but not
 * pushed (7ee86a2, "never run a second claude process on a session") was undone
 * by the next update, which copied the older branch over it. The duplicate-session
 * bug it fixed came back for weeks. Installs that are not git checkouts (the
 * normal installer and zip installs) are never blocked.
 *
 * Blocks when the checkout has
 * - uncommitted changes to tracked files (package.json files are ignored: every
 *   `npm run build:hive` bumps their version; so are files the last update
 *   wrote, while they still match what it wrote), or
 * - commits the update branch doesn't have: HEAD is not an ancestor of
 *   `latestSha` when that commit is known locally, else commits ahead of the
 *   upstream branch.
 */
export function localWorkAtRisk(repoDir: string, latestSha: string | null): string | null {
  if (!isCheckoutRoot(repoDir)) return null;

  // Staged and unstaged changes to tracked files, by name, minus the files the
  // last update wrote that nobody has changed since (see UPDATE_MANIFEST).
  let dirty = dirtyTrackedFiles(repoDir);
  const installed = readUpdateManifest(repoDir);
  if (dirty.length && installed.size) {
    const now = worktreeBlobIds(repoDir, dirty.filter((f) => installed.has(f)));
    dirty = dirty.filter((f) => !now.has(f) || now.get(f) !== installed.get(f));
  }
  if (dirty.length) {
    const list = dirty.slice(0, 5).join(', ') + (dirty.length > 5 ? ` and ${dirty.length - 5} more` : '');
    return `This install is a git checkout with uncommitted changes (${list}). Updating would overwrite them. Commit and push them to the update branch, then update (or pull with git).`;
  }

  let ahead = 0;
  if (latestSha && /^[0-9a-f]{7,40}$/i.test(latestSha) && git(`cat-file -e ${latestSha}^{commit}`, repoDir) !== null) {
    if (git(`merge-base --is-ancestor HEAD ${latestSha}`, repoDir) === null) {
      ahead = Number(git(`rev-list --count ${latestSha}..HEAD`, repoDir) ?? '1') || 1;
    }
  } else {
    ahead = Number(git('rev-list --count @{u}..HEAD', repoDir) ?? '0') || 0;
  }
  if (ahead > 0) {
    return `This install is a git checkout with ${ahead} commit${ahead === 1 ? '' : 's'} that the update branch doesn't have. Updating would undo ${ahead === 1 ? 'it' : 'them'}. Push to the update branch first, then update (or pull with git).`;
  }
  return null;
}

export async function applyUpdates(cfg: UpdaterConfig, onProgress?: ProgressCallback): Promise<UpdateResult> {
  const progress = onProgress ?? (() => {});
  log('Applying updates...');
  progress('starting', 'Preparing update...');

  const source = await cfg.getSource();
  const previousVersion = getLocalVersion(cfg.repoDir);
  const { repoDir } = cfg;
  const versionFile = join(repoDir, '.hive-version');

  if (!source) {
    return {
      success: false,
      message: 'No update source configured. Choose a repository in Settings → Updates.',
      previousVersion,
      newVersion: previousVersion,
      dependenciesUpdated: false,
      rebuilt: false,
      restarting: false,
    };
  }

  try {
    // Save package.json hashes before update
    const pkgPath = join(repoDir, 'package.json');
    const lockPath = join(repoDir, 'package-lock.json');
    const oldPkgHash = hashFile(pkgPath);
    const oldLockHash = hashFile(lockPath);

    // Download latest source as a zip from the update source
    progress('downloading', 'Downloading latest source...');
    log('Downloading latest source...');
    const zipPath = join(repoDir, '.update.zip');
    try { unlinkSync(zipPath); } catch { /* ignore */ }
    const latestBefore = await source.getLatestCommit();

    // Never overwrite work that isn't on the update branch (see localWorkAtRisk).
    const atRisk = localWorkAtRisk(repoDir, latestBefore);
    if (atRisk) {
      log(`Update refused: ${atRisk}`);
      progress('error', atRisk);
      return {
        success: false,
        message: atRisk,
        previousVersion,
        newVersion: previousVersion,
        dependenciesUpdated: false,
        rebuilt: false,
        restarting: false,
      };
    }

    writeFileSync(zipPath, await source.downloadArchive());

    // Validate the downloaded zip is not empty/partial (expect at least 100KB for a real repo zip)
    const zipStat = existsSync(zipPath) ? readFileSync(zipPath).length : 0;
    if (zipStat < 100_000) {
      try { unlinkSync(zipPath); } catch { /* ignore */ }
      throw new Error(`Downloaded zip is too small (${zipStat} bytes) — likely a partial or failed download`);
    }
    log(`Download complete (${(zipStat / 1024 / 1024).toFixed(1)} MB)`);

    // Extract zip using adm-zip (no PowerShell needed)
    progress('extracting', 'Extracting update...');
    log('Extracting update...');
    const tmpDir = join(repoDir, '.update-tmp');
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    const zip = new AdmZip(zipPath);
    const extraction = extractTolerantly(zip, tmpDir, log);
    if (extraction.failedCritical.length > 0) {
      throw new Error(
        `Could not extract required files: ${extraction.failedCritical
          .map((f) => `${f.entry} (${f.reason})`)
          .join('; ')}`,
      );
    }
    if (extraction.failedOptional.length > 0) {
      // Non-critical files (third-party binaries under installer/, docs) are
      // allowed to fail. On endpoint-protected machines an AV can delete a
      // flagged binary — nssm.exe is a known example — the instant it is
      // written, and one such file must not abort the whole update.
      log(
        `Skipped ${extraction.failedOptional.length} non-essential file(s): ` +
        extraction.failedOptional.map((f) => `${f.entry} (${f.reason})`).join('; '),
      );
      progress('extracting', `Skipped ${extraction.failedOptional.length} non-essential file(s) — continuing`);
    }
    log(`Extracted ${extraction.written} file(s)`);

    // Detect extracted root: archives may be flat (no wrapper dir) or wrapped.
    let extractedRoot = tmpDir;
    if (!existsSync(join(tmpDir, 'apps'))) {
      const entries = readdirSync(tmpDir);
      const subDir = entries.find(e => statSync(join(tmpDir, e)).isDirectory());
      if (!subDir) {
        throw new Error('Could not find extracted source directory');
      }
      extractedRoot = join(tmpDir, subDir);
      log(`Detected wrapped zip, root: ${extractedRoot}`);
    } else {
      log('Detected flat zip (no wrapper directory)');
    }

    // Copy directories from extracted source to installed location using Node fs.cpSync
    progress('copying', 'Copying updated files...');
    const dirsToSync = ['apps', 'packages', 'scripts', 'installer'];
    for (const dir of dirsToSync) {
      const src = join(extractedRoot, dir);
      const dest = join(repoDir, dir);
      if (existsSync(src)) {
        // If dest exists as a file but src is a directory (or vice versa), remove dest first
        if (existsSync(dest)) {
          const srcIsDir = statSync(src).isDirectory();
          const destIsDir = statSync(dest).isDirectory();
          if (srcIsDir !== destIsDir) {
            log(`Removing conflicting ${destIsDir ? 'directory' : 'file'} at ${dir} (replacing with ${srcIsDir ? 'directory' : 'file'})`);
            rmSync(dest, { recursive: true, force: true });
          }
        }
        log(`Copying ${dir}...`);
        cpSync(src, dest, { recursive: true, force: true });
      } else {
        log(`Skipping ${dir} (not in update)`);
      }
    }

    // Copy root-level files (package.json, etc.)
    log('Copying root files...');
    const rootEntries = readdirSync(extractedRoot);
    for (const entry of rootEntries) {
      const srcPath = join(extractedRoot, entry);
      if (statSync(srcPath).isFile()) {
        cpSync(srcPath, join(repoDir, entry), { force: true });
      }
    }

    // Clean up temp files using Node fs
    log('Cleaning up temp files...');
    rmSync(tmpDir, { recursive: true, force: true });
    try { unlinkSync(zipPath); } catch { /* ignore */ }

    // Record the version we just installed
    progress('versioning', 'Recording version...');
    const newVersion = latestBefore ?? 'unknown';
    alignCheckoutHead(repoDir, latestBefore);
    log(`Writing version file: ${newVersion.slice(0, 8)} → ${versionFile}`);
    try {
      writeFileSync(versionFile, newVersion, 'utf-8');
    } catch (writeErr) {
      log(`Failed to write version file: ${(writeErr as Error).message}`);
    }

    // Check if dependencies changed
    const newPkgHash = hashFile(pkgPath);
    const newLockHash = hashFile(lockPath);
    let dependenciesUpdated = false;

    if (newPkgHash !== oldPkgHash || newLockHash !== oldLockHash) {
      progress('installing', 'Installing dependencies...');
      log('Dependencies changed, running npm install...');
      const installResult = run('npm install', repoDir);
      log(`npm install ${installResult !== null ? 'succeeded' : 'FAILED'}`);
      dependenciesUpdated = true;
    } else {
      log('Dependencies unchanged, skipping npm install');
    }

    // Ensure Playwright's Chromium is present (used by the Claude Design "Capture preview" feature).
    // Best-effort: if it fails the rest of the update still applies and only the screenshot
    // route degrades. Idempotent — Playwright's CLI is a fast no-op when up to date.
    // We deliberately do NOT override PLAYWRIGHT_BROWSERS_PATH here: the install-time and
    // service runtime must agree on a single browser location. Fresh installs (hive.nsi) set
    // the env on the service, so updater inherits it and downloads to the matching path.
    // Existing services with no env var use Playwright's default cache; updater follows suit.
    if (existsSync(join(repoDir, 'node_modules', 'playwright'))) {
      progress('installing-browser', 'Installing Chromium for screenshots...');
      log(`Ensuring Playwright Chromium is installed (PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH ?? '<default>'})...`);
      const pwResult = runWithTimeout('npx playwright install chromium', repoDir, 600000);
      log(`playwright install chromium ${pwResult !== null ? 'succeeded' : 'FAILED (screenshot Capture will be disabled)'}`);
    }

    // Rebuild
    progress('building', `Building app...`);
    log('Rebuilding (npm run build:hive)...');
    const buildResult = run('npm run build:hive', repoDir);
    log(`Build ${buildResult !== null ? 'succeeded' : 'FAILED'}`);
    const rebuilt = buildResult !== null;

    // After npm install and the build, so their rewrites of package-lock.json
    // count as the update's output too.
    recordUpdatedFiles(repoDir, latestBefore);

    if (rebuilt) {
      progress('restarting', 'Restarting server...');
      log('Rebuild complete. Scheduling restart...');
      setTimeout(() => selfRestart(cfg), 2000);
    }

    progress('done', rebuilt ? 'Update complete!' : 'Build failed after update');

    return {
      success: rebuilt,
      message: rebuilt ? 'Update applied successfully. Restarting...' : 'Build failed after update',
      previousVersion,
      newVersion,
      dependenciesUpdated,
      rebuilt,
      restarting: rebuilt,
    };
  } catch (err) {
    progress('error', `Update failed: ${(err as Error).message}`);
    return {
      success: false,
      message: `Update failed: ${(err as Error).message}`,
      previousVersion,
      newVersion: previousVersion,
      dependenciesUpdated: false,
      rebuilt: false,
      restarting: false,
    };
  }
}
