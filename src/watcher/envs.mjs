// @ts-check
// Environment lanes: for each app, local (the dev servers listening on localhost and who owns
// them), staging and prod (who is walking them in a browser), plus the locks and freezes the orchestrator
// writes to its orchestrator log. Emits `env` events on change only.
//
// Sources: `lsof -nP -iTCP -sTCP:LISTEN` every 10 s (listening ports → pid → cwd via
// `lsof -p <pid> -d cwd`, and pid → owning session by walking `ps` parents to a registered
// Claude Code pid); the surface events (a browser's host → lane); the orchestrator log's tail
// (DEV FROZEN / UNFROZEN, BOX <name>, browser grants). Log text is data: names and words are
// matched, never executed.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { writePrivate } from './events.mjs';

const run = promisify(execFile);
export const LSOF_POLL_MS = 10_000;

/** @param {string} file */
export function loadEnvConfig(file) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.orchestratorLog = String(cfg.orchestratorLog || '').replace(/^~/, os.homedir());
  return cfg;
}

/** The app a cwd belongs to, by the configured repo names (a worktree under the repo counts). */
export function appOfCwd(cfg, cwd) {
  if (!cwd) return null;
  const lower = cwd.toLowerCase();
  let best = null;
  for (const [app, a] of Object.entries(cfg.apps)) {
    for (const r of a.repos || []) {
      const needle = r.toLowerCase();
      const i = lower.indexOf(`/${needle}`);
      if (i >= 0 && (!best || needle.length > best.len)) best = { app, len: needle.length };
    }
  }
  return best ? best.app : null;
}

/**
 * The (app, env) a browser host belongs to, or null. localhost ports resolve through `portOwner`.
 * @param {any} cfg @param {string} host @param {(port: number) => string|null} [portOwner]
 */
export function laneOfHost(cfg, host, portOwner = () => null) {
  if (!host) return null;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  const local = h.match(/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(?::(\d+))?$/);
  if (local) {
    const port = Number(local[1] || 80);
    const app = portOwner(port);
    return app ? { app, env: 'local', port } : null;
  }
  const bare = h.replace(/:\d+$/, '');
  for (const [app, a] of Object.entries(cfg.apps)) {
    for (const env of ['staging', 'prod']) {
      for (const cand of a.hosts?.[env] || []) if (bare === cand.toLowerCase()) return { app, env };
    }
  }
  return null;
}

/** Pure: `lsof -nP -iTCP -sTCP:LISTEN` text → [{command, pid, port, addr}] within the configured range. */
export function parseListeners(text, cfg) {
  const out = [];
  const seen = new Set();
  const { min = 3000, max = 9999, ignore = [] } = cfg.localPorts || {};
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9) continue;
    const m =
      cols[cols.length - 1].replace(/\s*\(LISTEN\)$/, '').match(/^(.*):(\d+)$/) || cols[8].match(/^(.*):(\d+)$/);
    if (!m) continue;
    const port = Number(m[2]);
    const pid = Number(cols[1]);
    if (!pid || port < min || port > max || ignore.includes(port)) continue;
    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ command: cols[0], pid, port, addr: m[1] });
  }
  return out;
}

/**
 * Pure: when a log line was written. The orchestrator stamps lines "- HH:MMZ …" with no date: the latest such time not after
 * `now` (+5 min of clock skew). A line without a stamp is taken as now.
 * @param {string} line @param {number} now
 */
export function logLineTime(line, now) {
  const m = line.match(/^\s*-\s*(\d{2}):(\d{2})Z\b/);
  if (!m) return now;
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(m[1]), Number(m[2]));
  if (t > now + 5 * 60_000) t -= 24 * 3600_000;
  return t;
}

/** The longest orchestrator-log line read; the rest of a longer one is ignored. */
export const ORCH_LINE_MAX = 4096;

/** Pure: one orchestrator-log line → lock/freeze observations. */
export function parseOrchestratorLine(line) {
  // the matchers below backtrack over runs of name characters: on a megabyte line that is quadratic. A log line
  // that says anything this parser reads is a sentence, not a page.
  line = String(line).slice(0, ORCH_LINE_MAX);
  /** @type {{kind: string, name?: string, names?: string[]}[]} */
  const out = [];
  if (/\bDEV FROZEN\b/.test(line)) out.push({ kind: 'frozen' });
  if (/\bDEV UNFROZEN\b|\bFREEZE LIFTED\b|\bDev is unfrozen\b/i.test(line)) out.push({ kind: 'unfrozen' });
  if (/\bBOX FREE\b|\bbox free\b/i.test(line)) out.push({ kind: 'box_free' });
  for (const m of line.matchAll(/\bBOX ([A-Za-z][\w/.-]*)/g)) {
    const name = m[1];
    // a holder is a session name: capitalised, or a builder's fix-/build-/plan- handle
    if (!/^(?:[A-Z]|(?:build|fix|plan|ff|audit)-)/.test(name) || /^(FREE|QUEUE|GO)$/.test(name)) continue;
    out.push({ kind: 'box_holder', name });
  }
  for (const m of line.matchAll(/\b([A-Za-z][\w/.-]*) OFF BOX\b/g)) out.push({ kind: 'box_off', name: m[1] });
  // "<NAME> released" ends that session's box cycle (a browser release is its own line kind, below)
  for (const m of line.matchAll(/\b([A-Za-z][\w/.-]*) released\b(?!\s+(?:the\s+)?(?:shared\s+)?browser)/g))
    if (/^(?:[A-Z]|(?:build|fix|plan|ff|audit)-)/.test(m[1])) out.push({ kind: 'box_off', name: m[1] });
  if (!/\w OFF BOX\b/.test(line) && /\bOFF BOX\b/.test(line)) out.push({ kind: 'box_off' });
  if (/\bPUSHED\b/.test(line)) out.push({ kind: 'box_pushed', name: line.match(/\b([A-Za-z][\w/.-]*) PUSHED\b/)?.[1] });
  // a session that stood down leaves the queue on its own line
  for (const m of line.matchAll(
    /\b([A-Za-z][\w/.-]*)\b[^.;]{0,80}?\b(?:stood down|standing down|stands down|cleaned up|worktree removed|standing by)\b/gi,
  ))
    if (/^(?:[A-Z]|(?:build|fix|plan|ff|audit)-)/.test(m[1])) out.push({ kind: 'box_leave', name: m[1] });
  const q = line.match(/\b(?:Next box|Queue|Box queue|BOX QUEUE):\s*([^.;\n]+)/i);
  if (q)
    out.push({
      kind: 'box_queue',
      // parentheticals go first: "Paul (corpus → 3087 evals) → Mike full gate" split inside the parentheses
      // then each part is its leading name, so "Mike full gate" is Mike
      names: q[1]
        .replace(/\([^()]*\)/g, ' ')
        .replace(/\(.*$/, ' ')
        .split(/\s*(?:→|->|,\s*then|\bthen\b|,)\s*/)
        .map((x) => x.trim().match(/^[A-Za-z][\w/.-]*/)?.[0] || '')
        .filter(Boolean),
    });
  const after = line.match(/\b([A-Za-z][\w/.-]*) (?:requests|re-requests) BOX\b.*?\bqueued after ([A-Za-z][\w/.-]*)/);
  if (after) out.push({ kind: 'box_wait', name: after[1] });
  let m;
  if ((m = line.match(/\b([A-Za-z][\w/.-]*) holds (?:the )?(?:shared )?browser\b/)))
    out.push({ kind: 'browser_holder', name: m[1] });
  else if ((m = line.match(/\b(?:shared )?browser (?:is yours|→|to|granted to) ([A-Za-z][\w/.-]*)/i)))
    out.push({ kind: 'browser_holder', name: m[1] });
  else if ((m = line.match(/\bEnv lock(?::| →| to)?\s*(?:shared browser\s*→?\s*)?([A-Z][\w/.-]*)/)))
    out.push({ kind: 'browser_holder', name: m[1] });
  if (/\bEnv lock released\b|\bbrowser released\b|\breleased (?:the )?(?:shared )?browser\b/i.test(line))
    out.push({ kind: 'browser_free' });
  return out;
}

/** "daterot" and "build-daterot" are the same session: the orchestrator abbreviates; compare on a shared ≥ 4-char core. */
export function sameSession(a, b) {
  if (!a || !b) return false;
  const x = a.toLowerCase().replace(/^(?:build|fix|plan|ff|audit)-/, ''),
    y = b.toLowerCase().replace(/^(?:build|fix|plan|ff|audit)-/, '');
  return x === y || (x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y));
}

/** Simple text tailer for the orchestrator log: appended lines only, last N lines at first open. */
export class TextTail {
  constructor(file, firstLines = 200) {
    this.file = file;
    this.offset = -1;
    this.remainder = '';
    this.firstLines = firstLines;
    /** @type {StringDecoder|undefined} */
    this.decoder = undefined;
  }
  read() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return [];
    }
    if (this.offset < 0) {
      // first open: the last `firstLines` lines, so a freeze from an hour ago is still known
      const size = st.size;
      const from = Math.max(0, size - 64 * 1024);
      const fd = fs.openSync(this.file, 'r');
      try {
        const buf = Buffer.alloc(size - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        const lines = buf.toString('utf8').split('\n');
        this.offset = size;
        return lines.slice(-this.firstLines).filter(Boolean);
      } finally {
        fs.closeSync(fd);
      }
    }
    if (st.size < this.offset) {
      this.offset = 0;
      this.decoder = undefined;
    }
    if (st.size === this.offset) return [];
    const fd = fs.openSync(this.file, 'r');
    try {
      // at most 1 MB a read (a log line is short); the rest is read on the next ticks
      const buf = Buffer.alloc(Math.min(st.size - this.offset, 1 << 20));
      const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += n;
      this.decoder ??= new StringDecoder('utf8'); // a character split across two reads stays whole
      const text = this.remainder + this.decoder.write(buf.subarray(0, n));
      const lines = text.split('\n');
      this.remainder = lines.pop() || '';
      if (this.remainder.length > 1 << 20) this.remainder = ''; // no newline in a megabyte: not a log line
      return lines.filter(Boolean);
    } finally {
      fs.closeSync(fd);
    }
  }
}

/**
 * @typedef {object} Lane
 * @property {string} app
 * @property {'local'|'staging'|'prod'} env
 * @property {Map<number, {pid: number, holder: string|null, command: string, since: number, cwd?: string}>} ports
 * @property {Map<string, {host: string, since: number}>} browsers   session → where
 * @property {string|null} lock
 * @property {boolean} frozen
 */

export class Envs {
  /**
   * @param {{emit: (ev: any) => void, config: any, now?: () => number,
   *   registryPids?: () => Map<number, string>,
   *   procs?: {ps: () => Promise<any[]>, parents: Map<number, number>},
   *   devServerOwner?: (app: string, port: number, cwd: string|undefined) => string|null,
   *   isLive?: (name: string) => boolean, cyclesFile?: string}} opts
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.cfg = opts.config;
    this.now = opts.now || (() => Date.now());
    this.registryPids = opts.registryPids || (() => new Map());
    this.procs = opts.procs || null;
    /** @type {Map<number, number>} pid → ppid (the shared process table's) */
    this.parents = new Map();
    /** @type {string[]} the box queue the orchestrator's log last listed, holder excluded */
    this.boxQueue = [];
    this.boxQueueAt = 0;
    // Lock cycles the box watcher saw end (held, then gone), by name, persisted so a restart's replay of the orchestrator's log
    // does not put a drained name back in the queue: a queue line older than the name's last ended cycle skips it.
    this.cyclesFile = opts.cyclesFile || null;
    /** @type {Record<string, number>} name → when its last observed cycle ended */
    this.cyclesEnded = {};
    try {
      if (this.cyclesFile) this.cyclesEnded = JSON.parse(fs.readFileSync(this.cyclesFile, 'utf8')) || {};
    } catch {
      /* none yet */
    }
    /** @type {((lines: string[]) => void)[]} */
    this.logListeners = [];
    this.devServerOwner = opts.devServerOwner || (() => null);
    this.isLive = opts.isLive || (() => true);
    /** @type {Map<string, Lane>} `${app}/${env}` */
    this.lanes = new Map();
    /** @type {Map<number, string|undefined>} pid → cwd */
    this.cwdCache = new Map();
    this.lastLsof = 0;
    this.logTail = this.cfg.orchestratorLog ? new TextTail(this.cfg.orchestratorLog) : null;
    /** @type {string|null} the last "BOX <name>" the log named */
    this.boxHint = null;
    this.boxHintAt = 0;
    this.browserHolder = null;
    this.lsofOk = true;
    for (const [app, a] of Object.entries(this.cfg.apps))
      for (const env of a.lanes || ['local', 'staging', 'prod']) this.lane(app, /** @type {any} */ (env));
  }

  lane(app, env) {
    const k = `${app}/${env}`;
    let l = this.lanes.get(k);
    if (!l) this.lanes.set(k, (l = { app, env, ports: new Map(), browsers: new Map(), lock: null, frozen: false }));
    return l;
  }

  /** The app whose dev server listens on a port (for localhost browser hosts). */
  portOwner(port) {
    for (const l of this.lanes.values()) if (l.env === 'local' && l.ports.has(port)) return l.app;
    return null;
  }

  // ---------- dev servers ----------

  async pollListeners() {
    let text;
    try {
      ({ stdout: text } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 8000, maxBuffer: 8e6 }));
      this.lsofOk = true;
    } catch (e) {
      // lsof exits 1 when it finds nothing; anything else is a real failure
      text = /** @type {any} */ (e).stdout || '';
      this.lsofOk = typeof text === 'string';
    }
    const rows = parseListeners(text, this.cfg).filter((r) => r.pid !== process.pid);
    const now = this.now();
    if (rows.length) await this.refreshParents();
    const live = new Set();
    for (const r of rows) {
      if (!this.cwdCache.has(r.pid)) this.cwdCache.set(r.pid, await this.cwdOf(r.pid));
      const cwd = this.cwdCache.get(r.pid);
      const app = appOfCwd(this.cfg, cwd);
      if (!app) continue;
      const ranges = this.cfg.apps[app]?.ignorePortRanges || [];
      if (ranges.some(([lo, hi]) => r.port >= lo && r.port <= hi)) continue; // e.g. SMT's throwaway test MySQL on 33xx
      const l = this.lane(app, 'local');
      live.add(`${app}:${r.port}`);
      const holder = this.sessionForPid(r.pid) || this.devServerOwner(app, r.port, cwd);
      const prev = l.ports.get(r.port);
      if (!prev || prev.pid !== r.pid || prev.holder !== holder) {
        l.ports.set(r.port, {
          pid: r.pid,
          holder,
          command: r.command,
          since: prev && prev.pid === r.pid ? prev.since : now,
          cwd,
        });
        this.emitLane(l, {
          port: r.port,
          state: 'in-use',
          holder: holder || undefined,
          via: 'dev-server',
          host: `localhost:${r.port}`,
          pid: r.pid,
        });
      }
    }
    for (const l of this.lanes.values()) {
      if (l.env !== 'local') continue;
      for (const [port, p] of l.ports) {
        if (live.has(`${l.app}:${port}`)) continue;
        l.ports.delete(port);
        this.cwdCache.delete(p.pid);
        this.emitLane(l, { port, state: 'free', via: 'dev-server', host: `localhost:${port}` });
      }
    }
    if (this.cwdCache.size > 200) this.cwdCache.clear();
  }

  async refreshParents() {
    if (!this.procs) return;
    await this.procs.ps(); // shared: at most one ps per 10 s for every collector
    this.parents = this.procs.parents;
  }

  /** The registered Claude Code session that is an ancestor of `pid`, if any. */
  sessionForPid(pid) {
    const reg = this.registryPids();
    for (let p = pid, i = 0; p && p !== 1 && i < 40; p = this.parents.get(p) ?? 0, i++)
      if (reg.has(p)) return reg.get(p) || null;
    return null;
  }

  /** @param {number} pid */
  async cwdOf(pid) {
    try {
      const { stdout } = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 5000 });
      return stdout
        .split('\n')
        .find((l) => l.startsWith('n'))
        ?.slice(1);
    } catch {
      return undefined;
    }
  }

  // ---------- browsers (from surface events) ----------

  /** @param {{session: string, state: string, surface: {kind: string, host?: string, name?: string}}} ev */
  onSurface(ev) {
    const sf = /** @type {{kind?: string, host?: string, name?: string}} */ (ev.surface || {});
    if (!/^(chrome-extension|playwright|devtools)$/.test(sf.kind || '')) return;
    const now = this.now();
    if (ev.state === 'released') {
      for (const l of this.lanes.values()) {
        if (l.browsers.has(ev.session)) {
          l.browsers.delete(ev.session);
          this.emitLane(l, {
            state: l.browsers.size ? 'in-use' : 'free',
            via: 'browser',
            holder: ev.session,
            released: true,
          });
        }
      }
      return;
    }
    const lane = laneOfHost(this.cfg, sf.host || '', (p) => this.portOwner(p));
    // a session walks one place at a time: leaving a lane it was on
    for (const l of this.lanes.values()) {
      if (lane && l.app === lane.app && l.env === lane.env) continue;
      if (l.browsers.has(ev.session)) {
        l.browsers.delete(ev.session);
        this.emitLane(l, {
          state: l.browsers.size ? 'in-use' : 'free',
          via: 'browser',
          holder: ev.session,
          released: true,
        });
      }
    }
    if (!lane) return;
    const l = this.lane(lane.app, lane.env);
    const prev = l.browsers.get(ev.session);
    if (prev && prev.host === sf.host) return;
    l.browsers.set(ev.session, { host: sf.host || '', since: prev ? prev.since : now });
    this.emitLane(l, { state: 'in-use', via: 'browser', holder: ev.session, host: sf.host, port: lane.port });
  }

  // ---------- orchestrator log ----------

  readLog() {
    if (!this.logTail) return;
    let lines;
    try {
      lines = this.logTail.read();
    } catch {
      return;
    }
    if (lines.length) for (const fn of this.logListeners) fn(lines); // other readers of the same tail (pacing)
    const app = this.cfg.orchestratorApp || Object.keys(this.cfg.apps)[0];
    const freezeLane = this.cfg.apps[app]?.freezeLane || 'staging';
    const now = this.now();
    for (const line of lines) {
      const lineAt = logLineTime(line, now);
      const drained = (/** @type {string} */ n) =>
        Object.entries(this.cyclesEnded).some(([k, at]) => at >= lineAt && sameSession(n, k));
      for (const o of parseOrchestratorLine(line)) {
        if (o.kind === 'frozen' || o.kind === 'unfrozen') {
          const l = this.lane(app, freezeLane);
          const frozen = o.kind === 'frozen';
          if (l.frozen !== frozen) {
            l.frozen = frozen;
            this.emitLane(l, { state: frozen ? 'frozen' : 'free', via: 'freeze' });
          }
        } else if (o.kind === 'box_holder') {
          this.boxHint = o.name && !drained(o.name) ? o.name : null; // a grant whose cycle was seen to end is over
          this.boxHintAt = now;
          this.boxQueue = this.boxQueue.filter((n) => !sameSession(n, o.name || '')); // a grant supersedes any older queue line naming it
        } else if (o.kind === 'box_free' || o.kind === 'box_off' || o.kind === 'box_pushed' || o.kind === 'box_leave') {
          const named = o.kind === 'box_pushed' || o.kind === 'box_off' || o.kind === 'box_leave';
          if (!named || !o.name || sameSession(o.name, this.boxHint || '')) {
            if (o.kind !== 'box_leave' || sameSession(o.name || '', this.boxHint || '')) {
              this.boxHint = null;
              this.boxHintAt = now;
            }
          }
          if (named && o.name)
            this.boxQueue = this.boxQueue.filter((n) => !sameSession(n, /** @type {string} */ (o.name)));
        } else if (o.kind === 'box_queue') {
          this.boxQueue = (o.names || []).filter((n) => !drained(n));
          this.boxQueueAt = now;
        } else if (o.kind === 'box_wait' && o.name) {
          if (!this.boxQueue.includes(o.name) && !drained(o.name)) this.boxQueue.push(o.name);
          this.boxQueueAt = now;
        } else if (o.kind === 'browser_holder' || o.kind === 'browser_free') {
          const holder = o.kind === 'browser_holder' ? o.name || null : null;
          const l = this.lane(app, freezeLane);
          if (l.lock !== holder) {
            l.lock = holder;
            this.browserHolder = holder;
            this.emitLane(l, { state: holder ? 'held' : 'free', via: 'lock', holder: holder || undefined });
          }
        }
      }
    }
  }

  // ---------- tick ----------

  async tick() {
    const now = this.now();
    this.readLog();
    if (now - this.lastLsof >= LSOF_POLL_MS) {
      this.lastLsof = now;
      await this.pollListeners();
    }
    // a browser walker whose session is gone leaves the lane
    for (const l of this.lanes.values()) {
      for (const name of [...l.browsers.keys()]) {
        if (this.isLive(name)) continue;
        l.browsers.delete(name);
        this.emitLane(l, { state: l.browsers.size ? 'in-use' : 'free', via: 'browser', holder: name, released: true });
      }
    }
  }

  /** The box watcher saw `name` hold the lock and then the lock disappear: it leaves the queue. @param {string} name */
  boxCycleEnded(name) {
    const now = this.now();
    this.cyclesEnded[name] = now;
    for (const [k, at] of Object.entries(this.cyclesEnded)) if (now - at > 24 * 3600_000) delete this.cyclesEnded[k];
    if (this.cyclesFile)
      try {
        fs.mkdirSync(path.dirname(this.cyclesFile), { recursive: true });
        writePrivate(this.cyclesFile, `${JSON.stringify(this.cyclesEnded)}\n`);
      } catch {
        /* best effort: the queue still drains for this run */
      }
    this.boxQueue = this.boxQueue.filter((n) => !sameSession(n, name));
    if (this.boxHint && sameSession(this.boxHint, name)) {
      this.boxHint = null;
      this.boxHintAt = this.now();
    }
  }

  /** What the test-box tile shows beside the lock: the holder the orchestrator granted (3 min grace) and who is next. */
  boxQueueState(lockHeld) {
    const now = this.now();
    const elect = this.boxHint && (lockHeld || now - this.boxHintAt < 3 * 60_000) ? this.boxHint : null;
    const next = now - this.boxQueueAt < 3 * 3600_000 ? this.boxQueue.filter((n) => n !== elect).slice(0, 5) : [];
    return { holderElect: elect, next };
  }

  /** @param {Lane} l @param {any} fields */
  emitLane(l, fields) {
    this.emit({
      type: 'env',
      app: l.app,
      env: l.env,
      ...fields,
      summary: `${l.app} ${l.env}${fields.port ? ` :${fields.port}` : ''} ${fields.state}${fields.holder ? ` · ${fields.holder}` : ''}`,
    });
  }

  snapshot() {
    const now = this.now();
    return {
      lsofOk: this.lsofOk,
      boxHint: this.boxHint,
      boxQueue: this.boxQueue,
      apps: Object.fromEntries(
        Object.entries(this.cfg.apps).map(([k, a]) => [
          k,
          { lanes: a.lanes || ['local', 'staging', 'prod'], datastores: a.datastores || {} },
        ]),
      ),
      lanes: [...this.lanes.values()].map((l) => ({
        app: l.app,
        env: l.env,
        frozen: l.frozen,
        lock: l.lock,
        ports: [...l.ports.entries()].map(([port, p]) => ({
          port,
          pid: p.pid,
          holder: p.holder,
          command: p.command,
          since: p.since,
          upFor: now - p.since,
        })),
        browsers: [...l.browsers.entries()].map(([session, b]) => ({ session, host: b.host, since: b.since })),
      })),
    };
  }
}
