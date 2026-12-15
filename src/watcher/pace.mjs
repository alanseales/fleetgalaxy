// @ts-check
// Pacing: is the fleet (or one session) throttled by the orchestrator, or parked until a usage window resets?
// {"type":"pace","session":name|"*","state":"throttled"|"hold"|"stopped"|"normal","reason","until"?}
// Source: the orchestrator log's "usage pacing: … action: down|up|hold|stop" lines (and HARD STOP /
// stop threshold / "throttle <name>" / "<name>: hold"): what the orchestrator decided, nothing else. Emitted on
// change per scope. Usage percentages alone never pace the fleet ("ignore usage";
// accounts are switched instead), so the claude-usage reading is shown on the HUD and stops there.
import { redactString } from '../redact.mjs';

/** "03:00Z" (today or tomorrow, whichever is next) → ISO. @param {string} hhmm @param {number} now */
export function nextResetIso(hhmm, now) {
  const m = hhmm.match(/^(\d\d):(\d\d)Z?$/);
  if (!m) return undefined;
  const d = new Date(now);
  d.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() < now - 5 * 60_000) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

/**
 * Pure: one orchestrator-log line → pace observations.
 * @param {string} line @param {number} now
 * @returns {{session: string, state: 'throttled'|'hold'|'stopped'|'normal', reason: string, until?: string}[]}
 */
export function parsePaceLine(line, now) {
  /** @type {{session: string, state: 'throttled'|'hold'|'stopped'|'normal', reason: string, until?: string}[]} */
  const out = [];
  const pacing = line.match(/usage pacing:\s*(.*)$/i);
  if (pacing) {
    const text = pacing[1];
    const weeklyReset = text.match(/weekly[^)]*?reset\s+(\d\d:\d\dZ)/i)?.[1];
    const sessionReset = text.match(/session[^)]*?reset\s+(\d\d:\d\dZ)/i)?.[1];
    const action = text.match(/action:\s*(down|up|hold|stop)\b/i)?.[1]?.toLowerCase();
    const hardStop = /HARD STOP|stop threshold/i.test(text);
    const reason = redactString((text.split(/\s[—–-]\s/)[1] || text).trim()).slice(0, 140); // redact, then shorten
    if (action === 'stop' || hardStop)
      out.push({
        session: '*',
        state: 'stopped',
        reason,
        until: weeklyReset ? nextResetIso(weeklyReset, now) : undefined,
      });
    else if (action === 'down')
      out.push({
        session: '*',
        state: 'throttled',
        reason,
        until: sessionReset ? nextResetIso(sessionReset, now) : undefined,
      });
    else if (action === 'up' || action === 'hold') out.push({ session: '*', state: 'normal', reason });
    return out;
  }
  let m;
  if ((m = line.match(/\bthrottle(?:d)?\s+([A-Z][\w/.-]*)\b(?!\s*(?:by|animation|\/))/)))
    out.push({ session: m[1], state: 'throttled', reason: redactString(line).slice(0, 140).trim() });
  if ((m = line.match(/\b([A-Z][\w/.-]*):\s*hold(?![\w-])/)))
    out.push({ session: m[1], state: 'hold', reason: redactString(line).slice(0, 140).trim() });
  return out;
}

export class Pace {
  /** @param {{emit: (ev: any) => void, now?: () => number}} opts */
  constructor(opts) {
    this.emit = opts.emit;
    this.now = opts.now || (() => Date.now());
    /** @type {{state: string, reason: string, until?: string}} */
    this.fromLog = { state: 'normal', reason: '' };
    /** @type {Map<string, {state: string, reason: string, until?: string}>} per-session, from the log */
    this.sessions = new Map();
    /** @type {Map<string, string>} scope → last emitted state+until */
    this.emitted = new Map();
  }

  /** @param {string[]} lines */
  onLogLines(lines) {
    const now = this.now();
    for (const line of lines) {
      for (const o of parsePaceLine(line, now)) {
        if (o.session === '*') this.fromLog = { state: o.state, reason: o.reason, until: o.until };
        else this.sessions.set(o.session, { state: o.state, reason: o.reason, until: o.until });
      }
    }
    this.flush();
  }

  /** A session that ended drops its per-session state. @param {string} name */
  forget(name) {
    if (this.sessions.delete(name)) this.flush();
  }

  fleet() {
    return { ...this.fromLog };
  }

  flush() {
    const f = this.fleet();
    this.emitScope('*', f);
    for (const [name, p] of this.sessions) this.emitScope(name, p);
    // a per-session state that went back to normal is emitted once, then dropped
    for (const [name, p] of [...this.sessions]) if (p.state === 'normal') this.sessions.delete(name);
  }

  emitScope(scope, p) {
    const key = `${p.state}|${p.until || ''}`;
    if (this.emitted.get(scope) === key) return;
    if (!this.emitted.has(scope) && p.state === 'normal') {
      this.emitted.set(scope, key);
      return; // nothing to announce for a scope that was never anything but normal
    }
    this.emitted.set(scope, key);
    this.emit({
      type: 'pace',
      session: scope,
      state: p.state,
      reason: p.reason,
      until: p.until,
      summary: `${scope === '*' ? 'fleet' : scope} ${p.state}${p.until ? ` until ${p.until}` : ''}`,
    });
  }

  snapshot() {
    return { fleet: this.fleet(), sessions: Object.fromEntries(this.sessions) };
  }
}
