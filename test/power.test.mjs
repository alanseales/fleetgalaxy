import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { idleSplit, Power } from '../src/watcher/power.mjs';

const T0 = Date.parse('2026-12-20T17:00:00Z');
const dir = () => mkdtempSync(join(tmpdir(), 'fg-power-'));
const reader = () => {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdout = new PassThrough();
  child.kill = vi.fn();
  return child;
};

afterEach(() => vi.useRealTimers());

describe('power: watts every 10 s, and the energy they add up to', () => {
  it('averages the readings since the last sample; none means no sample', () => {
    let t = T0;
    const p = new Power({ now: () => t, timeZone: 'UTC' });
    expect(p.sample(4)).toBeNull();
    for (const l of ['80.00', '100.00', '', 'nonsense', '-3', '99999']) p.read(l);
    expect(p.sample(4)).toEqual({ ts: T0, watts: 90, secs: 10, busy: 4 });
    t += 12_000;
    p.read('60');
    expect(p.sample(2)?.secs).toBe(12); // the timer ran late: the sample stands for the whole span
    expect(p.history(T0).map((s) => s.watts)).toEqual([60]);
  });

  it('leaves unmeasured time out instead of filling it in', () => {
    let t = T0;
    const p = new Power({ now: () => t, timeZone: 'UTC' });
    p.read('360');
    p.sample();
    t += 3 * 3600_000; // asleep
    p.read('360');
    p.sample();
    expect(p.snapshot().last24).toEqual({ kwh: 0.002, hours: 0.01 }); // 20 s at 360 W, not 3 h
    t += 61_000;
    expect(p.snapshot().watts).toBeNull(); // too old to be "now"
  });

  it("adds up days and the month on the settings' clock, and keeps both across a restart", () => {
    const d = dir();
    const opts = { file: join(d, 'p.jsonl'), daysFile: join(d, 'days.json'), timeZone: 'America/New_York' };
    writeFileSync(
      opts.file,
      `${JSON.stringify({ ts: T0 - 25 * 3600_000, watts: 1, secs: 10 })}\n${JSON.stringify({ ts: T0 - 60_000, watts: 50, secs: 10 })}\npartial`,
    );
    writeFileSync(
      opts.daysFile,
      JSON.stringify({
        '2026-11-30': { wh: 9000, secs: 3600 },
        '2026-12-19': { wh: 1000, secs: 36_000 },
        '2026-12-20': { wh: 500, secs: 18_000 },
        bad: { wh: 'x' },
      }),
    );
    let t = T0;
    const p = new Power({ ...opts, now: () => t });
    expect(p.history().map((s) => s.watts)).toEqual([50]); // the day-old one is dropped
    expect(p.snapshot()).toMatchObject({
      today: { kwh: 0.5, hours: 5 },
      month: { kwh: 1.5, hours: 15 },
      total: { kwh: 10.5, hours: 16, since: '2026-11-30' },
    });
    t = Date.parse('2026-12-21T04:59:00Z'); // still the 20th in New York
    p.read('360');
    p.sample();
    p.stop();
    expect(JSON.parse(readFileSync(opts.daysFile, 'utf8'))['2026-12-20'].wh).toBeCloseTo(501);
    expect(statSync(opts.daysFile).mode & 0o777).toBe(0o600);
    const again = new Power({ ...opts, now: () => t });
    expect(again.snapshot().today.kwh).toBe(0.501);
  });

  it('splits idle from processing only with an hour of samples, a range of load and a line that fits', () => {
    const rows = (n, busy, watts) =>
      Array.from({ length: n }, (_, i) => ({ ts: T0 + i, secs: 10, busy: busy(i), watts: watts(busy(i), i) }));
    const line = (b) => 40 + 5 * b;
    expect(idleSplit(rows(400, (i) => i % 20, line))).toEqual({ idleWatts: 40, perCore: 5 });
    expect(idleSplit(rows(300, (i) => i % 20, line))).toBeNull(); // under an hour
    expect(idleSplit(rows(400, (i) => 10 + (i % 2), line))).toBeNull(); // hardly any range
    expect(
      idleSplit(
        rows(
          400,
          (i) => i % 20,
          (_b, i) => (i % 7) * 30,
        ),
      ),
    ).toBeNull(); // load does not explain it
    expect(
      idleSplit(
        rows(
          400,
          (i) => i % 20,
          (b) => 100 - b,
        ),
      ),
    ).toBeNull(); // nonsense slope
  });
});

describe('power: the reader', () => {
  it('reads lines split across chunks, and is stopped with the server', () => {
    const child = reader();
    const p = new Power({ platform: 'darwin', spawnReader: () => child });
    p.start();
    expect(p.snapshot().status).toBe('starting');
    child.stdout.emit('data', '91.');
    child.stdout.emit('data', '50\n88.50\n7');
    expect(p.snapshot().status).toBe('ok');
    expect(p.sample()?.watts).toBe(90);
    p.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it('starts again a minute after the reader dies, once, but not after stop or "unsupported"', () => {
    vi.useFakeTimers();
    const children = [];
    const spawnReader = () => {
      children.push(reader());
      return children.at(-1);
    };
    const p = new Power({ platform: 'darwin', spawnReader });
    p.start();
    children[0].emit('error', new Error('gone'));
    children[0].emit('close');
    vi.advanceTimersByTime(59_000);
    expect(children.length).toBe(1);
    vi.advanceTimersByTime(120_000);
    expect(children.length).toBe(2);
    children[1].stdout.emit('data', 'unsupported\n');
    children[1].emit('close');
    vi.advanceTimersByTime(120_000);
    expect(children.length).toBe(2);
    expect(p.snapshot().status).toBe('unsupported');
    const q = new Power({ platform: 'darwin', spawnReader });
    q.start();
    q.stop();
    children[2].emit('close');
    vi.advanceTimersByTime(120_000);
    expect(children.length).toBe(3);
  });

  it('starts nothing where there is no reader', () => {
    const spawnReader = vi.fn();
    const p = new Power({ platform: 'linux', spawnReader });
    p.start();
    expect(spawnReader).not.toHaveBeenCalled();
    expect(p.snapshot()).toMatchObject({ status: 'unsupported', watts: null });
  });

  it.skipIf(process.platform !== 'darwin')(
    'the real one gives watts, or says this Mac cannot',
    async () => {
      const p = new Power();
      p.start();
      await vi.waitFor(() => expect(p.status).not.toBe('starting'), { timeout: 20_000, interval: 100 });
      if (p.status === 'ok') expect(p.sample()?.watts).toBeGreaterThan(0);
      p.stop();
    },
    30_000,
  );

  it.skipIf(process.platform !== 'darwin')(
    'the real one leaves by itself when the server is killed outright',
    async () => {
      const file = new URL('../src/watcher/smc-watts.jxa', import.meta.url).pathname;
      const code = `const c = require('node:child_process').spawn('/usr/bin/osascript', ['-l', 'JavaScript', ${JSON.stringify(file)}], { stdio: 'ignore' });
        console.log(c.pid); setInterval(() => {}, 1000);`;
      const server = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
      const pid = Number(await new Promise((r) => server.stdout.once('data', r)));
      const alive = () => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      await new Promise((r) => setTimeout(r, 1500)); // reading by now (a Mac that cannot say has already left)
      server.kill('SIGKILL');
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 15_000, interval: 200 });
    },
    30_000,
  );
});
