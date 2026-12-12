// @ts-check
// The event log: a JSON Lines file (data/events.jsonl) plus an in-memory ring of the last 24 h, with listeners for
// the live SSE stream. Lines are appended; trim() (at load and hourly) drops lines older than the ring, so the file
// holds about a day. Nothing older is kept: the page shows no more than the ring (owner, 2026-12-11).
import fs from 'node:fs';
import path from 'node:path';

export const RING_MS = 24 * 3600_000;
/** Every data file names sessions, repos and paths: owner-only, whatever the umask. */
export const DATA_FILE_MODE = 0o600;

/**
 * Replace a data file whole: written to a sibling tmp file created owner-only, then renamed over it, so a reader
 * never sees half a file and a file made under an older 0644 umask comes back 0600. @param {string} file @param {string} text
 */
export function writePrivate(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: DATA_FILE_MODE });
  fs.chmodSync(tmp, DATA_FILE_MODE); // a tmp left over from a crash keeps its old mode through writeFileSync
  fs.renameSync(tmp, file);
}

/** Bring an existing data file to owner-only (appends never change a file's mode). Best effort. @param {string} file */
export function privateFile(file) {
  try {
    fs.chmodSync(file, DATA_FILE_MODE);
  } catch {
    /* none yet: it is created 0600 */
  }
}

export class EventLog {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
    /** @type {any[]} */
    this.ring = [];
    /** @type {Set<(ev: any) => void>} */
    this.listeners = new Set();
    this.seq = 0;
    /** @type {string[]} */
    this.pendingWrites = [];
    this.flushing = false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    privateFile(file);
  }

  /**
   * Replays the existing log into the ring (last 24 h only) so a restart keeps state.
   * @param {(ev: any) => any} [upgrade]  reshapes an event an older version logged
   */
  load(upgrade = (ev) => ev) {
    let n = 0;
    for (const ev of this.trim()) {
      this.ring.push(upgrade(ev));
      n++;
    }
    this.seq = n;
    return n;
  }

  /**
   * Drops every line older than the ring (and any line that does not parse) from the file. Synchronous, and skipped
   * while an append is in flight, so no event is written to a file that is being replaced. Returns the events kept.
   * @param {number} [now]
   */
  trim(now = Date.now()) {
    if (this.flushing) return [];
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const cutoff = now - RING_MS;
    /** @type {any[]} */
    const kept = [];
    /** @type {string[]} */
    const keptLines = [];
    let dropped = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      let ev = null;
      try {
        ev = JSON.parse(line);
      } catch {
        /* a partial line from a crash */
      }
      if (ev && typeof ev.ts === 'number' && ev.ts >= cutoff) {
        kept.push(ev);
        keptLines.push(line);
      } else dropped++;
    }
    if (dropped) writePrivate(this.file, keptLines.length ? `${keptLines.join('\n')}\n` : '');
    return kept;
  }

  /**
   * Appends one event. `ts` is epoch ms (the transcript's own time when it has one, else now);
   * `observedAt` is always now.
   * @param {any} ev
   */
  emit(ev) {
    const now = Date.now();
    const out = { ...ev, ts: typeof ev.ts === 'number' ? ev.ts : now, observedAt: now, seq: ++this.seq };
    this.ring.push(out);
    this.prune(now);
    this.pendingWrites.push(JSON.stringify(out));
    this.flush();
    for (const l of this.listeners) {
      try {
        l(out);
      } catch {
        /* a dead SSE client */
      }
    }
    return out;
  }

  prune(now) {
    const cutoff = now - RING_MS;
    let i = 0;
    while (i < this.ring.length && this.ring[i].ts < cutoff && this.ring[i].observedAt < cutoff) i++;
    if (i) this.ring.splice(0, i);
  }

  flush() {
    if (this.flushing || !this.pendingWrites.length) return;
    this.flushing = true;
    const chunk = `${this.pendingWrites.join('\n')}\n`;
    this.pendingWrites = [];
    fs.appendFile(this.file, chunk, { mode: DATA_FILE_MODE }, () => {
      this.flushing = false;
      if (this.pendingWrites.length) this.flush();
    });
  }

  /** Events with ts > since, newest `limit` of them, in order. */
  since(since = 0, limit = 3000) {
    const out = this.ring.filter((e) => e.ts > since);
    return out.length > limit ? out.slice(-limit) : out;
  }

  /** @param {(ev: any) => void} fn */
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
