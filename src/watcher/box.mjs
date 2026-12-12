// @ts-check
// The local test box: its two lane files, every running `node … vitest` process with the
// worktree it runs in, and the throwaway Postgres containers of an in-progress pre-push hook.
// Each lane file is lstat'ed every tick (cheap) and at most its first 4 KB read; ps and docker run at most once per
// 10 s, lsof at most once per 10 s. A box event is emitted only when something changed, and never more than once per 5 s.
//
// The box has LANES, as many as Zeus says (owner, 2026-11-16: two; 2026-12-07: "start a 3rd lane and make sure
// FleetGalaxy takes that into account being able to dynamically update when/if we add more or less"). The sidecar's
// `lane_count` is the authority and is re-read every tick, so a lane appears or disappears with no restart; without a
// sidecar the count is the highest lane file present, at least two. The lock directory exists permanently and each
// lane is one file in it: lane 1 is <lock>/owner, lane N is <lock>/owner-N. A lane is FREE when its file is
// missing or holds only whitespace, and HELD when it holds text (or is not a plain file at all: a directory or a
// symlink there is held by nobody readable, and is never opened or followed). The text is one line, `Name: purpose`
// (`Pathfinder: fix/tra-441 full run`): the holder is the part before the first colon, the rest says what the lane
// is held for. A bare name and the old JSON form {name, pid} still read. "Taken at" is the lane FILE's mtime.
//
// Who holds a lane is read, never guessed: it is the claim written into the lane's file, and nothing else. A held
// lane whose text names nobody readable says "holder unknown". Nothing is inferred from timing or from who is
// running tests nearby (an unrelated suite starting the same second once named the wrong session), and a directory
// with no claim in it is free, not "held by somebody". The claimed name is matched to a registered session without
// regard to case (`zeus:` is Zeus), so the holder's star, activity and queue entry are the session's own.
// Zeus writes lane 1 as one line of prose, `HELD by <name>: <what> (<estimate>); NEXT: …`, and beside it a JSON
// sidecar, owner.json, in the same step (Zeus, 2026-12-07): {holder, what, since, estimate_min, purpose_kind
// ("run" | "env-prep"), queue[], dev_frozen, written_at}. The sidecar is preferred. Holders release by cutting their
// own sentence out of the prose only, so a prose file written after the sidecar that no longer names that holder
// means RELEASED: the lane is free and Zeus has not caught up yet. A prose file that starts `NEXT:` or `FREE` is free.
// "Held since" never moves while the same holder keeps the lane, however often the sentence is rewritten.
// This module only ever READS the lane files. Taking and releasing one is scripts/box-lane.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactString } from '../redact.mjs';
import { SETTINGS } from '../settings.mjs';
import { sameSession } from './envs.mjs';
import { ownedByMe, trustedDir } from './registry.mjs';
import * as realWork from './work.mjs';

// settings: boxLockDir. Without one, a directory that never exists: every lane reads free and nobody is in line.
export const VITEST_LOCK = SETTINGS.boxLockDir || path.join(os.tmpdir(), 'fleetgalaxy-no-box', 'vitest.lock');
export const PS_POLL_MS = 10_000;
export const BOX_MIN_INTERVAL_MS = 5_000;
export const LSOF_MIN_INTERVAL_MS = 10_000;
/** Lanes are counted, never assumed; this bounds a sidecar that says something absurd. */
export const MAX_LANES = 16;
/** With no sidecar to say, the box has at least this many lanes (the two-lane convention of 2026-11-16). */
export const DEFAULT_LANES = 2;
/** A lane's file inside the lock directory: `owner` for lane 1, `owner-N` for lane N. @param {number} n */
export const laneFileName = (n) => (n === 1 ? 'owner' : `owner-${n}`);
export const PURPOSE_MAX = 80;
/** How much of a lane file is ever read: a claim is one short line. */
export const LANE_READ_MAX = 4096;
/** Zeus's JSON sidecar for lane 1, beside its prose file. */
export const SIDECAR = 'owner.json';
/** Zeus writes the prose and the sidecar in one step; a prose file this much newer was written by someone else. */
export const SIDECAR_SKEW_MS = 5_000;
/** What a holder's name may look like: the one charset every name shown or alerted on passes (lane, sidecar, pid). */
export const HOLDER_NAME = /^[\w][\w .@/+-]{0,79}$/;
/** @param {unknown} n */
const holderName = (n) => (typeof n === 'string' && HOLDER_NAME.test(n) ? n : null);
/** No holder process for this long: the lane is stale (warn); five times as long: bad. */
/** A held lane with no activity (process, edit, commit) for this long is stale (Zeus, 2026-12-07: 3 min, was 2). */
export const STALE_AFTER_MS = 3 * 60_000;
/** A take this young is never judged idle (Zeus, 2026-12-09: a push's pre-push suite runs 3-4 min, often unseen). */
export const TAKE_GRACE_MS = 5 * 60_000;
/** How often a quiet holder's worktrees are checked for edits and commits. */
export const WORK_SCAN_MS = 30_000;
/** A lane quiet for less than this is not scanned: its holder ran something a moment ago. */
export const WORK_SCAN_AFTER_MS = 60_000;
/** At most this many worktrees are remembered per take. */
export const WORK_DIRS_MAX = 8;
/** A lane free this long while somebody is in line: Zeus is told (owner, 2026-12-07: never again). */
export const FREE_WAIT_ALERT_MS = 3 * 60_000;

/**
 * Pure: the free text after `Name:` → what the tile may show, or null. Shown only when it is short, made of plain
 * words (letters, digits, spaces and `. , : # + ( ) / _ -`, an en or em dash), survives the redactor unchanged,
 * carries no token-like run, and is neither a path nor a command line. A path is a word starting with `/`, `~/`,
 * `./` or `../`, a word with two or more `/` (`Users/sam/code`), or one with a dot-directory in it (`repo/.claude`);
 * a branch name such as `fix/tra-441-signing-secrets` is one slash and stays. A command line is a `-flag`.
 * Anything else is dropped whole, never trimmed into something that looks safe.
 * @param {unknown} text
 * @returns {string|null}
 */
export function safePurpose(text) {
  const p = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!p || p.length > PURPOSE_MAX) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9 .,:#+()/_–—-]*$/.test(p)) return null;
  if (/(?:^|[\s(])(?:~|\.{1,2})?\//.test(p) || /(?:^|\s)-/.test(p)) return null; // a rooted path, or a flag
  if (p.split(/[\s(),]+/).some((w) => w.split('/').length > 2 || w.includes('/.'))) return null; // a relative path
  if (/[A-Za-z0-9]{16,}/.test(p) || redactString(p) !== p) return null;
  return p;
}

/**
 * Pure: the commit a lane's purpose holds CI for, when the purpose names CI on runners and a commit ("dev CI for
 * 3837a3147 on the local runners"); otherwise null.
 * @param {string|null|undefined} purpose
 */
export function ciShaOf(purpose) {
  return ciTarget(null, purpose)?.sha || null;
}

/**
 * Pure: what CI a lane is held for. A holder named for a GitHub Actions run ("GitHub Actions run 48216045083-staging",
 * the run takes the lane itself) gives its run id; a purpose naming CI on runners and a commit gives the commit.
 * @param {string|null|undefined} holder @param {string|null|undefined} purpose
 * @returns {{runId?: number, sha?: string}|null}
 */
export function ciTarget(holder, purpose) {
  const run = holder?.match(/^GitHub Actions run (\d{6,})\b/);
  if (run) return { runId: Number(run[1]) };
  if (!purpose || !/\bCI\b/.test(purpose) || !/\brunners?\b/i.test(purpose)) return null;
  const sha = purpose.match(/\b([0-9a-f]{7,40})\b/)?.[1];
  return sha ? { sha } : null;
}

/**
 * Pure: the text of a lane file → the claim. One line, `Name: purpose` (the holder is what comes before the FIRST
 * colon), or a bare session name, or JSON {name, pid, purpose?}. `held` is true whenever the file holds any text at
 * all: a claim whose name is unreadable is still a held lane, with no name shown. Anything that does not look like
 * a session name is ignored rather than shown.
 * @param {string} text
 * @returns {{name: string|null, pid: number|null, purpose: string|null, held: boolean, estimateMin?: number, envPrep?: boolean}}
 */
export function parseOwner(text) {
  const t = String(text || '').trim();
  let name = null,
    pid = null,
    purpose = null,
    estimateMin = 0,
    envPrep = false;
  if (t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      name = typeof j.name === 'string' ? j.name.trim() : null;
      pid = Number.isInteger(j.pid) && j.pid > 1 ? j.pid : null;
      purpose = typeof j.purpose === 'string' ? j.purpose : null;
    } catch {
      /* not JSON: no claim */
    }
  } else {
    const line = t.split('\n')[0];
    // Zeus's prose: a queue with nobody holding is free, not held by somebody called NEXT
    if (/^(?:NEXT|FREE|BOX FREE)\b/i.test(line)) return { name: null, pid: null, purpose: null, held: false };
    const prose = line.match(/^HELD by ([^:;]+):\s*([^;]*)/i);
    if (prose) {
      name = prose[1].trim();
      purpose = prose[2].replace(/\s*\([^)]*\)\s*$/, ''); // the estimate in brackets is read separately
      const est = prose[2].match(/\(([^)]*)\)\s*$/)?.[1] || '';
      const min = est.match(/(\d+)(?:\s*(?:to|–|-)\s*(\d+))?\s*min/i);
      if (min) estimateMin = Number(min[2] || min[1]);
      if (/\benv(?:ironment)? prep only\b/i.test(prose[2])) envPrep = true;
    } else {
      const colon = line.indexOf(':');
      name = (colon < 0 ? line : line.slice(0, colon)).trim();
      purpose = colon < 0 ? null : line.slice(colon + 1);
    }
  }
  if (name && !HOLDER_NAME.test(name)) name = null;
  return {
    name: name || null,
    pid,
    purpose: name || pid ? safePurpose(purpose) : null,
    held: t.length > 0,
    ...(estimateMin ? { estimateMin } : {}),
    ...(envPrep ? { envPrep } : {}),
  };
}

/**
 * @typedef {{holder: string|null, what: string|null, since: string|null, estimateMin: number|null,
 *   envPrep: boolean, waitingOn: string|null}} SidecarLane
 * @typedef {{lanes: (SidecarLane|null)[], laneCount: number, writtenAt: number,
 *   queue: {session: string, what: string|null, estimateMin: number|null}[], devFrozen: boolean}} Sidecar
 */

/**
 * Zeus's sidecar beside the prose: owner.json, at most 16 KB, a plain file only (never a link). Null when it is
 * missing or does not parse. `lanes` is one entry per lane, null when that lane is free (Zeus, 2026-12-07); the first
 * shape, one holder at the top level, still reads as lane 1. Only the fields the board needs are kept; every `what`
 * goes through safePurpose like any purpose.
 * @param {string} file
 * @returns {Sidecar|null}
 */
export function readSidecar(file) {
  let fd;
  try {
    // another account's sidecar, or one in a directory another account can write, names nobody
    if (!trustedDir(path.dirname(file)) || !fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || !ownedByMe(fst)) return null;
    const buf = Buffer.alloc(16_384);
    const j = JSON.parse(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
    const name = (v) => (typeof v === 'string' ? holderName(v.trim()) : null);
    const min = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
    const writtenAt = Date.parse(j.written_at);
    if (!Number.isFinite(writtenAt)) return null;
    /** @returns {SidecarLane|null} */
    const lane = (o) =>
      o && typeof o === 'object' && name(o.holder)
        ? {
            holder: name(o.holder),
            what: safePurpose(o.what),
            since: time(o.since),
            estimateMin: min(o.estimate_min),
            envPrep: o.purpose_kind === 'env-prep',
            // held but waiting on purpose (Zeus, 2026-12-07): "dev CI Integration re-run, due 10:33 PM". Shown calm,
            // never stale. Same filter as a purpose; a reason that fails it is dropped, not shown raw.
            waitingOn: safePurpose(o.waiting_on),
          }
        : null;
    // lane_count is the authority for how many lanes exist (Zeus, 2026-12-07); lanes.length is the fallback. An entry
    // numbered past the count is not a lane, whoever it still names.
    const count = Number.isInteger(j.lane_count)
      ? j.lane_count
      : Array.isArray(j.lanes)
        ? j.lanes.length
        : DEFAULT_LANES;
    const laneCount = Math.min(MAX_LANES, Math.max(1, count));
    const nth = (/** @type {number} */ n) => {
      const byNumber = j.lanes.find((/** @type {any} */ o) => o?.lane === n);
      const at = j.lanes[n - 1];
      return byNumber ?? (at && typeof at === 'object' && at.lane == null ? at : null);
    };
    const lanes = Array.isArray(j.lanes)
      ? Array.from({ length: laneCount }, (_, i) => lane(nth(i + 1)))
      : Array.from({ length: laneCount }, (_, i) => (i === 0 ? lane(j) : null));
    return {
      lanes,
      laneCount,
      writtenAt,
      queue: (Array.isArray(j.queue) ? j.queue : [])
        .map((q) => ({ session: name(q?.session), what: safePurpose(q?.what), estimateMin: min(q?.estimate_min) }))
        .filter((q) => q.session)
        .slice(0, 20),
      devFrozen: j.dev_frozen === true,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Pure: every holder Zeus's prose names, in order: each `HELD by <name>:` sentence, one per held lane, any number.
 * @param {string} text
 */
export function proseHolders(text) {
  return [...String(text || '').matchAll(/(?:^|;\s*)HELD by ([^:;]+):/gi)]
    .map((m) => m[1].trim())
    .filter((n) => HOLDER_NAME.test(n))
    .slice(0, MAX_LANES);
}

/**
 * One lane file, read the only way anything here reads one. Missing, empty or blank: free. A plain file with text:
 * held, with at most its first 4 KB as `text`. Anything that is not a plain file (a directory, a symlink, a socket):
 * held with `text: null`: it is never opened and a link is never followed. lstat, so the answer is about the path.
 * A file another account owns, or any file in a lock directory another account can write, is held the same way:
 * there, but its claim is not trusted (holder unknown).
 * @param {string} file
 * @returns {{held: false}|{held: true, text: string|null, mtime: Date}}
 */
export function readLaneFile(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { held: false };
  }
  if (!st.isFile() || !ownedByMe(st) || !trustedDir(path.dirname(file)))
    return { held: true, text: null, mtime: st.mtime };
  if (st.size === 0) return { held: false };
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fst = fs.fstatSync(fd); // the file opened, not the path lstat'ed a moment ago
    if (!fst.isFile() || !ownedByMe(fst)) return { held: true, text: null, mtime: st.mtime };
    const buf = Buffer.alloc(LANE_READ_MAX);
    const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, LANE_READ_MAX, 0));
    return text.trim() ? { held: true, text, mtime: st.mtime } : { held: false };
  } catch {
    return { held: true, text: null, mtime: st.mtime }; // it is there and cannot be read: not ours to call free
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * How many lanes the box has: the sidecar's count when there is a sidecar, else the highest lane file present, at
 * least DEFAULT_LANES. Reads only. @param {string} [lockDir] @param {Sidecar|null} [side]
 */
export function laneCountOf(lockDir = VITEST_LOCK, side = readSidecar(path.join(lockDir, SIDECAR))) {
  if (side) return side.laneCount;
  let n = DEFAULT_LANES;
  for (let k = DEFAULT_LANES + 1; k <= MAX_LANES; k++)
    try {
      fs.lstatSync(path.join(lockDir, laneFileName(k)));
      n = k;
    } catch {}
  return n;
}

/** The lane files of a lock directory, in lane order. @param {string} [lockDir] @param {number} [count] */
export function laneFiles(lockDir = VITEST_LOCK, count = laneCountOf(lockDir)) {
  return Array.from({ length: count }, (_, i) => path.join(lockDir, laneFileName(i + 1)));
}

/** The first free lane's file, or null when every lane is held. Reads only. @param {string} [lockDir] */
export function freeLaneFile(lockDir = VITEST_LOCK) {
  return laneFiles(lockDir).find((f) => !readLaneFile(f).held) ?? null;
}

/** Pure: does this command line name this directory itself (not a sibling whose name merely starts the same)? */
function namesDir(cmd, dir) {
  for (let at = cmd.indexOf(dir); at >= 0; at = cmd.indexOf(dir, at + 1)) {
    const next = cmd[at + dir.length];
    if (next === undefined || next === '/' || /[\s'"]/.test(next)) return true;
  }
  return false;
}

/**
 * Pure: process rows → vitest rows. The command line itself is dropped; only pid, elapsed time, the
 * worktree (or repo) directory and the kind of run survive. FleetGalaxy's own test runs are not
 * suite-class and never count as the box being in use.
 * @param {{pid: number, etime: string, command: string}[]|string} rows  rows, or legacy `ps -axo pid,etime,command` text
 */
export function parseVitestRows(rows) {
  if (typeof rows === 'string') {
    rows = rows
      .split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/))
      .filter(Boolean)
      .map((m) => ({ pid: Number(m[1]), etime: m[2], command: m[3] }));
  }
  const out = [];
  for (const r of rows) {
    const cmd = r.command || '';
    if (!/^node(?:\s|$)/.test(cmd) || !/\bvitest\b/.test(cmd)) continue;
    if (/\/FleetGalaxy\//.test(cmd)) continue;
    const worktree = cmd.match(/worktrees\/([^/\s]+)/)?.[1] || cmd.match(/code\/([^/\s]+)/)?.[1] || '?';
    const kind = /integration/.test(cmd) ? 'integration' : /e2e|playwright/.test(cmd) ? 'e2e' : 'unit';
    const dir = cmd.match(/(\/\S*?\/code\/[^/\s]+(?:\/\.claude\/worktrees\/[^/\s]+)?)/)?.[1] || null;
    out.push({ pid: r.pid, etime: r.etime, worktree, kind, dir });
  }
  return out;
}

// What the lock holder is actually running: test-ish processes in the holder's process tree or in its worktree.
// Zeus, 2026-10-27 02:1x EDT: Paul held the box for a Gemini eval-corpus run (npm exec tsx evals/multi-turn-runner.ts,
// three processes deep) that matched nothing here, while two @playwright/mcp tool servers in his session, 35 hours
// old, counted as his "activity" and pinned staleness at ok. Tool servers are not runs; eval runners are; one run is
// one line however many processes carry it; and an eval's detail is its runner's file name only when that name is
// plainly a runner (never a scenario, an output path, or a segment that could name a customer or an address).
const TOOL_SERVER = /@playwright\/mcp|\bplaywright-mcp\b|\bchrome-devtools-mcp\b|\/[\w.-]+-mcp(?:\s|$)|\bmcp-server\b/;
const SAFE_EVAL = /^[a-z0-9][a-z0-9-]*(?:runner|evals?|corpus|bench|harness)[a-z0-9-]*\.[cm]?[jt]sx?$/i;
const safeEvalDetail = (name) =>
  name && name.length <= 40 && !/[a-z0-9]{16,}/i.test(name) && SAFE_EVAL.test(name) && redactString(name) === name
    ? name
    : ''; // short words only: no token-like runs
/** @type {[RegExp, string][]} */
const TESTISH = [
  [/\b(?:tsx|ts-node|node|bun)\b.*?(?:^|[\s/])evals?\/([^\s/]+?\.[cm]?[jt]sx?)(?=\s|$)/, 'eval'],
  [/\bplaywright\b/, 'playwright'],
  [/\bvitest\b/, 'vitest'],
  [/\bjest\b/, 'jest'],
  [/\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(test(?::[\w-]+)?)\b/, 'test script'],
  [/\btsc\b/, 'tsc'],
  [/\beslint\b/, 'eslint'],
  [/\bnext build\b/, 'next build'],
  [/\bdotnet test\b/, 'dotnet test'],
  [/\bdotnet\b/, 'dotnet'],
  [/\bMSBuild\b/i, 'MSBuild'],
  [/\bterraform\b/, 'terraform'],
  [/\btflint\b/, 'tflint'],
  [/\bnext\s+(?:dev|start|lint)\b/, 'next'],
  [/\bdocker(?:\s+buildx)?\s+build\b/, 'docker build'],
  [/\bffmpeg\b/, 'ffmpeg'],
  [/\bpytest\b/, 'pytest'],
  [/\bgo test\b/, 'go test'],
  [/\bcargo test\b/, 'cargo test'],
  [/\bdocker compose\b/, 'docker compose'],
  // iOS work on a lane (owner, 2026-12-10): the build-and-test drivers stay up for the whole run. A booted simulator itself
  // runs under launchd, outside the holder's tree, so between launches only these commands count.
  [/\bxcodebuild\b(?!\s+-(?:list|version|showsdks)\b)/, 'xcodebuild'],
  [/\bxcrun\s+simctl\s+(?:boot|install|launch|spawn|io)\b/, 'simctl'],
  [/\bswift\s+(?:test|build)\b/, 'swift'],
  [/\bfastlane\b/, 'fastlane'],
  [/\bflutter\s+(?:test|run|build)\b/, 'flutter'],
  // a push gate between its steps: the push itself and the hook runner stay up for the whole gate
  [/\bgit(?:\s+-C\s+\S+)?\s+push\b/, 'git push'],
  [/\blefthook\b/, 'lefthook'],
  // the Lumencast repos' hook scripts (Zeus, 2026-12-09): lumen-infra's pre-commit runs these under bash
  [/\bbash\s+(?:\S*\/)?scripts\/(test|validate)\.sh\b/, 'test script'],
  [/\bbash\s+(?:\S*\/)?relay\/test\/[\w.-]+\.test\.sh\b/, 'test script'],
];
/** Holder activity placed by cwd: at most one lsof this often, on a budget of its own (not the vitest workers'). */
export const ACTIVITY_LSOF_MS = 2_000;
/**
 * Pure: process rows → the holder's test activity, one short line each (tool · a safe detail · elapsed). The detail is a
 * single token (a script name, a --project value, a test file's basename, a .csproj name), never the command line.
 * @param {{pid: number, ppid?: number, etime: string, command: string}[]} rows
 * @param {(pid: number) => boolean} inTree  is this pid under the holder's session?
 * @param {string|undefined} worktree  the holder's cwd, for processes started outside its tree
 */
export function holderActivity(rows, inTree, worktree) {
  const out = [];
  for (const r of rows) {
    const cmd = r.command || '';
    if (!(inTree(r.pid) || (worktree && cmd.includes(worktree)))) continue;
    if (/\/FleetGalaxy\//.test(cmd) || TOOL_SERVER.test(cmd)) continue;
    const hit = TESTISH.find(([re]) => re.test(cmd));
    if (!hit) continue;
    const tool = hit[1] === 'test script' ? cmd.match(hit[0])?.[1] || 'test' : hit[1];
    const detail =
      tool === 'eval'
        ? safeEvalDetail(cmd.match(hit[0])?.[1])
        : cmd.match(/--project[= ]([\w.-]+)/)?.[1] ||
          cmd.match(/([\w.-]+\.csproj)\b/)?.[1] ||
          cmd.match(/(?:^|\s)(?:\S*\/)?([\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/)?.[1] ||
          (/\bintegration\b/.test(cmd) ? 'integration' : /\be2e\b/.test(cmd) ? 'e2e' : '');
    if (out.some((o) => o.pid === r.pid || (tool === 'eval' && o.tool === tool && o.detail === detail))) continue; // one run, one line
    out.push({ pid: r.pid, tool, detail, etime: r.etime });
  }
  return out.slice(0, 8);
}

/** Pure: docker ps names → the throwaway Postgres containers. */
export function pgContainers(names) {
  return names.filter((n) => /(^pg-|-push-pg$|^cal\d+-pg|^build\d+-pg|-pg$)/.test(n));
}

/**
 * @typedef {{holder: string|null, takenAt: string, via: 'owner'|null, purpose?: string, ownerPid?: number,
 *   estimateMin?: number, envPrep?: boolean, waitingOn?: string, source?: 'sidecar'}} LaneLock
 * @typedef {{pid: number, tool: string, detail: string, etime: string}} Run
 * @typedef {{lane: number, file: string, lock: LaneLock|null, activity: Run[], activeAt: number,
 *   lastRun: {tool: string, detail: string}|null, purposeSince: number,
 *   released: {holder: string, at: string}|null, waitSince: number, disagreeSince: number, dirs: Set<string>, lastScan: number}} Lane
 */

export class Box {
  /**
   * @param {{emit: (ev: any) => void, now?: () => number, lockFile?: string,
   *   procs?: {ps: () => Promise<any[]>, docker: () => Promise<any[]>, ancestorIn?: (pid: number, known: Set<number>) => number|null},
   *   sessionOfPid?: (pid: number) => string|null,
   *   cwdOfPid?: (pid: number) => string|null,
   *   canonicalName?: (claimed: string) => string|null,
   *   isLive?: (name: string) => boolean,
   *   repoOf?: (dir: string) => string|null,
   *   onCycleEnd?: (holder: string) => void,
   *   queue?: (lockHeld: boolean) => {holderElect: string|null, next: string[]},
   *   holderInfo?: (name: string) => {pid?: number, cwd?: string, dirs?: string[], lastSummary?: string}|null,
   *   work?: Partial<typeof realWork>, cwdsOfPids?: (pids: number[]) => Map<number, string>,
   *   ciRunFor?: (target: {runId?: number, sha?: string}) => boolean,
   *   claudePidsOf?: (pids: number[]) => Map<number, number>}} opts
   * `work` reads the holders' worktrees (edits, commits, process cwds); tests pass their own.
   * `canonicalName` maps a claimed name to the registered session's own spelling; `isLive` says whether a holder's
   * session is still running (absent: every holder counts as live).
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.now = opts.now || (() => Date.now());
    // a restart has seen nothing yet: idle is never counted from before the watcher started looking, or every
    // restart would report each holder idle since its take (2026-12-07 10:24 PM: a false "stale" for Robin)
    this.watchingSince = this.now();
    this.procs = opts.procs || null;
    this.work = { ...realWork, ...(opts.work || {}) };
    this.lastCwdScan = 0;
    this.sessionOfPid = opts.sessionOfPid || (() => null);
    this.canonicalName = opts.canonicalName || (() => null);
    this.isLive = opts.isLive || (() => true);
    /** whether a queued or running CI run is this run or for this commit (Fleet's last GitHub poll) */
    this.ciRunFor = opts.ciRunFor || (() => false);
    this.cwdOfPid = opts.cwdOfPid || (() => null);
    /** the CLAUDE_PID a run outside every session's tree carries (work.claudePidsOf); tests pass their own */
    this.claudePidsOf = opts.claudePidsOf || (() => new Map());
    /** @type {Map<number, number|null>} pid → the session pid it carries, null when it carries none */
    this.claudePids = new Map();
    this.lastClaudePs = 0;
    /** @type {(pids: number[]) => Map<number, string>} many cwds in one lsof; falls back to one call per pid */
    this.cwdsOfPids =
      opts.cwdsOfPids ||
      ((pids) =>
        new Map(/** @type {[number, string][]} */ (pids.map((p) => [p, this.cwdOfPid(p)]).filter(([, c]) => c))));
    this.repoOf = opts.repoOf || (() => null);
    this.onCycleEnd = opts.onCycleEnd || (() => {});
    this.queue = opts.queue || (() => ({ holderElect: null, next: [] }));
    this.holderInfo = opts.holderInfo || (() => null);
    /** @type {{pid: number, ppid?: number, etime: string, command: string}[]} */
    this.rows = [];
    this.lockFile = opts.lockFile || VITEST_LOCK;
    /** @type {Lane[]} one per lane, in lane order; resized whenever the count changes */
    this.lanes = [];
    /** @type {{from: number, to: number, at: string}|null} the last time the lane count changed, for the page */
    this.laneCountChanged = null;
    /** @type {ReturnType<typeof readSidecar>} the last sidecar read, for its queue and dev-frozen flag */
    this.sidecar = null;
    this.resize(laneCountOf(this.lockFile));
    this.laneCountChanged = null; // the first count is not a change
    /** @type {{pid: number, etime: string, worktree: string, kind: string, dir: string|null, repo?: string|null}[]} */
    this.vitest = [];
    this.containers = [];
    this.lastPs = 0;
    this.lastLsof = 0;
    this.lastActivityLsof = 0;
    /** @type {Map<number, string|null>} pid → cwd, from lsof */
    this.cwds = new Map();
    this.lastEmit = 0;
    this.lastKey = '';
  }

  /**
   * Grow or shrink the lanes to `count`. A new lane starts free; a removed lane's holder simply stops holding it (so it
   * ends its cycle if it holds no other lane), and its past stays in the event log for the timeline.
   * @param {number} count
   */
  resize(count) {
    const from = this.lanes.length;
    if (count === from) return;
    if (count < from) this.lanes.length = count;
    for (let n = from + 1; n <= count; n++)
      this.lanes.push({
        lane: n,
        file: path.join(this.lockFile, laneFileName(n)),
        lock: null,
        activity: [],
        activeAt: 0,
        lastRun: null,
        purposeSince: 0,
        released: null,
        waitSince: 0,
        disagreeSince: 0,
        dirs: new Set(),
        lastScan: 0,
      });
    this.laneCountChanged = { from, to: count, at: new Date(this.now()).toISOString() };
  }

  /** The first held lane, or undefined: what the one-lock readers (`lock`, `activity`, `stale`) describe. */
  get first() {
    return this.lanes.find((l) => l.lock);
  }

  /** One-lock view, kept for readers written before there were two lanes: the first held lane's lock. */
  get lock() {
    return this.first?.lock ?? null;
  }

  get activity() {
    return this.first?.activity ?? [];
  }

  /** Every session holding a lane, once each. */
  holders() {
    return [...new Set(this.lanes.map((l) => l.lock?.holder).filter(Boolean))];
  }

  /** One lsof per 10 s at most, cached per pid; undefined when the budget is spent. @param {number} pid */
  cwdOf(pid, now) {
    if (this.cwds.has(pid)) return this.cwds.get(pid);
    if (now - this.lastLsof < LSOF_MIN_INTERVAL_MS) return undefined;
    this.lastLsof = now;
    const cwd = this.cwdOfPid(pid) || null;
    this.cwds.set(pid, cwd);
    return cwd;
  }

  /**
   * The session pid (CLAUDE_PID) carried by runs outside every holder's tree, in one ps at most every
   * ACTIVITY_LSOF_MS; a run that carries none (or whose environment macOS hides) is cached as null. @param {number[]} pids @param {number} now
   */
  activityClaudePids(pids, now) {
    const want = pids.filter((p) => !this.claudePids.has(p)).slice(0, 100);
    if (!want.length || now - this.lastClaudePs < ACTIVITY_LSOF_MS) return;
    this.lastClaudePs = now;
    const got = this.claudePidsOf(want);
    for (const p of want) this.claudePids.set(p, got.get(p) || null);
  }

  /**
   * The cwds of many processes for holder activity, in one lookup at most every ACTIVITY_LSOF_MS, into the shared
   * cache (a pid lsof cannot read is cached as null). A suite of twelve workers resolves in one call, not twelve.
   * @param {number[]} pids @param {number} now
   */
  activityCwds(pids, now) {
    const want = pids.filter((p) => !this.cwds.has(p));
    if (!want.length || now - this.lastActivityLsof < ACTIVITY_LSOF_MS) return;
    this.lastActivityLsof = now;
    const got = this.cwdsOfPids(want.slice(0, 200));
    for (const p of want.slice(0, 200)) this.cwds.set(p, got.get(p) || null);
  }

  /**
   * One lane. With Zeus's sidecar: that lane's entry, unless the prose (lane 1's file) was written after it and no
   * longer names the holder: then the holder has cut its own sentence out, the lane is free and `l.released` says who
   * and when. Each lane is compared on its own. A lane the sidecar leaves free falls back to its own file (lane 2's
   * is where the proof scripts write). Without a sidecar: the lane's file (readLaneFile), a JSON pid mapped to its
   * session, a name given the registered session's own spelling (`zeus` → Zeus); lane 2 with an empty file takes the
   * prose's second HELD sentence. "Taken at" is the sidecar's `since`, else the file's mtime (never the directory's).
   * @param {Lane} l
   * @returns {LaneLock|null}
   */
  readLane(l) {
    const proseFile = this.lanes[0].file;
    const side = this.sidecar;
    // the registered spelling comes from a transcript: it passes the holder charset like any claimed name
    const canon = (/** @type {string|null} */ n) => holderName((n && this.canonicalName(n)) || n) || holderName(n);
    const mtimeOf = (/** @type {string} */ f) => {
      try {
        return fs.lstatSync(f).mtimeMs;
      } catch {
        return 0;
      }
    };
    l.released = null;
    const disagreeSince = l.disagreeSince;
    l.disagreeSince = 0;
    const sl = side?.lanes[l.lane - 1];
    if (sl?.holder) {
      const mtime = mtimeOf(proseFile);
      const prose = readLaneFile(proseFile);
      const named = prose.held && prose.text != null ? proseHolders(prose.text) : [];
      if (
        mtime > side.writtenAt + SIDECAR_SKEW_MS &&
        !(prose.held && prose.text == null) &&
        !named.some((n) => sameSession(n, sl.holder || ''))
      ) {
        l.released = { holder: canon(sl.holder) || sl.holder, at: new Date(mtime).toISOString() };
        return null;
      }
      // The sidecar is newer and still names a holder the readable prose does not: the two files disagree (Zeus,
      // 2026-12-08: a rewrite of owner.json from a stale copy put back a holder who had cut his sentence). Shown as
      // held, but flagged, and the alerts say "disagree" instead of trusting it for stale or overrun.
      const disagree = !(prose.held && prose.text == null) && !named.some((n) => sameSession(n, sl.holder || ''));
      if (disagree) l.disagreeSince = disagreeSince || this.now();
      return {
        holder: canon(sl.holder),
        takenAt: sl.since || new Date(side.writtenAt).toISOString(),
        via: 'owner',
        ...(sl.what ? { purpose: sl.what } : {}),
        ...(sl.estimateMin ? { estimateMin: sl.estimateMin } : {}),
        ...(sl.envPrep ? { envPrep: true } : {}),
        ...(sl.waitingOn ? { waitingOn: sl.waitingOn } : {}),
        ...(disagree ? { filesDisagreeSince: new Date(l.disagreeSince).toISOString() } : {}),
        source: 'sidecar',
      };
    }
    if (side && l.lane === 1) return null; // the sidecar says lane 1 is free; its file is prose, not a claim
    const f = readLaneFile(l.file);
    if (!f.held && l.lane > 1 && !side) {
      // no file for lane N: the prose's Nth HELD sentence, if it has one
      const prose = readLaneFile(proseFile);
      const text = prose.held ? prose.text : null;
      const second = text != null ? (proseHolders(text)[l.lane - 1] ?? null) : null;
      if (second && prose.held) {
        const m = (text ?? '').match(new RegExp(`HELD by ${second.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:[^;]*`, 'i'));
        const o = parseOwner(m?.[0] ?? `HELD by ${second}:`);
        return {
          holder: canon(second),
          takenAt: (prose.mtime ?? new Date(mtimeOf(proseFile))).toISOString(),
          via: 'owner',
          ...(o.purpose ? { purpose: o.purpose } : {}),
          ...(o.estimateMin ? { estimateMin: o.estimateMin } : {}),
          ...(o.envPrep ? { envPrep: true } : {}),
        };
      }
    }
    if (!f.held) return null;
    // a lane path that is not a plain file (a directory, a link) is held by nobody readable: never free
    const owner = f.text == null ? { ...parseOwner(''), held: true } : parseOwner(f.text);
    if (!owner.held) return null;
    // a pid's session name is transcript-derived and goes into alerts: the same charset as a claimed name, else unknown
    const holder = (owner.pid && holderName(this.sessionOfPid(owner.pid))) || canon(owner.name);
    return {
      holder,
      takenAt: (f.mtime ?? new Date(mtimeOf(l.file))).toISOString(),
      via: holder ? 'owner' : null,
      ...(owner.purpose ? { purpose: owner.purpose } : {}),
      ...(owner.pid ? { ownerPid: owner.pid } : {}),
      ...(owner.estimateMin ? { estimateMin: owner.estimateMin } : {}),
      ...(owner.envPrep ? { envPrep: true } : {}),
    };
  }

  /**
   * Every lane, after re-reading how many there are. A session that held a lane and now holds none (released, or its
   * lane was removed) has ended its cycle (it leaves the queue).
   */
  readLock(now) {
    const before = this.holders();
    this.sidecar = readSidecar(path.join(this.lockFile, SIDECAR));
    this.resize(laneCountOf(this.lockFile, this.sidecar));
    for (const l of this.lanes) {
      const lock = this.readLane(l);
      const same = !!lock && !!l.lock && lock.holder === l.lock.holder;
      // a rewritten sentence is not a new take: the same holder keeps its start time (unless the sidecar says)
      if (same && lock.source !== 'sidecar' && l.lock) lock.takenAt = l.lock.takenAt;
      if (!same) {
        l.activeAt = 0; // a new take
        l.lastRun = null;
        l.purposeSince = 0;
        l.dirs = new Set();
        l.lastScan = 0;
      } else if ((l.lock?.envPrep && !lock?.envPrep) || (l.lock?.waitingOn && !lock?.waitingOn)) l.purposeSince = now; // env prep or the wait is over: a run is now expected, idle counts from here
      l.lock = lock;
      if (!lock) l.activity = [];
    }
    const after = this.holders();
    for (const h of before) if (!after.includes(h)) this.onCycleEnd(h);
  }

  async pollProcesses() {
    if (!this.procs) return;
    try {
      this.rows = await this.procs.ps();
      this.vitest = parseVitestRows(this.rows);
    } catch {
      this.rows = [];
      this.vitest = [];
    }
    const live = new Set(this.rows.map((r) => r.pid));
    for (const pid of this.cwds.keys()) if (!live.has(pid)) this.cwds.delete(pid);
    for (const pid of this.claudePids.keys()) if (!live.has(pid)) this.claudePids.delete(pid);
    try {
      this.containers = pgContainers((await this.procs.docker()).map((c) => c.name));
    } catch {
      this.containers = [];
    }
  }

  /** A vitest row with no path in its command (a worker titled "node (vitest 1)") gets its directory from lsof. */
  resolveRows(now) {
    for (const v of this.vitest) {
      if (!v.dir) {
        const cwd = this.cwdOf(v.pid, now);
        if (cwd) {
          v.dir = cwd;
          v.worktree = cwd.match(/worktrees\/([^/]+)/)?.[1] || path.basename(cwd);
        }
      }
      if (v.dir && v.repo === undefined) v.repo = this.repoOf(v.dir);
    }
  }

  async tick() {
    const now = this.now();
    if (now - this.lastPs >= PS_POLL_MS) {
      this.lastPs = now;
      await this.pollProcesses();
    }
    this.readLock(now);
    this.resolveRows(now);
    const q = this.queueState();
    for (const l of this.lanes) l.waitSince = !l.lock && q.next.length ? l.waitSince || now : 0;
    this.updateActivity(now);
    this.updateCi(now);
    this.updateWork(now);
    const lanes = this.publicLanes(now),
      first = lanes.find((l) => l.held);
    const key = JSON.stringify([
      lanes.map((l) => [
        l.holder,
        l.takenAt,
        l.via,
        l.purpose,
        l.ownerPid,
        l.stale,
        l.estimateMin,
        l.envPrep,
        l.waitingOn,
        l.released,
        l.waitingSince,
        l.lastRun,
        l.activity?.map((a) => [a.pid, a.tool]),
      ]),
      this.vitest.map((v) => [v.pid, v.worktree, v.repo]),
      this.containers,
      q,
      this.laneCountChanged,
    ]);
    if (key === this.lastKey || now - this.lastEmit < BOX_MIN_INTERVAL_MS) return;
    this.lastKey = key;
    this.lastEmit = now;
    const held = lanes.filter((l) => l.held),
      free = lanes.filter((l) => !l.held);
    this.emit({
      type: 'box',
      lanes,
      laneCount: lanes.length,
      ...(this.laneCountChanged ? { laneCountChanged: this.laneCountChanged } : {}),
      // the one-lock fields, for readers written before there were two lanes: they describe the first held lane
      lock: this.lock,
      vitest: this.publicRows(),
      containers: this.containers,
      next: q.next,
      queue: q.queue,
      devFrozen: q.devFrozen,
      holderElect: q.holderElect || undefined,
      activity: this.activity,
      stale: first?.stale || 'ok',
      holderNote: first?.holderNote,
      summary: held.length
        ? `box → ${[...new Set(held.map((l) => l.holder || 'holder unknown'))].join(' + ')}${free.map((l) => ` · lane ${l.lane} free`).join('')}`
        : q.next.length
          ? `box free · next ${q.next.join(', ')}`
          : 'box free',
    });
  }

  /**
   * What each holder runs: the test-ish processes in its process tree, else those run from its directory. A process
   * is ONE holder's: the nearest holder above it in the process tree (one walk over every holder's pid, so a holder
   * that is itself under another holder keeps its own runs), else the holder whose directory, of those its command
   * line names, is the deepest (a worktree, not the repo round it). A holder with both lanes lists its runs once, on
   * its first lane; its other lane lists none and is not idle for that.
   */
  updateActivity(now) {
    for (const l of this.lanes) l.activity = [];
    /** @type {Map<string, {lanes: Lane[], info: any, rows: any[], dirs: string[]}>} */
    const holders = new Map();
    for (const l of this.lanes) {
      const h = l.lock?.holder;
      if (!h) continue;
      if (!holders.has(h)) holders.set(h, { lanes: [], info: this.holderInfo(h), rows: [], dirs: [] });
      holders.get(h)?.lanes.push(l);
    }
    const all = [...holders.values()];
    // where each holder works: its session's directory, its guessed worktrees and those its processes were seen in.
    // An in-process subagent shares its parent's pid (Zeus, 2026-12-07: Nimbus-P0's suite ran under Zeus's session
    // in ~/code/Orbit-nimbus), so for it the directory is what says whose a run is.
    for (const h of all)
      h.dirs = [
        ...new Set(
          [h.info?.cwd, ...(h.info?.dirs || []), ...h.lanes.flatMap((l) => [...l.dirs])].filter(
            (d) => typeof d === 'string' && d.startsWith('/'),
          ),
        ),
      ];
    const pids = new Set(all.map((h) => h.info?.pid).filter(Boolean));
    const testish = (/** @type {any} */ r) => TESTISH.some(([re]) => re.test(r.command || ''));
    const ancestor = (/** @type {any} */ r) =>
      pids.size && this.procs?.ancestorIn && !pids.has(r.pid) ? this.procs.ancestorIn(r.pid, pids) : null;
    // a run started in the background is reparented to launchd: the session pid its environment carries says whose
    this.activityClaudePids(
      this.rows.filter((r) => testish(r) && !ancestor(r)).map((r) => r.pid),
      now,
    );
    // macOS hides a platform binary's environment (/bin/bash, /bin/sleep), so a hook's bash children carry no pid of
    // their own that ps can read: the nearest run above them that does says whose they are
    const parent = new Map(this.rows.map((r) => [r.pid, r.ppid]));
    const carried = (/** @type {number} */ pid) => {
      for (let p = pid, i = 0; p && p > 1 && i < 20; p = parent.get(p) || 0, i++) {
        const c = this.claudePids.get(p);
        if (c) return c;
      }
      return null;
    };
    const treeOf = (/** @type {any} */ r) => {
      const above = ancestor(r) || carried(r.pid);
      return above ? all.filter((h) => h.info?.pid === above) : [];
    };
    // one lookup for every run whose own tree and command line do not settle whose it is
    if (all.some((h) => h.dirs.length))
      this.activityCwds(
        this.rows
          .filter((r) => testish(r) && treeOf(r).length !== 1)
          .filter((r) => !all.some((h) => h.dirs.some((d) => namesDir(r.command || '', d))))
          .map((r) => r.pid),
        now,
      );
    for (const r of this.rows) {
      const tree = treeOf(r);
      let mine = tree;
      if (tree.length !== 1) {
        // the deepest directory, of those the command line names or the process runs in, says whose it is
        const cwd = testish(r) ? this.cwds.get(r.pid) || null : null;
        const depth = (/** @type {{dirs: string[]}} */ h) =>
          Math.max(
            0,
            ...h.dirs
              .filter((d) => namesDir(r.command || '', d) || (cwd && (cwd === d || cwd.startsWith(`${d}/`))))
              .map((d) => d.length),
          );
        const pool = tree.length ? tree : all;
        const deepest = Math.max(0, ...pool.map(depth));
        mine = deepest ? pool.filter((h) => depth(h) === deepest) : tree;
      }
      for (const h of mine) h.rows.push(r);
    }
    for (const h of all) {
      const activity = holderActivity(h.rows, () => true, undefined);
      h.lanes[0].activity = activity;
      if (activity.length)
        for (const l of h.lanes) {
          l.activeAt = now;
          l.lastRun = { tool: activity[0].tool, detail: activity[0].detail };
        }
    }
  }

  /**
   * A lane held for CI on the local runners is busy while that CI is (Zeus, 2026-12-08: lane 3 "dev CI for 3837a3147
   * on the local runners" was alerted stale while four shards ran). The runners' work belongs to no process under the
   * holder, so the purpose names the commit and GitHub says whether a queued or running run is for it. A lane taken by a
   * GitHub Actions run itself is busy while that run is queued or running, or while a runner job runs on this Mac.
   * @param {number} now
   */
  updateCi(now) {
    for (const l of this.lanes) {
      const target = ciTarget(l.lock?.holder, l.lock?.purpose);
      // a run that took the lane itself runs on a self-hosted runner on this Mac, often for a repo with no fleet here:
      // a Runner.Worker in the process table is that job running
      const worker = target?.runId && this.rows.some((r) => /\/Runner\.Worker\b/.test(r.command || ''));
      if (target && (worker || this.ciRunFor(target))) {
        l.activeAt = now;
        l.lastRun = { tool: 'CI on the local runners', detail: '' };
      }
    }
  }

  /**
   * A quiet holder may be editing or committing, not testing (Zeus, 2026-12-07). Each held lane remembers the
   * worktrees its holder works in: the session's own directory and guesses (holderInfo), and the working directory of
   * every process under the holder's (one lsof per 30 s for all of them). A lane quiet for a minute has those
   * worktrees checked every 30 s: a file changed or a commit landed since it went quiet counts as activity, at that
   * file's or commit's time. Lanes waiting on purpose or in env prep are never scanned: they are not judged idle.
   * @param {number} now
   */
  updateWork(now) {
    const quiet = this.lanes.filter(
      (l) =>
        l.lock?.holder &&
        !l.lock.waitingOn &&
        !l.lock.envPrep &&
        !l.activity.length &&
        now - this.idleSince(l) >= WORK_SCAN_AFTER_MS,
    );
    if (!quiet.length) return;
    const W = this.work;
    /** @type {Map<string, any>} */
    const infos = new Map(quiet.map((l) => [l.lock?.holder || '', this.holderInfo(l.lock?.holder || '')]));
    // the processes under each quiet holder, and where they run
    /** @type {Map<number, string>} */
    let cwds = new Map();
    if (now - this.lastCwdScan >= WORK_SCAN_MS && W.descendants && W.cwdsOfPids) {
      this.lastCwdScan = now;
      const pids = [...infos.values()].flatMap((i) => (i?.pid ? [i.pid, ...W.descendants(this.rows, i.pid)] : []));
      cwds = W.cwdsOfPids([...new Set(pids)].slice(0, 120));
    }
    for (const l of quiet) {
      const info = infos.get(l.lock?.holder || '');
      const under = info?.pid && W.descendants ? [info.pid, ...W.descendants(this.rows, info.pid)] : [];
      for (const d of [info?.cwd, ...(info?.dirs || []), ...under.map((p) => cwds.get(p))]) {
        if (l.dirs.size >= WORK_DIRS_MAX) break;
        const root = d && W.worktreeRoot ? W.worktreeRoot(d) : null;
        if (root) l.dirs.add(root);
      }
      if (now - l.lastScan < WORK_SCAN_MS || !l.dirs.size) continue;
      l.lastScan = now;
      const since = this.idleSince(l);
      for (const root of l.dirs) {
        const commit = W.lastCommitAt ? W.lastCommitAt(root) : 0;
        const edit = W.latestEdit ? W.latestEdit(root, since) : 0;
        const at = Math.min(now, Math.max(commit, edit));
        if (at > since && at > l.activeAt) {
          l.activeAt = at;
          l.lastRun = { tool: commit >= edit ? 'git commit' : 'editing', detail: '' };
        }
      }
    }
  }

  /**
   * One lane: 'ok' while its holder runs, edits or commits something; 'warn' after 3 min of none; 'bad' after 15. A free lane
   * is 'ok'. With no lane named, the first held lane (the one-lock reading).
   * @param {number} now @param {Lane} [lane]
   */
  staleness(now, lane = this.first) {
    const lock = lane?.lock;
    if (!lane || !lock) return 'ok';
    // a claim whose process is gone is a leftover, like a lane nobody is using
    if (lock.ownerPid && this.rows.length && !this.rows.some((r) => r.pid === lock.ownerPid)) return 'bad';
    // so is a claim by name whose session is no longer running: nobody is left to release it
    if (!lock.ownerPid && lock.holder && !this.isLive(lock.holder)) return 'bad';
    if (lock.envPrep) return 'ok'; // env prep only: no process is expected yet
    if (lock.waitingOn) return 'ok'; // held, waiting on purpose: no process is expected either
    if (
      lane.activity.length ||
      this.lanes.some((l) => l !== lane && l.lock?.holder === lock.holder && l.activity.length)
    )
      return 'ok'; // a holder with both lanes lists its runs on the first
    if (now - new Date(lock.takenAt).getTime() < TAKE_GRACE_MS) return 'ok';
    const idle = now - this.idleSince(lane);
    return idle > 5 * STALE_AFTER_MS ? 'bad' : idle > STALE_AFTER_MS ? 'warn' : 'ok';
  }

  /**
   * When the lane's holder last ran something, or the take (or the end of env prep, or the watcher's start) when it
   * has run nothing since:
   * the start of "idle for". A push gate's quiet gaps between steps are shorter than STALE_AFTER_MS.
   * @param {Lane} lane
   */
  idleSince(lane) {
    return Math.max(
      this.watchingSince,
      lane.activeAt,
      lane.purposeSince,
      lane.lock ? new Date(lane.lock.takenAt).getTime() : 0,
    );
  }

  /**
   * Zeus's queue, minus the current holders: a holder is neither waiting nor still on its way, however the log
   * spells it (`zeus`, `daterot` for build-daterot). The granted session is reported only while a lane is free.
   */
  queueState() {
    const holders = this.holders();
    const holds = (/** @type {string|null} */ n) => holders.some((h) => h === n || sameSession(h, n || ''));
    const q = this.queue(this.lanes.some((l) => l.lock));
    const lanesFree = this.lanes.some((l) => !l.lock);
    // Zeus's sidecar, when there is one, IS the line: in order, with what each is for and its estimate
    const queue = (this.sidecar?.queue ?? []).filter((e) => !holds(e.session));
    return {
      ...q,
      holderElect: lanesFree && q.holderElect && !holds(q.holderElect) ? q.holderElect : null,
      next: this.sidecar ? queue.map((e) => e.session) : q.next.filter((n) => !holds(n)),
      queue: this.sidecar ? queue : undefined,
      devFrozen: this.sidecar ? this.sidecar.devFrozen : undefined,
    };
  }

  /**
   * The lanes for the page, in lane order: a free lane is `{lane, held: false}`; a held one carries its holder (or
   * null), the purpose when it is safe to show, when it was taken, what its holder runs and how stale it is.
   * @returns {any[]}
   */
  publicLanes(now = this.now()) {
    return this.lanes.map((l) => {
      if (!l.lock)
        return {
          lane: l.lane,
          held: false,
          ...(l.released ? { released: l.released } : {}),
          // free while somebody is in line: red on the page, an alert to Zeus after FREE_WAIT_ALERT_MS
          ...(l.waitSince ? { waitingSince: new Date(l.waitSince).toISOString() } : {}),
        };
      const { source: _source, ...lock } = l.lock;
      const busy = l.activity.length > 0;
      return {
        lane: l.lane,
        held: true,
        ...lock,
        activity: l.activity,
        idleSince: busy || lock.envPrep || lock.waitingOn ? undefined : new Date(this.idleSince(l)).toISOString(),
        lastRun: l.lastRun || undefined,
        stale: this.staleness(now, l),
        holderNote: l.lock.holder ? this.holderInfo(l.lock.holder)?.lastSummary || undefined : undefined,
      };
    });
  }

  /** Rows for the page: pid, elapsed, worktree, repo and kind; never a path or a command. */
  publicRows() {
    return this.vitest.map((v) => ({
      pid: v.pid,
      etime: v.etime,
      worktree: v.worktree,
      repo: v.repo || null,
      kind: v.kind,
    }));
  }

  snapshot() {
    return {
      lanes: this.publicLanes(),
      laneCount: this.lanes.length,
      ...(this.laneCountChanged ? { laneCountChanged: this.laneCountChanged } : {}),
      lock: this.lock,
      vitest: this.publicRows(),
      containers: this.containers,
      activity: this.activity,
      stale: this.staleness(this.now()),
      ...this.queueState(),
    };
  }
}
