// @ts-check
// A session is never "unknown". Repo resolution, in order: the cwd's git top-level directory name;
// a cwd under ~/.claude is "Claude tooling" (the double-shot-latte plugin's judge runs live there);
// a missing cwd is read from the process (`lsof -p <pid> -d cwd`); what still cannot be resolved
// is the caller's business (a subagent inherits its parent's repo, a peer its last partner's) and is
// flagged so the page can show a "?" badge instead of inventing a nebula.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TOOLING_REPO = 'Claude tooling';

/**
 * Every git run on a directory a session names. A repo's own config can name programs git runs on reads
 * (core.fsmonitor on any index refresh) or hooks: both are turned off on the command line, which outranks the repo.
 * No prompt for credentials, and no optional lock taken on a repo a session is working in.
 */
export const GIT_SAFE_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
export const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });

/**
 * `git -C <dir> <args>` read-only and quiet: its trimmed stdout, or null when it fails or `dir` is not absolute.
 * @param {string} dir @param {string[]} args @param {number} [timeout]
 */
export function safeGit(dir, args, timeout = 4000) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  try {
    return execFileSync('git', ['-C', dir, ...GIT_SAFE_ARGS, ...args], {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitEnv(),
    }).trim();
  } catch {
    return null;
  }
}

/** @type {Map<string, string>} cwd → repo */
const cache = new Map();

/** @param {string} cwd @param {{home?: string, git?: (cwd: string) => string|null}} [opts] */
export function resolveRepo(cwd, opts = {}) {
  if (!cwd) return null;
  const hit = cache.get(cwd);
  if (hit) return hit;
  const home = opts.home || os.homedir();
  let repo = null;
  if (cwd === path.join(home, '.claude') || cwd.startsWith(`${path.join(home, '.claude')}/`)) repo = TOOLING_REPO;
  else {
    const top = (opts.git || gitTopLevel)(cwd);
    if (top) {
      // a linked worktree under <repo>/.claude/worktrees/<name> belongs to <repo>
      const parts = top.split('/').filter(Boolean);
      const wt = parts.indexOf('.claude');
      repo = wt > 0 && parts[wt + 1] === 'worktrees' ? parts[wt - 1] : parts[parts.length - 1];
    }
  }
  if (!repo) {
    const parts = cwd.split('/').filter(Boolean);
    const wt = parts.indexOf('.claude');
    repo = wt > 0 && parts[wt + 1] === 'worktrees' ? parts[wt - 1] : parts[parts.length - 1] || null;
  }
  if (repo) cache.set(cwd, repo);
  return repo;
}

/** @param {string} cwd */
export function gitTopLevel(cwd) {
  if (!fs.existsSync(cwd)) return null;
  return safeGit(cwd, ['rev-parse', '--show-toplevel'], 3000) || null;
}

/** The working directory of a live process, or null. One lsof call; callers cache per pid. */
/** @param {number} pid */
export function cwdOfPid(pid) {
  try {
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return (
      out
        .split('\n')
        .find((l) => l.startsWith('n'))
        ?.slice(1) || null
    );
  } catch {
    return null;
  }
}

/** Friendly display names for repos, from config/repos.json ({"names": {raw: label}}). */
export function loadRepoNames(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j.names || {};
  } catch {
    return {};
  }
}

/**
 * A holder with no registered session of its own (an in-process agent such as Zeus's Nimbus-P0) still works in a
 * directory: ~/code/<Repo>-<first word of its name> (Orbit-nimbus) or a worktree named after it under
 * ~/code/<Repo>/.claude/worktrees/. The first match, or null. Read-only; cached a minute per name.
 * @param {string} name @param {{code?: string, now?: number}} [opts]
 */
export function guessWorktree(name, opts = {}) {
  const now = opts.now ?? Date.now();
  const hit = guessCache.get(name);
  if (hit && now - hit.at < 60_000) return hit.dir;
  const code = opts.code || path.join(os.homedir(), 'code');
  const word = String(name || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)[0];
  const full = String(name || '').toLowerCase();
  let dir = null;
  if (word.length >= 3) {
    let repos = [];
    try {
      repos = fs
        .readdirSync(code, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      /* no code dir */
    }
    // `Orbit-nimbus` for Nimbus-P0, and `Orbit-robin-3702` for Robin: the word as a whole dash segment
    const sib = repos.find((r) => r.toLowerCase().split('-').slice(1).includes(word));
    if (sib) dir = path.join(code, sib);
    for (const r of repos) {
      if (dir) break;
      const wt = path.join(code, r, '.claude', 'worktrees');
      try {
        const w = fs.readdirSync(wt).find((n) => n.toLowerCase() === full || n.toLowerCase() === word);
        if (w) dir = path.join(wt, w);
      } catch {
        /* no worktrees here */
      }
    }
  }
  guessCache.set(name, { at: now, dir });
  return dir;
}
/** @type {Map<string, {at: number, dir: string|null}>} */
const guessCache = new Map();
