// @ts-check
// Checks that went red on a commit pushed to a watched branch, for the orchestrator's alerts. GitHub's own record of
// pushes (the repo's activity) says which commits those are, so a merge counts and a restart loses nothing. Each
// branch's tip is always watched, a commit it moved past for WATCH_MS more. A red check is reported once it is a
// verdict: never one of a cancelled run, of a run a newer one of the same workflow replaced, or a cancelled build.
import { repoPath } from './fleet.mjs';

export const CHECKS_POLL_MS = 60_000;
export const WATCH_BRANCHES = ['dev', 'main'];
const WATCH_MS = 3 * 3600_000;
/** A check that ended longer ago than this is no news. Shorter than alerts.jsonl remembers, so a restart repeats none. */
export const RED_FRESH_MS = 12 * 3600_000;
const PUSHES = 5; // the latest pushes read per branch
const PAGE = 100;
const PAGES_MAX = 3;
const RATE_FLOOR = 500; // of GitHub's 5000 an hour; an unchanged answer costs nothing
const RED = new Set(['failure', 'timed_out', 'startup_failure']);

/**
 * Pure: the check runs whose red is a verdict. A job that only gathers others' results ends `failure` when its run is
 * cancelled, so a red one is held back while its run is going and has cancelled jobs, and dropped if the run ends cancelled.
 * @param {any[]} checkRuns @param {any[]} runs the commit's workflow runs
 * @returns {{check: string, at: number}[]}
 */
export function redCheckRuns(checkRuns, runs) {
  const bySuite = new Map(runs.map((r) => [r.check_suite_id, r]));
  const line = (/** @type {any} */ r) => `${r.workflow_id}|${r.event}|${r.head_branch}`;
  /** @type {Map<string, number>} */
  const newest = new Map();
  for (const r of runs) newest.set(line(r), Math.max(newest.get(line(r)) ?? 0, r.run_number));
  const cancelling = new Set(checkRuns.filter((c) => c.conclusion === 'cancelled').map((c) => c.check_suite?.id));
  return checkRuns
    .filter((c) => {
      if (!RED.has(c.conclusion)) return false;
      const run = bySuite.get(c.check_suite?.id);
      if (!run) return true; // another app's check, with no workflow run behind it
      if (run.conclusion === 'cancelled' || run.run_number < (newest.get(line(run)) ?? 0)) return false;
      return run.status === 'completed' || !cancelling.has(c.check_suite?.id);
    })
    .map((c) => ({ check: String(c.name), at: Date.parse(c.completed_at) }));
}

/** Pure: the red commit statuses (a build integration's); a cancelled build says so only in words. @param {any[]} statuses */
export function redStatuses(statuses) {
  return statuses
    .filter((s) => (s.state === 'failure' || s.state === 'error') && !/cancell?ed/i.test(s.description || ''))
    .map((s) => ({ check: String(s.context), at: Date.parse(s.updated_at) }));
}

export class Checks {
  /**
   * @param {{gh: (url: string, opts?: {keep?: boolean}) => Promise<any>, forget?: (url: string) => void,
   *   repos: {repo: string, local: string}[], rateRemaining?: () => string | number | null, now?: () => number}} opts
   *   forget: drop what is kept for a path no longer read
   */
  constructor(opts) {
    this.gh = opts.gh;
    this.forget = opts.forget || (() => {});
    this.repos = opts.repos;
    this.rateRemaining = opts.rateRemaining || (() => null);
    this.now = opts.now || (() => Date.now());
    /** @type {Map<string, {repo: string, sha: string, branches: string[], check: string, at: number}[]>} repo → its red checks */
    this.byRepo = new Map();
    /** @type {Map<string, Set<string>>} repo → the paths kept for its watched commits */
    this.paths = new Map();
    this.polling = false;
  }

  /** The red checks of the watched commits, as last read. */
  red() {
    const cut = this.now() - RED_FRESH_MS;
    return [...this.byRepo.values()].flat().filter((r) => r.at >= cut);
  }

  async poll() {
    const left = this.rateRemaining();
    if (this.polling || (left !== null && Number(left) < RATE_FLOOR)) return;
    this.polling = true;
    try {
      // a repo that cannot be read keeps what was last read of it
      await Promise.allSettled(this.repos.map((r) => this.pollRepo(r)));
    } finally {
      this.polling = false;
    }
  }

  /** @param {string} repo @returns {Promise<Map<string, string[]>>} sha → the watched branches it was pushed to */
  async commits(repo) {
    const cut = this.now() - WATCH_MS;
    /** @type {Map<string, string[]>} */
    const out = new Map();
    for (const branch of WATCH_BRANCHES) {
      const pushes = await this.gh(`${repoPath(repo)}/activity?ref=${branch}&per_page=${PUSHES}`);
      pushes.forEach((/** @type {any} */ p, /** @type {number} */ i) => {
        if (/^0+$/.test(p.after) || (i > 0 && Date.parse(p.timestamp) < cut)) return; // deleted, or moved past long ago
        const on = out.get(p.after) || [];
        if (!on.includes(branch)) out.set(p.after, [...on, branch]);
      });
    }
    return out;
  }

  /** @param {{repo: string, local: string}} r */
  async pollRepo({ repo, local }) {
    /** @type {Set<string>} */
    const paths = new Set();
    const read = (/** @type {string} */ url) => {
      paths.add(url);
      return this.gh(url);
    };
    const red = [];
    for (const [sha, branches] of await this.commits(repo)) {
      const at = `${repoPath(repo)}/commits/${sha}`;
      const checkRuns = [];
      for (let page = 1; page <= PAGES_MAX; page++) {
        const got = await read(`${at}/check-runs?per_page=${PAGE}&page=${page}`);
        checkRuns.push(...got.check_runs);
        if (checkRuns.length >= got.total_count) break;
      }
      const { statuses } = await read(`${at}/status?per_page=${PAGE}`);
      const runs = checkRuns.some((c) => RED.has(c.conclusion))
        ? (await read(`${repoPath(repo)}/actions/runs?head_sha=${sha}&per_page=${PAGE}`)).workflow_runs
        : [];
      for (const c of [...redCheckRuns(checkRuns, runs), ...redStatuses(statuses)])
        red.push({ repo: local, sha, branches, ...c });
    }
    this.byRepo.set(repo, red);
    for (const url of this.paths.get(repo) || []) if (!paths.has(url)) this.forget(url);
    this.paths.set(repo, paths);
  }
}
