// @ts-check
// Account-level usage from the `claude-usage status` CLI (the claude-usage CLI), when
// it is installed. Parsed, never trusted to be there: every failure leaves the previous reading.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const USAGE_POLL_MS = 60_000;

/**
 * Pure: the CLI's text → {sessionPct, weeklyPct, weeklyScoped: {name: pct}, resets: {...}, today}
 * @param {string} text
 */
export function parseUsageStatus(text) {
  /** @type {{sessionPct: number|null, weeklyPct: number|null, weeklyScoped: Record<string, number>, resets: Record<string, string>, today: {messages?: number, input?: number, output?: number, cacheCreated?: number, cacheRead?: number}|null, overall: string|null}} */
  const out = { sessionPct: null, weeklyPct: null, weeklyScoped: {}, resets: {}, today: null, overall: null };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    let m;
    if ((m = line.match(/^overall:\s*(\w+)/))) out.overall = m[1];
    else if ((m = line.match(/^(session|weekly_all|weekly_scoped:[\w-]+)\s+(\d+)%\s+\w+(?:\s+resets\s+(\S+))?/))) {
      const pct = Number(m[2]);
      if (m[1] === 'session') out.sessionPct = pct;
      else if (m[1] === 'weekly_all') out.weeklyPct = pct;
      else out.weeklyScoped[m[1].slice('weekly_scoped:'.length)] = pct;
      if (m[3]) out.resets[m[1]] = m[3];
    } else if (
      (m = line.match(
        /^today:\s*([\d,]+) messages, in ([\d,]+) \/ out ([\d,]+), cache ([\d,]+) created \/ ([\d,]+) read/,
      ))
    ) {
      const n = (s) => Number(s.replace(/,/g, ''));
      out.today = { messages: n(m[1]), input: n(m[2]), output: n(m[3]), cacheCreated: n(m[4]), cacheRead: n(m[5]) };
    }
  }
  return out;
}

export class Usage {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.last = null;
    this.readAt = 0;
    this.available = null;
  }
  async poll() {
    try {
      const { stdout } = await run('claude-usage', ['status'], { timeout: 10_000 });
      this.last = parseUsageStatus(stdout);
      this.readAt = this.now();
      this.available = true;
    } catch (e) {
      if (this.available === null || /** @type {any} */ (e).code === 'ENOENT') this.available = false;
    }
  }
  snapshot() {
    return { available: this.available, readAt: this.readAt, ...(this.last || {}) };
  }
}
