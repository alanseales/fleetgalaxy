// @ts-check
// Incremental JSON Lines reader. One Tail per transcript: it remembers the byte offset it has
// read to and the partial trailing line, so a tick costs only the bytes appended since the last
// one. A new file is opened at the first line newer than the backfill cutoff, found by scanning
// backwards from the end, so a 190 MB transcript is never parsed whole.
import fs from 'node:fs';

const CHUNK = 1 << 20; // 1 MiB
export const MAX_READ_PER_TICK = 16 << 20;
const MAX_LINE = 32 << 20;
const TS_RE = /"timestamp":"(\d{4}-\d\d-\d\dT[^"]+)"/;

/**
 * Finds the byte offset of the first line whose timestamp is >= cutoffMs. Lines without a
 * timestamp (title/mode bookkeeping lines) are skipped during the search.
 * @param {string} file
 * @param {number} cutoffMs
 * @param {number} [maxLine] longest partial line carried between chunks (a parameter only so a test can shrink it)
 */
export function findStartOffset(file, cutoffMs, maxLine = MAX_LINE) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return 0;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return 0;
    let end = size;
    let carry = Buffer.alloc(0);
    let best = -1; // offset of the oldest line seen so far that is still >= cutoff
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const joined = carry.length ? Buffer.concat([buf, carry]) : buf;
      // lines fully inside `joined` begin after each '\n'; the head before the first '\n' is carried
      let firstNl = joined.indexOf(10);
      if (start === 0) firstNl = -1;
      const scanFrom = firstNl + 1;
      let pos = joined.length;
      let sawOlder = false;
      while (pos > scanFrom) {
        const nl = joined.lastIndexOf(10, pos - 2);
        const lineStart = Math.max(nl + 1, scanFrom);
        const line = joined.toString('utf8', lineStart, pos);
        const m = line.match(TS_RE);
        if (m) {
          const t = Date.parse(m[1]);
          if (t >= cutoffMs) best = start + lineStart;
          else {
            sawOlder = true;
            break;
          }
        }
        pos = lineStart;
        if (lineStart === scanFrom) break;
      }
      if (sawOlder) break;
      carry = firstNl >= 0 ? joined.subarray(0, firstNl + 1) : Buffer.alloc(0);
      if (firstNl < 0 && start > 0) carry = joined; // no newline in this chunk at all: a very long line
      // A carry is re-copied with every chunk, so one long line grows it quadratically and without bound. Past maxLine
      // it is dropped and the scan goes on: the line's head, when reached, still marks a real line start.
      if (carry.length > maxLine) carry = Buffer.alloc(0);
      end = start;
    }
    if (best < 0) return size; // everything is older than the cutoff
    return best;
  } finally {
    fs.closeSync(fd);
  }
}

export class Tail {
  /**
   * @param {string} file
   * @param {{offset?: number, backfillMs?: number}} [opts]
   */
  constructor(file, opts = {}) {
    this.file = file;
    this.remainder = '';
    this.ino = 0;
    if (typeof opts.offset === 'number') this.offset = opts.offset;
    else if (opts.backfillMs) this.offset = findStartOffset(file, Date.now() - opts.backfillMs);
    else this.offset = 0;
    try {
      this.ino = fs.statSync(file).ino;
    } catch {
      /* not there yet */
    }
  }

  /** Bytes appended since the last read, as parsed objects. Bad lines are skipped. */
  read() {
    /** @type {any[]} */
    const out = [];
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return out;
    }
    if (st.ino !== this.ino || st.size < this.offset) {
      // rotated or truncated: start again
      this.ino = st.ino;
      this.offset = 0;
      this.remainder = '';
    }
    if (st.size === this.offset) return out;
    const want = Math.min(st.size - this.offset, MAX_READ_PER_TICK);
    const buf = Buffer.alloc(want);
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      const n = fs.readSync(fd, buf, 0, want, this.offset);
      this.offset += n;
      const text = this.remainder + buf.toString('utf8', 0, n);
      const lines = text.split('\n');
      this.remainder = lines.pop() || '';
      if (this.remainder.length > MAX_LINE) this.remainder = ''; // a line with no end in sight: drop it, not the heap
      for (const line of lines) {
        if (!line) continue;
        try {
          out.push(JSON.parse(line));
        } catch {
          /* a line split across a partial write; it reappears whole next tick only if it ended early */
        }
      }
    } catch {
      /* unreadable this tick */
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return out;
  }
}
