// @ts-check
// Pushes as ships: a session (planet) pushes a branch (berth) to a remote repo (dock).
// Seen from the process table, which is read every 10 s, so a push that is over in under 10 s may not be seen.
// While a `git push` runs, the gate steps under it (lefthook, vitest, tsc, terraform…) are its stages. Where it goes is
// read from the push itself (its remote and refspec), never from the branch checked out where it runs. When its process
// is gone, the remote-tracking ref of that destination says how it ended: it holds the pushed sha → docked; it does not →
// turned back, at the step last seen running (`at`); no such ref to ask (a push to a bare URL, a tag, one that ended
// while the server was down) → unknown. Each step is listed once, in first-seen order, so a push's steps stay as short as
// its gate. Read-only: `git rev-parse`, `merge-base` and `remote get-url`, nothing that writes or talks to the network.
import path from 'node:path';
import { holderActivity } from './box.mjs';
import { safeGit } from './repos.mjs';

// git itself, not a shell whose command line mentions a push: the shell also holds what runs before and after it, its
// variables are not filled in yet, and a script that only searches for the words is no push at all
// (-C and -c are kept out of the second alternative: two readings of one word would make a long line take forever)
const PUSH = /^(?:\S*\/)?git((?:\s+(?:-[Cc]\s+\S+|(?!-[Cc]\s)--?[A-Za-z][\w-]*(?:=\S*)?))*)\s+push(?=\s|$)(.*)$/;
const DASH_C = /\s-C\s+(\S+)/;
/** `git push` options whose value is the next word. */
const TAKES_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
/** Turned-back approaches and docks kept this long, for the timeline's push lane. */
export const PUSH_KEEP_MS = 12 * 3600_000;

/**
 * Pure: what a push command says: its remote, and each refspec's source and destination (`HEAD:dev`, `<sha>:refs/heads/dev`).
 * `branch` is null when the destination is not a branch it names (a tag, `HEAD`); `src` is empty when it deletes one.
 * @param {string} args  the text after `git push`
 */
export function pushSpec(args) {
  const all = args.trim().split(/\s+/).filter(Boolean);
  const flags = all.filter((w) => w.startsWith('-'));
  const words = all.filter((w, i) => !w.startsWith('-') && !TAKES_VALUE.has(all[i - 1]));
  const has = (/** @type {string[]} */ ...names) => names.some((n) => flags.includes(n));
  const specs = words.slice(1).map((spec) => {
    const [src, dst = src] = spec.replace(/^\+/, '').split(':');
    const b = dst.replace(/^refs\/heads\//, '');
    const named = /^[\w./-]{1,120}$/.test(b) && b !== 'HEAD' && !b.startsWith('refs/');
    return { src: has('-d', '--delete') ? '' : src, branch: named ? b : null };
  });
  return {
    remote: words[0] || null,
    specs,
    dryRun: has('-n', '--dry-run'),
    many: has('--all', '--branches', '--mirror', '--tags'), // no one branch to name
  };
}

/** Pure: `git@github.com:Org/repo.git` or `https://github.com/Org/repo` → `repo` (the dock's name). @param {string} url */
export function dockName(url) {
  const m = String(url || '')
    .trim()
    .match(/[/:]([\w.-]+?)(?:\.git)?\/?$/);
  return m ? m[1] : null;
}

/** How long a push that failed is news, and how long a good one of the same commit may take to follow it. */
export const FAILED_NEWS_MS = 30 * 60_000;
export const RETRY_MS = 3 * 60_000;

/**
 * Pure: the pushes that were turned back and not made good within RETRY_MS by one of the same commit to the same place,
 * the latest per commit and place. While a retry is still going, its own end decides.
 * @param {any[]} done @param {any[]} flying @param {number} now
 */
export function failedPushes(done, flying, now) {
  const same = (/** @type {any} */ a, /** @type {any} */ b) =>
    a.dock === b.dock && a.branch === b.branch && (a.sha ? a.sha === b.sha : a.session === b.session);
  return done.filter(
    (p) =>
      p.outcome === 'turned back' &&
      now - p.endedAt >= RETRY_MS &&
      now - p.endedAt <= FAILED_NEWS_MS &&
      !flying.some((q) => same(p, q)) &&
      !done.some((q) => q !== p && q.endedAt >= p.endedAt && q.startedAt > p.startedAt && same(p, q)),
  );
}

/** Pure: `ps` elapsed time (`[[dd-]hh:]mm:ss`) in ms, or null. @param {string} etime */
export function etimeMs(etime) {
  const m = String(etime || '').match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [d, h, min, s] = m.slice(1).map((x) => Number(x || 0));
  return (((d * 24 + h) * 60 + min) * 60 + s) * 1000;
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
    /** @type {Map<number, any>} pid → a push the log left going when the server stopped */
    this.adrift = new Map();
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
   * After a restart: the pushes the log says ended are remembered, and those it left going wait for the first pass,
   * which takes each up again if its process still runs and closes it if not. Call before the first tick.
   * @param {any[]} events  the log, oldest first
   */
  restore(events) {
    /** @type {Map<string, any>} */
    const byKey = new Map();
    for (const { type, ts, phase, step, summary, id, seq, ...p } of events) {
      if (type !== 'push') continue;
      const key = `${p.pushPid}|${p.startedAt}`;
      byKey.set(key, { ...byKey.get(key), ...p, pid: p.pushPid, seenAt: ts || p.startedAt });
    }
    const cut = this.now() - PUSH_KEEP_MS;
    for (const p of byKey.values()) {
      if (p.outcome) {
        if (p.endedAt >= cut) this.done.push(p);
        continue;
      }
      const twin = this.adrift.get(p.pid);
      if (twin) this.end(twin, 'unknown', twin.seenAt); // one pid, two starts: the later one may still be going
      this.adrift.set(p.pid, p);
    }
    this.done.sort((a, b) => a.endedAt - b.endedAt);
  }

  /**
   * Where a push goes and what it carries there: one target per refspec, or the branch git would pick when it names none.
   * @param {string} dir @param {ReturnType<typeof pushSpec>} spec
   */
  targets(dir, spec) {
    const head = () => {
      const b = this.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      return b === 'HEAD' ? null : b;
    };
    let remote = spec.remote;
    let specs = spec.specs;
    if (!specs.length) {
      const to = remote || spec.many ? null : this.git(dir, ['rev-parse', '--abbrev-ref', '@{push}']);
      const cut = to ? to.indexOf('/') : -1;
      if (to && cut > 0) remote = to.slice(0, cut);
      specs = [{ src: 'HEAD', branch: to && cut > 0 ? to.slice(cut + 1) : spec.many ? null : head() }];
    }
    remote ||= 'origin';
    const isUrl = /[:/]/.test(remote);
    return {
      dock: dockName(isUrl ? remote : this.git(dir, ['remote', 'get-url', remote]) || ''),
      targets: specs.map(({ src, branch }) => {
        const to = branch || (src === 'HEAD' && !spec.many ? head() : null);
        const ref = to && !isUrl ? `refs/remotes/${remote}/${to}` : null;
        return {
          branch: to,
          deletes: !src,
          remote,
          // a source is a name or a sha, never an option
          sha: /^[\w@][\w./@^~{}-]*$/.test(src) ? this.git(dir, ['rev-parse', src]) : null,
          ref,
          before: ref ? this.git(dir, ['rev-parse', ref]) : null,
        };
      }),
    };
  }

  /** Whether the destination holds what was pushed. @param {string} dir @param {any} t @returns {'docked'|'turned back'|'unknown'} */
  landed(dir, t) {
    if (!t.ref) return 'unknown';
    const holds = this.git(dir, ['rev-parse', t.ref]);
    if (t.deletes) return !t.before ? 'unknown' : holds ? 'turned back' : 'docked';
    if (!holds) {
      // a new branch that never arrived; but a clone that follows only some branches keeps no ref for the others
      const follows = this.git(dir, ['config', '--get-all', `remote.${t.remote}.fetch`]) || '';
      return follows.includes('refs/heads/*:') || follows.includes(`refs/heads/${t.branch}:`)
        ? 'turned back'
        : 'unknown';
    }
    if (holds === t.sha) return 'docked';
    // it moved, and past this commit: another push landed on top of it before this pass
    const past = holds !== t.before && t.sha && this.git(dir, ['merge-base', '--is-ancestor', t.sha, holds]) !== null;
    return past ? 'docked' : 'turned back';
  }

  /** @param {any} p @param {'docked'|'turned back'|'unknown'} outcome @param {number} endedAt */
  end(p, outcome, endedAt) {
    p.outcome = outcome;
    p.endedAt = endedAt;
    this.done.push(p);
    while (this.done.length && this.now() - this.done[0].endedAt > PUSH_KEEP_MS) this.done.shift();
    this.emit({
      type: 'push',
      phase: 'end',
      ...this.public(p),
      summary: `${outcome === 'unknown' ? 'ended, outcome unknown' : outcome}: ${p.dock || '?'} · ${p.branch || '?'}${outcome === 'turned back' && p.at ? ` at ${p.at}` : ''}`,
    });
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
      const dashC = m?.[1].match(DASH_C)?.[1];
      const spec = pushSpec(m?.[2] || '');
      if (spec.dryRun) continue;
      const dir = pushDir(dashC, dashC && path.isAbsolute(dashC) ? null : this.cwdOfPid(r.pid));
      if (!dir) continue;
      const { dock, targets } = this.targets(dir, spec);
      const { branch, sha } = targets[0];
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
        targets,
        startedAt: now,
        approach: prior.filter((x) => x.outcome === 'turned back').length + 1,
        steps: /** @type {string[]} */ ([]),
        at: /** @type {string|null} */ (null),
      };
      this.flying.set(r.pid, p);
      const old = this.adrift.get(r.pid);
      const age = etimeMs(r.etime);
      // the same process, not a new one under a reused pid: it was already running when the log first saw it
      if (old && age !== null && now - age <= old.startedAt + 2000) {
        this.adrift.delete(r.pid);
        const { startedAt, approach, steps = [], at = null } = old;
        Object.assign(p, { startedAt, approach, steps: [...steps], at, session: session || old.session });
        continue;
      }
      this.emit({
        type: 'push',
        phase: 'start',
        ...this.public(p),
        summary: `push → ${dock || '?'} · ${branch || '?'}`,
      });
    }
    // ended while the server was down: nobody saw how, so it is closed where it was last seen
    for (const p of this.adrift.values()) this.end(p, 'unknown', p.seenAt);
    this.adrift.clear();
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
      const ends = p.targets.map((/** @type {any} */ t) => ({ t, how: this.landed(p.dir, t) }));
      // several refspecs: the one that did not land is the one to show
      const told =
        ends.find((/** @type {any} */ e) => e.how === 'turned back') ||
        ends.find((/** @type {any} */ e) => e.how === 'unknown') ||
        ends[0];
      p.branch = told.t.branch;
      p.sha = told.t.sha ? told.t.sha.slice(0, 9) : null;
      this.end(p, told.how, now);
    }
  }

  /** The pushes to tell the orchestrator about. */
  failed() {
    return failedPushes(this.done, [...this.flying.values()], this.now());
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
