// @ts-check
// The minutes GitHub would have billed for the jobs our own runners did: every finished run of the served private
// repos, read once from GitHub, each job rounded up to a whole minute the way GitHub bills. Kept by run in
// data/ci-minutes.json, so nothing is counted twice and a restart or a day switched off loses nothing.
import fs from 'node:fs';
import { privateFile, writePrivate } from './events.mjs';
import { repoPath } from './fleet.mjs';

export const CI_MINUTES_POLL_MS = 300_000;
const CALLS_PER_POLL = 100; // GitHub requests, so counting back over months is spread out
const RATE_FLOOR = 2500; // of GitHub's 5000 an hour: the rest belongs to everything else on this login
const OPEN_DAYS = 3; // a day is read again for this long: its runs may still finish or be run again
const DAY_MS = 86_400_000;
const PAGE = 100;
const PAGES_MAX = 10; // GitHub lists at most 1000 runs for one search

/** @typedef {[attempt: number, day: string, jobs: number, minutes: number]} RunRow */
/** @typedef {{from: string, to: string}} Read the days read in full, both ends included; from > to when none */

const dayOf = (/** @type {number} */ t) => new Date(t).toISOString().slice(0, 10); // UTC, as GitHub's `created` filter
const shift = (/** @type {string} */ day, /** @type {number} */ n) => dayOf(Date.parse(day) + n * DAY_MS);

/**
 * Pure: what one run's jobs would have cost in minutes. Only jobs our own runners did: not GitHub's, not skipped or
 * cancelled before a runner took them. Re-running part of a run lists the untouched jobs again: counted once.
 * @param {any[]} jobs
 */
export function billedMinutes(jobs) {
  const seen = new Set();
  let minutes = 0;
  for (const j of jobs) {
    if (!j.runner_id || j.runner_group_name === 'GitHub Actions' || j.conclusion === 'skipped') continue;
    const ms = Date.parse(j.completed_at) - Date.parse(j.started_at);
    const key = `${j.name}|${j.started_at}`;
    if (!(ms > 0) || seen.has(key)) continue;
    seen.add(key);
    minutes += Math.ceil(ms / 60_000);
  }
  return { jobs: seen.size, minutes };
}

export class CiMinutes {
  /**
   * @param {{gh: (url: string) => Promise<any>, repos: string[], file: string, since?: string | null,
   *   rateRemaining?: () => string | number | null, now?: () => number}} opts since: the day to count from; without
   *   one, the day this first ran
   */
  constructor(opts) {
    this.gh = opts.gh;
    this.repos = opts.repos;
    this.file = opts.file;
    this.rateRemaining = opts.rateRemaining || (() => null);
    this.now = opts.now || (() => Date.now());
    /** @type {Record<string, RunRow>} run id → what it came to */
    this.runs = {};
    /** @type {Record<string, Read>} repo → the days read */
    this.read = {};
    /** Repos whose latest days are not all read yet. */
    this.behind = new Set(this.repos);
    this.start = dayOf(this.now());
    this.dirty = false;
    this.polling = false;
    this.calls = 0;
    this.load();
    this.since = opts.since || this.start;
  }

  load() {
    privateFile(this.file);
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.runs = j.runs || {};
      this.read = j.read || {};
      this.start = j.start || this.start;
    } catch {
      this.dirty = true; // none yet: the first save records the start day
    }
  }

  save() {
    if (!this.dirty) return;
    try {
      writePrivate(this.file, `${JSON.stringify({ start: this.start, read: this.read, runs: this.runs })}\n`);
      this.dirty = false;
    } catch {
      /* best effort: the next save has it all */
    }
  }

  /** @param {string} url */
  async ask(url) {
    const left = this.rateRemaining();
    if (this.calls >= CALLS_PER_POLL || (left != null && Number(left) < RATE_FLOOR)) throw new Error('enough for now');
    this.calls++;
    return this.gh(url);
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    this.calls = 0;
    const today = dayOf(this.now());
    try {
      for (const back of [false, true]) // new days in every repo first, then further back
        for (const repo of this.repos) {
          const r = (this.read[repo] ??= { from: shift(today, 1 - OPEN_DAYS), to: shift(today, -OPEN_DAYS) });
          try {
            if (back)
              for (let d = shift(r.from, -1); d >= this.since; d = shift(d, -1)) {
                await this.readDay(repo, d);
                r.from = d;
                this.dirty = true;
              }
            else {
              for (let d = shift(r.to, 1); d <= today; d = shift(d, 1)) {
                await this.readDay(repo, d);
                if (d > shift(today, -OPEN_DAYS)) continue;
                r.to = d;
                this.dirty = true;
              }
              this.behind.delete(repo);
            }
          } catch {
            if (!back) this.behind.add(repo);
            /* out of requests, or GitHub said no: the next poll goes on from here */
          }
        }
    } finally {
      this.polling = false;
      this.save();
    }
  }

  /** Every finished run created on one day, unless this attempt of it is already in. @param {string} repo @param {string} day */
  async readDay(repo, day) {
    for (let page = 1; page <= PAGES_MAX; page++) {
      const list = await this.ask(
        `${repoPath(repo)}/actions/runs?status=completed&created=${day}&per_page=${PAGE}&page=${page}`,
      );
      for (const run of list.workflow_runs) {
        if (run.repository?.private === false) continue; // GitHub's runners are free for a public repo
        const attempt = run.run_attempt || 1;
        if (this.runs[run.id]?.[0] === attempt) continue;
        const sum = billedMinutes(await this.jobsOf(repo, run.id));
        this.runs[run.id] = [attempt, day, sum.jobs, sum.minutes];
        this.dirty = true;
      }
      if (list.workflow_runs.length < PAGE) return;
    }
  }

  /** The jobs of every attempt of a run. @param {string} repo @param {number} id */
  async jobsOf(repo, id) {
    const jobs = [];
    for (let page = 1; page <= PAGES_MAX; page++) {
      const got = (await this.ask(`${repoPath(repo)}/actions/runs/${id}/jobs?filter=all&per_page=${PAGE}&page=${page}`))
        .jobs;
      jobs.push(...got);
      if (got.length < PAGE) break;
    }
    return jobs;
  }

  /** `complete` is false while any day since `since` is still to be read, so the total is known to be short. */
  snapshot() {
    let jobs = 0,
      minutes = 0;
    for (const [, day, j, m] of Object.values(this.runs))
      if (day >= this.since) {
        jobs += j;
        minutes += m;
      }
    const complete = this.repos.every((r) => !this.behind.has(r) && this.read[r].from <= this.since);
    return { jobs, minutes, since: this.since, complete };
  }
}
