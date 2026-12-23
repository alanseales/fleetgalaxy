// @ts-check
// Wires the collectors together: one 2 s tick for sessions + box, fs.watch on the registry and
// on the tailed transcripts to tick sooner, Docker every 10 s, GitHub every 30 s, usage every 60 s.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFile, SETTINGS } from '../settings.mjs';
import { privateDir } from '../token.mjs';
import { Alerts } from './alerts.mjs';
import { Box } from './box.mjs';
import { CHECKS_POLL_MS, Checks } from './checks.mjs';
import { CI_MINUTES_POLL_MS, CiMinutes } from './ci-minutes.mjs';
import { CPU_SAMPLE_MS, Cpu } from './cpu.mjs';
import { Envs, loadEnvConfig } from './envs.mjs';
import { EventLog } from './events.mjs';
import { DOCKER_POLL_MS, Fleet, GITHUB_POLL_MS } from './fleet.mjs';
import { Pace } from './pace.mjs';
import { Power } from './power.mjs';
import { Procs } from './procs.mjs';
import { Pushes, stepsOnce } from './pushes.mjs';
import { SESSIONS_DIR } from './registry.mjs';
import { cwdOfPid, guessWorktree, loadRepoNames, resolveRepo } from './repos.mjs';
import { SessionTracker } from './sessions.mjs';
import { USAGE_POLL_MS, Usage } from './usage.mjs';
import { claudePidsOf, cwdsOfPids } from './work.mjs';

export const TICK_MS = 2_000;
const TRIM_MS = 3600_000; // the event log drops its lines past 24 h

export class Watcher {
  /** @param {{dataDir: string, log?: (msg: string) => void}} opts */
  constructor(opts) {
    this.dataDir = opts.dataDir;
    this.logger = opts.log || (() => {});
    privateDir(this.dataDir); // 0700: the log names sessions, repos and transcript paths
    this.events = new EventLog(path.join(this.dataDir, 'events.jsonl'));
    const emit = (ev) => this.events.emit(ev);
    this.procs = new Procs();
    this.repoNames = loadRepoNames(configFile('repos.json'));
    this.sessions = new SessionTracker({
      emit,
      offsetsFile: path.join(this.dataDir, 'offsets.json'),
      procs: this.procs,
    });
    this.fleet = new Fleet({
      emit,
      historyFile: path.join(this.dataDir, 'history.json'),
      seedFrom: SETTINGS.runnerHistorySeed || undefined,
      whoPushed: (ms, repo) => this.sessions.whoPushed(ms, repo),
      procs: this.procs,
    });
    this.envs = new Envs({
      emit,
      config: loadEnvConfig(configFile('envs.json')),
      cyclesFile: path.join(this.dataDir, 'box-cycles.json'),
      registryPids: () => this.sessions.pidMap(),
      devServerOwner: (app, port, cwd) => this.sessions.devServerOwner(app, port, cwd),
      isLive: (name) => this.sessions.isLive(name),
      procs: this.procs,
    });
    // the lanes' holders: each lane's own file under the lock directory, and nothing else; never a guess
    this.box = new Box({
      emit,
      procs: this.procs,
      sessionOfPid: (pid) => this.sessions.sessionOfPid(pid),
      cwdOfPid,
      cwdsOfPids, // a suite's dozen workers in one lsof
      claudePidsOf, // whose a background run is: the session pid its environment carries
      canonicalName: (name) => this.sessions.canonicalName(name),
      // a name with no registry entry (an in-process agent) is not "gone": its processes alone say if it is idle
      isLive: (name) => !this.sessions.byName(name) || this.sessions.isLive(name),
      repoOf: (dir) => resolveRepo(dir),
      onCycleEnd: (holder) => this.envs.boxCycleEnded(holder),
      ciRunFor: (target) => this.fleet.ciRunFor(target),
      queue: (held) => this.envs.boxQueueState(held),
      holderInfo: (name) => {
        const known = this.sessions.holderInfo(name);
        const guess = guessWorktree(name); // a sibling worktree named for the session: where it may edit and commit
        if (known?.cwd) return guess ? { ...known, dirs: [guess] } : known;
        return guess ? { ...known, cwd: guess } : known;
      },
    });
    this.alerts = new Alerts({ emit, file: path.join(this.dataDir, 'alerts.jsonl') });
    this.pushes = new Pushes({
      emit,
      sessionOfPid: (pid) => this.sessions.sessionOfPid(pid),
      cwdOfPid,
      repoOf: (dir) => resolveRepo(dir),
      ancestorIn: (pid, known) => this.procs.ancestorIn(pid, known),
      claudePidsOf,
      sessionOfClaudePid: (pid) => this.sessions.pidMap().get(pid) || null,
      sessionsIn: (dir) => this.sessions.namesIn(dir),
    });
    this.cpu = new Cpu({ file: path.join(this.dataDir, 'cpu.jsonl') });
    this.power = new Power({
      file: path.join(this.dataDir, 'power.jsonl'),
      daysFile: path.join(this.dataDir, 'power-days.json'),
      timeZone: SETTINGS.timeZone,
    });
    this.events.subscribe((ev) => {
      if (ev.type === 'surface') this.envs.onSurface(ev);
      if (ev.type === 'session_gone') this.pace.forget(ev.from);
    });
    this.ciMinutes = new CiMinutes({
      gh: (url) => this.fleet.gh(url, { keep: false }),
      repos: this.fleet.queues.map((q) => q.repo),
      file: path.join(this.dataDir, 'ci-minutes.json'),
      since: SETTINGS.ciSince,
      rateRemaining: () => this.fleet.rateRemaining,
    });
    this.checks = new Checks({
      gh: (url) => this.fleet.gh(url),
      forget: (url) => this.fleet.forget(url),
      repos: this.fleet.queues,
      rateRemaining: () => this.fleet.rateRemaining,
    });
    this.usage = new Usage();
    this.pace = new Pace({ emit });
    this.envs.logListeners.push((lines) => this.pace.onLogLines(lines));
    /** @type {NodeJS.Timeout[]} */
    this.timers = [];
    /** @type {Map<string, fs.FSWatcher>} */
    this.watchers = new Map();
    this.ticking = false;
    this.tickRequested = false;
    this.startedAt = Date.now();
  }

  async start() {
    const n = this.events.load(stepsOnce); // a log written before 2026-12-11 can hold push steps by the thousand
    this.logger(`event log: ${n} events replayed from the last 24 h`);
    this.pushes.restore(this.events.ring);
    await this.tick();
    this.sessions.reconcile(this.events.ring, Date.now());
    await this.fleet.seedHistoryFromGitHub();
    await Promise.allSettled([this.fleet.pollDocker(), this.fleet.pollGitHub(), this.usage.poll()]);
    this.timers.push(setInterval(() => this.tick(), TICK_MS));
    this.timers.push(setInterval(() => this.fleet.pollDocker().catch(() => {}), DOCKER_POLL_MS));
    this.power.start();
    this.timers.push(setInterval(() => this.power.sample(this.cpu.sample().busy), CPU_SAMPLE_MS)); // one span for both
    this.timers.push(setInterval(() => this.fleet.pollGitHub().catch(() => {}), GITHUB_POLL_MS));
    if (this.readsGitHub()) {
      this.checks.poll().catch(() => {});
      this.timers.push(setInterval(() => this.checks.poll().catch(() => {}), CHECKS_POLL_MS));
      this.ciMinutes.poll().catch(() => {});
      this.timers.push(setInterval(() => this.ciMinutes.poll().catch(() => {}), CI_MINUTES_POLL_MS));
    }
    this.timers.push(setInterval(() => this.usage.poll().catch(() => {}), USAGE_POLL_MS));
    this.timers.push(setInterval(() => this.events.trim(), TRIM_MS));
    this.watchDir(SESSIONS_DIR);
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    for (const w of this.watchers.values()) w.close();
    this.power.stop();
    this.sessions.saveOffsets();
    this.fleet.flushHistory();
    this.ciMinutes.save();
  }

  /** fs.watch nudges a tick sooner than the 2 s poll; the poll is the fallback when watch is quiet. */
  watchDir(dir) {
    if (this.watchers.has(dir)) return;
    try {
      const w = fs.watch(dir, { persistent: false }, () => this.requestTick());
      w.on('error', () => this.watchers.delete(dir));
      this.watchers.set(dir, w);
    } catch {
      /* no such dir yet */
    }
  }

  requestTick() {
    if (this.tickRequested) return;
    this.tickRequested = true;
    setTimeout(() => {
      this.tickRequested = false;
      this.tick();
    }, 250).unref?.();
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.sessions.tick();
      await this.envs.tick();
      await this.box.tick();
      if (this.box.rows.length) this.pushes.tick(this.box.rows); // no table is not a table with no pushes in it
      this.alerts.check(this.box.snapshot(), this.fleet.health(), this.sessions.blockedAtPrompt(), {
        pushes: this.pushes.failed(),
        checks: this.checks.red(),
      });
      // watch the directories that hold live transcripts (one watcher per project dir, not per file)
      for (const s of this.sessions.sessions.values())
        if (s.alive && s.transcript) this.watchDir(path.dirname(s.transcript));
    } catch (e) {
      this.logger(`tick: ${/** @type {any} */ (e)?.message || e}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Only with repos to follow and a GitHub login to ask. */
  readsGitHub() {
    return !!this.fleet.token && this.fleet.queues.length > 0;
  }

  /** @param {number} since */
  cpuHistory(since) {
    return this.cpu.history(since);
  }

  /** @param {number} since */
  powerHistory(since) {
    return this.power.history(since);
  }

  state() {
    const now = Date.now();
    return {
      now,
      startedAt: this.startedAt,
      ...this.sessions.snapshot(now),
      fleet: this.fleet.snapshot(),
      box: this.box.snapshot(),
      envs: this.envs.snapshot(),
      repoNames: this.repoNames,
      pace: this.pace.snapshot(),
      usage: this.usage.snapshot(),
      cpu: this.cpu.snapshot(),
      power: this.power.snapshot(),
      ciMinutes: this.readsGitHub() ? this.ciMinutes.snapshot() : null,
      pushes: this.pushes.snapshot(),
      relay: { ...relayState(path.join(this.dataDir, 'relay.json'), now), script: RELAY_SCRIPT },
      events: this.events.ring.length,
    };
  }
}

/**
 * Who's relaying alerts to the orchestrator: scripts/relay.sh, run by the session watching, writes {since, beat} every 30 s. Off after 120 s: the orchestrator
 * re-arms the relay every 30 minutes with a gap of up to about a minute, which must not read as off.
 */
export const RELAY_STALE_MS = 120_000;
/** This install's alert relay, absolute, for the page's "be the watcher" prompt. */
export const RELAY_SCRIPT = fileURLToPath(new URL('../../scripts/relay.sh', import.meta.url));
/** @param {string} file @param {number} now */
export function relayState(file, now) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const beat = Date.parse(j.beat),
      since = Date.parse(j.since);
    if (!Number.isFinite(beat)) return { on: false, since: null };
    return now - beat <= RELAY_STALE_MS
      ? { on: true, since: Number.isFinite(since) ? new Date(since).toISOString() : null }
      : { on: false, since: new Date(beat).toISOString() };
  } catch {
    return { on: false, since: null };
  }
}
