// @ts-check
// Runners and CI runs. Local first: the Docker
// containers labelled with the runner fleet (settings: runnerContainerLabel) and their runner logs say which slot is on which job; GitHub is
// asked only for the waiting line (queued / in-progress runs), ETag-cached, every 30 s. Job ETAs
// are the median of past durations per fleet + job in data/history.json.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { SETTINGS } from '../settings.mjs';
import { DATA_FILE_MODE, privateFile } from './events.mjs';

export const GITHUB_POLL_MS = 30_000;
export const DOCKER_POLL_MS = 10_000;
const HISTORY_MAX = 3000;

// fleet → GitHub repo → runner label → the local checkout name sessions report as their repo (settings: runnerFleets).
export const FLEETS = SETTINGS.runnerFleets;
const fleetOf = (name) => FLEETS.find((f) => f.fleet === name);

/** The only host the GitHub token is ever sent to. */
export const GITHUB_API = 'https://api.github.com';
/**
 * Pure: `owner/name` → `/repos/owner/name`. A repo comes from settings; one that is not a plain owner/name pair (a
 * `..`, a `?`, an extra `/`) would aim the token at some other API path, so it throws instead. @param {string} repo
 */
export function repoPath(repo) {
  const parts = String(repo).split('/');
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || parts.some((p) => /^\.+$/.test(p)))
    throw new Error(`not an owner/name GitHub repo: ${String(repo).slice(0, 80)}`);
  return `/repos/${repo}`;
}

/**
 * Pure: a fleet's GitHub registrations folded per slot. A restarted container registers again under a new suffix
 * (`bds-local-3-1797183530`) and GitHub keeps the dead one listed, offline, for up to a day, so counting registrations
 * would call a healthy fleet "4 / 8 online". A slot is online when any registration for it is; the extra
 * registrations of a slot are `stale`. `slots` is the fleet's configured size (settings: runnerFleets[].slots); without
 * it, the slots GitHub has seen stand in, which cannot notice a slot whose last registration GitHub already dropped.
 * @param {{name?: string, status?: string}[]} regs registrations carrying the fleet's label @param {number} [slots]
 * @returns {{online: number, expected: number, stale: number}}
 */
export function foldRegistrations(regs, slots) {
  /** @type {Map<string, boolean>} slot key → any registration online */
  const bySlot = new Map();
  for (const r of regs) {
    const key = r.name?.match(/-(\d+)-\d+$/)?.[1] ?? `name:${r.name}`;
    bySlot.set(key, bySlot.get(key) || false || r.status === 'online');
  }
  const online = [...bySlot.values()].filter(Boolean).length;
  return {
    online,
    expected:
      Number.isInteger(slots) && /** @type {number} */ (slots) > 0 ? /** @type {number} */ (slots) : bySlot.size,
    stale: regs.length - bySlot.size,
  };
}

/** Pure: a fleet's health is down when runs wait with no runner, or fewer slots are online than it should have. */
export const fleetIsDown = (/** @type {{noRunner?: boolean, online: number, expected: number}} */ h) =>
  !!h.noRunner || h.online < h.expected;

const median = (xs) => {
  if (!xs.length) return null;
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const TS = '(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\dZ): ';
const RUNNING_RE = new RegExp(`^${TS}Running job: (.+)$`);
const DONE_RE = new RegExp(`^${TS}Job (.+) completed with result: (\\w+)$`);
const LISTEN_RE = new RegExp(`^${TS}Listening for Jobs$`);
const isoOf = (ts) => new Date(ts.replace(' ', 'T')).toISOString();

/** Pure: fold runner log lines into a slot state. Exported for tests. */
export function foldRunnerLog(lines, state = { status: 'starting' }) {
  for (const raw of lines) {
    const l = raw.trim();
    let m;
    if ((m = l.match(LISTEN_RE))) {
      if (state.status !== 'done' || isoOf(m[1]) > state.endedAt) state = { status: 'idle', since: isoOf(m[1]) };
    } else if ((m = l.match(RUNNING_RE))) state = { status: 'busy', job: m[2], startedAt: isoOf(m[1]) };
    else if ((m = l.match(DONE_RE)))
      state = { status: 'done', job: m[2], result: m[3], endedAt: isoOf(m[1]), startedAt: state.startedAt };
  }
  return state;
}

export class Fleet {
  /**
   * @param {{emit: (ev: any) => void, historyFile: string, seedFrom?: string, whoPushed?: (createdMs: number, repoHint: string) => string|null, now?: () => number,
   *   procs?: {docker: () => Promise<{id: string, name: string, fleet: string}[]>, dockerOk: boolean}}} opts
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.now = opts.now || (() => Date.now());
    this.historyFile = opts.historyFile;
    this.whoPushed = opts.whoPushed || (() => null);
    /** @type {any[]} */
    this.history = [];
    this.historyDirty = false;
    this.loadHistory(opts.seedFrom);
    /** @type {string|null} */
    this.token = null;
    try {
      this.token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 5000 }).trim() || null;
    } catch {
      this.token = null; // no gh or not logged in: runners still come from Docker
    }
    this.etagCache = new Map();
    this.rateRemaining = null;
    this.procs = opts.procs || null;
    /** @type {Set<number>} GitHub job ids already written to history */
    this.recordedJobs = new Set();
    /** @type {Map<string, {name: string, repo: string, fleet: string, state: string, job: string, etaMs: number, from?: string, startedAt?: string, runId?: number, branch?: string, attempt?: number}>} */
    this.runners = new Map();
    /** @type {Record<string, {runs: any[], error?: string}>} fleet → GitHub runs */
    this.remote = {};
    /** @type {Record<string, {queued: number, running: number}>} local repo name → counts, last emitted */
    this.ciEmitted = {};
    this.dockerOk = true;
    this.githubError = null;
    /** @type {Record<string, {online: number, expected: number, stale: number}>} fleet → its GitHub registrations, per slot */
    this.registered = {};
    /** @type {Record<string, number>} fleet → runner containers Docker has running */
    this.dockerUp = {};
    /** @type {string} the last fleet_health event's key */
    this.healthKey = '';
  }

  /**
   * Per repo: slots online / expected (GitHub's registrations carrying the fleet's label, folded per slot; Docker's
   * running containers when GitHub cannot be asked), dead registrations GitHub still lists (`stale`, never red), how
   * many are busy, how many runs wait, `noRunner` when runs wait and no runner is online, and `down` for either red case
   * (red on the board, an alert to Zeus).
   * @returns {Record<string, {fleet: string, online: number, expected: number, stale: number, docker: number,
   *   busy: number, queued: number, running: number, noRunner: boolean, down: boolean}>}
   */
  health() {
    /** @type {Record<string, any>} */
    const out = {};
    for (const f of FLEETS) {
      const reg = this.registered[f.fleet],
        docker = this.dockerUp[f.fleet] ?? 0,
        c = this.ciEmitted[f.local] || { queued: 0, running: 0 };
      const online = reg ? reg.online : docker,
        expected = reg ? reg.expected : f.slots || docker,
        stale = reg ? reg.stale : 0;
      if (!expected && !c.queued && !c.running) continue; // a fleet that does not exist here
      const busy = [...this.runners.values()].filter((r) => r.fleet === f.fleet && r.state === 'busy').length;
      out[f.local] = {
        fleet: f.fleet,
        online,
        expected,
        docker,
        busy,
        queued: c.queued,
        running: c.running,
        stale,
        noRunner: c.queued > 0 && online === 0,
      };
      out[f.local].down = fleetIsDown(out[f.local]);
    }
    return out;
  }

  /** One fleet_health event whenever any repo's numbers change. */
  emitHealth() {
    const h = this.health();
    const key = JSON.stringify(h);
    if (key === this.healthKey) return;
    this.healthKey = key;
    const red = Object.entries(h).filter(([, v]) => v.down);
    this.emit({
      type: 'fleet_health',
      fleets: h,
      summary: red.length
        ? red
            .map(([repo, v]) => `${repo} ${v.online}/${v.expected} online${v.queued ? ` · ${v.queued} queued` : ''}`)
            .join(' · ')
        : 'all runner fleets online',
    });
  }

  // ---------- history ----------

  loadHistory(seedFrom) {
    privateFile(this.historyFile);
    try {
      this.history = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      return;
    } catch {
      /* none yet */
    }
    if (seedFrom && fs.existsSync(seedFrom)) {
      try {
        fs.copyFileSync(seedFrom, this.historyFile);
        privateFile(this.historyFile);
        this.history = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      } catch {
        this.history = [];
      }
    }
  }
  record(entry) {
    this.history.push(entry);
    if (this.history.length > HISTORY_MAX) this.history = this.history.slice(-HISTORY_MAX);
    this.historyDirty = true;
  }
  flushHistory() {
    if (!this.historyDirty) return;
    this.historyDirty = false;
    fs.writeFile(this.historyFile, JSON.stringify(this.history), { mode: DATA_FILE_MODE }, () => {});
  }
  typicalFor(fleet, job) {
    const ok = this.history.filter((h) => h.fleet === fleet && h.result !== 'Failed' && h.result !== 'Canceled');
    return median(ok.filter((h) => h.job === job).map((h) => h.ms)) ?? median(ok.map((h) => h.ms)) ?? 120_000;
  }

  // ---------- GitHub ----------

  /** One GitHub API read. `url` is a path on api.github.com and nothing else: the token never goes to another host. */
  async gh(url) {
    if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//'))
      throw new Error('GitHub API path only (starting /)');
    const full = `${GITHUB_API}${url}`;
    const cached = this.etagCache.get(full);
    const headers = { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json' };
    if (cached) headers['If-None-Match'] = cached.etag;
    const res = await fetch(full, { headers, signal: AbortSignal.timeout(15_000) });
    this.rateRemaining = res.headers.get('x-ratelimit-remaining') ?? this.rateRemaining;
    if (res.status === 304 && cached) return cached.body;
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${url.replace(/\?.*/, '')}`);
    const body = await res.json();
    const etag = res.headers.get('etag');
    if (etag) this.etagCache.set(full, { etag, body });
    return body;
  }

  async seedHistoryFromGitHub() {
    if (!this.token || this.history.length) return;
    for (const f of FLEETS) {
      try {
        const { workflow_runs } = await this.gh(`${repoPath(f.repo)}/actions/runs?status=completed&per_page=15`);
        for (const r of workflow_runs) {
          const { jobs } = await this.gh(`${repoPath(f.repo)}/actions/runs/${r.id}/jobs?per_page=100`);
          for (const j of jobs) {
            if (!j.started_at || !j.completed_at || !j.labels.includes(f.label)) continue;
            this.record({
              fleet: f.fleet,
              slot: Number(j.runner_name?.match(/-local-(\d+)-/)?.[1]) || null,
              job: j.name,
              startedAt: j.started_at,
              endedAt: j.completed_at,
              ms: new Date(j.completed_at).getTime() - new Date(j.started_at).getTime(),
              result: { success: 'Succeeded', failure: 'Failed', cancelled: 'Canceled' }[j.conclusion] || j.conclusion,
              runId: r.id,
              workflow: r.name,
              seeded: true,
            });
          }
        }
      } catch {
        /* a fleet without history yet */
      }
    }
    this.flushHistory();
  }

  async pollGitHub() {
    if (!this.token) return;
    await Promise.all(
      FLEETS.map(async (f) => {
        try {
          const [q, p] = await Promise.all([
            this.gh(`${repoPath(f.repo)}/actions/runs?status=queued&per_page=30`),
            this.gh(`${repoPath(f.repo)}/actions/runs?status=in_progress&per_page=30`),
          ]);
          const runs = [];
          for (const r of [...q.workflow_runs, ...p.workflow_runs]) {
            const { jobs } = await this.gh(`${repoPath(f.repo)}/actions/runs/${r.id}/jobs?per_page=100`);
            runs.push({
              runId: r.id,
              workflow: r.name,
              branch: r.head_branch,
              headSha: r.head_sha,
              attempt: r.run_attempt,
              createdAt: r.created_at,
              jobs,
            });
          }
          this.remote[f.fleet] = { runs };
          try {
            const { runners } = await this.gh(`${repoPath(f.repo)}/actions/runners?per_page=100`);
            const mine = (runners || []).filter((r) => r.labels?.some((l) => l.name === f.label));
            this.registered[f.fleet] = foldRegistrations(mine, f.slots);
          } catch {
            delete this.registered[f.fleet]; // no admin read on this repo: Docker's count stands in
          }
          for (const r of runs)
            for (const j of r.jobs) {
              if (!j.started_at || !j.completed_at || this.recordedJobs.has(j.id) || !j.labels?.includes(f.label))
                continue;
              this.recordedJobs.add(j.id);
              this.record({
                fleet: f.fleet,
                slot: Number(j.runner_name?.match(/-local-(\d+)-/)?.[1]) || null,
                job: j.name,
                startedAt: j.started_at,
                endedAt: j.completed_at,
                ms: new Date(j.completed_at).getTime() - new Date(j.started_at).getTime(),
                result:
                  { success: 'Succeeded', failure: 'Failed', cancelled: 'Canceled' }[j.conclusion] || j.conclusion,
                runId: r.runId,
                workflow: r.workflow,
              });
            }
          if (this.recordedJobs.size > 5000) this.recordedJobs.clear();
          for (const h of this.history) {
            if (h.fleet !== f.fleet || h.result !== 'Unknown' || !h.runId) continue;
            const j = runs.find((r) => r.runId === h.runId)?.jobs.find((j) => j.name === h.job && j.conclusion);
            if (j) {
              h.result =
                { success: 'Succeeded', failure: 'Failed', cancelled: 'Canceled' }[j.conclusion] || j.conclusion;
              this.historyDirty = true;
            }
          }
          this.githubError = null;
        } catch (e) {
          this.remote[f.fleet] = { ...(this.remote[f.fleet] || { runs: [] }), error: String(e) };
          this.githubError = String(e);
        }
      }),
    );
    this.emitCi();
    this.emitHealth();
    this.flushHistory();
  }

  emitCi() {
    /** @type {Record<string, {queued: number, running: number}>} */
    const counts = {};
    for (const f of FLEETS) {
      const runs = this.remote[f.fleet]?.runs || [];
      const c = { queued: 0, running: 0 };
      for (const r of runs) {
        const anyRunning = r.jobs.some((j) => j.status === 'in_progress');
        const anyQueued = r.jobs.some(
          (j) => ['queued', 'waiting', 'pending'].includes(j.status) && j.labels?.includes(f.label),
        );
        if (anyRunning) c.running++;
        else if (anyQueued) c.queued++;
      }
      counts[f.local] = c;
    }
    for (const [repo, c] of Object.entries(counts)) {
      const prev = this.ciEmitted[repo];
      if (!prev || prev.queued !== c.queued || prev.running !== c.running) {
        this.ciEmitted[repo] = c;
        this.emit({
          type: 'ci',
          repo,
          queued: c.queued,
          running: c.running,
          summary: `${c.queued} queued · ${c.running} running`,
        });
      }
    }
  }

  // ---------- Runners: Docker says which slots exist, GitHub says which are busy ----------
  // One shared `docker ps` per 10 s (procs.mjs) gives the runner containers; the job on each busy slot
  // comes from the in-progress runs already fetched from GitHub (runner_name carries the slot number),
  // so no per-container `docker logs` is needed. Durations go to history as GitHub reports completions.

  async pollDocker() {
    if (!this.procs) return;
    const containers = (await this.procs.docker()).filter((c) => /-ci-runner-\d+$/.test(c.name) && c.fleet);
    this.dockerOk = this.procs.dockerOk;
    if (!this.dockerOk) return;
    const now = this.now();
    const live = new Set();
    this.dockerUp = {};
    for (const c of containers) this.dockerUp[c.fleet] = (this.dockerUp[c.fleet] || 0) + 1;
    for (const c of containers) {
      const slot = Number(c.name.match(/-(\d+)$/)?.[1]);
      const name = `${c.fleet}-${slot}`;
      live.add(name);
      const job = this.githubJobOnSlot(c.fleet, slot);
      this.updateRunner(
        name,
        c.fleet,
        job
          ? {
              status: 'busy',
              job: job.name,
              startedAt: job.started_at, // GitHub's, not when the board first saw it
              runId: job.runId,
              branch: job.branch,
              attempt: job.attempt,
            }
          : { status: 'idle' },
        now,
      );
    }
    for (const [name, r] of this.runners) {
      if (!live.has(name) && r.state !== 'gone') {
        r.state = 'gone';
        this.emit({
          type: 'runner',
          name,
          state: 'idle',
          job: '',
          repo: r.repo,
          etaMs: 0,
          summary: 'runner container gone',
        });
      }
    }
    this.emitHealth();
  }

  /**
   * Whether the last poll saw a queued or running run on any fleet that is this run id, or is for this commit (a 7+
   * character prefix of its sha). @param {{runId?: number, sha?: string}} target
   */
  ciRunFor({ runId, sha } = {}) {
    const bySha = typeof sha === 'string' && /^[0-9a-f]{7,40}$/.test(sha);
    if (!runId && !bySha) return false;
    return Object.values(this.remote).some((f) =>
      (f?.runs || []).some((r) => (runId ? r.runId === runId : r.headSha?.startsWith(/** @type {string} */ (sha)))),
    );
  }

  /** The in-progress GitHub job running on `fleet` slot N, if the last poll saw one. */
  githubJobOnSlot(fleet, slot) {
    for (const r of this.remote[fleet]?.runs || []) {
      for (const j of r.jobs || []) {
        if (j.status !== 'in_progress') continue;
        const m = j.runner_name?.match(/-local-(\d+)-/);
        if (m && Number(m[1]) === slot) return { ...j, runId: r.runId, branch: r.branch, attempt: r.attempt };
      }
    }
    return null;
  }

  /** Emits a runner event when the slot's state or job changed. */
  updateRunner(name, fleet, state, now) {
    const f = fleetOf(fleet);
    const repo = f ? f.local : fleet;
    const busy = state.status === 'busy';
    const job = busy ? state.job : '';
    let r = this.runners.get(name);
    const changed = !r || (r.state === 'busy') !== busy || r.job !== job;
    if (!r) this.runners.set(name, (r = { name, repo, fleet, state: 'idle', job: '', etaMs: 0 }));
    if (!changed) return;
    r.state = busy ? 'busy' : 'idle';
    r.job = job;
    r.startedAt = busy ? state.startedAt : undefined;
    r.runId = busy ? state.runId : undefined;
    r.branch = busy && typeof state.branch === 'string' ? state.branch : undefined;
    // a re-run says so (Zeus, 2026-12-07: one busy runner among idle ones should explain itself)
    r.attempt = busy && Number(state.attempt) > 1 ? Number(state.attempt) : undefined;
    const startedMs = busy ? new Date(state.startedAt).getTime() : now;
    const typical = busy ? this.typicalFor(fleet, state.job) : 0;
    r.etaMs = busy ? Math.max(5_000, startedMs + typical - now) : 0;
    r.from = busy ? this.whoPushed(startedMs, repo) || undefined : undefined;
    this.emit({
      type: 'runner',
      name,
      state: r.state,
      job,
      repo,
      branch: r.branch,
      attempt: r.attempt,
      startedAt: r.startedAt,
      etaMs: r.etaMs,
      totalMs: typical,
      from: r.from,
      summary: busy ? `${job} started` : 'idle · listening',
    });
  }

  snapshot() {
    const now = this.now();
    return {
      dockerOk: this.dockerOk,
      github: this.token
        ? { ok: !this.githubError, error: this.githubError, rateRemaining: this.rateRemaining }
        : { ok: false, error: 'gh not available' },
      runners: [...this.runners.values()].map((r) => ({
        ...r,
        etaMs:
          r.state === 'busy' && r.startedAt
            ? Math.max(0, new Date(r.startedAt).getTime() + this.typicalFor(r.fleet, r.job) - now)
            : 0,
      })),
      ci: this.ciEmitted,
      health: this.health(),
      historyCount: this.history.length,
    };
  }
}
