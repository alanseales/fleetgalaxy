// @ts-check
// A day of samples (the processor's, the power's) in memory, and in a JSON-lines file so a restart keeps them.
import fs from 'node:fs';
import { DATA_FILE_MODE, writePrivate } from './events.mjs';

export const SAMPLES_KEEP_MS = 24 * 3600_000;

/** @template {{ts: number}} T */
export class Samples {
  /** @param {{file?: string | null, now: () => number, valid?: (s: any) => boolean}} opts valid: a stored line worth keeping */
  constructor({ file, now, valid = () => true }) {
    this.file = file || null;
    /** @type {T[]} */
    this.rows = [];
    if (!this.file) return;
    const cutoff = now() - SAMPLES_KEEP_MS;
    try {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        try {
          const s = JSON.parse(line);
          if (s.ts >= cutoff && valid(s)) this.rows.push(s);
        } catch {
          /* blank or partial line */
        }
      }
      // keep the file to one day: rewrite it once at start, append after
      writePrivate(this.file, this.rows.map((s) => `${JSON.stringify(s)}\n`).join(''));
    } catch {
      /* none yet */
    }
  }

  /** @param {T} s */
  push(s) {
    this.rows.push(s);
    const cutoff = s.ts - SAMPLES_KEEP_MS;
    while (this.rows.length && this.rows[0].ts < cutoff) this.rows.shift();
    if (this.file)
      fs.appendFile(this.file, `${JSON.stringify(s)}\n`, { mode: DATA_FILE_MODE }, () => {
        /* best effort */
      });
  }

  /** @param {number} [since] */
  history(since = 0) {
    return this.rows.filter((s) => s.ts > since);
  }

  last() {
    return this.rows.at(-1) || null;
  }
}
