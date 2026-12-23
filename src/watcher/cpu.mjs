// @ts-check
// The processor line for the CI timeline (average utilisation, both in cores and as a percentage).
// Every 10 s: cores busy since the last sample, from os.cpus() tick deltas, and the load averages. Samples are NOT
// events: 8,640 a day would crowd the session events out of the page's replay. They live in their own 24 h ring,
// appended to data/cpu.jsonl and served at /api/cpu.
import os from 'node:os';
import { Samples } from './samples.mjs';

export const CPU_SAMPLE_MS = 10_000;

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
    this.cpus = opts.cpus || (() => os.cpus());
    this.loadavg = opts.loadavg || (() => os.loadavg());
    this.now = opts.now || (() => Date.now());
    this.prev = this.cpus();
    /** @type {Samples<CpuSample>} */
    this.samples = new Samples({ file: opts.file, now: this.now });
  }

  sample() {
    const now = this.cpus();
    const cores = now.length;
    const busy = Math.round(busyCores(this.prev, now) * 10) / 10;
    this.prev = now;
    const load = this.loadavg().map((x) => Math.round(x * 10) / 10);
    /** @type {CpuSample} */
    const s = { ts: this.now(), busy, cores, pct: cores ? Math.round((busy / cores) * 100) : 0, load };
    this.samples.push(s);
    return s;
  }

  /** @param {number} [since] */
  history(since = 0) {
    return this.samples.history(since);
  }

  snapshot() {
    return this.samples.last();
  }
}
