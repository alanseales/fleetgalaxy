import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findStartOffset, Tail } from '../src/watcher/tail.mjs';

const line = (i, ts) => `${JSON.stringify({ type: 'x', i, timestamp: new Date(ts).toISOString() })}\n`;

describe('findStartOffset', () => {
  it('returns the offset of the first line at or after the cutoff, skipping untimed lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-'));
    const f = join(dir, 't.jsonl');
    const base = Date.parse('2026-10-26T10:00:00Z');
    let text = `${JSON.stringify({ type: 'agent-name', agentName: 'Zeus' })}\n`;
    for (let i = 0; i < 2000; i++) text += line(i, base + i * 60_000); // one line a minute, 2000 min
    text += `${JSON.stringify({ type: 'custom-title', customTitle: 'Zeus' })}\n`;
    writeFileSync(f, text);
    const cutoff = base + 1500 * 60_000;
    const off = findStartOffset(f, cutoff);
    const rest = text.slice(off).split('\n')[0];
    expect(JSON.parse(rest).i).toBe(1500);
    expect(findStartOffset(f, base - 1)).toBe(text.indexOf('{"type":"x"')); // the untimed title line before it is skipped
    expect(findStartOffset(f, base + 3000 * 60_000)).toBe(text.length);
  });
  it('handles a file smaller than a chunk and an empty file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-'));
    const f = join(dir, 's.jsonl');
    writeFileSync(f, '');
    expect(findStartOffset(f, 0)).toBe(0);
    writeFileSync(f, line(0, 1000) + line(1, 2000));
    expect(findStartOffset(f, 1500)).toBe(line(0, 1000).length);
  });
});

describe('Tail', () => {
  it('reads only appended bytes, keeps a partial trailing line, and resets on truncation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-'));
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, line(1, 1000));
    const t = new Tail(f, { offset: 0 });
    expect(t.read().map((o) => o.i)).toEqual([1]);
    expect(t.read()).toEqual([]);
    const l2 = line(2, 2000);
    appendFileSync(f, l2.slice(0, 10));
    expect(t.read()).toEqual([]);
    appendFileSync(f, l2.slice(10));
    expect(t.read().map((o) => o.i)).toEqual([2]);
    writeFileSync(f, line(9, 9000)); // truncated and rewritten
    expect(t.read().map((o) => o.i)).toEqual([9]);
  });
  it('opens at the backfill cutoff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-'));
    const f = join(dir, 'b.jsonl');
    const now = Date.now();
    writeFileSync(f, line(1, now - 10 * 3600_000) + line(2, now - 60_000));
    const t = new Tail(f, { backfillMs: 6 * 3600_000 });
    expect(t.read().map((o) => o.i)).toEqual([2]);
  });
});

describe('Tail stays bounded', () => {
  it('a line with no newline past 32 MB is dropped, and the next whole line still parses', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'fg-')), 't.jsonl');
    writeFileSync(f, '');
    const t = new Tail(f);
    appendFileSync(f, 'x'.repeat(33 << 20));
    for (let i = 0; i < 3; i++) t.read();
    expect(t.remainder.length).toBeLessThanOrEqual(32 << 20);
    appendFileSync(f, `\n${line(1, Date.now())}`);
    expect(t.read().map((o) => o.i)).toEqual([1]);
  });
});
