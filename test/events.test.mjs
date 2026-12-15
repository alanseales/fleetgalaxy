import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/watcher/events.mjs';
import { stepsOnce } from '../src/watcher/pushes.mjs';
import { lineCount, until } from './until.mjs';

describe('EventLog', () => {
  it('appends JSON lines, keeps a ring, notifies listeners, and replays on load', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'fg-')), 'events.jsonl');
    const log = new EventLog(file);
    const seen = [];
    log.subscribe((e) => seen.push(e));
    const old = Date.now() - 30 * 3600_000;
    log.emit({ type: 'message', from: 'a', to: 'b', ts: old });
    log.emit({ type: 'message', from: 'b', to: 'a' });
    expect(seen).toHaveLength(2);
    expect(seen[1].seq).toBe(2);
    await until(async () => (await lineCount(file)) === 2, { what: 'both events appended' });
    const again = new EventLog(file);
    expect(again.load()).toBe(1); // the 30 h old one is outside the ring
    expect(again.since(0).map((e) => e.from)).toEqual(['b']);
  });
  it('since() filters by ts and caps the count from the newest end', () => {
    const log = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-')), 'e.jsonl'));
    const now = Date.now();
    for (let i = 0; i < 5; i++) log.emit({ type: 'box', ts: now - (5 - i) * 1000 });
    expect(log.since(now - 2500)).toHaveLength(2);
    expect(log.since(0, 3).map((e) => e.ts)).toEqual([now - 3000, now - 2000, now - 1000]);
  });
  it('load() passes each replayed event through the upgrade it is given', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'fg-')), 'events.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ type: 'push', phase: 'step', ts: Date.now(), steps: ['vitest', 'tsc', 'vitest'] })}\n`,
    );
    const log = new EventLog(file);
    expect(log.load(stepsOnce)).toBe(1);
    expect(log.since(0)[0].steps).toEqual(['vitest', 'tsc']);
  });
  it('trim() drops lines past the ring and partial lines, keeps the rest byte for byte, and appends after', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'fg-')), 'events.jsonl');
    const now = Date.UTC(2026, 11, 11, 12);
    const old = JSON.stringify({ type: 'box', ts: now - 30 * 3600_000 });
    const recent = `{"type":"box", "ts":${now - 3600_000}}`; // kept byte for byte, spacing and all
    writeFileSync(file, `${old}\n${recent}\n{"type":"bo`);
    const log = new EventLog(file);
    expect(log.trim(now).map((e) => e.ts)).toEqual([now - 3600_000]);
    expect(readFileSync(file, 'utf8')).toBe(`${recent}\n`);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    log.emit({ type: 'box' }); // appends to the trimmed file
    await until(async () => (await lineCount(file)) === 2, { what: 'the append after the trim' });
    expect(
      readFileSync(file, 'utf8').startsWith(`${recent}
`),
    ).toBe(true); // the kept line untouched, the new one after it
  });
  it('trim() leaves the file alone while an append is in flight', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'fg-')), 'events.jsonl');
    const old = `${JSON.stringify({ type: 'box', ts: 1 })}\n`;
    writeFileSync(file, old);
    const log = new EventLog(file);
    log.flushing = true;
    expect(log.trim()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(old);
  });
});
