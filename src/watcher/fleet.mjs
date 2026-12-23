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
const RESULT = /** @type {Record<string, string>} */ ({
  success: 'Succeeded',
  failure: 'Failed',
  cancelled: 'Canceled',
});

/**
 * Pure: a runnerFleets entry in one shape. A REPO fleet (`repo`, `label`, `local`) registers at one repo and serves
 * it. An ORG POOL (`org`, `serves: [{repo, label, local}]`) registers at the organisation and takes jobs from every
 * repo it serves, so it has no repo of its own: its health is keyed by its fleet name. Its registrations are the
 * org's runners whose names carry its fleet (settings: runnerName), matched whole, because fleet `pool` must not count
 * a `pool-orb-…` runner. @param {any} f
 * @returns {{fleet: string, key: string, local: string|null, org: string|null, repo: string|null, label: string|null,
 *   slots?: number, onDemand: boolean, serves: {repo: string, label: string, local: string}[]}}
 */
export function normFleet(f) {
  const pool = !!f.org;
  const serves = pool
    ? (Array.isArray(f.serves) ? f.serves : []).filter((s) => s?.repo && s.label && s.local)
    : [{ repo: f.repo, label: f.label, local: f.local }];
  return {
    fleet: f.fleet,
    key: pool ? f.fleet : f.local,
    local: pool ? null : f.local,
    org: pool ? f.org : null,
    repo: pool ? null : f.repo,
    label: pool ? null : f.label,
    slots: f.slots,
    onDemand: f.onDemand === true,
    serves,
  };
}

/**
 * Pure: every repo the fleets serve, once, with each label any fleet takes its jobs by. Two pools serving one repo
 * would otherwise poll it twice. @param {ReturnType<typeof normFleet>[]} fleets
 * @returns {{repo: string, local: string, labels: string[]}[]}
 */
export function queueRepos(fleets) {
  /** @type {Map<string, {repo: string, local: string, labels: string[]}>} */
  const out = new Map();
  for (const f of fleets)
    for (const s of f.serves) {
      const q = out.get(s.repo) || { repo: s.repo, local: s.local, labels: [] };
      if (!q.labels.includes(s.label)) q.labels.push(s.label);
      out.set(s.repo, q);
    }
  return [...out.values()];
}

const escapeRe = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Pure: a name template (settings: runnerName, runnerContainerName) as an anchored RegExp. `{fleet}` is the fleet's
 * name, literally when one is given, else any text; `{slot}` is the slot number; `*` is any text. Named groups
 * `fleet` and `slot` hold what matched; each token counts once. @param {string} template @param {string} [fleet]
 */
export function namePattern(template, fleet) {
  let re = '^';
  const seen = new Set();
  for (const p of String(template).split(/(\{fleet\}|\{slot\}|\*)/)) {
    if (p === '{fleet}' && !seen.has(p)) re += `(?<fleet>${fleet === undefined ? '.+' : escapeRe(fleet)})`;
    else if (p === '{slot}' && !seen.has(p)) re += '(?<slot>\\d+)';
    else if (p === '*') re += '.*';
    else re += escapeRe(p);
    seen.add(p);
  }
  return new RegExp(`${re}$`);
}

/** Pure: the fleet and slot a name carries, by a template. @param {string} template @param {string} [fleet] */
function matchName(name, template, fleet) {
  const g = String(name ?? '').match(namePattern(template, fleet))?.groups;
  return g?.slot === undefined ? null : { fleet: g.fleet ?? fleet ?? '', slot: Number(g.slot) };
}

/**
 * Pure: the fleet and slot a GitHub runner's name carries (settings: runnerName). The known fleets are tried first,
 * longest name first, each as a literal, so `pool` never claims a `pool-orb` runner; then any fleet.
 * @param {unknown} name @param {string[]} [fleets] @param {string} [template]
 */
export function runnerSlot(name, fleets = [], template = SETTINGS.runnerName) {
  for (const f of [...fleets].sort((a, b) => b.length - a.length)) {
    const m = matchName(name, template, f);
    if (m) return m;
  }
  const m = matchName(name, template);
  return m?.fleet ? m : null;
}

/**
 * Pure: the slot a runner container's name carries for its fleet (settings: runnerContainerName), or null when the
 * container is not a runner: a sidecar (a Docker-in-Docker daemon, a cache) may carry the same fleet label.
 * @param {string} name @param {string} fleet @param {string} [template]
 */
export function containerSlot(name, fleet, template = SETTINGS.runnerContainerName) {
  return matchName(name, template, fleet)?.slot ?? null;
}

// fleet → where it registers → the repos it serves (settings: runnerFleets).
export const FLEETS = SETTINGS.runnerFleets.map(normFleet);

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
/** Pure: an organisation login → `/orgs/login`, or a throw, for the same reason as repoPath. @param {string} org */
export function orgPath(org) {
  if (!/^[\w-]+$/.test(String(org))) throw new Error(`not a GitHub organisation: ${String(org).slice(0, 80)}`);
  return `/orgs/${org}`;
}

/**
 * Pure: a fleet's GitHub registrations folded per slot. A restarted container registers again under a new suffix
 * (`orb-local-3-1797183530`) and GitHub keeps the dead one listed, offline, for up to a day, so counting registrations
 * would call a healthy fleet "4 / 8 online". A slot is online when any registration for it is; the extra
 * registrations of a slot are `stale`. `slots` is the fleet's configured size (settings: runnerFleets[].slots); without
 * it, the slots GitHub has seen stand in, which cannot notice a slot whose last registration GitHub already dropped.
 * @param {{name?: string, status?: string}[]} regs registrations carrying the fleet's label @param {number} [slots]
 * @param {(name: string | undefined) => number | null | undefined} [slotOf] the slot a registration's name carries
 * @returns {{online: number, expected: number, stale: number}}
 */
export function foldRegistrations(regs, slots, slotOf = (/** @type {any} */ n) => runnerSlot(n)?.slot) {
  /** @type {Map<string, boolean>} slot key → any registration online */
  const bySlot = new Map();
  for (const r of regs) {
    const slot = slotOf(r.name);
    const key = slot === undefined || slot === null ? `name:${r.name}` : `slot:${slot}`;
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
export const fleetIsDown = (
  /** @type {{noRunner?: boolean, online: number, expected: number, onDemand?: boolean}} */ h,
) => !!h.noRunner || (!h.onDemand && h.online < h.expected);

/**
 * An on-demand fleet (settings: runnerFleets[].onDemand) scales down to nothing when idle and starts a runner when a
 * job is queued, so fewer slots online is normal and a job waits a poll or two for one. It is down only when runs have
 * waited with no runner online for this long.
 */
export const ON_DEMAND_GRACE_MS = 5 * 60_000;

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
   *   procs?: {docker: () => Promise<{id: string, name: string, fleet: string}[]>, dockerOk: boolean}, fleets?: any[]}} opts
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.fleets = opts.fleets ? opts.fleets.map(normFleet) : FLEETS;
    this.queues = queueRepos(this.fleets);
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
    /** @type {Record<string, {runs: any[], local?: string, error?: string}>} GitHub repo → its queued and running runs */
    this.remote = {};
    /** @type {Record<string, {queued: number, running: number}>} local repo name → counts, last emitted */
    this.ciEmitted = {};
    this.dockerOk = true;
    this.githubError = null;
    /** @type {Record<string, {online: number, expected: number, stale: number}>} fleet → its GitHub registrations, per slot */
    this.registered = {};
    /** @type {Record<string, number>} fleet → runner containers Docker has running */
    this.dockerUp = {};
    /** @type {Record<string, number>} on-demand fleet → when runs started waiting with no runner online */
    this.waitingSince = {};
    /** @type {string} the last fleet_health event's key */
    this.healthKey = '';
  }

  /**
   * Per fleet, keyed by its repo (an org pool: by its fleet name): slots online / expected (GitHub's registrations carrying the fleet's label, folded per slot; Docker's
   * running containers when GitHub cannot be asked), dead registrations GitHub still lists (`stale`, never red), how
   * many are busy, how many runs wait, `noRunner` when runs wait and no runner is online, and `down` for either red case
   * (red on the board, an alert to the orchestrator).
   * @returns {Record<string, {fleet: string, online: number, expected: number, stale: number, docker: number,
   *   busy: number, queued: number, running: number, noRunner: boolean, down: boolean}>}
   */
  health() {
    /** @type {Record<string, any>} */
    const out = {};
    // A fleet's labelled runner containers show up here even when settings do not name it (detected): its health is
    // Docker's count alone, since nothing says which repo it serves or how many slots it should have.
    const configured = new Set(this.fleets.map((f) => f.fleet));
    const detected = Object.keys(this.dockerUp)
      .filter((fl) => !configured.has(fl))
      .map((fl) => ({ ...normFleet({ fleet: fl, org: '-', serves: [] }), org: null, detected: true }));
    for (const f of [...this.fleets, ...detected]) {
      const reg = this.registered[f.fleet],
        docker = this.dockerUp[f.fleet] ?? 0,
        c = { queued: 0, running: 0 };
      for (const s of f.serves) {
        c.queued += this.ciEmitted[s.local]?.queued || 0;
        c.running += this.ciEmitted[s.local]?.running || 0;
      }
      const online = reg ? reg.online : docker,
        expected = reg ? reg.expected : f.slots || docker,
        stale = reg ? reg.stale : 0;
      if (!expected && !c.queued && !c.running) continue; // a fleet that does not exist here
      const busy = [...this.runners.values()].filter((r) => r.fleet === f.fleet && r.state === 'busy').length;
      out[f.key] = {
        fleet: f.fleet,
        online,
        expected,
        docker,
        busy,
        queued: c.queued,
        running: c.running,
        stale,
        noRunner: this.noRunnerNow(f, c.queued > 0 && online === 0),
        ...(f.onDemand ? { onDemand: true } : {}),
        ...('detected' in f ? { detected: true } : {}),
      };
      out[f.key].down = fleetIsDown(out[f.key]);
    }
    return out;
  }

  /** The fleet and slot a GitHub runner's name carries, trying the fleets known here first. @param {unknown} name */
  slotOf(name) {
    return runnerSlot(name, [...new Set([...this.fleets.map((f) => f.fleet), ...Object.keys(this.dockerUp)])]);
  }

  /** Runs waiting with none online: at once for a fleet always up, after ON_DEMAND_GRACE_MS for an on-demand one. */
  noRunnerNow(f, waiting) {
    if (!f.onDemand) return waiting;
    if (!waiting) {
      delete this.waitingSince[f.fleet];
      return false;
    }
    this.waitingSince[f.fleet] ??= this.now();
    return this.now() - this.waitingSince[f.fleet] >= ON_DEMAND_GRACE_MS;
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
  /** This fleet's median for the job, else any fleet's (a new pool runs jobs the old fleets timed), else its own overall. */
  typicalFor(fleet, job) {
    const ok = this.history.filter((h) => h.result !== 'Failed' && h.result !== 'Canceled');
    const mine = ok.filter((h) => h.fleet === fleet);
    return (
      median(mine.filter((h) => h.job === job).map((h) => h.ms)) ??
      median(ok.filter((h) => h.job === job).map((h) => h.ms)) ??
      median(mine.map((h) => h.ms)) ??
      120_000
    );
  }

  // ---------- GitHub ----------

  /**
   * One GitHub API read. `url` is a path on api.github.com and nothing else: the token never goes to another host.
   * @param {string} url @param {{keep?: boolean}} [opts] keep: hold the answer for its ETag; false for a path read once
   */
  async gh(url, { keep = true } = {}) {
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
    if (etag && keep) this.etagCache.set(full, { etag, body });
    return body;
  }

  /** Drops the answer held for a path that will not be read again. @param {string} url */
  forget(url) {
    this.etagCache.delete(`${GITHUB_API}${url}`);
  }

  /**
   * The history entry for a finished job. Its fleet is the one its runner name carries (a pool's job was run by the
   * pool, whichever repo it came from), else the first fleet that takes the job's label.
   * @param {any} j a GitHub job @param {{runId: number, workflow: string}} run @param {{labels: string[]}} q
   */
  historyEntry(j, run, q) {
    const rs = this.slotOf(j.runner_name);
    const label = q.labels.find((l) => j.labels?.includes(l));
    return {
      fleet: rs?.fleet ?? this.fleets.find((f) => f.serves.some((s) => s.label === label))?.fleet ?? label,
      slot: rs?.slot ?? null,
      job: j.name,
      startedAt: j.started_at,
      endedAt: j.completed_at,
      ms: new Date(j.completed_at).getTime() - new Date(j.started_at).getTime(),
      result: RESULT[j.conclusion] || j.conclusion,
      runId: run.runId,
      workflow: run.workflow,
    };
  }

  async seedHistoryFromGitHub() {
    if (!this.token || this.history.length) return;
    for (const q of this.queues) {
      try {
        const { workflow_runs } = await this.gh(`${repoPath(q.repo)}/actions/runs?status=completed&per_page=15`);
        for (const r of workflow_runs) {
          const { jobs } = await this.gh(`${repoPath(q.repo)}/actions/runs/${r.id}/jobs?per_page=100`);
          for (const j of jobs) {
            if (!j.started_at || !j.completed_at || !q.labels.some((l) => j.labels?.includes(l))) continue;
            this.record({ ...this.historyEntry(j, { runId: r.id, workflow: r.name }, q), seeded: true });
          }
        }
      } catch {
        /* a repo without history yet */
      }
    }
    this.flushHistory();
  }

  /** One fleet's registrations: its repo's runners by label, or the org's runners by this fleet's name. */
  async pollRegistrations(f) {
    try {
      if (f.org) {
        const { runners } = await this.gh(`${orgPath(f.org)}/actions/runners?per_page=100`);
        const mine = (runners || []).filter((r) => this.slotOf(r.name)?.fleet === f.fleet);
        this.registered[f.fleet] = foldRegistrations(mine, f.slots, (n) => this.slotOf(n)?.slot);
      } else {
        const { runners } = await this.gh(`${repoPath(/** @type {string} */ (f.repo))}/actions/runners?per_page=100`);
        const mine = (runners || []).filter((r) => r.labels?.some((l) => l.name === f.label));
        this.registered[f.fleet] = foldRegistrations(mine, f.slots, (n) => this.slotOf(n)?.slot);
      }
    } catch {
      delete this.registered[f.fleet]; // no admin read on this repo or org: Docker's count stands in
    }
  }

  async pollGitHub() {
    if (!this.token) return;
    await Promise.all([
      ...this.queues.map(async (q) => {
        try {
          const [qd, p] = await Promise.all([
            this.gh(`${repoPath(q.repo)}/actions/runs?status=queued&per_page=30`),
            this.gh(`${repoPath(q.repo)}/actions/runs?status=in_progress&per_page=30`),
          ]);
          const runs = [];
          for (const r of [...qd.workflow_runs, ...p.workflow_runs]) {
            const { jobs } = await this.gh(`${repoPath(q.repo)}/actions/runs/${r.id}/jobs?per_page=100`);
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
          this.remote[q.repo] = { runs, local: q.local };
          for (const r of runs)
            for (const j of r.jobs) {
              if (!j.started_at || !j.completed_at || this.recordedJobs.has(j.id)) continue;
              if (!q.labels.some((l) => j.labels?.includes(l))) continue;
              this.recordedJobs.add(j.id);
              this.record(this.historyEntry(j, r, q));
            }
          if (this.recordedJobs.size > 5000) this.recordedJobs.clear();
          for (const h of this.history) {
            if (h.result !== 'Unknown' || !h.runId) continue;
            const j = runs.find((r) => r.runId === h.runId)?.jobs.find((j) => j.name === h.job && j.conclusion);
            if (j) {
              h.result = RESULT[j.conclusion] || j.conclusion;
              this.historyDirty = true;
            }
          }
          this.githubError = null;
        } catch (e) {
          this.remote[q.repo] = { ...(this.remote[q.repo] || { runs: [], local: q.local }), error: String(e) };
          this.githubError = String(e);
        }
      }),
      ...this.fleets.map((f) => this.pollRegistrations(f)),
    ]);
    this.emitCi();
    this.emitHealth();
    this.flushHistory();
  }

  /** Per local repo: runs running, and runs waiting on a job for one of the labels its fleets take. */
  emitCi() {
    /** @type {Record<string, {queued: number, running: number}>} */
    const counts = {};
    for (const q of this.queues) {
      const runs = this.remote[q.repo]?.runs || [];
      const c = { queued: 0, running: 0 };
      for (const r of runs) {
        const anyRunning = r.jobs.some((j) => j.status === 'in_progress');
        const anyQueued = r.jobs.some(
          (j) => ['queued', 'waiting', 'pending'].includes(j.status) && q.labels.some((l) => j.labels?.includes(l)),
        );
        if (anyRunning) c.running++;
        else if (anyQueued) c.queued++;
      }
      counts[q.local] = c;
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
    const containers = (await this.procs.docker()).filter((c) => c.fleet && containerSlot(c.name, c.fleet) !== null);
    this.dockerOk = this.procs.dockerOk;
    if (!this.dockerOk) return;
    const now = this.now();
    const live = new Set();
    this.dockerUp = {};
    for (const c of containers) this.dockerUp[c.fleet] = (this.dockerUp[c.fleet] || 0) + 1;
    for (const c of containers) {
      const slot = /** @type {number} */ (containerSlot(c.name, c.fleet));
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
              repo: job.repo,
            }
          : { status: 'idle' },
        now,
      );
    }
    for (const [name, r] of this.runners) {
      if (!live.has(name)) {
        // forgotten, not kept as "gone": a slot that comes back starts afresh, and a retired fleet leaves the board
        this.runners.delete(name);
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

  /**
   * The in-progress GitHub job running on `fleet` slot N, if the last poll saw one, from whichever repo it came: a
   * pool's slot runs any repo's job. `repo` is the local name of the repo the job is for.
   */
  githubJobOnSlot(fleet, slot) {
    for (const { runs, local } of Object.values(this.remote)) {
      for (const r of runs || []) {
        for (const j of r.jobs || []) {
          if (j.status !== 'in_progress') continue;
          const rs = this.slotOf(j.runner_name);
          if (rs && rs.fleet === fleet && rs.slot === slot)
            return { ...j, runId: r.runId, branch: r.branch, attempt: r.attempt, repo: local };
        }
      }
    }
    return null;
  }

  /**
   * Emits a runner event when the slot's state, job or repo changed. A busy slot belongs to its job's repo; an idle one
   * to its fleet's repo, or for an org pool, the pool's own name.
   */
  updateRunner(name, fleet, state, now) {
    const f = this.fleets.find((x) => x.fleet === fleet);
    const busy = state.status === 'busy';
    const repo = (busy && state.repo) || f?.key || fleet;
    const job = busy ? state.job : '';
    let r = this.runners.get(name);
    const changed = !r || (r.state === 'busy') !== busy || r.job !== job || r.repo !== repo;
    if (!r) this.runners.set(name, (r = { name, repo, fleet, state: 'idle', job: '', etaMs: 0 }));
    if (!changed) return;
    r.repo = repo;
    r.state = busy ? 'busy' : 'idle';
    r.job = job;
    r.startedAt = busy ? state.startedAt : undefined;
    r.runId = busy ? state.runId : undefined;
    r.branch = busy && typeof state.branch === 'string' ? state.branch : undefined;
    // a re-run says so (one busy runner among idle ones should explain itself)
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
