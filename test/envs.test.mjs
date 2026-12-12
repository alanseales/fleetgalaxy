import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appOfCwd,
  Envs,
  laneOfHost,
  loadEnvConfig,
  logLineTime,
  parseListeners,
  parseOrchestratorLine,
} from '../src/watcher/envs.mjs';

const cfg = loadEnvConfig(new URL('../config/examples/envs.json', import.meta.url).pathname);

describe('config/examples/envs.json', () => {
  it('maps cwds to apps, including worktrees, and unknown cwds to null', () => {
    expect(appOfCwd(cfg, '/Users/x/code/Orbit')).toBe('Orbit');
    expect(appOfCwd(cfg, '/Users/x/code/Orbit/.claude/worktrees/build-1445')).toBe('Orbit');
    expect(appOfCwd(cfg, '/Users/x/code/Orbit-mail')).toBe('Quill');
    expect(appOfCwd(cfg, '/Users/x/code/smt-wt-webhook')).toBe('SMT');
    expect(appOfCwd(cfg, '/Users/x/code/lumen-live')).toBe('lumen');
    expect(appOfCwd(cfg, '/Users/x/code/FleetGalaxy')).toBeNull();
    expect(appOfCwd(cfg, undefined)).toBeNull();
  });
  it('maps hosts to lanes; localhost through the port owner', () => {
    expect(laneOfHost(cfg, 'staging.orbit.example')).toEqual({ app: 'Orbit', env: 'staging' });
    expect(laneOfHost(cfg, 'orb.example')).toEqual({ app: 'Orbit', env: 'prod' });
    expect(laneOfHost(cfg, 'quill.orbit.example')).toEqual({ app: 'Quill', env: 'prod' });
    expect(laneOfHost(cfg, 'localhost:3000', (p) => (p === 3000 ? 'Orbit' : null))).toEqual({
      app: 'Orbit',
      env: 'local',
      port: 3000,
    });
    expect(laneOfHost(cfg, '127.0.0.1:3010', () => null)).toBeNull();
    expect(laneOfHost(cfg, 'github.com')).toBeNull();
  });
});

describe('parseListeners', () => {
  it('keeps pid and port in range, drops system ports and duplicates', () => {
    const text = [
      'COMMAND   PID       USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'ControlCe 710 sam   8u  IPv4 0x1      0t0  TCP *:5000 (LISTEN)',
      'node    54219 sam  22u  IPv6 0x2      0t0  TCP *:3010 (LISTEN)',
      'node    54219 sam  23u  IPv4 0x3      0t0  TCP *:3010 (LISTEN)',
      'node    80347 sam  31u  IPv4 0x4      0t0  TCP 127.0.0.1:8790 (LISTEN)',
      'node    82969 sam  31u  IPv4 0x5      0t0  TCP 127.0.0.1:4777 (LISTEN)',
      'next-ser 1234 sam  31u  IPv4 0x6      0t0  TCP 127.0.0.1:3000 (LISTEN)',
    ].join('\n');
    expect(parseListeners(text, cfg)).toEqual([
      { command: 'node', pid: 54219, port: 3010, addr: '*' },
      { command: 'node', pid: 80347, port: 8790, addr: '127.0.0.1' },
      { command: 'next-ser', pid: 1234, port: 3000, addr: '127.0.0.1' },
    ]);
  });
});

describe('parseOrchestratorLine', () => {
  it('reads freezes, box grants and browser grants as data', () => {
    expect(parseOrchestratorLine('- 2026-10-27T00:10Z DEV FROZEN until PR #183 merges.')).toEqual([{ kind: 'frozen' }]);
    expect(parseOrchestratorLine('- 2026-10-27T01:29Z PR #183 MERGED → main. DEV UNFROZEN. CAL-3079 next')).toEqual([
      { kind: 'unfrozen' },
    ]);
    expect(
      parseOrchestratorLine(
        '- 2026-10-27T01:03Z Paul PUSHED: dev = 6c7dcdbc9. BOX Pathfinder (TRA-364); BB image build GO',
      ),
    ).toEqual([
      { kind: 'box_holder', name: 'Pathfinder' },
      { kind: 'box_pushed', name: 'Paul' },
    ]);
    expect(parseOrchestratorLine('- BOX FREE; BOX granted to nobody; Queue: a → b')).toEqual([
      { kind: 'box_free' },
      { kind: 'box_queue', names: ['a', 'b'] },
    ]);
    expect(
      parseOrchestratorLine('- BOX build-daterot (4b89b6723). Queue: daterot → Pathfinder → 2986 → 1818 → 2996.'),
    ).toEqual([
      { kind: 'box_holder', name: 'build-daterot' },
      { kind: 'box_queue', names: ['daterot', 'Pathfinder'] },
    ]);
    // Zeus's 07:40Z line: the → inside the parentheses once cut "Paul (corpus" out as a name
    expect(
      parseOrchestratorLine(
        '- ~07:40Z Mike: batch complete, unpushed. Box queue: Paul (corpus → 3087 evals) → Mike full gate → FleetGalaxy',
      ).filter((o) => o.kind === 'box_queue'),
    ).toEqual([{ kind: 'box_queue', names: ['Paul', 'Mike', 'FleetGalaxy'] }]);
    expect(parseOrchestratorLine('- Queue: Mike, then Paul (gate')).toEqual([
      { kind: 'box_queue', names: ['Mike', 'Paul'] },
    ]);
    expect(
      parseOrchestratorLine("- Pathfinder re-requests BOX for TRA-364 final e5cd7fe2 → queued after BB's build."),
    ).toEqual([{ kind: 'box_wait', name: 'Pathfinder' }]);
    expect(parseOrchestratorLine('- Pathfinder OFF BOX unused')).toEqual([{ kind: 'box_off', name: 'Pathfinder' }]);
    expect(parseOrchestratorLine('- Mike holds browser + :3000 for demo')).toEqual([
      { kind: 'browser_holder', name: 'Mike' },
    ]);
    expect(parseOrchestratorLine('- Env lock released by Mike')).toEqual([{ kind: 'browser_free' }]);
    expect(parseOrchestratorLine('- shared browser is yours Paul, 10 min')).toEqual([
      { kind: 'browser_holder', name: 'Paul' },
    ]);
    expect(parseOrchestratorLine('- nothing relevant here')).toEqual([]);
  });
  it('reads "<NAME> released" as the end of that session’s box cycle, but not a browser release', () => {
    expect(parseOrchestratorLine('- FleetGalaxy released (proof done)')).toEqual([
      { kind: 'box_off', name: 'FleetGalaxy' },
    ]);
    expect(parseOrchestratorLine('- build-3074 released')).toEqual([{ kind: 'box_off', name: 'build-3074' }]);
    expect(parseOrchestratorLine('- Paul released the shared browser')).toEqual([{ kind: 'browser_free' }]);
    expect(parseOrchestratorLine('- Env lock released by Mike')).toEqual([{ kind: 'browser_free' }]);
  });
});

describe('observed lock cycles survive a restart', () => {
  it('stamps log lines from their HH:MMZ and keeps a drained name out of a replayed queue', () => {
    const now = Date.parse('2026-10-27T04:20:00Z');
    expect(logLineTime('- 04:13Z FleetGalaxy order 4 LANDED', now)).toBe(Date.parse('2026-10-27T04:13:00Z'));
    expect(logLineTime('- 23:50Z late line', now)).toBe(Date.parse('2026-10-26T23:50:00Z'));
    expect(logLineTime('no stamp', now)).toBe(now);
    const file = join(mkdtempSync(join(tmpdir(), 'fg-cy-')), 'box-cycles.json');
    const mkAt = (at) =>
      new Envs({ emit: () => {}, config: { ...cfg, orchestratorLog: '' }, now: () => at, cyclesFile: file });
    const log = ['- 04:00Z Queue: FleetGalaxy → Mike', '- 04:01Z BOX FleetGalaxy'];
    const a = mkAt(Date.parse('2026-10-27T04:05:00Z'));
    a.logTail = { read: () => log };
    a.readLog();
    a.boxCycleEnded('FleetGalaxy'); // seen held, then gone, at 04:05
    const b = mkAt(now); // the restart: the whole log is read again
    b.logTail = { read: () => log };
    b.readLog();
    expect(b.boxQueueState(false).next).toEqual(['Mike']);
    // a later queue line naming it again is a new request and stands
    b.logTail = { read: () => ['- 04:18Z Queue: FleetGalaxy → Mike'] };
    b.readLog();
    expect(b.boxQueueState(false).next).toEqual(['FleetGalaxy', 'Mike']);
  });
});

describe('Envs', () => {
  const mk = () => {
    const events = [];
    let now = 1_000_000;
    const e = new Envs({
      emit: (ev) => events.push(ev),
      config: { ...cfg, orchestratorLog: '' },
      now: () => now,
      isLive: (n) => n !== 'Gone',
    });
    return { e, events, setNow: (n) => (now = n) };
  };
  it('turns surface hosts into lane holders and releases them', () => {
    const { e, events } = mk();
    e.onSurface({
      session: 'Mike',
      state: 'holding',
      surface: { kind: 'chrome-extension', host: 'staging.orbit.example' },
    });
    expect(events.at(-1)).toMatchObject({
      type: 'env',
      app: 'Orbit',
      env: 'staging',
      state: 'in-use',
      via: 'browser',
      holder: 'Mike',
    });
    e.onSurface({
      session: 'Mike',
      state: 'holding',
      surface: { kind: 'chrome-extension', host: 'staging.orbit.example' },
    });
    expect(events).toHaveLength(1); // nothing new
    e.onSurface({ session: 'Mike', state: 'holding', surface: { kind: 'chrome-extension', host: 'orbit.example' } });
    expect(events.slice(-2).map((x) => [x.env, x.state])).toEqual([
      ['staging', 'free'],
      ['prod', 'in-use'],
    ]);
    e.onSurface({ session: 'Mike', state: 'released', surface: { kind: 'chrome-extension', name: 'Sam' } });
    expect(events.at(-1)).toMatchObject({ env: 'prod', state: 'free', via: 'browser', holder: 'Mike', released: true });
    e.onSurface({ session: 'Mike', state: 'holding', surface: { kind: 'ios-simulator', host: 'orbit.example' } });
    expect(events).toHaveLength(4); // a simulator is not a browser
  });
  it('maps a localhost browser to the local lane of the port owner and ignores unknown ports', () => {
    const { e, events } = mk();
    e.lane('Orbit', 'local').ports.set(3000, { pid: 1, holder: 'Paul', command: 'node', since: 1 });
    e.onSurface({ session: 'Mike', state: 'holding', surface: { kind: 'playwright', host: 'localhost:3000' } });
    expect(events.at(-1)).toMatchObject({
      app: 'Orbit',
      env: 'local',
      port: 3000,
      via: 'browser',
      holder: 'Mike',
    });
    e.onSurface({ session: 'Paul', state: 'holding', surface: { kind: 'playwright', host: 'localhost:9123' } });
    expect(events).toHaveLength(1);
  });
  it('drops a walker whose session is gone, on tick', async () => {
    const { e, events, setNow } = mk();
    e.onSurface({ session: 'Gone', state: 'holding', surface: { kind: 'devtools', host: 'staging.orbit.example' } });
    e.lastLsof = 1_000_000; // skip lsof in the unit test
    setNow(1_000_500);
    await e.tick();
    expect(events.at(-1)).toMatchObject({ env: 'staging', state: 'free', holder: 'Gone', released: true });
  });
  it('reports frozen / held lanes from log lines, and the box hint', () => {
    const { e, events } = mk();
    e.logTail = { read: () => ['- DEV FROZEN for the promotion', '- BOX Paul (gate)', '- Mike holds browser + :3100'] };
    e.readLog();
    expect(events.map((x) => [x.env, x.state, x.via, x.holder])).toEqual([
      ['staging', 'frozen', 'freeze', undefined],
      ['staging', 'held', 'lock', 'Mike'],
    ]);
    expect(e.boxHint).toBe('Paul');
    e.logTail = {
      read: () => [
        '- Queue: build-daterot → Pathfinder → build-2986',
        '- build-2996 requests BOX for x → queued after build-2986',
      ],
    };
    e.readLog();
    expect(e.boxQueueState(false)).toEqual({
      holderElect: 'Paul',
      next: ['build-daterot', 'Pathfinder', 'build-2986', 'build-2996'],
    });
    e.logTail = { read: () => ['- BOX build-daterot (4b89b6723)'] };
    e.readLog();
    expect(e.boxQueueState(false)).toEqual({
      holderElect: 'build-daterot',
      next: ['Pathfinder', 'build-2986', 'build-2996'],
    });
    e.logTail = { read: () => ['- build-daterot PUSHED: dev = 4b89b6723'] };
    e.readLog();
    expect(e.boxQueueState(false).holderElect).toBeNull();
    // Zeus abbreviates: "daterot" in a queue line is build-daterot, and a stand-down line removes it too
    e.logTail = { read: () => ['- Queue: daterot → Pathfinder → 2986', '- build-daterot PUSHED: dev = 93d545b46'] };
    e.readLog();
    expect(e.boxQueueState(false).next).toEqual(['Pathfinder']); // bare numbers are not session names
    e.logTail = {
      read: () => [
        '- Pathfinder OFF BOX (e5cd7fe2: tests pass)',
        '- build-2986 worktree removed and I am standing down',
      ],
    };
    e.readLog();
    expect(e.boxQueueState(false).next).toEqual([]);
    // an observed lock cycle (held, then gone) drains the queue without any log line
    e.logTail = { read: () => ['- Queue: FleetGalaxy → Mike', '- BOX FleetGalaxy'] };
    e.readLog();
    e.boxCycleEnded('FleetGalaxy');
    expect(e.boxQueueState(false)).toEqual({ holderElect: null, next: ['Mike'] });
    e.logTail = { read: () => ['- DEV UNFROZEN. Env lock released. BOX FREE'] };
    e.readLog();
    expect(events.slice(-2).map((x) => [x.state, x.via])).toEqual([
      ['free', 'freeze'],
      ['free', 'lock'],
    ]);
    expect(e.boxHint).toBeNull();
    expect(e.snapshot().lanes.find((l) => l.app === 'Orbit' && l.env === 'staging')).toMatchObject({
      frozen: false,
      lock: null,
    });
  });
});

describe('TextTail stays bounded', () => {
  it('reads a big append a megabyte at a time, keeps characters whole across reads, and drops an endless line', async () => {
    const { mkdtempSync, writeFileSync, appendFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { TextTail } = await import('../src/watcher/envs.mjs');
    const f = join(mkdtempSync(join(tmpdir(), 'fg-tt-')), 'log');
    writeFileSync(f, 'old\n');
    const t = new TextTail(f);
    expect(t.read()).toEqual(['old']);
    // a 2-byte character straddling the 1 MB read boundary
    appendFileSync(f, `${'a'.repeat((1 << 20) - 1)}é\nnext\n`);
    const first = t.read();
    const second = t.read();
    expect([...first, ...second]).toEqual([`${'a'.repeat((1 << 20) - 1)}é`, 'next']);
    appendFileSync(f, 'x'.repeat(3 << 20));
    for (let i = 0; i < 4; i++) t.read();
    expect(t.remainder.length).toBeLessThanOrEqual(1 << 20);
    appendFileSync(f, '\nafter\n');
    expect(t.read().at(-1)).toBe('after');
  });
});
