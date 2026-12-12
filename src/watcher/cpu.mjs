// @ts-check
// The processor line for the CI timeline (owner: "my avg processor utilization, both in # of cores and percentage").
// Every 10 s: cores busy since the last sample, from os.cpus() tick deltas, and the load averages. Samples are NOT
// events: 8,640 a day would crowd the session events out of the page's replay. They live in their own 24 h ring,
// appended to data/cpu.jsonl and served at /api/cpu.
import fs from 'node:fs';
import os from 'node:os';
import { DATA_FILE_MODE, writePrivate } from './events.mjs';

export const CPU_SAMPLE_MS = 10_000;
export const CPU_KEEP_MS = 24 * 3600_000;

/**
 * Pure: cores busy between two os.cpus() readings.
 * @param {{times: {user: number, nice: number, sys: number, idle: number, irq: number}}[]} a
 * @param {{times: {user: number, nice: number, sys: number, idle: number, irq: number}}[]} b
 */
export function busyCores(a, b) {
  let busy = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const t0 = a[i].times,
      t1 = b[i].times;
    const total = t1.user + t1.nice + t1.sys + t1.idle + t1.irq - (t0.user + t0.nice + t0.sys + t0.idle + t0.irq);
    if (total > 0) busy += 1 - (t1.idle - t0.idle) / total;
  }
  return busy;
}

/** @typedef {{ts: number, busy: number, cores: number, pct: number, load: number[]}} CpuSample */

export class Cpu {
  /** @param {{file?: string, cpus?: () => any[], loadavg?: () => number[], now?: () => number}} opts */
  constructor(opts = {}) {
    this.file = opts.file || null;
    this.cpus = opts.cpus || (() => os.cpus());
    this.loadavg = opts.loadavg || (() => os.loadavg());
    this.now = opts.now || (() => Date.now());
    this.prev = this.cpus();
    /** @type {CpuSample[]} */
    this.ring = [];
    if (this.file) this.load();
  }

  load() {
    const cutoff = this.now() - CPU_KEEP_MS;
    try {
      for (const line of fs.readFileSync(/** @type {string} */ (this.file), 'utf8').split('\n')) {
        try {
          const s = JSON.parse(line);
          if (s.ts >= cutoff) this.ring.push(s);
        } catch {
          /* blank or partial line */
        }
      }
      // keep the file to one day: rewrite it once at start, append after
      writePrivate(/** @type {string} */ (this.file), this.ring.map((s) => `${JSON.stringify(s)}\n`).join(''));
    } catch {
      /* none yet */
    }
  }

  sample() {
    const now = this.cpus();
    const cores = now.length;
    const busy = Math.round(busyCores(this.prev, now) * 10) / 10;
    this.prev = now;
    const load = this.loadavg().map((x) => Math.round(x * 10) / 10);
    /** @type {CpuSample} */
    const s = { ts: this.now(), busy, cores, pct: cores ? Math.round((busy / cores) * 100) : 0, load };
    this.ring.push(s);
    const cutoff = s.ts - CPU_KEEP_MS;
    while (this.ring.length && this.ring[0].ts < cutoff) this.ring.shift();
    if (this.file)
      fs.appendFile(this.file, `${JSON.stringify(s)}\n`, { mode: DATA_FILE_MODE }, () => {
        /* best effort */
      });
    return s;
  }

  /** @param {number} [since] */
  history(since = 0) {
    return this.ring.filter((s) => s.ts > since);
  }

  snapshot() {
    return this.ring.at(-1) || null;
  }
}
