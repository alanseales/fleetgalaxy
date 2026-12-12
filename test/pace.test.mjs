import { describe, expect, it } from 'vitest';
import { nextResetIso, Pace, parsePaceLine } from '../src/watcher/pace.mjs';

const now = Date.parse('2026-10-27T02:46:00Z');

describe('parsePaceLine', () => {
  it('a pacing, throttle or hold reason is redacted before it is shortened', () => {
    const key = `sk-ant-${'A'.repeat(40)}`;
    const now = Date.parse('2026-10-27T02:00:00Z');
    const lines = [
      `- usage pacing: action: down — ${'x'.repeat(130)} ${key}`,
      `- throttle Robin ${'x'.repeat(115)} ${key}`,
      `- Robin: hold ${'x'.repeat(115)} ${key}`,
    ];
    for (const line of lines) {
      const out = parsePaceLine(line, now);
      expect(out.length, line).toBeGreaterThan(0);
      for (const o of out) expect(o.reason, line).not.toContain('sk-ant-A');
    }
  });
  it('"<name>: hold" is a pace only as a word: "Robin: hold-key commit" is not', () => {
    expect(parsePaceLine('- 21:51Z Robin: hold-key commit abc on dev', now)).toEqual([]);
    expect(parsePaceLine('- Robin: holding the lock', now)).toEqual([]);
    expect(parsePaceLine('- Robin: hold until reset', now)).toMatchObject([{ session: 'Robin', state: 'hold' }]);
  });

  it('reads action: stop / HARD STOP as fleet stopped until the weekly reset', () => {
    const line =
      '- 2026-10-27T02:46Z usage pacing: weekly 96% (HARD STOP), session 84% (reset 02:50Z), action: stop — no new spawns/plans/suites until the weekly reset at 03:00Z (23:00 EDT); in-flight continue';
    expect(parsePaceLine(line, now)).toEqual([
      {
        session: '*',
        state: 'stopped',
        reason: 'no new spawns/plans/suites until the weekly reset at 03:00Z (23:00 EDT); in-flight continue',
        until: undefined,
      },
    ]);
  });
  it('reads action: down as throttled until the session-window reset, and hold/up as normal', () => {
    const down =
      '- usage pacing: weekly 87% (target 88%, reset 03:00Z), session 91% (reset 02:50Z), action: down — builders to half pace';
    expect(parsePaceLine(down, now)).toEqual([
      { session: '*', state: 'throttled', reason: 'builders to half pace', until: '2026-10-27T02:50:00.000Z' },
    ]);
    expect(
      parsePaceLine(
        '- usage pacing: weekly 89% (target 90%, reset 03:00Z), session 59% (reset 02:50Z), action: hold — UP stands.',
        now,
      )[0],
    ).toMatchObject({ session: '*', state: 'normal' });
    expect(parsePaceLine('- usage pacing: weekly 70%, session 20%, action: up — full pace', now)[0]).toMatchObject({
      state: 'normal',
    });
  });
  it('reads per-session throttle and hold lines, and nothing from ordinary lines', () => {
    expect(parsePaceLine('- throttle Mike to one suite per hour while Paul gates', now)).toEqual([
      { session: 'Mike', state: 'throttled', reason: '- throttle Mike to one suite per hour while Paul gates' },
    ]);
    expect(parsePaceLine('- Pathfinder: hold until 03:00Z', now)).toEqual([
      { session: 'Pathfinder', state: 'hold', reason: '- Pathfinder: hold until 03:00Z' },
    ]);
    expect(parsePaceLine('- Sam: throttled/idle-until-reset animation → galaxy-live', now)).toEqual([]);
    expect(parsePaceLine('- BOX Paul (gate)', now)).toEqual([]);
  });
  it('nextResetIso picks today or tomorrow', () => {
    expect(nextResetIso('03:00Z', now)).toBe('2026-10-27T03:00:00.000Z');
    expect(nextResetIso('01:00Z', now)).toBe('2026-10-28T01:00:00.000Z');
  });
});

describe('Pace', () => {
  it('a usage percentage never paces the fleet: only what Zeus logs does', () => {
    const p = new Pace({ emit: () => {}, now: () => now });
    expect(p.onUsage).toBeUndefined();
    expect(p.snapshot().fleet).toMatchObject({ state: 'normal' });
  });

  it('emits on change per scope, and recovery is announced once', () => {
    const events = [];
    const p = new Pace({ emit: (e) => events.push(e), now: () => now });
    p.onLogLines([]);
    expect(events).toEqual([]); // never anything but normal: silence
    p.onLogLines(['- usage pacing: weekly 87%, session 91% (reset 02:50Z), action: down — half pace']);
    expect(events.at(-1)).toMatchObject({
      type: 'pace',
      session: '*',
      state: 'throttled',
      until: '2026-10-27T02:50:00.000Z',
    });
    const stop = '- usage pacing: weekly 96% (reset 03:00Z), action: stop — park';
    p.onLogLines([stop]);
    expect(events.at(-1)).toMatchObject({ session: '*', state: 'stopped', until: '2026-10-27T03:00:00.000Z' });
    p.onLogLines([stop]);
    expect(events.filter((e) => e.state === 'stopped')).toHaveLength(1);
    p.onLogLines(['- Mike: hold until reset']);
    expect(events.at(-1)).toMatchObject({ session: 'Mike', state: 'hold' });
    p.onLogLines(['- usage pacing: weekly 10%, session 10%, action: up — full pace']);
    expect(events.at(-1)).toMatchObject({ session: '*', state: 'normal' });
    p.forget('Mike');
    expect(p.snapshot().sessions).toEqual({});
  });
});
