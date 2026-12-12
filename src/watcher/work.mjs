// @ts-check
// Is a lane holder working when no test process runs? (Zeus, 2026-12-07: "The rule 'no test process for 2 min'
// fires on a builder who is editing or committing.") A lane is active while ANY of: a holder process runs (box.mjs),
// a file under one of the holder's worktrees changed recently, a git commit landed in one, or the lane has waiting_on.
// This module answers the middle two by reading mtimes only: it never opens a file under a worktree, never runs git,
// and nothing it finds (a path, a file name) leaves the watcher; the board is told only "editing" or "git commit".
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Never walked: dependencies, build output, caches and git's own store (Zeus: "excluding node_modules, .next, .git objects"). */
export const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.cache',
  '.vercel',
  'target',
  '.venv',
  '__pycache__',
  '.terraform',
  'playwright-report',
  'test-results',
]);
/** A walk stops after this many entries: a huge tree is sampled, never allowed to stall the watcher. */
export const WALK_MAX = 20_000;

/**
 * The worktree a directory is in: the nearest ancestor (or itself) holding `.git`, a directory or a worktree's file.
 * Never the home directory or ~/code itself. @param {string|null|undefined} dir @param {string} [home]
 */
export function worktreeRoot(dir, home = os.homedir()) {
  if (!dir || !path.isAbsolute(dir)) return null;
  const stop = new Set(['/', home, path.join(home, 'code')]);
  for (let d = path.resolve(dir), i = 0; !stop.has(d) && i < 30; d = path.dirname(d), i++) {
    try {
      fs.lstatSync(path.join(d, '.git'));
      return d;
    } catch {}
  }
  return null;
}

/**
 * When a commit last landed in a worktree: the mtime of its HEAD reflog, which git appends to on every commit (and
 * checkout, reset, merge: all of them work). A worktree's `.git` is a file naming its gitdir. 0 when unknown.
 * @param {string} root
 */
export function lastCommitAt(root) {
  try {
    const dotgit = path.join(root, '.git');
    let gitdir = dotgit;
    if (fs.lstatSync(dotgit).isFile()) {
      const m = fs
        .readFileSync(dotgit, 'utf8')
        .slice(0, 1024)
        .match(/^gitdir:\s*(.+)$/m);
      if (!m) return 0;
      gitdir = path.resolve(root, m[1].trim());
    }
    return fs.statSync(path.join(gitdir, 'logs', 'HEAD')).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The first file or directory under `root` modified after `since` (its mtime), or 0 when none is. Skips SKIP_DIRS
 * and never follows a link; stops at the first hit or after WALK_MAX entries.
 * @param {string} root @param {number} since @param {number} [max]
 */
export function latestEdit(root, since, max = WALK_MAX) {
  const stack = [root];
  let seen = 0;
  while (stack.length && seen < max) {
    const dir = /** @type {string} */ (stack.pop());
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (++seen > max) break;
      if (e.isSymbolicLink() || e.name === '.git') continue; // a worktree's .git file is git's, not an edit
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(p);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        const t = fs.lstatSync(p).mtimeMs;
        if (t > since) return t;
      } catch {}
    }
  }
  return 0;
}

/**
 * The working directories of several processes, in one lsof call. Pids that have gone, or that lsof may not read, are
 * simply missing from the map. @param {number[]} pids @returns {Map<number, string>}
 */
export function cwdsOfPids(pids) {
  /** @type {Map<number, string>} */
  const out = new Map();
  if (!pids.length) return out;
  let text = '';
  try {
    text = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (e) {
    text = String(/** @type {any} */ (e)?.stdout || ''); // lsof exits 1 when one pid is gone; the rest still print
  }
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid) out.set(pid, line.slice(1));
  }
  return out;
}

/**
 * The Claude Code session each process was started by, from the CLAUDE_PID its environment carries, in one ps call.
 * Only that one number is read out of the environment; nothing else in it is kept or returned. A run a session
 * started in the background is reparented to launchd and so is in no session's tree (Zeus, 2026-12-09: a push run
 * from a scratchpad script, a lefthook pre-commit), but it still carries the session's pid.
 * @param {number[]} pids @returns {Map<number, number>}
 */
export function claudePidsOf(pids) {
  /** @type {Map<number, number>} */
  const out = new Map();
  if (!pids.length) return out;
  let text = '';
  try {
    text = execFileSync('ps', ['eww', '-o', 'pid=,command=', '-p', pids.join(',')], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (e) {
    text = String(/** @type {any} */ (e)?.stdout || ''); // ps exits 1 when one pid is gone; the rest still print
  }
  for (const line of text.split('\n')) {
    const pid = Number(line.match(/^\s*(\d+)\s/)?.[1]);
    const claude = Number(line.match(/\sCLAUDE_PID=(\d+)(?=\s|$)/)?.[1]);
    if (pid && claude) out.set(pid, claude);
  }
  return out;
}

/**
 * Every process under `root` in the process table (not `root` itself), nearest first, at most `max`.
 * @param {{pid: number, ppid?: number}[]} rows @param {number} root @param {number} [max]
 */
export function descendants(rows, root, max = 40) {
  /** @type {Map<number, number[]>} */
  const kids = new Map();
  for (const r of rows) if (r.ppid) kids.set(r.ppid, [...(kids.get(r.ppid) || []), r.pid]);
  const out = [];
  const queue = [...(kids.get(root) || [])];
  const seen = new Set([root]);
  while (queue.length && out.length < max) {
    const p = /** @type {number} */ (queue.shift());
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    queue.push(...(kids.get(p) || []));
  }
  return out;
}
