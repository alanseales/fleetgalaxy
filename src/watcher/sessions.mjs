// @ts-check
// The session tracker: turns the registry, the sockets and the transcripts into contract events
// (session_seen / session_gone / message / needs_input / input_cleared / surface). One tick reads
// only what changed since the last one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactString } from '../redact.mjs';
import { commandIsRunning, PendingTools } from './needs-input.mjs';
import { parseInboundText, parseLine, slugOf, textBlocks } from './parse.mjs';
import { findTranscript, listSubagents, readRegistry, transcriptPath } from './registry.mjs';
import { cwdOfPid, resolveRepo, TOOLING_REPO } from './repos.mjs';
import { classifySurface, SurfaceTracker } from './surfaces.mjs';
import { findStartOffset, Tail } from './tail.mjs';

export const BACKFILL_MS = 6 * 3600_000;
const TOKEN_WINDOW_MS = 24 * 3600_000;
// A subagent whose transcript has not been written for an hour is off the field (it may be an idle teammate,
// resumable by one message: a write brings it straight back, quietly). Top-level sessions never time out this way:
// idle is a status, not a death.
const SUBAGENT_SILENT_MS = 60 * 60_000;
// Six idle teammates once read dead. An in-process teammate (meta taskKind
// in_process_teammate) is not a one-shot Task: it parks between turns, sometimes for a day. It lives while it is a
// member of its team (~/.claude/teams/<teamName>/config.json `members`, which is exactly what ListAgents shows) and
// its parent session lives; transcript silence never ends it. Leaving `members` ends it; an unreadable config reads as
// not a member, so a read failure never keeps a ghost.
// A stopped agent flushes its last lines after the parent's TaskStop; the stop still counts against those.
const STOP_FLUSH_MS = 60_000;
const DEDUPE_MS = 10_000;
const BUSY_GRACE_MS = 120_000; // a heuristic prompt needs the registry to have stopped saying busy this long ago
const KEEP_GONE_MS = 24 * 3600_000;
// A subagent's status is never left for a consumer to infer. The page's own rules: a subagent
// silent 30 min is parked (counted, never bright), one that wrote within 120 s is busy (it feeds its cloud's glow).
export const SUBAGENT_PARKED_MS = 30 * 60_000;
export const SUBAGENT_BUSY_MS = 120_000;

/**
 * What a session's status says to a reader: a subagent is exactly "idle" | "busy" | "parked"; an interactive
 * session keeps the registry's own string (it never parks on silence).
 * @param {{ kind?: string, status?: string, lastActivity?: number }} s
 * @param {number} now
 */
export function presentStatus(s, now) {
  if (s.kind !== 'subagent') return s.status;
  const silent = now - (s.lastActivity ?? 0);
  if (silent > SUBAGENT_PARKED_MS) return 'parked';
  if (s.status === 'idle') return 'idle';
  return silent < SUBAGENT_BUSY_MS ? 'busy' : 'idle';
}
// Ephemeral harness sessions (the double-shot-latte judges, cwd under ~/.claude): shown only after 30 s alive, and a
// dead one keeps its star for 60 s so a successor for the same parent reuses it (no re-anchor, no birth).
const EPHEMERAL_SHOW_MS = 30_000;
const EPHEMERAL_SLOT_MS = 60_000;

/**
 * Does this Bash command actually RUN the test suite (or take the vitest lock), as opposed to
 * mentioning vitest inside a grep / ps / ls check? Each `&&`-, `;`- or pipe-separated segment is
 * judged on its own first word, after any VAR=value prefixes.
 * @param {string} cmd
 */
export function isTestRun(cmd) {
  const segments = cmd.split(/\s*(?:&&|\|\||;|\||\n)\s*/);
  for (const raw of segments) {
    const seg = raw
      .replace(/^\(+\s*/, '')
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '')
      .trim();
    if (!seg) continue;
    const first = seg.split(/\s+/)[0].replace(/^.*\//, '');
    if (/^(grep|rg|ps|pgrep|ls|cat|tail|head|stat|echo|find|wc|awk|sed|kill|pkill|sleep|rm)$/.test(first)) continue;
    if (/^(npx|pnpm|yarn|bunx?)\s+(?:exec\s+|dlx\s+)?vitest\b/.test(seg)) return true;
    if (/^(?:node\s+)?\S*node_modules\/\.bin\/vitest\b/.test(seg) || /^vitest\b/.test(seg)) return true;
    if (/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w-]+)?\b/.test(seg)) return true;
    // a suite run under a lock wrapper; taking a test-box lane (`echo "Name: purpose" > …/vitest.lock/owner`) is not a run
    if (/^(lockf|flock)\b/.test(seg) && /vitest\.lock\b/.test(seg)) return true;
  }
  return false;
}

/**
 * Does this command start a dev server? Returns {port} (0 when the port is the default) or null.
 * @param {string} cmd
 */
export function devServerPort(cmd) {
  if (
    !/\b(?:next (?:dev|start)|(?:npm|pnpm|yarn|bun) (?:run )?(?:dev|start)(?::[\w-]+)?\b|vite(?:\s|$)|nodemon\b|node (?:\S*\/)?server(?:\.m?js)?\b|flask run|rails s(?:erver)?\b|uvicorn\b|wrangler dev|vercel dev)/.test(
      cmd,
    )
  )
    return null;
  if (/^(?:grep|ps|pgrep|cat|ls)\b/.test(cmd.trim())) return null;
  const port = cmd.match(/\bPORT=(\d{2,5})\b/)?.[1] || cmd.match(/(?:^|\s)(?:-p|--port)[ =](\d{2,5})\b/)?.[1] || '0';
  return { port: Number(port) };
}

/** Rolling 24 h token counter in one-minute buckets. */
export class TokenWindow {
  constructor() {
    /** @type {Map<number, number>} */
    this.buckets = new Map();
  }
  add(ts, n) {
    if (!n) return;
    const k = Math.floor(ts / 60_000);
    this.buckets.set(k, (this.buckets.get(k) || 0) + n);
  }
  total(now) {
    const min = Math.floor((now - TOKEN_WINDOW_MS) / 60_000);
    let t = 0;
    for (const [k, v] of this.buckets) {
      if (k < min) this.buckets.delete(k);
      else t += v;
    }
    return t;
  }
}

/**
 * @typedef {object} Session
 * @property {string} id            stable identity: sock:<path> or agent:<agentId>
 * @property {'interactive'|'subagent'|'remote'} kind
 * @property {string} name
 * @property {string} nameSource
 * @property {string} repo
 * @property {string} [cwd]
 * @property {string} socket
 * @property {string} [sessionId]
 * @property {number} [pid]
 * @property {string} [parent]      parent session id (subagents)
 * @property {string} [team]        in-process teammate: its team name (alive while a member)
 * @property {string} [memberName]  in-process teammate: its name in the team's members
 * @property {string} [parentName]
 * @property {string} [agentId]
 * @property {string} [description]
 * @property {string|null} transcript
 * @property {Tail|null} tail
 * @property {boolean} alive
 * @property {boolean} registered
 * @property {string} [status]
 * @property {string} [waitingFor]
 * @property {number} lastActivity   wall clock of the last transcript growth
 * @property {number} lastTs         newest transcript timestamp seen
 * @property {number} lastSeenEmit
 * @property {number} born
 * @property {number} [goneAt]
 * @property {TokenWindow} tokens
 * @property {PendingTools} pending
 * @property {{id: string|undefined, tool: string|undefined}} [resultTool] the tool behind the latest tool result
 * @property {{summary: string, source: string}|null} needsInput
 * @property {Map<string, {name?: string, description: string, ts: number}>} spawns  by Agent tool_use id
 * @property {boolean} [repoGuess]
 * @property {string} [branch]
 * @property {{id: string, at: number}} [stalledSince]
 * @property {boolean} [ephemeral]
 * @property {boolean} [shown]
 * @property {string} [slotKey]
 * @property {{reason: 'exited'|'killed'|'idle-timeout'|'lost', summary: string}|null} [pendingGone]
 * @property {boolean} [forceGone]
 * @property {number} [lastVitest]
 * @property {{ts: number, port: number}} [lastDevServer]
 * @property {string} [lastSummary]
 * @property {string} [permissionMode]  the newest permissionMode on the session's OWN transcript
 * @property {number} [lastBusyAt]      wall clock of the last registry poll that said busy
 */

/** A team name from a subagent's meta: one plain path segment, so it cannot leave the teams directory. */
export function safeTeamName(/** @type {unknown} */ team) {
  return (
    typeof team === 'string' && /^[\w .-]{1,80}$/.test(team) && team !== '.' && team !== '..' && !team.includes('..')
  );
}

/**
 * Is a terminal-signal match on this transcript line real? The regex only finds candidates; the line is then parsed.
 * A stop must be a TaskStop tool call the assistant made for this agent (`ids`). A task notice must be one the parser
 * reads from a queued message or the user's own text, as an outermost tag (never one quoted inside a peer's message
 * body, never a tool result), for this agent and with one of `statuses`.
 * @param {string} line @param {{stop: true, ids: string[]} | {stop: false, agentId: string, statuses: string[]}} want
 */
function signalLineOk(line, want) {
  let d;
  try {
    d = JSON.parse(line);
  } catch {
    return false; // a partial line at the edge of the read window
  }
  if (!d || typeof d !== 'object') return false;
  if (want.stop) {
    if (d.type !== 'assistant' || !Array.isArray(d.message?.content)) return false;
    return d.message.content.some(
      (/** @type {any} */ b) => b?.type === 'tool_use' && b.name === 'TaskStop' && want.ids.includes(b.input?.task_id),
    );
  }
  const blocks =
    d.type === 'queue-operation' && typeof d.content === 'string'
      ? [d.content]
      : d.type === 'user'
        ? textBlocks(d.message?.content) // text blocks only, each on its own: tool_result blocks are skipped
        : [];
  const { agentId, statuses } = /** @type {{agentId: string, statuses: string[]}} */ (want);
  return blocks.some((t) =>
    parseInboundText(t, 0).some(
      (o) => o.kind === 'task_done' && o.taskId === agentId && statuses.includes(o.status ?? ''),
    ),
  );
}

export class SessionTracker {
  /**
   * @param {{emit: (ev: any) => void, now?: () => number, backfillMs?: number, offsetsFile?: string, teamsDir?: string, registry?: () => any[],
   *   resolveRepo?: (cwd: string) => string|null, cwdOfPid?: (pid: number) => string|null,
   *   procs?: {rows: {pid?: number, command: string}[], ps: () => Promise<any>, ancestorIn?: (pid: number, known: Set<number>) => number|null}}} opts
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.now = opts.now || (() => Date.now());
    this.backfillMs = opts.backfillMs ?? BACKFILL_MS;
    this.readRegistry = opts.registry || readRegistry;
    this.resolveRepo = opts.resolveRepo || resolveRepo;
    this.procs = opts.procs || null;
    this.cwdOfPid = opts.cwdOfPid || cwdOfPid;
    this.offsetsFile = opts.offsetsFile;
    this.teamsDir = opts.teamsDir ?? path.join(os.homedir(), '.claude', 'teams');
    /** @type {Map<string, {mtime: number, members: Set<string>}>} */
    this.teams = new Map();
    /** @type {Map<string, Session>} */
    this.sessions = new Map();
    /** @type {Map<string, string>} socket path → name, learned from inbound messages */
    this.nameBySocket = new Map();
    /** @type {Map<string, string>} agentId → name */
    this.nameByAgentId = new Map();
    /** @type {Map<string, number>} message dedupe key → ts */
    this.recentMessages = new Map();
    /** @type {Map<string, Session>} ephemeral slot key → the session holding the star */
    this.toolingSlots = new Map();
    /** @type {{ts: number, name: string, repo: string, cwd?: string}[]} */
    this.pushes = [];
    this.surfaces = new SurfaceTracker(this.now);
    /** @type {Record<string, {offset: number, ino: number}>} */
    this.savedOffsets = {};
    /** @type {Record<string, {tokens: [number, number][], lastVitest?: number}>} by session id, from the last run */
    this.savedSessions = {};
    if (this.offsetsFile) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.offsetsFile, 'utf8'));
        this.savedOffsets = saved.offsets || saved; // the first format was the bare offsets map
        this.savedSessions = saved.sessions || {};
        if (Array.isArray(saved.pushes)) this.pushes = saved.pushes;
      } catch {
        /* first start */
      }
    }
    this.msgCount = 0;
    this.ticks = 0;
  }

  // ---------- public ----------

  tick() {
    const now = this.now();
    this.ticks++;
    this.syncRegistry(now);
    for (const s of this.sessions.values())
      if (s.tail && (s.alive || s.kind === 'subagent')) this.readTranscript(s, now);
    for (const s of [...this.sessions.values()])
      if (s.alive && s.kind !== 'subagent' && s.transcript) this.syncSubagents(s, now);
    for (const s of this.sessions.values()) if (s.alive) this.evaluateNeedsInput(s, now);
    this.evaluatePendingTools(now);
    for (const s of this.sessions.values()) {
      if (!s.alive) continue;
      if (s.kind === 'subagent' && s.team) {
        if (!this.isMember(s.team, s.memberName)) this.gone(s, 'exited', `left team ${s.team}`, now);
      } else if (s.kind === 'subagent' && now - this.lastWrite(s) > SUBAGENT_SILENT_MS)
        this.gone(s, 'idle-timeout', 'no transcript writes for 60 min', now);
    }
    for (const s of this.sessions.values()) {
      if (!s.ephemeral) continue;
      if (s.alive && !s.shown && now - s.born >= EPHEMERAL_SHOW_MS) {
        s.shown = true;
        this.emitSeen(s, now, 'continuation judge');
      }
      if (!s.alive && s.pendingGone && now - (s.goneAt || 0) >= EPHEMERAL_SLOT_MS) {
        const g = s.pendingGone;
        s.pendingGone = null;
        if (s.shown) {
          s.alive = true; // so gone() runs its normal path once
          s.forceGone = true;
          this.gone(s, g.reason, g.summary, now);
        }
        if (this.toolingSlots.get(s.slotKey || '') === s) this.toolingSlots.delete(s.slotKey || '');
      }
    }
    for (const ev of this.surfaces.sweep()) this.emitSurface(ev);
    for (const [k, t] of this.recentMessages) if (now - t > 60_000) this.recentMessages.delete(k);
    if (this.pushes.length > 200) this.pushes.splice(0, this.pushes.length - 200);
    for (const [id, s] of this.sessions)
      if (!s.alive && s.goneAt && now - s.goneAt > KEEP_GONE_MS) this.sessions.delete(id);
    if (this.ticks % 15 === 0) this.saveOffsets();
  }

  /**
   * After a restart the ring still holds the previous run's session_seen events; every name there
   * that is not alive now is told goodbye so a page replaying the ring does not keep ghost stars.
   * @param {Iterable<any>} ring
   */
  reconcile(ring, now) {
    const alive = new Set();
    for (const s of this.sessions.values()) if (s.alive) alive.add(s.name);
    const seen = new Map();
    for (const ev of ring) {
      if (ev.type === 'session_seen' && ev.from) seen.set(ev.from, ev);
      else if (ev.type === 'session_gone' && ev.from) seen.delete(ev.from);
    }
    for (const [name, ev] of seen) {
      if (alive.has(name)) continue;
      this.emit({
        ts: now,
        type: 'session_gone',
        from: name,
        repo: ev.repo || 'unknown',
        reason: 'lost',
        summary: 'not present when the watcher started',
        socket: ev.socket || '',
      });
    }
  }

  /**
   * When a repo cannot be resolved: a subagent inherits its parent's, a peer takes the repo of its most
   * recent message partner, and failing that the busiest live repo. The session is flagged `repoGuess`.
   * @param {Session|null} partner
   */
  guessRepo(partner) {
    if (partner?.repo) return partner.repo;
    /** @type {Record<string, number>} */
    const counts = {};
    for (const x of this.sessions.values()) if (x.alive && !x.repoGuess) counts[x.repo] = (counts[x.repo] || 0) + 1;
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return best ? best[0] : 'Claude tooling';
  }

  /** The live session working in `worktree` (a cwd basename, or <repo>/.claude/worktrees/<worktree>). */
  worktreeOwner(worktree) {
    if (!worktree || worktree === '?') return null;
    for (const s of this.sessions.values()) {
      if (!s.alive || !s.cwd) continue;
      if (
        s.cwd.endsWith(`/${worktree}`) ||
        s.cwd.includes(`/worktrees/${worktree}/`) ||
        s.cwd.endsWith(`/worktrees/${worktree}`)
      )
        return s.name;
    }
    return null;
  }

  /** The registered interactive session whose process tree contains `pid` (a hook's judge runs inside it). */
  parentSessionOfPid(pid) {
    if (!pid || !this.procs?.ancestorIn) return null;
    const map = this.pidMap();
    const anc = this.procs.ancestorIn(pid, new Set(map.keys()));
    return anc && anc !== pid ? map.get(anc) || null : null;
  }

  /** The registered session that is `pid` or has it in its process tree. @param {number} pid */
  sessionOfPid(pid) {
    if (!pid) return null;
    const map = this.pidMap();
    if (map.has(pid)) return map.get(pid) || null;
    if (!this.procs?.ancestorIn) return null;
    const anc = this.procs.ancestorIn(pid, new Set(map.keys()));
    return anc ? map.get(anc) || null : null;
  }

  /**
   * What the test-box tile needs about a holder: its pid, cwd and last message, by name. A name no session answers to
   * whose leading words name a live one ("Zeus agents", "Zeus bug agents" while Zeus runs) is that session's team: its
   * subagents' runs sit in the session's process tree, so its pid and cwd say whose they are (a hold by such a name
   * once read stale while its suite ran). Its last message is the session's own, not the team's: left out.
   * @param {string} name
   */
  holderInfo(name) {
    const s = this.byName(name);
    if (s) return { pid: s.pid, cwd: s.cwd, lastSummary: s.lastSummary };
    const words = String(name || '')
      .trim()
      .split(/[\s_-]+/);
    for (let k = words.length - 1; k >= 1; k--) {
      const lead = this.canonicalName(words.slice(0, k).join(' '));
      const team = lead ? this.byName(lead) : null;
      if (team?.alive && team.pid) return { pid: team.pid, cwd: team.cwd };
    }
    return null;
  }

  /**
   * Live top-level sessions whose working directory is `dir` or inside it. @param {string} dir @returns {string[]}
   */
  namesIn(dir) {
    if (!dir) return [];
    const root = dir.replace(/\/+$/, '');
    const out = [];
    for (const s of this.sessions.values())
      if (s.alive && s.cwd && (s.cwd === root || s.cwd.startsWith(`${root}/`))) out.push(s.name);
    return out;
  }

  /** Registered pid → session name, for process ancestry lookups. */
  pidMap() {
    /** @type {Map<number, string>} */
    const m = new Map();
    for (const s of this.sessions.values()) if (s.alive && s.pid) m.set(s.pid, s.name);
    return m;
  }

  /** @param {string} name */
  /**
   * The registered spelling of a claimed session name: itself when a session has exactly that name, else the one
   * session (a live one first) whose name differs only in case or in its separators, else null. `orbit` is Orbit and
   * `Lumen-Camera` is Lumen Camera (a lane file cannot hold the space a registered name may have, and a holder that
   * matched no session once read stale while its hooks ran); nothing fuzzier.
   * @param {string} claimed
   * @returns {string|null}
   */
  canonicalName(claimed) {
    const fold = (/** @type {unknown} */ n) =>
      String(n || '')
        .toLowerCase()
        .replace(/[\s_-]+/g, ' ')
        .trim();
    const want = fold(claimed);
    if (!want) return null;
    /** @type {Set<string>} */
    const live = new Set(),
      /** @type {Set<string>} */
      any = new Set();
    for (const s of this.sessions.values()) {
      if (s.name === claimed) return claimed;
      if (fold(s.name) !== want) continue;
      any.add(s.name);
      if (s.alive) live.add(s.name);
    }
    const from = live.size ? live : any;
    return from.size === 1 ? [...from][0] : null;
  }

  isLive(name) {
    for (const s of this.sessions.values()) if (s.alive && s.name === name) return true;
    return false;
  }

  /**
   * The session that most plausibly started the dev server on `port` for `app`: it ran a dev-server
   * command in the last 6 h, in a cwd of that repo, preferring an explicit matching port.
   * @param {string} app @param {number} port @param {string|undefined} cwd
   */
  devServerOwner(app, port, cwd) {
    const now = this.now();
    let best = null;
    let bestScore = -1;
    for (const s of this.sessions.values()) {
      const d = s.lastDevServer;
      if (!d || now - d.ts > 6 * 3600_000) continue;
      const repoMatch =
        (cwd && s.cwd && (cwd === s.cwd || cwd.startsWith(`${s.cwd}/`) || s.cwd.startsWith(`${cwd}/`))) ||
        s.repo.toLowerCase().includes(app.toLowerCase()) ||
        app.toLowerCase().includes(s.repo.toLowerCase());
      if (!repoMatch) continue;
      const score = (d.port === port ? 2 : d.port === 0 ? 1 : 0) * 10 + (s.alive ? 1 : 0);
      if (score > bestScore || (score === bestScore && best && d.ts > best.lastDevServer.ts)) {
        best = s;
        bestScore = score;
      }
    }
    return best ? best.name : null;
  }

  /** @param {string} name */
  byName(name) {
    let best = null;
    for (const s of this.sessions.values()) {
      if (s.name !== name) continue;
      if (s.alive && (!best || s.kind !== 'subagent')) best = s;
      else if (!best) best = s;
    }
    return best;
  }

  /** The session whose `git push` happened within 60 s before `createdMs`, preferring a repo match. */
  whoPushed(createdMs, repoHint) {
    const cands = this.pushes.filter((p) => createdMs - p.ts >= -5_000 && createdMs - p.ts <= 60_000);
    if (!cands.length) return null;
    const hint = (repoHint || '').toLowerCase();
    const match = hint
      ? cands.filter((p) => p.repo.toLowerCase().includes(hint) || hint.includes(p.repo.toLowerCase()))
      : [];
    const pick = (match.length ? match : cands).sort((a, b) => b.ts - a.ts)[0];
    return pick.name;
  }

  /** Live sessions stuck at a prompt only the user can answer (a permission prompt, a question): they cannot take a lane. */
  blockedAtPrompt() {
    const out = new Set();
    for (const s of this.sessions.values()) if (s.alive && (s.status === 'waiting' || s.needsInput)) out.add(s.name);
    return out;
  }

  snapshot(now = this.now()) {
    const sessions = [...this.sessions.values()].map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      repo: s.repo,
      parent: s.parentName,
      alive: s.alive,
      status: presentStatus(s, now),
      lastActivity: s.lastActivity,
      tokens24h: s.tokens.total(now),
      needsInput: s.needsInput ? s.needsInput.summary : null,
      lastSummary: s.lastSummary,
      socket: s.socket,
      born: s.born,
      repoGuess: !!s.repoGuess,
      branch: s.branch,
      worktree: s.cwd ? s.cwd.split('/').filter(Boolean).pop() : undefined,
      kindDetail: s.kind,
    }));
    let tokens24h = 0;
    for (const s of sessions) tokens24h += s.tokens24h;
    return { sessions, surfaces: this.surfaces.snapshot(), tokens24h, messages: this.msgCount };
  }

  /** Byte offsets per transcript plus each session's token buckets and last vitest, so a restart resumes instead of re-reading. */
  saveOffsets() {
    if (!this.offsetsFile) return;
    /** @type {Record<string, {offset: number, ino: number}>} */
    const offsets = {};
    /** @type {Record<string, {tokens: [number, number][], lastVitest?: number}>} */
    const sessions = {};
    const now = this.now();
    for (const s of this.sessions.values()) {
      if (s.tail && s.transcript) offsets[s.transcript] = { offset: s.tail.offset, ino: s.tail.ino };
      s.tokens.total(now);
      sessions[s.id] = { tokens: [...s.tokens.buckets], lastVitest: s.lastVitest };
    }
    try {
      fs.writeFileSync(this.offsetsFile, JSON.stringify({ offsets, sessions, pushes: this.pushes.slice(-50) }));
    } catch {
      /* data dir missing */
    }
  }

  // ---------- registry ----------

  syncRegistry(now) {
    const entries = this.readRegistry();
    const seen = new Set();
    for (const e of entries) {
      const id = `sock:${e.socket}`;
      seen.add(id);
      let s = this.sessions.get(id);
      if (!e.alive) {
        if (s?.alive) this.gone(s, 'lost', 'process gone, registry entry left behind', now);
        continue;
      }
      if (!s?.alive) {
        const kind = e.kind === 'interactive' || !e.kind ? 'interactive' : 'remote';
        const cwd = e.cwd || (e.pid ? this.cwdOfPid(e.pid) : null) || undefined; // no cwd in the registry: ask the process
        const repo = this.resolveRepo(cwd || '');
        const fallback = repo ? `${repo}-${String(e.sessionId || e.pid).slice(0, 6)}` : `session-${e.pid}`;
        if (repo === TOOLING_REPO) {
          // a continuation judge for the session in whose process tree it runs
          const judgeOf = this.parentSessionOfPid(e.pid);
          const slotKey = `tooling:${judgeOf || cwd || e.pid}`;
          const slot = this.toolingSlots.get(slotKey);
          if (slot && !slot.alive && slot.pendingGone && now - (slot.goneAt || 0) < EPHEMERAL_SLOT_MS) {
            // the same star blinks: adopt the new process into the old session, no gone, no birth
            this.sessions.delete(slot.id);
            slot.id = id;
            slot.socket = e.socket;
            slot.pid = e.pid;
            slot.sessionId = e.sessionId;
            slot.alive = true;
            slot.goneAt = undefined;
            slot.pendingGone = null;
            slot.lastActivity = now;
            slot.transcript =
              e.sessionId && e.cwd ? transcriptPath(e.cwd, e.sessionId, slugOf) || findTranscript(e.sessionId) : null;
            slot.tail = slot.transcript ? this.openTail(slot.transcript) : null;
            this.sessions.set(id, slot);
            continue;
          }
          s = this.newSession({
            id,
            kind,
            name: judgeOf ? `judge for ${judgeOf}` : e.name || fallback,
            nameSource: judgeOf ? 'judge' : e.name ? 'registry' : 'fallback',
            repo,
            cwd,
            socket: e.socket,
            sessionId: e.sessionId,
            pid: e.pid,
            registered: e.registered,
            born: e.startedAt || now,
            ephemeral: true,
            shown: false,
            slotKey,
          });
          this.toolingSlots.set(slotKey, s);
          if (e.sessionId && e.cwd) {
            s.transcript = transcriptPath(e.cwd, e.sessionId, slugOf) || findTranscript(e.sessionId);
            if (s.transcript) s.tail = this.openTail(s.transcript);
          }
          continue; // its session_seen waits until it has lived 30 s
        }
        s = this.newSession({
          id,
          kind,
          name: e.name || this.nameBySocket.get(e.socket) || fallback,
          nameSource: e.name ? 'registry' : 'fallback',
          repo: repo || this.guessRepo(null),
          repoGuess: !repo,
          cwd,
          socket: e.socket,
          sessionId: e.sessionId,
          pid: e.pid,
          registered: e.registered,
          born: e.startedAt || now,
        });
        if (e.sessionId && e.cwd) {
          s.transcript = transcriptPath(e.cwd, e.sessionId, slugOf) || findTranscript(e.sessionId);
          if (s.transcript) s.tail = this.openTail(s.transcript);
        }
        this.emitSeen(s, now, e.name ? 'session started' : 'socket appeared');
      } else {
        // a socket seen before its registry file: take the cwd, repo, sessionId and transcript now
        if (!s.cwd && e.cwd) {
          s.cwd = e.cwd;
          s.repo = this.resolveRepo(e.cwd) || s.repo;
          s.repoGuess = false;
          s.sessionId = e.sessionId;
          s.born = e.startedAt || s.born;
          if (e.sessionId) {
            s.transcript = transcriptPath(e.cwd, e.sessionId, slugOf) || findTranscript(e.sessionId);
            if (s.transcript) s.tail = this.openTail(s.transcript);
          }
          if (!e.name || e.name === s.name) this.emitSeen(s, now, 'registered');
        }
        if (e.name && e.name !== s.name && s.nameSource !== 'judge') this.rename(s, e.name, 'registry', now);
      }
      if (e.socket) this.nameBySocket.set(e.socket, s.name);
      s.status = e.status;
      if (e.status === 'busy') s.lastBusyAt = now;
      s.waitingFor = e.waitingFor;
      s.registered = e.registered;
      if (!s.transcript && e.sessionId && e.cwd && this.ticks % 15 === 1) {
        s.transcript = transcriptPath(e.cwd, e.sessionId, slugOf) || findTranscript(e.sessionId);
        if (s.transcript) s.tail = this.openTail(s.transcript);
      }
    }
    for (const s of this.sessions.values()) {
      if (s.alive && s.kind !== 'subagent' && !seen.has(s.id)) this.gone(s, 'exited', 'registry entry removed', now);
    }
  }

  /** @param {string} file */
  openTail(file) {
    const saved = this.savedOffsets[file];
    let ino = 0;
    try {
      ino = fs.statSync(file).ino;
    } catch {
      /* gone */
    }
    if (saved && saved.ino === ino) return new Tail(file, { offset: saved.offset });
    return new Tail(file, { backfillMs: this.backfillMs });
  }

  /** A tail that reads only what is written from now on. @param {string} file */
  openTailAtEnd(file) {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      /* gone */
    }
    return new Tail(file, { offset: size });
  }

  /** When the session's transcript was last written (its file's mtime), else its last observed activity. */
  lastWrite(s) {
    try {
      if (s.transcript) return fs.statSync(s.transcript).mtimeMs;
    } catch {
      /* gone */
    }
    return s.lastActivity;
  }

  /** @param {Partial<Session> & {id: string, kind: Session['kind'], name: string, repo: string, socket: string}} init */
  newSession(init) {
    const now = this.now();
    /** @type {Session} */
    const s = {
      nameSource: 'fallback',
      transcript: null,
      tail: null,
      alive: true,
      registered: true,
      lastActivity: now,
      lastTs: 0,
      lastSeenEmit: 0,
      born: now,
      tokens: new TokenWindow(),
      pending: new PendingTools(),
      needsInput: null,
      spawns: new Map(),
      ...init,
    };
    const saved = this.savedSessions[s.id];
    if (saved) {
      for (const [k, v] of saved.tokens || []) s.tokens.buckets.set(k, v);
      if (saved.lastVitest) s.lastVitest = saved.lastVitest;
      delete this.savedSessions[s.id];
    }
    this.sessions.set(s.id, s);
    return s;
  }

  // ---------- subagents ----------

  /** @param {Session} parent */
  syncSubagents(parent, now) {
    if (this.ticks % 3 !== 0 && !this.pendingSpawn) return; // a readdir per parent every ~6 s is plenty
    this.pendingSpawn = false;
    for (const a of listSubagents(/** @type {string} */ (parent.transcript), now - this.backfillMs, (m) =>
      this.liveTeammate(m),
    )) {
      const id = `agent:${a.agentId}`;
      let s = this.sessions.get(id);
      if (!s) {
        const meta = a.meta || {};
        const spawn = [...parent.spawns.values()].find(
          (x) => x.name && (x.name === meta.name || a.agentId.startsWith(`a${x.name}`)),
        );
        const name =
          meta.name ||
          spawn?.name ||
          this.nameByAgentId.get(a.agentId) ||
          meta.description ||
          spawn?.description ||
          `agent-${a.agentId.slice(0, 8)}`;
        s = this.newSession({
          id,
          kind: 'subagent',
          name,
          nameSource: meta.name ? 'meta' : 'description',
          repo: parent.repo,
          cwd: parent.cwd,
          socket: `agent:${a.agentId}`,
          parent: parent.id,
          parentName: parent.name,
          agentId: a.agentId,
          description: meta.description || spawn?.description,
          born: a.mtime,
        });
        this.nameByAgentId.set(a.agentId, name);
        if (meta.taskKind === 'in_process_teammate' && meta.teamName) {
          s.team = meta.teamName;
          s.memberName = meta.name || name;
          s.transcript = a.file;
          s.lastActivity = Math.min(now, a.mtime); // found at start-up: quiet since its transcript last grew, not since now
          if (!this.liveTeammate(meta)) {
            s.alive = false;
            s.goneAt = now;
            s.tail = this.openTailAtEnd(a.file);
            continue;
          }
          s.tail = now - a.mtime > SUBAGENT_SILENT_MS ? this.openTailAtEnd(a.file) : this.openTail(a.file); // parked: only new turns matter
          this.emitSeen(s, now, `teammate of ${parent.name}`);
          continue;
        }
        // Discovered from disk (a restart, or an agent older than this run). If the parent already ended it, or it
        // has been silent for an hour, it is never shown: it is tracked from the end of its transcript, so only a
        // new write (a resumed agent) brings it onto the field.
        const end = this.terminalSignal(parent, name, a.agentId, a.mtime, now);
        if (end || now - a.mtime > SUBAGENT_SILENT_MS) {
          s.alive = false;
          s.goneAt = now;
          s.transcript = a.file;
          s.tail = this.openTailAtEnd(a.file);
          continue;
        }
        this.emitSeen(s, now, `spawned by ${parent.name}`);
      }
      if (!s.transcript) {
        s.transcript = a.file;
        s.tail = this.openTail(a.file);
      }
      if (!s.alive) continue;
    }
  }

  /** Is `name` in team `team`'s members? The config is re-read only when it changes; unreadable means no. */
  isMember(team, name) {
    if (!safeTeamName(team)) return false; // a team name is a path segment: no separators, no '..'
    const file = path.join(this.teamsDir, team, 'config.json');
    let e = this.teams.get(team);
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (!e || e.mtime !== mtime) {
        const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
        e = { mtime, members: new Set((cfg.members || []).map((m) => m?.name).filter(Boolean)) };
        this.teams.set(team, e);
      }
    } catch {
      this.teams.delete(team);
      return false;
    }
    return e.members.has(name);
  }

  /** @param {any} meta */
  liveTeammate(meta) {
    return (
      meta?.taskKind === 'in_process_teammate' &&
      !!meta.teamName &&
      !!meta.name &&
      this.isMember(meta.teamName, meta.name)
    );
  }

  /** The parent transcript's last 6 h as text, read at most once a minute per parent, for terminal-signal lookups. */
  parentTailText(parent, now) {
    if (!this.tailText) this.tailText = new Map();
    let e = this.tailText.get(parent.id);
    if (e && now - e.at < 60_000) return e.text;
    let text = '';
    try {
      const file = /** @type {string} */ (parent.transcript);
      const off = findStartOffset(file, now - (this.backfillMs || BACKFILL_MS));
      const size = fs.statSync(file).size;
      const len = Math.min(size - off, 64 << 20);
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(Math.max(0, len));
        fs.readSync(fd, buf, 0, buf.length, off);
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* no transcript */
    }
    e = { at: now, text };
    // up to 64 MB each: keep only parents asked about in the last two minutes, so a long run does not grow
    for (const [id, x] of this.tailText) if (now - x.at > 120_000) this.tailText.delete(id);
    this.tailText.set(parent.id, e);
    return e.text;
  }

  /**
   * The latest TaskStop / task-notification / idle_notification for this subagent in the parent's transcript
   * that is newer than the subagent's own last write (`afterMs`), or null when it is still live.
   */
  terminalSignal(parent, name, agentId, afterMs, now) {
    if (!parent.transcript) return null;
    const text = this.parentTailText(parent, now);
    if (!text) return null;
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const probes = [
      {
        re: new RegExp(`"name":"TaskStop","input":\\{"task_id":"(?:${esc(name)}|${esc(agentId)})"`, 'g'),
        reason: /** @type {const} */ ('killed'),
        summary: `TaskStop by ${parent.name}`,
        want: { stop: /** @type {const} */ (true), ids: [name, agentId] },
      },
      {
        re: new RegExp(`<task-id>${esc(agentId)}</task-id>[^]{0,400}?<status>(?:completed|failed)</status>`, 'g'),
        reason: /** @type {const} */ ('exited'),
        summary: 'finished',
        want: { stop: /** @type {const} */ (false), agentId, statuses: ['completed', 'failed'] },
      },
      {
        re: new RegExp(`<task-id>${esc(agentId)}</task-id>[^]{0,400}?<status>(?:killed|stopped)</status>`, 'g'),
        reason: /** @type {const} */ ('killed'),
        summary: `stopped by ${parent.name}`,
        want: { stop: /** @type {const} */ (false), agentId, statuses: ['killed', 'stopped'] },
      },
    ];
    let best = null;
    for (const p of probes) {
      let m;
      while ((m = p.re.exec(text))) {
        const lineStart = text.lastIndexOf('\n', m.index) + 1;
        const lineEnd = text.indexOf('\n', m.index);
        const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
        // the match is only a candidate: the line is parsed, so a quoted TaskStop, a notice in a tool result or one
        // inside a peer's message body counts for nothing
        if (!signalLineOk(line, p.want)) continue;
        const ts = Date.parse(line.match(/"timestamp":"([^"]+)"/)?.[1] || '');
        if (!Number.isFinite(ts) || ts < afterMs - STOP_FLUSH_MS) continue;
        if (!best || ts > best.ts) best = { ts, reason: p.reason, summary: p.summary };
      }
    }
    return best;
  }

  // ---------- transcripts ----------

  /** @param {Session} s */
  readTranscript(s, now) {
    const objs = /** @type {Tail} */ (s.tail).read();
    if (!objs.length) return;
    s.lastActivity = now;
    if (s.kind === 'subagent' && s.status === 'idle') s.status = 'busy';
    if (!s.alive && s.team && !this.isMember(s.team, s.memberName)) return; // a teammate's last lines after it left
    if (!s.alive) {
      // a subagent that went idle and was resumed by a new message: its transcript grew again
      s.alive = true;
      s.goneAt = undefined;
      this.emitSeen(s, now, 'resumed');
    }
    for (const d of objs) {
      for (const o of parseLine(d)) this.observe(s, o, now);
    }
  }

  /** @param {Session} s @param {import('./parse.mjs').Observation} o */
  observe(s, o, now) {
    const ts = o.ts ?? now;
    if (o.ts && o.ts > s.lastTs) s.lastTs = o.ts;
    switch (o.kind) {
      case 'name':
      case 'self_name':
        // a name read from a tool result counts only when that tool was ListAgents (see parseToolResultText)
        if (
          o.kind === 'self_name' &&
          'fromTool' in o &&
          !(o.fromTool && s.resultTool?.id === o.fromTool && s.resultTool.tool === 'ListAgents')
        )
          break;
        if (s.kind !== 'subagent' && s.nameSource !== 'registry' && o.name && o.name !== s.name)
          this.rename(s, o.name, o.kind, now);
        break;
      case 'usage':
        s.tokens.add(ts, (o.input_tokens || 0) + (o.output_tokens || 0) + (o.cache_creation || 0));
        break;
      case 'branch':
        s.branch = o.name;
        break;
      case 'mode':
        s.permissionMode = o.mode;
        break;
      case 'prompt':
        s.pending.settle();
        break;
      case 'tool_use': {
        s.pending.use({ id: o.id, tool: o.tool, input: o.input, ts });
        const sf = classifySurface(o.tool || '', o.input);
        if (sf) for (const ev of this.surfaces.observe(s.name, sf, ts)) this.emitSurface(ev, s);
        if (o.tool === 'Bash' && typeof o.input?.command === 'string') {
          const cmd = o.input.command;
          if (isTestRun(cmd)) s.lastVitest = ts;
          const dev = devServerPort(cmd);
          if (dev) s.lastDevServer = { ts, port: dev.port };
          if (/\bgit\s+push\b/.test(cmd)) this.pushes.push({ ts, name: s.name, repo: s.repo, cwd: s.cwd });
        }
        break;
      }
      case 'tool_result': {
        const stop = o.toolUseId ? s.spawns.get(`stop:${o.toolUseId}`) : undefined;
        if (stop) {
          s.spawns.delete(`stop:${o.toolUseId}`);
          const desc =
            o.result && typeof o.result === 'object' && typeof o.result.command === 'string' ? o.result.command : '';
          const sub = [...this.sessions.values()].find(
            (x) =>
              x.alive &&
              x.kind === 'subagent' &&
              x.parent === s.id &&
              desc &&
              (x.description === desc || x.name === desc),
          );
          if (sub) this.gone(sub, 'killed', `TaskStop by ${s.name}`, now);
        }
        const p = o.toolUseId ? s.pending.byId.get(o.toolUseId) : undefined;
        s.resultTool = { id: o.toolUseId, tool: p?.tool };
        if (p && o.text) {
          const sf = classifySurface(p.tool, p.input, o.text);
          if (sf) for (const ev of this.surfaces.observe(s.name, sf, ts)) this.emitSurface(ev, s);
        }
        if (o.toolUseId) s.pending.result(o.toolUseId);
        break;
      }
      case 'send': {
        let to = o.to || '';
        if ((to === 'main' || to === 'team-lead') && s.parentName) to = s.parentName;
        else if (/^(uds:)?\/.+\.sock$/.test(to)) {
          // a peer's socket, wherever its socket directory is (settings: socksDir)
          const sock = to.replace(/^uds:/, '');
          to = this.sessions.get(`sock:${sock}`)?.name || this.nameBySocket.get(sock) || to;
        } else if (/^a[0-9a-f]{8,}$/i.test(to) && this.nameByAgentId.has(to))
          to = /** @type {string} */ (this.nameByAgentId.get(to));
        this.message({
          from: s.name,
          to,
          summary: o.summary || '',
          ts,
          tokens: Math.ceil((o.body || '').length / 4) + 40,
          fromSession: s,
        });
        break;
      }
      case 'spawn':
        if (o.toolUseId) s.spawns.set(o.toolUseId, { name: o.name, description: o.description || '', ts });
        if (s.spawns.size > 100) s.spawns.delete(s.spawns.keys().next().value);
        this.pendingSpawn = true;
        break;
      case 'spawned': {
        const rec = o.toolUseId ? s.spawns.get(o.toolUseId) : undefined;
        if (!o.agentId) break;
        const name = rec?.name || o.name || rec?.description || `agent-${o.agentId.slice(0, 8)}`;
        this.nameByAgentId.set(o.agentId, name);
        const id = `agent:${o.agentId}`;
        if (!this.sessions.get(id)) {
          const sub = this.newSession({
            id,
            kind: 'subagent',
            name,
            nameSource: rec?.name ? 'spawn' : 'description',
            repo: s.repo,
            cwd: s.cwd,
            socket: id,
            parent: s.id,
            parentName: s.name,
            agentId: o.agentId,
            description: rec?.description,
            born: ts,
          });
          sub.lastActivity = now;
          this.emitSeen(sub, now, `spawned by ${s.name}`);
          this.pendingSpawn = true;
        }
        break;
      }
      case 'task_done': {
        const sub = o.taskId ? this.sessions.get(`agent:${o.taskId}`) : undefined;
        if (sub?.alive) this.gone(sub, 'exited', o.summary || 'finished', now);
        break;
      }
      case 'teammate_idle': {
        // idle is NOT gone: the teammate is parked and resumable (often waiting for the box); it dims with status idle
        const sub = o.name
          ? [...this.sessions.values()].find(
              (x) => x.alive && x.kind === 'subagent' && x.name === o.name && x.parent === s.id,
            )
          : undefined;
        if (sub && sub.status !== 'idle') {
          sub.status = 'idle';
          this.emitSeen(
            sub,
            now,
            o.idleReason === 'available' ? 'idle: finished its turn' : `idle: ${o.idleReason || ''}`,
          );
        }
        break;
      }
      case 'task_stop': {
        // task_id is the agentId for a background agent but the NAME for an in-process teammate
        const id = o.taskId || '';
        const sub =
          this.sessions.get(`agent:${id}`) ||
          [...this.sessions.values()].find(
            (x) =>
              x.alive &&
              x.kind === 'subagent' &&
              x.parent === s.id &&
              (x.name === id || x.agentId?.startsWith(`a${id}-`)),
          );
        if (sub?.alive) this.gone(sub, 'killed', `TaskStop by ${s.name}`, now);
        else if (o.toolUseId) s.spawns.set(`stop:${o.toolUseId}`, { description: id, ts, name: undefined });
        break;
      }
      case 'inbound': {
        if (o.fromSocket && o.fromName) {
          this.nameBySocket.set(o.fromSocket, o.fromName);
          const sender = this.sessions.get(`sock:${o.fromSocket}`);
          if (sender && sender.nameSource === 'fallback' && sender.name !== o.fromName)
            this.rename(sender, o.fromName, 'inbound', now);
        }
        const teammate =
          o.teammateId === 'team-lead' || o.teammateId === 'main' ? s.parentName || o.teammateId : o.teammateId;
        const from =
          o.fromName ||
          (o.fromAgentId && this.nameByAgentId.get(o.fromAgentId)) ||
          teammate ||
          (o.fromAgentId ? `agent-${o.fromAgentId.replace(/^a/, '').slice(0, 10)}` : '');
        if (!from) break;
        const fromSession = o.fromSocket
          ? this.sessions.get(`sock:${o.fromSocket}`)
          : o.fromAgentId
            ? this.sessions.get(`agent:${o.fromAgentId}`)
            : this.byName(from);
        this.message({
          from,
          to: s.name,
          summary: o.text || '',
          ts,
          tokens: Math.ceil((o.body || '').length / 4) + 40,
          fromSession: fromSession || undefined,
          toSession: s,
        });
        break;
      }
      default:
        break;
    }
  }

  // ---------- emitters ----------

  /** @param {{from: string, to: string, summary: string, ts: number, tokens: number, fromSession?: Session, toSession?: Session}} m */
  message(m) {
    if (!m.to || !m.from || m.from === m.to) return;
    const key = `${m.from}→${m.to}|${m.summary.slice(0, 60).toLowerCase()}`;
    const prev = this.recentMessages.get(key);
    if (prev !== undefined && Math.abs(prev - m.ts) < DEDUPE_MS) {
      this.recentMessages.set(key, Math.max(prev, m.ts));
      return;
    }
    this.recentMessages.set(key, m.ts);
    if (m.fromSession) {
      m.fromSession.lastSummary = m.summary;
      m.fromSession.lastActivity = this.now();
      if (m.fromSession.repoGuess && m.toSession && !m.toSession.repoGuess) {
        m.fromSession.repo = m.toSession.repo;
        this.emitSeen(m.fromSession, this.now(), `repo from ${m.toSession.name}`);
      }
    }
    this.msgCount++;
    this.emit({
      ts: m.ts,
      type: 'message',
      from: m.from,
      to: m.to,
      repo: m.fromSession?.repo || m.toSession?.repo || 'unknown',
      summary: m.summary,
      socket: m.fromSession?.socket || '',
      tokens: m.tokens,
    });
  }

  /** A node is keyed by name in the UI, so a rename is a death of the old name and a birth of the new. */
  /** @param {Session} s */
  rename(s, name, source, now) {
    const old = s.name;
    if (s.alive)
      this.emit({
        ts: now,
        type: 'session_gone',
        from: old,
        repo: s.repo,
        reason: 'exited',
        summary: `renamed to ${name}`,
        socket: s.socket,
      });
    for (const ev of this.surfaces.release(old, now)) this.emitSurface(ev, s);
    s.name = name;
    s.nameSource = source;
    if (s.agentId) this.nameByAgentId.set(s.agentId, name);
    if (s.kind !== 'subagent') for (const c of this.sessions.values()) if (c.parent === s.id) c.parentName = name;
    this.emitSeen(s, now, `renamed from ${old}`);
  }

  /** @param {Session} s */
  emitSeen(s, now, summary) {
    s.lastSeenEmit = now;
    this.emit({
      ts: now,
      type: 'session_seen',
      from: s.name,
      repo: s.repo,
      kind: s.kind,
      parent: s.parentName,
      summary: summary || (s.kind === 'subagent' ? `spawned by ${s.parentName}` : 'active'),
      socket: s.socket,
      tokens: s.tokens.total(now),
      status: presentStatus(s, now),
      born: s.born,
      lastActivity: s.lastActivity,
      repoGuess: s.repoGuess || undefined,
    });
  }

  /** @param {Session} s @param {'exited'|'killed'|'idle-timeout'|'lost'} reason */
  gone(s, reason, summary, now) {
    if (!s.alive) return;
    if (s.ephemeral && !s.forceGone) {
      // hold the star for 60 s: a successor for the same parent reuses it; a never-shown judge leaves no trace
      s.alive = false;
      s.goneAt = now;
      s.pendingGone = { reason, summary };
      return;
    }
    s.forceGone = false;
    s.alive = false;
    s.goneAt = now;
    if (s.needsInput) {
      s.needsInput = null;
      this.emit({
        ts: now,
        type: 'input_cleared',
        from: s.name,
        repo: s.repo,
        summary: 'session ended',
        socket: s.socket,
      });
    }
    for (const ev of this.surfaces.release(s.name, now)) this.emitSurface(ev, s);
    this.emit({ ts: now, type: 'session_gone', from: s.name, repo: s.repo, reason, summary, socket: s.socket });
    // a parent's subagents go with it
    if (s.kind !== 'subagent')
      for (const c of this.sessions.values())
        if (c.alive && c.parent === s.id) this.gone(c, c.team ? 'exited' : 'lost', `parent ${s.name} ended`, now);
  }

  /** @param {any} ev @param {Session} [s] */
  emitSurface(ev, s) {
    const sess = s || this.byName(ev.session);
    this.emit({
      ...ev,
      from: ev.session,
      repo: sess?.repo || 'unknown',
      summary: `${ev.state} ${ev.surface.kind} ${ev.surface.name}`,
      socket: sess?.socket || '',
    });
  }

  /**
   * Can this session be holding a prompt at all? Never in bypassPermissions (read from its own transcript, never a
   * parent's), and never while the registry said busy in the last 120 s: a session that is working is not waiting.
   * Gates every heuristic needs-input source; the registry's own "waiting" status is not a heuristic and is not gated.
   * @param {Session} s
   */
  promptPossible(s, now) {
    if (s.permissionMode === 'bypassPermissions') return false;
    if (s.status === 'busy' || (s.lastBusyAt !== undefined && now - s.lastBusyAt < BUSY_GRACE_MS)) return false;
    return true;
  }

  /**
   * A Bash call on a top-level session's OWN transcript with no result for 20 s and NO matching process is a prompt
   * the terminal is holding (a permission or a hook confirmation). Subagents never count, for themselves or their
   * parent: a stopped subagent's dangling tool_use stays pending forever (a
   * subagent's `python3 - <<'EOF'` once showed as its parent's needs-input although the parent ran in bypassPermissions). It clears on the
   * tool_result, when the process appears, or when promptPossible turns false.
   */
  evaluatePendingTools(now) {
    if (!this.procs) return;
    const rows = this.procs.rows || [];
    /** @type {Map<string, {summary: string}>} target session id → prompt */
    const prompts = new Map();
    for (const s of this.sessions.values()) {
      if (!s.alive || s.kind === 'subagent' || !this.promptPossible(s, now)) continue;
      const stalled = s.pending.stalledBash(now);
      if (!stalled || commandIsRunning(stalled.command, rows)) {
        s.stalledSince = undefined;
        continue;
      }
      // seen stalled on two polls of the process table before it counts (a 10 s process-table refresh can lag)
      if (!s.stalledSince || s.stalledSince.id !== stalled.id) s.stalledSince = { id: stalled.id, at: now };
      if (now - s.stalledSince.at < 12_000) continue;
      const target = s;
      // Claude Code runs a Bash call as a `zsh -c …` child of the session process: while one exists under the
      // session's pid, a call is running, whatever its quoting looks like in ps. Only a shell-less wait is a prompt.
      if (
        target?.pid &&
        this.procs.ancestorIn &&
        rows.some(
          (r) =>
            /(?:^|\/)(?:zsh|bash|sh) -c\b/.test(r.command) &&
            r.pid !== target.pid &&
            this.procs.ancestorIn(r.pid, new Set([target.pid])) === target.pid,
        )
      )
        continue;
      if (!target?.alive) continue;
      const first = stalled.command.split('\n').find((l) => l.trim()) || '';
      // redact the whole line, then shorten: a secret cut in half no longer matches its pattern
      const what = redactString(first.replace(/^\s*\(?\s*cd\s+[^&;|]+(?:&&|;)\s*/, '').trim()).slice(0, 80);
      prompts.set(target.id, { summary: `wants: ${what} · hook confirmation` });
    }
    for (const s of this.sessions.values()) {
      if (!s.alive || s.kind === 'subagent') continue;
      const p = prompts.get(s.id);
      if (p && !s.needsInput) {
        s.needsInput = { summary: p.summary, source: 'pending-tool' };
        this.emit({
          ts: now,
          type: 'needs_input',
          from: s.name,
          repo: s.repo,
          summary: p.summary,
          socket: s.socket,
          source: 'pending-tool',
        });
      } else if (!p && s.needsInput?.source === 'pending-tool') {
        s.needsInput = null;
        this.emit({
          ts: now,
          type: 'input_cleared',
          from: s.name,
          repo: s.repo,
          summary: 'answered',
          socket: s.socket,
        });
      }
    }
  }

  /** @param {Session} s */
  evaluateNeedsInput(s, now) {
    if (s.needsInput?.source === 'pending-tool' && s.status !== 'waiting') return; // owned by evaluatePendingTools until it clears
    /** @type {{summary: string, source: string}|null} */
    let blocked = null;
    if (s.status === 'waiting') {
      const h = s.pending.blocked(now);
      blocked = { summary: s.waitingFor || h?.summary || 'Waiting for your input', source: 'registry' };
    } else if (s.kind !== 'subagent' && s.status !== 'shell' && this.promptPossible(s, now)) {
      const h = s.pending.blocked(now);
      if (h) blocked = { summary: h.summary, source: 'heuristic' };
    }
    if (blocked && !s.needsInput) {
      s.needsInput = blocked;
      this.emit({
        ts: now,
        type: 'needs_input',
        from: s.name,
        repo: s.repo,
        summary: blocked.summary,
        socket: s.socket,
        source: blocked.source,
      });
    } else if (!blocked && s.needsInput) {
      s.needsInput = null;
      this.emit({ ts: now, type: 'input_cleared', from: s.name, repo: s.repo, summary: 'answered', socket: s.socket });
    } else if (blocked && s.needsInput && blocked.summary !== s.needsInput.summary) {
      s.needsInput = blocked;
      this.emit({
        ts: now,
        type: 'needs_input',
        from: s.name,
        repo: s.repo,
        summary: blocked.summary,
        socket: s.socket,
        source: blocked.source,
      });
    }
  }
}
