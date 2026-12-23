// @ts-check
// What the machine draws, in watts, and the energy that adds up to. smc-watts.jxa prints the system's own reading once
// a second; every CPU_SAMPLE_MS the readings since the last sample become one, beside the cores busy over the same
// time. Samples live like the processor's: a 24 h ring in data/power.jsonl, served at /api/power. Each day's energy is
// kept in data/power-days.json. Time nobody measured (asleep, server off) is left out and reported as fewer hours,
// never as zero use. Money is the page's job: this file knows no price.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CPU_KEEP_MS, CPU_SAMPLE_MS } from './cpu.mjs';
import { DATA_FILE_MODE, writePrivate } from './events.mjs';

const READER = fileURLToPath(new URL('./smc-watts.jxa', import.meta.url));
const RETRY_MS = 60_000; // the reader died: try again
const STALE_MS = 60_000; // no sample for this long: the last one is not "now"
const MAX_SPAN_S = (2 * CPU_SAMPLE_MS) / 1000; // a sample never stands for more time than this
const DAYS_KEPT = 400;
const SAVE_EVERY = 6; // samples between writes of the daily totals

/** @typedef {{ts: number, watts: number, secs: number, busy: number | null}} PowerSample */
/** @typedef {{kwh: number, hours: number}} Energy */

const round = (/** @type {number} */ x, /** @type {number} */ digits) => Number(x.toFixed(digits));
/** @param {{wh: number, secs: number}} e @returns {Energy} */
const energy = ({ wh, secs }) => ({ kwh: round(wh / 1000, 4), hours: round(secs / 3600, 2) });

/**
 * Pure: how much of the draw is the machine just being on, and how much each busy core adds, from a straight line
 * through watts against cores busy. Null until an hour of samples covers a real range of load and the line fits it.
 * @param {PowerSample[]} rows
 * @returns {{idleWatts: number, perCore: number} | null}
 */
export function idleSplit(rows) {
  const pts = rows.filter((r) => Number.isFinite(r.busy));
  const n = pts.length;
  if (n < 3600_000 / CPU_SAMPLE_MS) return null;
  const busy = pts.map((r) => /** @type {number} */ (r.busy)).sort((a, b) => a - b);
  if (busy[Math.floor(n * 0.95)] - busy[Math.floor(n * 0.05)] < 3) return null;
  let sx = 0,
    sy = 0,
    sxx = 0,
    syy = 0,
    sxy = 0;
  for (const { busy: b, watts: y } of pts) {
    const x = /** @type {number} */ (b);
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  const vx = n * sxx - sx * sx,
    vy = n * syy - sy * sy,
    cov = n * sxy - sx * sy;
  if (vx <= 0 || vy <= 0 || cov <= 0 || (cov * cov) / (vx * vy) < 0.5) return null;
  const perCore = cov / vx;
  const idleWatts = (sy - perCore * sx) / n;
  return idleWatts > 0 ? { idleWatts: round(idleWatts, 1), perCore: round(perCore, 2) } : null;
}

export class Power {
  /**
   * @param {{file?: string, daysFile?: string, timeZone?: string, now?: () => number, platform?: string,
   *   spawnReader?: () => import('node:child_process').ChildProcess}} [opts]
   */
  constructor(opts = {}) {
    this.file = opts.file || null;
    this.daysFile = opts.daysFile || null;
    this.now = opts.now || (() => Date.now());
    this.platform = opts.platform || process.platform;
    this.spawnReader =
      opts.spawnReader ||
      (() => spawn('/usr/bin/osascript', ['-l', 'JavaScript', READER], { stdio: ['ignore', 'pipe', 'ignore'] }));
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: opts.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    this.dayOf = (/** @type {number} */ t) => day.format(t);
    /** @type {'starting' | 'ok' | 'unsupported'} */
    this.status = 'starting';
    /** @type {number[]} */
    this.readings = [];
    /** @type {PowerSample[]} */
    this.ring = [];
    /** @type {Record<string, {wh: number, secs: number}>} */
    this.days = {};
    this.unsaved = 0;
    /** @type {{last24: Energy, split: ReturnType<typeof idleSplit>}} */
    this.stats = { last24: { kwh: 0, hours: 0 }, split: null };
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    /** @type {NodeJS.Timeout | null} */
    this.retry = null;
    this.stopped = false;
    this.load();
  }

  load() {
    const cutoff = this.now() - CPU_KEEP_MS;
    if (this.file) {
      try {
        for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
          try {
            const s = JSON.parse(line);
            if (s.ts >= cutoff && Number.isFinite(s.watts) && Number.isFinite(s.secs)) this.ring.push(s);
          } catch {
            /* blank or partial line */
          }
        }
        writePrivate(this.file, this.ring.map((s) => `${JSON.stringify(s)}\n`).join(''));
      } catch {
        /* none yet */
      }
    }
    if (this.daysFile) {
      try {
        for (const [d, e] of Object.entries(JSON.parse(fs.readFileSync(this.daysFile, 'utf8'))))
          if (Number.isFinite(e?.wh) && Number.isFinite(e?.secs)) this.days[d] = { wh: e.wh, secs: e.secs };
      } catch {
        /* none yet */
      }
    }
    this.measure();
  }

  /** Starts the reader, and again a minute after it dies; never where the machine cannot say. */
  start() {
    if (this.platform !== 'darwin') {
      this.status = 'unsupported';
      return;
    }
    let rest = '';
    let over = false;
    const child = this.spawnReader();
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() || '';
      for (const l of lines) this.read(l);
    });
    const ended = () => {
      if (over) return; // a failed spawn can report both 'error' and 'exit'
      over = true;
      this.child = null;
      if (this.stopped || this.status === 'unsupported') return;
      this.retry = setTimeout(() => this.start(), RETRY_MS);
      this.retry.unref?.();
    };
    child.on('error', ended);
    child.on('close', ended); // after the last of its output, so "unsupported" has been read
  }

  /** @param {string} line one line of the reader's output */
  read(line) {
    if (line === 'unsupported') {
      this.status = 'unsupported';
      return;
    }
    const w = Number(line);
    if (!(w > 0 && w < 5000)) return; // blank, or no Mac draws this
    this.status = 'ok';
    this.readings.push(w);
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.child?.kill();
    this.saveDays();
  }

  /** @param {number | null} [busy] cores busy over the same time */
  sample(busy = null) {
    const got = this.readings;
    this.readings = [];
    if (!got.length) return null;
    const ts = this.now();
    const gap = this.ring.length ? (ts - this.ring[this.ring.length - 1].ts) / 1000 : Infinity;
    const secs = gap > 0 && gap <= MAX_SPAN_S ? round(gap, 1) : CPU_SAMPLE_MS / 1000;
    /** @type {PowerSample} */
    const s = { ts, watts: round(got.reduce((a, b) => a + b, 0) / got.length, 1), secs, busy };
    this.ring.push(s);
    const cutoff = ts - CPU_KEEP_MS;
    while (this.ring.length && this.ring[0].ts < cutoff) this.ring.shift();
    const day = (this.days[this.dayOf(ts)] ??= { wh: 0, secs: 0 });
    day.wh += (s.watts * secs) / 3600;
    day.secs += secs;
    this.measure();
    if (this.file)
      fs.appendFile(this.file, `${JSON.stringify(s)}\n`, { mode: DATA_FILE_MODE }, () => {
        /* best effort */
      });
    if (++this.unsaved >= SAVE_EVERY) this.saveDays();
    return s;
  }

  measure() {
    let wh = 0,
      secs = 0;
    for (const s of this.ring) {
      wh += (s.watts * s.secs) / 3600;
      secs += s.secs;
    }
    this.stats = { last24: energy({ wh, secs }), split: idleSplit(this.ring) };
  }

  saveDays() {
    if (!this.daysFile || !this.unsaved) return;
    this.unsaved = 0;
    for (const d of Object.keys(this.days).sort().slice(0, -DAYS_KEPT)) delete this.days[d];
    try {
      writePrivate(this.daysFile, `${JSON.stringify(this.days)}\n`);
    } catch {
      /* best effort: the next save has it all */
    }
  }

  /** @param {number} [since] */
  history(since = 0) {
    return this.ring.filter((s) => s.ts > since);
  }

  snapshot() {
    const now = this.now();
    const today = this.dayOf(now);
    const last = this.ring.at(-1);
    const month = { wh: 0, secs: 0 };
    for (const [d, e] of Object.entries(this.days))
      if (d.startsWith(today.slice(0, 7))) {
        month.wh += e.wh;
        month.secs += e.secs;
      }
    return {
      status: this.status,
      watts: last && now - last.ts <= STALE_MS ? last.watts : null,
      today: energy(this.days[today] || { wh: 0, secs: 0 }),
      month: energy(month),
      ...this.stats,
    };
  }
}
