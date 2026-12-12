// @ts-check
// The session registry Claude Code keeps at ~/.claude/sessions/<pid>.json, plus the Unix sockets
// in /tmp/cc-socks. Verified on this machine (Claude Code 2.1.31x), each registry file carries:
//   pid, sessionId, cwd, name (the /rename name), nameSource, kind ("interactive" | "bg" | "daemon"
//   | "daemon-worker"), status ("busy" | "shell" | "idle" | "waiting"), waitingFor?, statusUpdatedAt,
//   messagingSocketPath, startedAt, formerNames[]
// The file is removed on a clean exit. A socket file in /tmp/cc-socks OUTLIVES its process: six
// stale sockets from dead pids were present on 2026-10-26, so liveness is `kill -0 pid`, never
// the socket's existence.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SETTINGS } from '../settings.mjs';

export const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
export const SOCKS_DIR = SETTINGS.socksDir;
export const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

/** @param {number} pid */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH, or EPERM: another account's process is not one of our sessions
  }
}

/** Is this stat ours? Every file this watcher trusts (a socket, a lane claim, a sidecar) was written by this account. */
/** @param {{uid: number}} st */
export function ownedByMe(st) {
  return typeof process.getuid === 'function' && st.uid === process.getuid();
}

/**
 * A directory whose entries may be trusted: a real directory (never a link), ours, and not group- or other-writable,
 * so no other account can plant or swap a file in it. /tmp/cc-socks is in a world-writable /tmp: whoever made it
 * first owns it. @param {string} dir
 */
export function trustedDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && ownedByMe(st) && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/** A Claude Code session id is a UUID; anything else (a `/`, a `..`) never goes into a path. */
const SESSION_ID = /^[\w-]{1,128}$/;

/**
 * @typedef {object} RegistryEntry
 * @property {number} pid
 * @property {string} [sessionId]
 * @property {string} [cwd]
 * @property {string} [name]
 * @property {string} [kind]
 * @property {string} [status]
 * @property {string} [waitingFor]
 * @property {number} [statusUpdatedAt]
 * @property {number} [startedAt]
 * @property {string} socket
 * @property {boolean} alive
 * @property {boolean} registered  false for a live socket with no registry file
 */

/** @param {{sessionsDir?: string, socksDir?: string}} [dirs]  tests pass their own @returns {RegistryEntry[]} */
export function readRegistry({ sessionsDir = SESSIONS_DIR, socksDir = SOCKS_DIR } = {}) {
  /** @type {Map<number, RegistryEntry>} */
  const byPid = new Map();
  let files = [];
  try {
    files = fs.readdirSync(sessionsDir);
  } catch {
    /* no registry dir */
  }
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
      const pid = Number(d.pid || f.replace('.json', ''));
      if (!Number.isInteger(pid) || pid <= 0) continue;
      byPid.set(pid, {
        pid,
        sessionId: typeof d.sessionId === 'string' ? d.sessionId : undefined,
        cwd: typeof d.cwd === 'string' ? d.cwd : undefined,
        name: typeof d.name === 'string' && d.name ? d.name : undefined,
        kind: typeof d.kind === 'string' ? d.kind : 'interactive',
        status: typeof d.status === 'string' ? d.status : undefined,
        waitingFor: typeof d.waitingFor === 'string' ? d.waitingFor : undefined,
        statusUpdatedAt: typeof d.statusUpdatedAt === 'number' ? d.statusUpdatedAt : undefined,
        startedAt: typeof d.startedAt === 'number' ? d.startedAt : undefined,
        socket: typeof d.messagingSocketPath === 'string' ? d.messagingSocketPath : path.join(socksDir, `${pid}.sock`),
        alive: pidAlive(pid),
        registered: true,
      });
    } catch {
      /* half-written file; next tick */
    }
  }
  // live sockets without a registry file (an older client, or a `claude -p` run). Only from a directory no other
  // account can write, and only sockets this account made: a planted <pid>.sock would otherwise add a session.
  let socks = [];
  try {
    if (trustedDir(socksDir)) socks = fs.readdirSync(socksDir);
  } catch {
    /* none */
  }
  for (const s of socks) {
    const m = s.match(/^(\d+)\.sock$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 0 || byPid.has(pid) || !pidAlive(pid)) continue;
    const file = path.join(socksDir, s);
    try {
      if (!ownedByMe(fs.lstatSync(file))) continue;
    } catch {
      continue;
    }
    byPid.set(pid, { pid, socket: file, alive: true, registered: false, kind: 'interactive' });
  }
  return [...byPid.values()];
}

/** The transcript of a registered session, if it exists where the cwd slug says. */
/** @param {string} cwd @param {string} sessionId @param {(cwd: string) => string} slugOf */
export function transcriptPath(cwd, sessionId, slugOf) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  const p = path.join(PROJECTS_DIR, slugOf(cwd), `${sessionId}.jsonl`);
  return fs.existsSync(p) ? p : null;
}

/** Last-resort search: the sessionId's transcript under any project dir (cwd may have changed). */
/** @param {string} sessionId */
export function findTranscript(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  let dirs = [];
  try {
    dirs = fs.readdirSync(PROJECTS_DIR);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(PROJECTS_DIR, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** @type {Map<string, {mtime: number, meta: any}>} meta.json by path, re-read only when it changes */
const metaCache = new Map();
/** @param {string} file */
function readMeta(file) {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = metaCache.get(file);
    if (hit && hit.mtime === mtime) return hit.meta;
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    metaCache.set(file, { mtime, meta });
    return meta;
  } catch {
    return null; // no meta yet
  }
}

/**
 * Subagent transcripts of one session: <projects>/<slug>/<sessionId>/subagents/agent-<id>.jsonl
 * with a sibling .meta.json {name, description, agentType, ...}.
 * @param {string} transcript the parent's transcript path
 * @param {number} newerThanMs skip files not modified since
 * @param {(meta: any) => boolean} [keepOld] still list an older file whose meta passes (a live, idle teammate)
 */
export function listSubagents(transcript, newerThanMs, keepOld) {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  /** @type {{agentId: string, file: string, mtime: number, meta: any}[]} */
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const f of files) {
    const m = f.match(/^agent-(.+)\.jsonl$/);
    if (!m) continue;
    const file = path.join(dir, f);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const old = st.mtimeMs < newerThanMs;
    if (old && !keepOld) continue;
    const meta = readMeta(path.join(dir, `agent-${m[1]}.meta.json`));
    if (old && !(meta && keepOld?.(meta))) continue;
    out.push({ agentId: m[1], file, mtime: st.mtimeMs, meta });
  }
  return out;
}
