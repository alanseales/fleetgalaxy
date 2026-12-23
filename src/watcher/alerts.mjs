// @ts-check
// Alerts for the orchestrator. FleetGalaxy cannot message anyone itself: each alert is one line
// appended to data/alerts.jsonl and one `alert` event; the orchestrator tails the file itself with scripts/relay.sh as a Monitor
// (since 2026-12-10; the FleetGalaxy session relayed it before). Never to a holder, and nothing here writes to the lock directory.
//
// One alert per episode, never one per tick:
//   stale        a held lane with no activity (process, edit, commit) for STALE_AFTER_MS; one reminder STALE_REMIND_MS later.
//                The orchestrator's own hold never alerts stale unless someone is in line behind it
//   overrun      a holder past its estimate by OVERRUN_GRACE_MS, once per take
//   released     a holder cut its sentence and the orchestrator has not reassigned for RELEASE_WAIT_MS while somebody waits
//   free-wait    a lane free for FREE_WAIT_ALERT_MS while somebody who could take it is in line (a waiter stuck at a
//                prompt only the user can answer cannot, so it does not count)
//   no-runner    a repo with runs queued and no runner online
//   disagree     owner.json names a lane holder the readable owner file has not named for DISAGREE_ALERT_MS; while
//                the files disagree, that lane raises no stale or overrun (its holder may be long gone)
//   push-failed  a push that ended without landing and was not made good within 3 min by one of the same commit to the
//                same place (pushes.mjs), once per commit and place
//   check-red    a check that went red on a commit pushed to a watched branch (checks.mjs), once per commit and check
// Every alert names sessions, lanes, repos, branches, commits, checks and times only: never a purpose, a path or a command line.
import fs from 'node:fs';
import { redactString } from '../redact.mjs';
import { SETTINGS } from '../settings.mjs';
import { ciTarget, FREE_WAIT_ALERT_MS } from './box.mjs';
import { writePrivate } from './events.mjs';

export const STALE_REMIND_MS = 10 * 60_000;
export const OVERRUN_GRACE_MS = 10 * 60_000;
export const RELEASE_WAIT_MS = 3 * 60_000;
export const DISAGREE_ALERT_MS = 60_000; // The orchestrator writes both files in one step: a brief gap between them is not news
export const CARRY_MS = 60 * 60_000; // how far back a restart looks for episodes it already alerted
/** data/alerts.jsonl keeps a day, and never more than this many lines: it is trimmed at every start. */
export const ALERTS_KEEP_MS = 24 * 3600_000;
export const ALERTS_KEEP_LINES = 500;

// The sink filter. An alert line is read by an orchestrator LLM session (scripts/relay.sh), so whatever upstream
// let through, nothing here may carry an instruction, a secret or a second line: names keep only the name charset,
// every string is redacted, control and invisible characters become one space, and every field is capped.
const NAME_FIELDS = new Set(['holder', 'next', 'repo', 'session', 'branch', 'check']);
/** C0/C1 controls, line and paragraph separators, zero-width and bidi controls: shown as one space. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const INVISIBLE = /[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;
/** @param {string} s @param {number} max */
const flat = (s, max) =>
  String(redactString(s.slice(0, 4 * max)))
    .replace(INVISIBLE, ' ')
    .trim()
    .slice(0, max);
/** @param {string} s */
const nameOnly = (s) =>
  flat(s, 80)
    .replace(/[^\w .@/+-]/g, '')
    .trim() || 'unknown';

/** Pure: one alert as it may be written and relayed. @param {Record<string, any>} a */
export function sinkAlert(a) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(a)) {
    if (typeof v === 'string') out[k] = NAME_FIELDS.has(k) ? nameOnly(v) : flat(v, k === 'text' ? 400 : 200);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    // anything else (an object, an array) has no place in an alert line
  }
  return out;
}

/** The kinds told once, with no episode to close: what happened stays happened. */
const ONCE = new Set(['push-failed', 'check-red']);

/** Pure: the alert for a push that did not land. @param {any} p a push of pushes.mjs */
export function pushFailedAlert(p) {
  const [dock, branch] = [nameOnly(p.dock || ''), nameOnly(p.branch || '')];
  const who = p.session ? nameOnly(p.session) : null;
  return {
    kind: 'push-failed',
    key: `push:${dock}:${branch}:${p.sha || p.startedAt}`,
    repo: dock,
    branch,
    sha: p.sha,
    session: who,
    text: `push did not land: ${dock} ${branch}, commit ${p.sha || 'unknown'}${who ? `, by ${who}` : ''}, ended ${clock(p.endedAt)}${p.at ? ` at ${p.at}` : ''}; no push of it has landed since`,
  };
}

/** Pure: the alert for a red check. @param {{repo: string, sha: string, branches: string[], check: string, at: number}} c */
export function checkRedAlert(c) {
  const [repo, check, branch] = [nameOnly(c.repo), nameOnly(c.check), nameOnly(c.branches.join(' and '))];
  const sha = c.sha.slice(0, 9);
  return {
    kind: 'check-red',
    key: `check:${repo}:${sha}:${check}`,
    repo,
    branch,
    sha,
    check,
    text: `check red: ${repo} ${branch}, commit ${sha}, "${check}", ended ${clock(c.at)}`,
  };
}

/** @param {number} ms */
const mmss = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 3600
    ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
    : s >= 60
      ? `${Math.floor(s / 60)} min ${s % 60} s`
      : `${s} s`;
};
/** @param {number} ms */
const clock = (ms) =>
  new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: SETTINGS.timeZone });

export class Alerts {
  /**
   * @param {{emit: (ev: any) => void, file: string, now?: () => number}} opts
   */
  constructor(opts) {
    this.emit = opts.emit;
    this.file = opts.file;
    this.now = opts.now || (() => Date.now());
    /** @type {Map<string, {at: number, n: number}>} episode key → when it was first alerted and how often */
    this.open = new Map();
    /** @type {Map<string, number>} key of an alert sent once and never again → when */
    this.sent = new Map();
    this.carry();
  }

  /**
   * A restart is not a new episode: the episodes alerted in the last CARRY_MS come back from the file, so an alert
   * already sent is not sent again. The first check closes any that are over.
   */
  carry() {
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    const cut = this.now() - CARRY_MS;
    const keepCut = this.now() - ALERTS_KEEP_MS;
    const lines = text.split('\n').filter(Boolean);
    /** @type {string[]} */
    const kept = [];
    for (const line of lines.slice(-ALERTS_KEEP_LINES)) {
      let a;
      try {
        a = JSON.parse(line);
      } catch {
        continue;
      }
      const at = Date.parse(a?.at);
      if (at >= keepCut) kept.push(line);
      if (a?.key && ONCE.has(a.kind)) {
        if (at >= keepCut) this.sent.set(a.key, at);
        continue;
      }
      if (!a?.key || !(at >= cut)) continue;
      const ep = this.open.get(a.key);
      if (a.reminder) this.open.set(a.key, { at: ep?.at ?? at, n: 2 });
      else if (!ep) this.open.set(a.key, { at, n: 1 });
    }
    // the file grew forever before 2026-12-12: keep a day, at most ALERTS_KEEP_LINES, rewritten whole (tmp + rename)
    if (kept.length !== lines.length)
      try {
        writePrivate(this.file, kept.length ? `${kept.join('\n')}\n` : '');
      } catch {
        /* best effort: the episodes above are carried either way */
      }
  }

  /**
   * One pass over the box and the fleets. Opens, reminds and closes episodes; returns the alerts raised.
   * @param {{lanes?: any[], next?: string[]}} box  Box.snapshot()
   * @param {Record<string, {online: number, expected: number, queued: number, noRunner: boolean}>} health
   * @param {Set<string>} [blocked]  sessions waiting at a prompt: in line, but unable to take a lane until Sam answers
   * @param {{pushes?: any[], checks?: any[]}} [news]  pushes that failed and checks that went red
   */
  check(box, health, blocked = new Set(), news = {}) {
    const now = this.now();
    const live = new Set();
    /** @type {any[]} */
    const raised = [];
    const waiting = (box.next || []).length;
    const ready = (box.next || []).filter((s) => !blocked.has(s));
    const raise = (/** @type {string} */ key, /** @type {any} */ a, remindMs = 0) => {
      live.add(key);
      const ep = this.open.get(key);
      if (!ep) {
        this.open.set(key, { at: now, n: 1 });
        raised.push({ ...a, key });
      } else if (remindMs && ep.n === 1 && now - ep.at >= remindMs) {
        ep.n = 2;
        raised.push({ ...a, key, reminder: true, text: `still: ${a.text}` });
      }
    };
    for (const l of box.lanes || []) {
      const lane = l.lane ?? 1;
      if (l.held && l.holder && l.filesDisagreeSince) {
        const since = Date.parse(l.filesDisagreeSince);
        if (now - since >= DISAGREE_ALERT_MS)
          raise(`disagree:${lane}:${l.holder}:${l.filesDisagreeSince}`, {
            kind: 'disagree',
            lane,
            holder: l.holder,
            text: `lane ${lane}: owner.json says HELD by ${l.holder} but the owner file has not named ${l.holder} for ${mmss(now - since)}; the files disagree, so no stale or overrun alert is raised for this lane`,
          });
      } else if (l.held && l.holder) {
        const taken = Date.parse(l.takenAt);
        // The orchestrator's own hold is deliberate (CI it is watching, a run line it clears by hand): no stale alert for it unless
        // someone is in line behind it
        const ownHold = l.holder === SETTINGS.orchestrator && !waiting;
        if (l.stale && l.stale !== 'ok' && l.idleSince && !ownHold) {
          const idle = now - Date.parse(l.idleSince);
          raise(
            `stale:${lane}:${l.holder}:${l.takenAt}`, // one episode per spell: it closes on the first tick not stale
            {
              kind: 'stale',
              lane,
              holder: l.holder,
              heldMs: now - taken,
              idleMs: idle,
              lastRun: l.lastRun?.tool || null,
              // a run line is the orchestrator's own note of runner load, cleared by hand when the run is reported done: no runner
              // job here for 3 min means it is over and only the line is left
              text: ciTarget(l.holder, '')?.runId
                ? `lane ${lane}: ${l.holder} is stale, ${SETTINGS.orchestrator} to clear: no runner job on this Mac for ${mmss(idle)}${waiting ? `; ${waiting} in line` : ''}`
                : `lane ${lane} looks stale: HELD by ${l.holder} for ${mmss(now - taken)}, no activity (process, edit or commit) for ${mmss(idle)}${l.lastRun ? ` (last: ${l.lastRun.tool})` : ' (none seen yet)'}${waiting ? `; ${waiting} in line` : ''}`,
            },
            STALE_REMIND_MS,
          );
        }
        if (l.estimateMin && now > taken + l.estimateMin * 60_000 + OVERRUN_GRACE_MS)
          raise(`overrun:${lane}:${l.holder}:${l.takenAt}`, {
            kind: 'overrun',
            lane,
            holder: l.holder,
            heldMs: now - taken,
            estimateMin: l.estimateMin,
            text: `lane ${lane}: ${l.holder} is ${mmss(now - taken - l.estimateMin * 60_000)} past its ${l.estimateMin} min estimate (held since ${clock(taken)})`,
          });
      } else {
        if (l.released && waiting && now - Date.parse(l.released.at) >= RELEASE_WAIT_MS)
          raise(`released:${lane}:${l.released.holder}:${l.released.at}`, {
            kind: 'released',
            lane,
            holder: l.released.holder,
            text: `lane ${lane}: ${l.released.holder} released at ${clock(Date.parse(l.released.at))} and the lane is still not reassigned; ${box.next?.[0]} is first in line`,
          });
        if (ready.length && l.waitingSince && now - Date.parse(l.waitingSince) >= FREE_WAIT_ALERT_MS) {
          const stuck = waiting - ready.length;
          raise(`free:${lane}`, {
            kind: 'free-wait',
            lane,
            next: ready[0],
            text: `lane ${lane} has been free for ${mmss(now - Date.parse(l.waitingSince))} while ${ready.length} wait${ready.length === 1 ? 's' : ''} (first: ${ready[0]})${stuck ? `; ${stuck} more blocked at a prompt` : ''}`,
          });
        }
      }
    }
    for (const [repo, h] of Object.entries(health || {}))
      if (h.noRunner)
        raise(`norunner:${repo}`, {
          kind: 'no-runner',
          repo,
          text: `${repo}: ${h.queued} run${h.queued === 1 ? '' : 's'} queued and no runner online (${h.online}/${h.expected})`,
        });
    for (const k of this.open.keys()) if (!live.has(k)) this.open.delete(k); // the episode is over
    for (const [k, at] of this.sent) if (now - at > ALERTS_KEEP_MS) this.sent.delete(k);
    for (const a of [...(news.pushes || []).map(pushFailedAlert), ...(news.checks || []).map(checkRedAlert)]) {
      if (this.sent.has(a.key)) continue;
      this.sent.set(a.key, now);
      raised.push(a);
    }
    for (const a of raised) this.write({ ...a, at: new Date(now).toISOString() });
    return raised;
  }

  /** @param {any} raw */
  write(raw) {
    const a = sinkAlert(raw);
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(a)}\n`, { mode: 0o600 });
    } catch {
      /* data dir gone: the event still goes out */
    }
    this.emit({ type: 'alert', ...a, summary: a.text });
  }
}
