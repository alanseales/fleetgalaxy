// @ts-check
// Pushes as ships (Zeus for Sam, 2026-12-07): a session (planet) pushes a branch (berth) to a remote repo (dock).
// Seen from the process table, which is read every 10 s, so a push that is over in under 10 s may not be seen.
// While a `git push` runs, the gate steps under it (lefthook, vitest, tsc, terraform…) are its stages; when it exits,
// the remote-tracking ref says how it ended: it moved to the pushed sha → docked; it did not → turned back, at the
// step last seen running (`at`). Each step is listed once, in first-seen order, so a push's steps stay as short as
// its gate. Read-only: `git rev-parse` and `git remote get-url`, nothing that writes or talks to the network.
import path from 'node:path';
import { holderActivity } from './box.mjs';
import { safeGit } from './repos.mjs';

const PUSH = /(?:^|\/|\s)git(?:\s+-C\s+(\S+))?\s+push\b(.*)$/;
/** Turned-back approaches and docks kept this long, for the timeline's push lane. */
export const PUSH_KEEP_MS = 12 * 3600_000;

/**
 * Pure: the branch a push command sends to, from its refspec (`HEAD:dev` → dev, `feat/x` → feat/x), else null.
 * @param {string} args  the text after `git push`
 */
export function pushTarget(args) {
  const words = args
    .trim()
    .split(/\s+/)
    .filter((w) => w && !w.startsWith('-'));
  const spec = words[1]; // [remote, refspec]
  if (!spec) return null;
  const dst = spec.includes(':') ? spec.split(':')[1] : spec;
  const b = dst.replace(/^\+/, '').replace(/^refs\/heads\//, '');
  return /^[\w./-]{1,120}$/.test(b) && b !== 'HEAD' ? b : null;
}

/** Pure: `git@github.com:Org/repo.git` or `https://github.com/Org/repo` → `repo` (the dock's name). @param {string} url */
export function dockName(url) {
  const m = String(url || '')
    .trim()
    .match(/[/:]([\w.-]+?)(?:\.git)?\/?$/);
  return m ? m[1] : null;
}

/** @param {string} dir @param {string[]} args */
const git = (dir, args) => safeGit(dir, args);

/**
 * Pure: the directory a push runs in. `git -C <dir>` from argv is relative to the pushing process's own cwd, never to
 * FleetGalaxy's: a relative one is resolved against that cwd, or the push is skipped when the cwd is unknown.
 * @param {string|undefined} dashC @param {string|null} cwd
 */
export function pushDir(dashC, cwd) {
  const base = cwd && path.isAbsolute(cwd) ? cwd : null;
  if (!dashC) return base;
  if (path.isAbsolute(dashC)) return dashC;
  return base ? path.resolve(base, dashC) : null;
}

/** Pure: a push event's steps, each once in first-seen order. Older logs listed alternating tools on every tick. @param {any} ev */
export function stepsOnce(ev) {
  return ev?.type === 'push' && Array.isArray(ev.steps) ? { ...ev, steps: [...new Set(ev.steps)] } : ev;
}

export class Pushes {
  /**
   * @param {{emit: (ev: any) => void, sessionOfPid?: (pid: number) => string|null, cwdOfPid?: (pid: number) => string|null,
   *   repoOf?: (dir: string) => string|null, git?: (dir: string, args: string[]) => string|null, now?: () => number,
   *   ancestorIn?: (pid: number, known: Set<number>) => number|null,
   *   claudePidsOf?: (pids: number[]) => Map<number, number>, sessionOfClaudePid?: (pid: number) => string|null,
   *   sessionsIn?: (dir: string) => string[]}} opts
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.sessionOfPid = opts.sessionOfPid || (() => null);
    this.cwdOfPid = opts.cwdOfPid || (() => null);
    this.repoOf = opts.repoOf || (() => null);
    this.git = opts.git || git;
    this.now = opts.now || (() => Date.now());
    this.ancestorIn = opts.ancestorIn || (() => null);
    this.claudePidsOf = opts.claudePidsOf || (() => new Map());
    this.sessionOfClaudePid = opts.sessionOfClaudePid || (() => null);
    this.sessionsIn = opts.sessionsIn || (() => []);
    /** @type {Map<number, any>} pid → the push in flight */
    this.flying = new Map();
    /** @type {any[]} pushes that ended, newest last */
    this.done = [];
  }

  /**
   * Whose push this is. A push a session ran in the background is reparented to launchd, so its tree reaches no
   * session; it still carries the session's CLAUDE_PID. Failing both, the one live session working in that repo,
   * and none when two are: a wrong name is worse than "unknown session".
   * @param {number} pid @param {string} dir @returns {string|null}
   */
  whose(pid, dir) {
    const byTree = this.sessionOfPid(pid);
    if (byTree) return byTree;
    const claude = this.claudePidsOf([pid]).get(pid);
    const byEnv = claude ? this.sessionOfClaudePid(claude) : null;
    if (byEnv) return byEnv;
    const here = [...new Set(this.sessionsIn(dir))];
    return here.length === 1 ? here[0] : null;
  }

  /**
   * One pass over the process table.
   * @param {{pid: number, ppid?: number, etime: string, command: string}[]} rows
   */
  tick(rows) {
    const now = this.now();
    const pushRows = rows.filter((r) => PUSH.test(r.command || ''));
    const pushPids = new Set(pushRows.map((r) => r.pid));
    for (const r of pushRows) {
      if (this.flying.has(r.pid) || pushPids.has(r.ppid ?? 0)) continue; // a git push under a git push is the same one
      const m = (r.command || '').match(PUSH);
      const dashC = m?.[1];
      const dir = pushDir(dashC, dashC && path.isAbsolute(dashC) ? null : this.cwdOfPid(r.pid));
      if (!dir) continue;
      const branch = pushTarget(m?.[2] || '') || this.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const sha = this.git(dir, ['rev-parse', 'HEAD']);
      const dock = dockName(this.git(dir, ['remote', 'get-url', 'origin']) || '');
      const session = this.whose(r.pid, dir);
      const prior = this.done.filter(
        (p) => p.session === session && p.dock === dock && p.branch === branch && now - p.endedAt < 6 * 3600_000,
      );
      const p = {
        pid: r.pid,
        dir,
        session,
        repo: this.repoOf(dir),
        dock,
        branch,
        sha: sha ? sha.slice(0, 9) : null,
        fullSha: sha,
        startedAt: now,
        approach: prior.filter((x) => x.outcome === 'turned back').length + 1,
        steps: /** @type {string[]} */ ([]),
        at: /** @type {string|null} */ (null),
      };
      this.flying.set(r.pid, p);
      this.emit({
        type: 'push',
        phase: 'start',
        ...this.public(p),
        summary: `push → ${dock || '?'} · ${branch || '?'}`,
      });
    }
    // the gate's stages: test-ish processes under each push
    for (const p of this.flying.values()) {
      const under = rows.filter((r) => r.pid !== p.pid && this.ancestorIn(r.pid, new Set([p.pid])) === p.pid);
      // each stage once, in the order first seen: two tools running side by side are seen every tick, and listing
      // them as they alternate grew one push's steps (and every step event's copy of them) without end
      for (const a of holderActivity(under, () => true, undefined)) {
        if (a.tool === 'git push' || a.tool === 'lefthook') continue;
        p.at = a.tool;
        if (p.steps.includes(a.tool)) continue;
        p.steps.push(a.tool);
        this.emit({ type: 'push', phase: 'step', ...this.public(p), step: a.tool, summary: `gate: ${a.tool}` });
      }
    }
    for (const [pid, p] of this.flying) {
      if (pushPids.has(pid)) continue;
      this.flying.delete(pid);
      const remote = p.branch ? this.git(p.dir, ['rev-parse', `refs/remotes/origin/${p.branch}`]) : null;
      p.outcome = remote && p.fullSha && remote === p.fullSha ? 'docked' : 'turned back';
      p.endedAt = now;
      this.done.push(p);
      while (this.done.length && now - this.done[0].endedAt > PUSH_KEEP_MS) this.done.shift();
      this.emit({
        type: 'push',
        phase: 'end',
        ...this.public(p),
        outcome: p.outcome,
        endedAt: now,
        summary: `${p.outcome}: ${p.dock || '?'} · ${p.branch || '?'}${p.outcome === 'turned back' && p.at ? ` at ${p.at}` : ''}`,
      });
    }
  }

  /** What the page may see: names, repo, branch, sha and times. Never a path or a command. @param {any} p */
  public(p) {
    return {
      pushPid: p.pid,
      session: p.session,
      repo: p.repo,
      dock: p.dock,
      branch: p.branch,
      sha: p.sha,
      startedAt: p.startedAt,
      approach: p.approach,
      steps: [...p.steps],
      at: p.at,
      ...(p.outcome ? { outcome: p.outcome, endedAt: p.endedAt } : {}),
    };
  }

  snapshot() {
    return { flying: [...this.flying.values()].map((p) => this.public(p)), done: this.done.map((p) => this.public(p)) };
  }
}
