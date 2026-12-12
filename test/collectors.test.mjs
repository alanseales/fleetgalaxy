import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimLane, PROOF_CLAIM, releaseLane } from '../scripts/box-lane.mjs';
import {
  BOX_MIN_INTERVAL_MS,
  Box,
  freeLaneFile,
  holderActivity,
  LANE_READ_MAX,
  laneCountOf,
  laneFiles,
  parseOwner,
  parseVitestRows,
  pgContainers,
  proseHolders,
  readLaneFile,
  readSidecar,
  SIDECAR,
  STALE_AFTER_MS,
  safePurpose,
  TAKE_GRACE_MS,
} from '../src/watcher/box.mjs';
import { foldRunnerLog } from '../src/watcher/fleet.mjs';
import { Procs, parsePs, psArgs } from '../src/watcher/procs.mjs';
import { parseUsageStatus } from '../src/watcher/usage.mjs';

describe('foldRunnerLog', () => {
  it('follows Listening → Running → completed, keeping the start time on completion', () => {
    const s1 = foldRunnerLog(['[RUNNER x] WRITE LINE: noise', '2026-10-27 01:16:56Z: Listening for Jobs']);
    expect(s1).toEqual({ status: 'idle', since: '2026-10-27T01:16:56.000Z' });
    const s2 = foldRunnerLog(['2026-10-27 01:20:00Z: Running job: unit'], s1);
    expect(s2).toEqual({ status: 'busy', job: 'unit', startedAt: '2026-10-27T01:20:00.000Z' });
    const s3 = foldRunnerLog(['2026-10-27 01:24:00Z: Job unit completed with result: Succeeded'], s2);
    expect(s3).toMatchObject({
      status: 'done',
      job: 'unit',
      result: 'Succeeded',
      startedAt: '2026-10-27T01:20:00.000Z',
    });
    // a stale Listening line older than the completion does not reopen the slot
    expect(foldRunnerLog(['2026-10-27 01:00:00Z: Listening for Jobs'], s3)).toBe(s3);
    expect(foldRunnerLog(['2026-10-27 01:25:00Z: Listening for Jobs'], s3).status).toBe('idle');
  });
});

describe('parseVitestRows', () => {
  it('keeps pid, elapsed time and worktree, drops the command line', () => {
    const ps = [
      '  PID    ELAPSED COMMAND',
      '40021      02:14 node /Users/x/code/Orbit/.claude/worktrees/cal-3079/node_modules/.bin/vitest run --project integration',
      '40022   01:02:03 node /Users/x/code/Orbit/node_modules/vitest/vitest.mjs run src/a.test.ts',
      '40023      00:05 node /Users/x/code/Orbit/scripts/not-a-test.mjs',
      '40024      00:09 /bin/zsh -c npx vitest',
    ].join('\n');
    const rows = parseVitestRows(ps);
    expect(rows).toEqual([
      {
        pid: 40021,
        etime: '02:14',
        worktree: 'cal-3079',
        kind: 'integration',
        dir: '/Users/x/code/Orbit/.claude/worktrees/cal-3079',
      },
      { pid: 40022, etime: '01:02:03', worktree: 'Orbit', kind: 'unit', dir: '/Users/x/code/Orbit' },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/node_modules|zsh|--project|a\.test/);
    expect(JSON.stringify(rows)).not.toMatch(/node_modules|zsh/);
  });
});

describe('parsePs and the box holder', () => {
  it('parses pid, ppid, etime and command rows', () => {
    expect(parsePs('  PID  PPID ELAPSED COMMAND\n 40021 40000   02:14 node /x/vitest run\n')).toEqual([
      { pid: 40021, ppid: 40000, etime: '02:14', command: 'node /x/vitest run' },
    ]);
  });
  it('drops FleetGalaxy’s own vitest from the rows and reports the queue when the lock is free', async () => {
    const rows = [
      {
        pid: 1,
        ppid: 0,
        etime: '00:39',
        command: 'node /Users/x/code/Orbit/.claude/worktrees/build-daterot2/node_modules/.bin/vitest run',
      },
      { pid: 2, ppid: 0, etime: '00:05', command: 'node /Users/x/code/FleetGalaxy/node_modules/vitest/vitest.mjs run' },
    ];
    expect(parseVitestRows(rows).map((v) => v.worktree)).toEqual(['build-daterot2']);
    const events = [];
    const box = new Box({
      emit: (e) => events.push(e),
      lockFile: '/nonexistent/vitest.lock',
      procs: { ps: async () => rows, docker: async () => [{ name: 'build3079-push-pg' }] },
      queue: () => ({ holderElect: null, next: ['Pathfinder', 'build-2986'] }),
    });
    await box.tick();
    expect(events.at(-1)).toMatchObject({
      type: 'box',
      lock: null,
      next: ['Pathfinder', 'build-2986'],
      containers: ['build3079-push-pg'],
    });
    expect(events.at(-1).summary).toBe('box free · next Pathfinder, build-2986');
  });
});

describe('the lock holder is read, never guessed', () => {
  const T0 = Date.parse('2026-10-27T03:52:40Z');
  const T2 = T0 + 60_000; // lane 2 was taken a minute after lane 1
  /**
   * The permanent lock directory (mtime an hour before anything was taken) with, optionally, a lane-1 file `owner`
   * (mtime T0) and a lane-2 file `owner-2` (mtime T2).
   */
  const lockDir = (owner, owner2) => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-lock-'));
    const L = join(dir, 'vitest.lock');
    mkdirSync(L);
    if (owner !== undefined) {
      writeFileSync(join(L, 'owner'), owner);
      utimesSync(join(L, 'owner'), T0 / 1000, T0 / 1000);
    }
    if (owner2 !== undefined) {
      writeFileSync(join(L, 'owner-2'), owner2);
      utimesSync(join(L, 'owner-2'), T2 / 1000, T2 / 1000);
    }
    utimesSync(L, (T0 - 3600_000) / 1000, (T0 - 3600_000) / 1000);
    return { dir, L };
  };
  const paulRun = {
    pid: 500,
    ppid: 400,
    etime: '00:01',
    command: 'node /x/code/Orbit/node_modules/.bin/vitest run',
  };
  const proof = { pid: 700, ppid: 600, etime: '00:40', command: 'node scripts/proof-box.mjs' };
  const sessions = { 400: 'Paul', 600: 'FleetGalaxy', 610: 'build-3074' };
  const make = (L, rows, opts = {}) =>
    new Box({
      emit: () => {},
      now: () => T0 + 90_000,
      lockFile: L,
      procs: { ps: async () => rows, docker: async () => [] },
      sessionOfPid: (pid) => sessions[pid] || sessions[rows.find((r) => r.pid === pid)?.ppid] || null,
      ...opts,
    });
  const taker = (L, pid, ppid) => ({
    pid,
    ppid,
    etime: '00:31',
    command: `/bin/zsh -c echo x > ${L}/owner && npm test; : > ${L}/owner`,
  });

  it('parses a lane file: `Name: purpose`, a bare name line or JSON, and ignores anything else', () => {
    // the fleet's line: the holder is what comes before the FIRST colon, the rest is the purpose
    expect(parseOwner('Pathfinder: fix/tra-441-signing-secrets full run\n')).toEqual({
      name: 'Pathfinder',
      pid: null,
      purpose: 'fix/tra-441-signing-secrets full run',
      held: true,
    });
    expect(parseOwner('zeus: CI for ee30cd36a')).toMatchObject({ name: 'zeus', purpose: 'CI for ee30cd36a' });
    expect(parseOwner('  Mike :  gate: unit, then e2e  ')).toMatchObject({
      name: 'Mike',
      purpose: 'gate: unit, then e2e',
    }); // only the FIRST colon splits
    expect(parseOwner('Paul:')).toEqual({ name: 'Paul', pid: null, purpose: null, held: true });
    expect(parseOwner('build-3074\n')).toEqual({ name: 'build-3074', pid: null, purpose: null, held: true });
    expect(parseOwner('  FleetGalaxy  ')).toMatchObject({ name: 'FleetGalaxy', purpose: null });
    expect(parseOwner('{"name":"Mike","pid":4242}')).toEqual({ name: 'Mike', pid: 4242, purpose: null, held: true });
    expect(parseOwner('{"name":"Mike","pid":4242,"purpose":"full gate"}')).toMatchObject({ purpose: 'full gate' });
    // a claim by pid alone is still somebody's: its purpose stays
    expect(parseOwner('{"pid":4242,"purpose":"full gate"}')).toEqual({
      name: null,
      pid: 4242,
      purpose: 'full gate',
      held: true,
    });
    // text nobody can be read from is still a held lane; only the name is withheld, and no purpose rides without one
    expect(parseOwner('<img src=x onerror=alert(1)>: full run')).toEqual({
      name: null,
      pid: null,
      purpose: null,
      held: true,
    });
    for (const blank of ['', '\n', '  \n\t ']) {
      expect(parseOwner(blank)).toEqual({ name: null, pid: null, purpose: null, held: false });
    }
  });

  it('shows a purpose only when it is short, plain and survives the redactor; otherwise drops it whole', () => {
    expect(safePurpose('  fix/tra-441-signing-secrets   full run ')).toBe('fix/tra-441-signing-secrets full run');
    expect(safePurpose('CI for ee30cd36a')).toBe('CI for ee30cd36a');
    expect(safePurpose('unit + e2e (CAL-3411), 2nd pass')).toBe('unit + e2e (CAL-3411), 2nd pass');
    expect(safePurpose('ab '.repeat(27))).toHaveLength(80); // 81 characters before the trim, 80 after
    expect(safePurpose('ab '.repeat(27) + 'a')).toBeNull(); // 82: too long is dropped, never cut
    expect(safePurpose('ab '.repeat(26) + 'ab')).toHaveLength(80); // exactly at the limit
    // real lines the fleet writes: a dash, a further colon, more than 60 characters
    expect(safePurpose('CI for ee30cd36a — rerun after the flake')).toBe('CI for ee30cd36a — rerun after the flake');
    expect(safePurpose('gate: unit, then e2e – 2nd pass')).toBe('gate: unit, then e2e – 2nd pass');
    expect(safePurpose('feat/cal-3411-outcomes full gate, then the integration run on lane 2')).toHaveLength(68);
    for (const dropped of [
      'run for jane.doe@example.com', // an email
      'deploy with sk-ant-api03-abcdefghijklmnop', // a key
      'API_KEY=hunter2hunter2', // a labelled secret
      'push 4b89b6723f0e4d7a9c1b2e3f4a5b6c7d8e9f0a1b', // a token-like run
      '/Users/sam/code/Orbit full run', // a path
      'gate in ~/code/Orbit', // a path
      'run ./scripts/gate.sh', // a path
      'Orbit/.claude/worktrees/build-3074 gate', // a relative path through a dot-directory
      'Users/sam/code/Orbit gate', // a relative path: two or more slashes
      'gate (code/Orbit/src)', // the same inside brackets
      'see https://example.com/x', // a URL
      'npx vitest run --project integration', // a command line
      'npm test && git push', // a command line
      '<b>bold</b>', // markup
      '',
      '   ',
    ]) {
      expect(safePurpose(dropped), dropped).toBeNull();
    }
  });

  it('an empty lane file, a blank one or a missing one is a FREE lane, never "holder unknown"', async () => {
    for (const [owner, owner2] of [
      [undefined, undefined], // the permanent directory with no lane file at all
      ['', ''],
      ['\n', '  \n'],
      ['', undefined],
    ]) {
      const { dir, L } = lockDir(owner, owner2);
      const events = [];
      const box = make(L, [paulRun, proof, taker(L, 611, 610)], { emit: (e) => events.push(e) });
      await box.tick();
      expect(box.lock).toBeNull();
      expect(events.at(-1)).toMatchObject({
        lock: null,
        lanes: [
          { lane: 1, held: false },
          { lane: 2, held: false },
        ],
        summary: 'box free',
      });
      rmSync(dir, { recursive: true });
    }
  });

  it('both lanes held by different sessions: each lane names its own holder, purpose and file mtime', async () => {
    const { dir, L } = lockDir('Pathfinder: fix/tra-441-signing-secrets full run\n', 'zeus: CI for ee30cd36a\n');
    const events = [];
    const box = make(L, [], {
      emit: (e) => events.push(e),
      queue: () => ({ holderElect: 'zeus', next: ['zeus', 'Mike', 'Pathfinder'] }),
      holderInfo: (name) => ({ lastSummary: `${name} says hi` }),
    });
    await box.tick();
    const ev = events.at(-1);
    expect(ev.lanes).toEqual([
      {
        lane: 1,
        held: true,
        holder: 'Pathfinder',
        purpose: 'fix/tra-441-signing-secrets full run',
        takenAt: new Date(T0).toISOString(), // the lane FILE's mtime, not the directory's
        via: 'owner',
        activity: [],
        idleSince: new Date(box.watchingSince).toISOString(), // nothing seen since the watcher started looking
        stale: 'ok',
        holderNote: 'Pathfinder says hi',
      },
      {
        lane: 2,
        held: true,
        holder: 'zeus',
        purpose: 'CI for ee30cd36a',
        takenAt: new Date(T2).toISOString(),
        via: 'owner',
        activity: [],
        idleSince: new Date(box.watchingSince).toISOString(), // not its take: the watcher saw nothing before it started
        stale: 'ok',
        holderNote: 'zeus says hi',
      },
    ]);
    expect(ev.summary).toBe('box → Pathfinder + zeus');
    expect(ev.next).toEqual(['Mike']); // neither holder is also waiting
    expect(ev.holderElect).toBeUndefined(); // no lane left to be elected to
    // the one-lock fields describe the first held lane, for readers written before there were two
    expect(ev.lock).toMatchObject({ holder: 'Pathfinder', takenAt: new Date(T0).toISOString(), via: 'owner' });
    expect(box.snapshot().lanes.map((l) => l.holder)).toEqual(['Pathfinder', 'zeus']);
    rmSync(dir, { recursive: true });
  });

  it('one lane held, one free: lane 2 alone is held, lane 1 reads free, and the one-lock view follows lane 2', async () => {
    const { dir, L } = lockDir('', 'zeus: CI for ee30cd36a\n');
    const events = [];
    const box = make(L, [], {
      emit: (e) => events.push(e),
      queue: () => ({ holderElect: 'Mike', next: ['Paul'] }),
    });
    await box.tick();
    const ev = events.at(-1);
    // free while Paul is in line: the red state, timed from this tick
    expect(ev.lanes[0]).toEqual({ lane: 1, held: false, waitingSince: new Date(T0 + 90_000).toISOString() });
    expect(ev.lanes[1]).toMatchObject({ lane: 2, held: true, holder: 'zeus', takenAt: new Date(T2).toISOString() });
    expect(ev.lock).toMatchObject({ holder: 'zeus', via: 'owner' });
    expect(ev.summary).toBe('box → zeus · lane 1 free');
    expect(ev.holderElect).toBe('Mike'); // a lane is free, so the granted session is still on its way
    rmSync(dir, { recursive: true });
    const one = lockDir('Pathfinder: full run');
    const b = make(one.L, []);
    await b.tick();
    expect(b.publicLanes().map((l) => [l.lane, l.held, l.holder])).toEqual([
      [1, true, 'Pathfinder'],
      [2, false, undefined],
    ]);
    rmSync(one.dir, { recursive: true });
  });

  it('nothing but the lane file names a holder: suites and shells that mention the lock are not evidence', async () => {
    // 2026-10-27: Paul's suite started the same second the lock was taken by somebody else and was named its holder.
    const { dir, L } = lockDir('<not a name>');
    const events = [];
    const box = make(L, [paulRun, taker(L, 611, 610)], {
      emit: (e) => events.push(e),
      queue: () => ({ holderElect: null, next: ['Mike'] }),
    });
    await box.tick();
    expect(box.lock).toMatchObject({ holder: null, via: null, takenAt: new Date(T0).toISOString() });
    // unknown keeps elapsed time, the queue and the vitest rows; only the name is withheld
    expect(events.at(-1)).toMatchObject({ next: ['Mike'], summary: 'box → holder unknown · lane 2 free' });
    expect(events.at(-1).vitest).toHaveLength(1);
    rmSync(dir, { recursive: true });
  });

  it('the lane file wins, bare or JSON, and a JSON pid maps to its session', async () => {
    const bare = lockDir('FleetGalaxy\n');
    const a = make(bare.L, [paulRun, proof]);
    await a.tick();
    expect(a.lock).toMatchObject({ holder: 'FleetGalaxy', via: 'owner' });
    const events = [];
    const q = make(bare.L, [], {
      emit: (e) => events.push(e),
      queue: () => ({ holderElect: null, next: ['FleetGalaxy', 'Mike'] }),
    });
    await q.tick();
    expect(events.at(-1).next).toEqual(['Mike']); // the holder is not also waiting
    const json = lockDir(undefined, '{"name":"someone","pid":600}');
    const b = make(json.L, [paulRun, proof]);
    await b.tick();
    expect(b.lanes[1].lock).toMatchObject({ holder: 'FleetGalaxy', via: 'owner', ownerPid: 600 });
    rmSync(bare.dir, { recursive: true });
    rmSync(json.dir, { recursive: true });
  });

  it('a vitest worker with no path is placed by its cwd; lsof runs at most once per 10 s', async () => {
    const { dir, L } = lockDir('build-3074: gate');
    const rows = [
      { pid: 801, ppid: 1, etime: '00:25', command: 'node (vitest 1)' },
      { pid: 802, ppid: 1, etime: '00:25', command: 'node (vitest 2)' },
    ];
    let lsof = 0;
    const box = make(L, rows, {
      cwdOfPid: () => {
        lsof++;
        return '/x/code/smt-wt-sso';
      },
      repoOf: (d) => (d.includes('smt') ? 'smt-wt-sso' : 'Orbit'),
    });
    await box.tick();
    expect(lsof).toBe(1); // one worker's cwd; the other waits for the next budget
    expect(box.lock?.holder).toBe('build-3074');
    expect(box.publicRows()).toEqual([
      { pid: 801, etime: '00:25', worktree: 'smt-wt-sso', repo: 'smt-wt-sso', kind: 'unit' },
      { pid: 802, etime: '00:25', worktree: '?', repo: null, kind: 'unit' },
    ]);
    rmSync(dir, { recursive: true });
  });

  it('a holder whose lane empties ends its cycle; one that still holds the other lane has not', async () => {
    const { dir, L } = lockDir('build-3074: unit', 'build-3074: integration');
    const ended = [];
    const box = make(L, [], { onCycleEnd: (h) => ended.push(h) });
    await box.tick();
    writeFileSync(join(L, 'owner'), ''); // lane 1 released the fleet way: the file emptied, the directory kept
    box.readLock(T0 + 120_000);
    expect(box.lanes.map((l) => !!l.lock)).toEqual([false, true]);
    expect(ended).toEqual([]); // still on lane 2
    writeFileSync(join(L, 'owner-2'), 'Mike: gate');
    box.readLock(T0 + 130_000);
    expect(ended).toEqual(['build-3074']); // handed straight to Mike: build-3074 holds nothing now
    rmSync(dir, { recursive: true }); // the old release, the directory gone: every lane reads free
    box.readLock(T0 + 140_000);
    expect(ended).toEqual(['build-3074', 'Mike']);
    expect(box.lock).toBeNull();
  });

  it('staleness is per lane: one holder running, the other idle, and each run belongs to one lane only', async () => {
    const { dir, L } = lockDir('Pathfinder: full run', 'zeus: CI');
    let now = T2 + 30_000;
    const info = {
      zeus: { pid: 10, cwd: '/x/code/Orbit' }, // the repo
      Pathfinder: { pid: 20, cwd: '/x/code/Orbit/.claude/worktrees/tra-441' }, // a worktree inside it
    };
    const run = (pid, command) => ({ pid, ppid: 1, etime: '00:05', command });
    const tree = { 31: 20, 32: 10 }; // pid → the session it runs under
    let rows = [
      run(30, 'node /x/code/Orbit/.claude/worktrees/tra-441/node_modules/.bin/vitest run'),
      run(40, 'node /x/code/Orbit-mail/node_modules/.bin/vitest run'), // a sibling repo: nobody's
    ];
    const events = [];
    const box = make(L, rows, {
      emit: (e) => events.push(e),
      now: () => now,
      holderInfo: (name) => info[name] || null,
      procs: {
        ps: async () => rows,
        docker: async () => [],
        ancestorIn: (pid, known) => (known.has(tree[pid]) ? tree[pid] : null),
      },
    });
    await box.tick();
    // the worktree's run is Pathfinder's alone, though zeus's directory is a prefix of its path
    expect(box.lanes.map((l) => l.activity.map((a) => a.pid))).toEqual([[30], []]);
    now = T2 + TAKE_GRACE_MS + 1000; // watched since T2 + 30 s: idle past 3 min, and past the take's 5 min grace
    box.lastPs = now; // no new ps: the same rows
    await box.tick();
    expect(events.at(-1).lanes.map((l) => l.stale)).toEqual(['ok', 'warn']); // lane 2 idle 3 min, lane 1 running
    expect(events.at(-1).stale).toBe('ok'); // the one-lock field is the first held lane's
    // roles swap: Pathfinder's run ends, zeus starts tsc in its own tree, from a directory that names neither
    rows = [run(32, 'node /opt/tsc --noEmit')];
    now = T2 + 22 * 60_000;
    box.lastPs = 0;
    await box.tick();
    expect(events.at(-1).lanes.map((l) => [l.stale, l.activity.map((a) => a.tool)])).toEqual([
      ['bad', []], // 17 min since its last run
      ['ok', ['tsc']],
    ]);
    rmSync(dir, { recursive: true });
  });

  it('a box event goes out on change and at most every 5 s; a purpose or lane change is a change', async () => {
    const { dir, L } = lockDir('Pathfinder: full run');
    const events = [];
    let now = T0 + 90_000;
    const box = make(L, [], { emit: (e) => events.push(e), now: () => now });
    await box.tick();
    await box.tick();
    now += BOX_MIN_INTERVAL_MS + 1;
    await box.tick();
    expect(events).toHaveLength(1); // nothing changed
    writeFileSync(join(L, 'owner-2'), 'zeus: CI');
    await box.tick();
    expect(events).toHaveLength(2); // lane 2 taken: a change, and the last event was over 5 s ago
    expect(events[1].lanes[1]).toMatchObject({ held: true, holder: 'zeus', purpose: 'CI' });
    writeFileSync(join(L, 'owner-2'), 'zeus: CI rerun');
    utimesSync(join(L, 'owner-2'), T2 / 1000, T2 / 1000); // same mtime: only the purpose differs
    now += 1000;
    await box.tick();
    expect(events).toHaveLength(2); // changed, but inside the 5 s floor
    now += BOX_MIN_INTERVAL_MS;
    await box.tick();
    expect(events).toHaveLength(3);
    expect(events[2].lanes[1].purpose).toBe('CI rerun');
    rmSync(dir, { recursive: true });
  });

  it('a claimed name is the registered session, whatever its case: `zeus:` is Zeus, holding and not waiting', async () => {
    const { dir, L } = lockDir('zeus: CI for ee30cd36a');
    const events = [];
    const asked = [];
    const rows = [{ pid: 31, ppid: 10, etime: '00:05', command: 'node /opt/tsc --noEmit' }];
    const box = make(L, rows, {
      emit: (e) => events.push(e),
      canonicalName: (n) => (n.toLowerCase() === 'zeus' ? 'Zeus' : null),
      holderInfo: (name) => {
        asked.push(name);
        return name === 'Zeus' ? { pid: 10, lastSummary: 'on it' } : null;
      },
      isLive: (name) => name === 'Zeus',
      queue: () => ({ holderElect: 'zeus', next: ['zeus', 'Zeus', 'Mike'] }),
      procs: {
        ps: async () => rows,
        docker: async () => [],
        ancestorIn: (pid, known) => (known.has(10) && pid === 31 ? 10 : null),
      },
    });
    await box.tick();
    const ev = events.at(-1);
    expect(ev.lanes[0]).toMatchObject({ holder: 'Zeus', via: 'owner', stale: 'ok', holderNote: 'on it' });
    expect(ev.lanes[0].activity.map((a) => a.tool)).toEqual(['tsc']); // its runs are found: it is not "holder idle"
    expect(new Set(asked)).toEqual(new Set(['Zeus']));
    expect(ev.next).toEqual(['Mike']); // the holder is not also waiting, under either spelling
    expect(ev.holderElect).toBeUndefined(); // nor still on its way, though lane 2 is free
    expect(ev.summary).toBe('box → Zeus · lane 2 free');
    // a name no session answers to is shown as written
    const other = make(L, [], { canonicalName: () => null });
    await other.tick();
    expect(other.lock?.holder).toBe('zeus');
    rmSync(dir, { recursive: true });
  });

  it('a directory or a symlink at a lane path is a HELD lane nobody can be read from; a link is never followed', async () => {
    const { dir, L } = lockDir();
    mkdirSync(join(L, 'owner')); // a directory where lane 1's file should be
    writeFileSync(join(dir, 'elsewhere'), 'Paul: gate\n');
    symlinkSync(join(dir, 'elsewhere'), join(L, 'owner-2')); // a link to a readable claim
    const box = make(L, []);
    await box.tick();
    expect(box.publicLanes().map((l) => [l.held, l.holder, l.via, l.purpose])).toEqual([
      [true, null, null, undefined],
      [true, null, null, undefined], // not Paul: the link's target was never opened
    ]);
    expect(readLaneFile(join(L, 'owner'))).toMatchObject({ held: true, text: null });
    expect(readLaneFile(join(L, 'owner-2'))).toMatchObject({ held: true, text: null });
    expect(freeLaneFile(L)).toBeNull();
    rmSync(dir, { recursive: true });
  });

  it('reads at most 4 KB of a lane file: the claim on its first line still reads, the megabyte after it is not loaded', async () => {
    const { dir, L } = lockDir(`Paul: gate\n${'x'.repeat(1_000_000)}`);
    const f = readLaneFile(join(L, 'owner'));
    expect(f.held && f.text?.length).toBe(LANE_READ_MAX);
    const box = make(L, []);
    await box.tick();
    expect(box.lock).toMatchObject({ holder: 'Paul', purpose: 'gate' });
    rmSync(dir, { recursive: true });
  });

  it('one holder with both lanes: its run is listed once, the summary names it once, neither lane goes idle', async () => {
    const { dir, L } = lockDir('build-3074: unit', 'build-3074: integration');
    let now = T2 + 30_000;
    const rows = [{ pid: 30, ppid: 20, etime: '00:05', command: 'node /x/wt/node_modules/.bin/vitest run' }];
    const events = [];
    const box = make(L, rows, {
      emit: (e) => events.push(e),
      now: () => now,
      holderInfo: () => ({ pid: 20, cwd: '/x/wt' }),
      procs: {
        ps: async () => rows,
        docker: async () => [],
        ancestorIn: (pid, known) => (pid === 30 && known.has(20) ? 20 : null),
      },
    });
    await box.tick();
    expect(box.lanes.map((l) => l.activity.map((a) => a.pid))).toEqual([[30], []]);
    expect(events.at(-1).summary).toBe('box → build-3074');
    now = T2 + 5 * 60_000;
    box.lastPs = now; // the same rows
    await box.tick();
    expect(box.publicLanes(now).map((l) => l.stale)).toEqual(['ok', 'ok']); // its other lane is not "holder idle"
    rmSync(dir, { recursive: true });
  });

  it('a run under a holder that is itself under the other holder is the nearer one’s, not both’s', async () => {
    const { dir, L } = lockDir('Zeus: CI', 'build-3074: gate');
    const parents = { 31: 20, 20: 10, 32: 10 }; // build-3074 (20) was started by Zeus (10)
    const rows = [
      { pid: 31, ppid: 20, etime: '00:05', command: 'node /opt/vitest run' },
      { pid: 32, ppid: 10, etime: '00:07', command: 'node /opt/tsc --noEmit' },
    ];
    const box = make(L, rows, {
      holderInfo: (name) => ({ pid: name === 'Zeus' ? 10 : 20 }),
      procs: {
        ps: async () => rows,
        docker: async () => [],
        ancestorIn: (pid, known) => {
          for (let p = pid; p; p = parents[p]) if (known.has(p)) return p;
          return null;
        },
      },
    });
    await box.tick();
    expect(box.lanes.map((l) => l.activity.map((a) => a.pid))).toEqual([[32], [31]]);
    rmSync(dir, { recursive: true });
  });

  it('a claim by name whose session is no longer running is a stale lane at once, not after ten minutes', async () => {
    const { dir, L } = lockDir('Mike: gate', 'Paul: gate');
    const box = make(L, [], { isLive: (name) => name === 'Paul' });
    await box.tick();
    expect(box.publicLanes(T2 + 1000).map((l) => [l.holder, l.stale])).toEqual([
      ['Mike', 'bad'],
      ['Paul', 'ok'],
    ]);
    rmSync(dir, { recursive: true });
  });

  it('the granted session is reported only while a lane is free and it holds none, in the event and the snapshot alike', async () => {
    const both = lockDir('Mike: gate', 'Paul: gate');
    const q = () => ({ holderElect: 'Pathfinder', next: [] });
    const a = make(both.L, [], { queue: q });
    await a.tick();
    expect(a.snapshot().holderElect).toBeNull(); // no lane left to be on its way to
    rmSync(both.dir, { recursive: true });
    const one = lockDir('Mike: gate');
    const b = make(one.L, [], { queue: q });
    await b.tick();
    expect(b.snapshot().holderElect).toBe('Pathfinder');
    const c = make(one.L, [], { queue: () => ({ holderElect: 'Mike', next: [] }) });
    await c.tick();
    expect(c.snapshot().holderElect).toBeNull(); // it is already holding
    rmSync(one.dir, { recursive: true });
  });

  it('a proof takes a free lane by writing its claim and releases by emptying it; the directory and the other lane are never touched', () => {
    const { dir, L } = lockDir('Pathfinder: full run', '');
    const other = readFileSync(join(L, 'owner'), 'utf8');
    const lane = claimLane(PROOF_CLAIM, L);
    expect(lane).toBe(join(L, 'owner-2')); // lane 1 is Pathfinder's
    expect(parseOwner(readFileSync(lane, 'utf8'))).toMatchObject({ name: 'FleetGalaxy', purpose: 'proof' });
    expect(claimLane(PROOF_CLAIM, L)).toBeNull(); // both held now: nothing is overwritten
    expect(readFileSync(join(L, 'owner'), 'utf8')).toBe(other);
    expect(releaseLane(join(L, 'owner'))).toBe(false); // not this claim: left alone
    expect(readFileSync(join(L, 'owner'), 'utf8')).toBe(other);
    expect(releaseLane(lane)).toBe(true);
    expect(readdirSync(L).sort()).toEqual(['owner', 'owner-2']); // released: emptied, not removed
    expect(readFileSync(lane, 'utf8')).toBe('');
    expect(releaseLane(lane)).toBe(false); // already released
    // taken over after the proof wrote it: the release leaves the new holder's claim alone
    const again = claimLane(PROOF_CLAIM, L);
    writeFileSync(again, 'Mike: gate\n');
    expect(releaseLane(again)).toBe(false);
    expect(readFileSync(again, 'utf8')).toBe('Mike: gate\n');
    rmSync(dir, { recursive: true });
    // no lock directory: nothing is taken and nothing is created
    expect(claimLane(PROOF_CLAIM, L)).toBeNull();
    expect(existsSync(L)).toBe(false);
  });

  it('no script creates, removes or waits on the lock directory itself', () => {
    const scripts = new URL('../scripts/', import.meta.url).pathname;
    for (const f of readdirSync(scripts).filter((n) => n.endsWith('.mjs'))) {
      const src = readFileSync(join(scripts, f), 'utf8');
      expect(src, f).not.toMatch(/(?:mkdir|rmdir|rm|exists)Sync\(\s*(?:LOCK|VITEST_LOCK|lockDir)\s*[,)]/);
      if (f !== 'box-lane.mjs') expect(src, f).not.toMatch(/vitest\.lock/); // the path lives in one place
    }
  });

  it('a claim whose process is gone reads as a stale lane', async () => {
    const { dir, L } = lockDir('{"name":"Mike","pid":9999}');
    const box = make(L, [{ pid: 1, ppid: 0, etime: '10:00', command: 'launchd' }]);
    await box.tick();
    expect(box.lock?.holder).toBe('Mike');
    expect(box.staleness(T0 + 30_000)).toBe('bad');
    rmSync(dir, { recursive: true });
  });
});

describe("Zeus's lane 1: prose, sidecar, release, held since and idle for", () => {
  const T0 = Date.parse('2026-12-08T02:25:00Z'); // 9:25 PM ET
  const PROSE =
    'HELD by Nimbus-P0: retry of the branch push of nimbus-p0 (affected-integration plus full gate, 40 min, nice 15); NEXT: Lumen-Rebuild full suite (30 to 40 min), then Robin commits. Dev is NOT frozen\n';
  const RUN = {
    pid: 900,
    ppid: 1,
    etime: '00:05',
    command: 'node /x/code/Orbit-nimbus/node_modules/.bin/vitest run',
  };
  const setup = (prose, sidecar) => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-zeus-'));
    const L = join(dir, 'vitest.lock');
    mkdirSync(L);
    if (sidecar) writeFileSync(join(L, SIDECAR), JSON.stringify(sidecar));
    writeFileSync(join(L, 'owner'), prose);
    utimesSync(join(L, 'owner'), T0 / 1000, T0 / 1000);
    return { dir, L };
  };
  const rewrite = (L, text, at) => {
    writeFileSync(join(L, 'owner'), text);
    utimesSync(join(L, 'owner'), at / 1000, at / 1000);
  };
  const boxAt = (L, clock, rows) =>
    new Box({
      emit: () => {},
      now: () => clock.t,
      lockFile: L,
      procs: { ps: async () => rows.list, docker: async () => [] },
      holderInfo: () => ({ cwd: '/x/code/Orbit-nimbus' }),
    });

  it('reads the prose: the holder after "HELD by", the estimate in minutes, env prep, and a NEXT-only file as free', () => {
    expect(parseOwner(PROSE)).toMatchObject({ name: 'Nimbus-P0', held: true, estimateMin: 40 });
    expect(parseOwner('HELD by Robin: commits on top of dev (30 to 40 min)')).toMatchObject({ estimateMin: 40 });
    expect(parseOwner('HELD by Zeus: env prep only (until 9:50 PM, 15 min)')).toMatchObject({
      name: 'Zeus',
      envPrep: true,
      estimateMin: 15,
    });
    for (const free of ['NEXT: Lumen-Rebuild full suite, then Robin', 'FREE', 'BOX FREE · next Robin'])
      expect(parseOwner(free)).toEqual({ name: null, pid: null, purpose: null, held: false });
  });

  it("prefers the sidecar: holder, since, estimate and the queue in order with each one's estimate", async () => {
    const since = new Date(T0).toISOString();
    const { dir, L } = setup(PROSE, {
      holder: 'Nimbus-P0',
      what: 'nimbus-p0 push gate',
      since,
      estimate_min: 40,
      purpose_kind: 'run',
      queue: [
        { session: 'Lumen-Rebuild', what: 'full lumen-app suite', estimate_min: 40 },
        { session: 'Robin', what: 'commits on top of dev', estimate_min: 15 },
      ],
      dev_frozen: false,
      written_at: new Date(T0).toISOString(),
    });
    const box = boxAt(L, { t: T0 + 60_000 }, { list: [] });
    await box.tick();
    const s = box.snapshot();
    expect(s.lanes[0]).toMatchObject({
      holder: 'Nimbus-P0',
      takenAt: since,
      estimateMin: 40,
      purpose: 'nimbus-p0 push gate',
    });
    expect(s.lanes[0]).not.toHaveProperty('source');
    expect(s.next).toEqual(['Lumen-Rebuild', 'Robin']);
    expect(s.queue).toEqual([
      { session: 'Lumen-Rebuild', what: 'full lumen-app suite', estimateMin: 40 },
      { session: 'Robin', what: 'commits on top of dev', estimateMin: 15 },
    ]);
    expect(s.devFrozen).toBe(false);
    expect(readSidecar(join(L, 'missing.json'))).toBeNull();
    rmSync(dir, { recursive: true });
  });

  it('a holder that cut its sentence out of the prose has released: free, "released, waiting for Zeus"', async () => {
    const { dir, L } = setup(PROSE, {
      holder: 'Nimbus-P0',
      since: new Date(T0).toISOString(),
      estimate_min: 40,
      queue: [{ session: 'Lumen-Rebuild' }],
      written_at: new Date(T0).toISOString(),
    });
    rewrite(L, 'NEXT: Lumen-Rebuild full suite\n', T0 + 40 * 60_000);
    const box = boxAt(L, { t: T0 + 41 * 60_000 }, { list: [] });
    await box.tick();
    expect(box.snapshot().lanes[0]).toEqual({
      lane: 1,
      held: false,
      released: { holder: 'Nimbus-P0', at: new Date(T0 + 40 * 60_000).toISOString() },
      waitingSince: new Date(T0 + 41 * 60_000).toISOString(), // and Lumen-Rebuild is in line
    });
    // Zeus writes both again: no longer "released", just held by the next one
    writeFileSync(
      join(L, SIDECAR),
      JSON.stringify({
        holder: 'Lumen-Rebuild',
        since: new Date(T0 + 42 * 60_000).toISOString(),
        written_at: new Date(T0 + 42 * 60_000).toISOString(),
      }),
    );
    rewrite(L, 'HELD by Lumen-Rebuild: full suite (40 min)\n', T0 + 42 * 60_000);
    await box.tick();
    expect(box.snapshot().lanes[0]).toMatchObject({ held: true, holder: 'Lumen-Rebuild' });
    expect(box.snapshot().lanes[0].released).toBeUndefined();
    rmSync(dir, { recursive: true });
  });

  it('a sidecar newer than the prose that names a holder the prose does not: held, but the files disagree', async () => {
    // Paul cut his sentence; a later owner.json, rebuilt from a stale copy, still lists him (Zeus, 2026-12-08).
    const { dir, L } = setup('HELD by Robin: commits (10 min); 1 of 2 lanes free\n', {
      lanes: [
        { lane: 1, holder: 'Robin', since: new Date(T0).toISOString(), estimate_min: 10 },
        { lane: 2, holder: 'Paul', since: new Date(T0).toISOString(), estimate_min: 14 },
      ],
      written_at: new Date(T0 + 60_000).toISOString(),
    });
    const clock = { t: T0 + 2 * 60_000 };
    const box = boxAt(L, clock, { list: [] });
    await box.tick();
    const [a, b] = box.snapshot().lanes;
    expect(a.filesDisagreeSince).toBeUndefined();
    expect(b).toMatchObject({
      held: true,
      holder: 'Paul',
      filesDisagreeSince: new Date(T0 + 2 * 60_000).toISOString(),
    });
    clock.t += 30_000;
    await box.tick();
    expect(box.snapshot().lanes[1].filesDisagreeSince).toBe(new Date(T0 + 2 * 60_000).toISOString()); // since the first tick
    // The prose names him again (or Zeus rewrites both): the flag clears.
    rewrite(L, 'HELD by Robin: commits (10 min); HELD by Paul: suite (14 min)\n', T0 + 60_000);
    await box.tick();
    expect(box.snapshot().lanes[1].filesDisagreeSince).toBeUndefined();
    rmSync(dir, { recursive: true });
  });

  it('held since does not move when the sentence is rewritten for the same holder', async () => {
    const { dir, L } = setup(PROSE);
    const clock = { t: T0 + 60_000 };
    const box = boxAt(L, clock, { list: [] });
    await box.tick();
    rewrite(L, PROSE.replace('then Robin commits', 'then Robin commits, then Lumen-Legacy build'), T0 + 9 * 60_000);
    clock.t = T0 + 10 * 60_000;
    await box.tick();
    expect(box.snapshot().lanes[0].takenAt).toBe(new Date(T0).toISOString());
    rmSync(dir, { recursive: true });
  });

  it('idle for counts from the last process seen, not from the take; stale after 3 min of nothing', async () => {
    const { dir, L } = setup(PROSE);
    const clock = { t: T0 + 60_000 },
      rows = { list: [RUN] };
    const box = boxAt(L, clock, rows);
    await box.tick();
    let lane = box.snapshot().lanes[0];
    expect(lane.idleSince).toBeUndefined(); // running now
    expect(lane.lastRun).toEqual({ tool: 'vitest', detail: '' });
    const lastSeen = clock.t;
    rows.list = []; // the gate's last process exits
    clock.t += 11_000;
    await box.tick();
    lane = box.snapshot().lanes[0];
    expect(lane.idleSince).toBe(new Date(lastSeen).toISOString());
    expect(lane.lastRun).toEqual({ tool: 'vitest', detail: '' }); // what it last ran stays
    expect(lane.stale).toBe('ok'); // a quiet gap between gate steps
    clock.t = lastSeen + STALE_AFTER_MS + 1;
    expect(box.staleness(clock.t)).toBe('ok'); // idle 3 min, but within 5 min of the take
    clock.t = Math.max(lastSeen + STALE_AFTER_MS, T0 + TAKE_GRACE_MS) + 1;
    expect(box.staleness(clock.t)).toBe('warn');
    clock.t = lastSeen + 5 * STALE_AFTER_MS + 1;
    expect(box.staleness(clock.t)).toBe('bad');
    rmSync(dir, { recursive: true });
  });

  it('a restarted watcher never counts idle from before it started: a holder taken 15 min ago is not stale on boot', async () => {
    const { dir, L } = setup(PROSE);
    const clock = { t: T0 + 15 * 60_000 },
      rows = { list: [] };
    const box = boxAt(L, clock, rows);
    await box.tick();
    expect(box.snapshot().lanes[0]).toMatchObject({ stale: 'ok', idleSince: new Date(clock.t).toISOString() });
    clock.t += STALE_AFTER_MS + 1; // three minutes of watching, still nothing: now it is stale
    expect(box.staleness(clock.t)).toBe('warn');
    rmSync(dir, { recursive: true });
  });

  it('env prep only: no process is expected, so never stale; once a run is written, idle counts from then', async () => {
    const { dir, L } = setup('HELD by Nimbus-P0: env prep only (15 min)\n');
    const clock = { t: T0 + 20 * 60_000 };
    const box = boxAt(L, clock, { list: [] });
    await box.tick();
    expect(box.snapshot().lanes[0]).toMatchObject({ envPrep: true, stale: 'ok', idleSince: undefined });
    rewrite(L, PROSE, clock.t);
    await box.tick();
    const lane = box.snapshot().lanes[0];
    expect(lane.envPrep).toBeUndefined();
    expect(lane.idleSince).toBe(new Date(clock.t).toISOString());
    expect(lane.takenAt).toBe(new Date(T0).toISOString()); // still the same take
    rmSync(dir, { recursive: true });
  });

  const TWO =
    'HELD by Lumen-Camera: terraform commit hook then a push (15 min); HELD by Nimbus-P0: ff of Orbit dev (9 min); NEXT: Lumen-Rebuild full suite (40 min)\n';
  const twoLanes = (at) => ({
    lanes: [
      {
        lane: 1,
        holder: 'Lumen-Camera',
        what: 'terraform commit hook',
        since: new Date(T0).toISOString(),
        estimate_min: 15,
        purpose_kind: 'run',
      },
      {
        lane: 2,
        holder: 'Nimbus-P0',
        what: 'ff of dev',
        since: new Date(T0 + 60_000).toISOString(),
        estimate_min: 9,
        purpose_kind: 'run',
      },
    ],
    queue: [{ session: 'Lumen-Rebuild', what: 'full suite', estimate_min: 40 }],
    dev_frozen: false,
    written_at: new Date(at).toISOString(),
  });

  it('waiting_on: a lane held on purpose is calm, never stale; when the wait ends, idle counts from then', async () => {
    const side = twoLanes(T0);
    side.lanes[1].waiting_on = 'dev CI Integration re-run, due 10:33 PM';
    const { dir, L } = setup(TWO, side);
    const clock = { t: T0 + 20 * 60_000 };
    const box = boxAt(L, clock, { list: [] });
    await box.tick();
    clock.t += 15 * 60_000; // a quarter hour of nothing: lane 1 is stale, lane 2 is waiting on purpose
    const [a, b] = box.publicLanes(clock.t);
    expect(a.stale).not.toBe('ok');
    expect(b).toMatchObject({
      waitingOn: 'dev CI Integration re-run, due 10:33 PM',
      stale: 'ok',
      idleSince: undefined,
    });
    side.lanes[1].waiting_on = '/Users/someone/secret --flag'; // a path is never shown: dropped, not passed through
    writeFileSync(join(L, SIDECAR), JSON.stringify(side));
    await box.tick();
    const ended = clock.t;
    expect(box.publicLanes(clock.t)[1].waitingOn).toBeUndefined();
    expect(box.publicLanes(clock.t)[1].idleSince).toBe(new Date(ended).toISOString()); // not from the take
    clock.t += STALE_AFTER_MS + 1;
    expect(box.publicLanes(clock.t)[1].stale).toBe('warn');
    rmSync(dir, { recursive: true });
  });

  it('any number of lanes, from lane_count: 1, 2, 3 and 5 with no restart; a null lane is free and counts as waiting', async () => {
    // Sam, 2026-12-07: "start a 3rd lane and make sure FleetGalaxy takes that into account being able to dynamically
    // update when/if we add more or less". lane_count is the authority; every lane is read and judged on its own.
    const side = (n, at) => ({
      lane_count: n,
      lanes: Array.from({ length: n }, (_, i) =>
        i % 2 === 0
          ? {
              lane: i + 1,
              holder: `Lane${i + 1}er`,
              since: new Date(T0).toISOString(),
              estimate_min: 30,
              purpose_kind: 'run',
            }
          : null,
      ),
      queue: [{ session: 'Robin', estimate_min: 10 }],
      dev_frozen: false,
      written_at: new Date(at).toISOString(),
    });
    const { dir, L } = setup('HELD by Lane1er: run;', side(1, T0));
    const clock = { t: T0 + 60_000 };
    const events = [];
    const ended = [];
    const box = new Box({
      emit: (e) => events.push(e),
      now: () => clock.t,
      lockFile: L,
      procs: { ps: async () => [], docker: async () => [] },
      onCycleEnd: (h) => ended.push(h),
    });
    for (const n of [1, 2, 3, 5]) {
      writeFileSync(join(L, SIDECAR), JSON.stringify(side(n, T0)));
      clock.t += 6_000;
      await box.tick();
      const snap = box.snapshot();
      expect(snap.laneCount).toBe(n);
      expect(snap.lanes.map((l) => [l.lane, l.held, l.holder ?? null])).toEqual(
        Array.from({ length: n }, (_, i) => [i + 1, i % 2 === 0, i % 2 === 0 ? `Lane${i + 1}er` : null]),
      );
      // every free lane, whatever its number, is free while somebody is in line
      for (const l of snap.lanes.filter((x) => !x.held)) expect(l.waitingSince).toBeTruthy();
      expect(events.at(-1)).toMatchObject({ type: 'box', laneCount: n });
      expect(events.at(-1).lanes).toHaveLength(n);
    }
    expect(box.snapshot().laneCountChanged).toMatchObject({ from: 3, to: 5 });
    // shrinking while a holder is still listed: lane 5's entry and its HELD sentence are still there, the count says 3
    const shrunk = side(5, T0);
    shrunk.lane_count = 3;
    writeFileSync(join(L, SIDECAR), JSON.stringify(shrunk));
    rewrite(L, 'HELD by Lane1er: run; HELD by Lane3er: run; HELD by Lane5er: run;', T0);
    clock.t += 6_000;
    await box.tick();
    expect(box.snapshot().lanes.map((l) => l.holder ?? null)).toEqual(['Lane1er', null, 'Lane3er']);
    expect(box.holders()).not.toContain('Lane5er');
    expect(ended).toContain('Lane5er'); // its lane is gone: its cycle is over
    expect(box.snapshot().laneCountChanged).toMatchObject({ from: 5, to: 3 });
    expect(events.at(-1)).toMatchObject({ laneCount: 3, laneCountChanged: { from: 5, to: 3 } });
    rmSync(dir, { recursive: true });
  });

  it('with no sidecar the lane files say how many lanes there are: at least two, owner-3 makes three', async () => {
    const { dir, L } = setup('Robin: full run\n');
    expect(laneCountOf(L)).toBe(2);
    expect(laneFiles(L).map((f) => f.slice(L.length + 1))).toEqual(['owner', 'owner-2']);
    writeFileSync(join(L, 'owner-3'), 'Pathfinder: unit run\n');
    expect(laneCountOf(L)).toBe(3);
    const box = boxAt(L, { t: T0 + 60_000 }, { list: [] });
    await box.tick();
    expect(box.snapshot().lanes.map((l) => [l.lane, l.holder ?? null])).toEqual([
      [1, 'Robin'],
      [2, null],
      [3, 'Pathfinder'],
    ]);
    expect(freeLaneFile(L)).toBe(join(L, 'owner-2'));
    rmSync(dir, { recursive: true });
  });

  it('two lanes from the sidecar: each its own holder, since and estimate; a null lane is free', async () => {
    const { dir, L } = setup(TWO, twoLanes(T0));
    const box = boxAt(L, { t: T0 + 2 * 60_000 }, { list: [] });
    await box.tick();
    const [a, b] = box.snapshot().lanes;
    expect(a).toMatchObject({ lane: 1, holder: 'Lumen-Camera', estimateMin: 15, takenAt: new Date(T0).toISOString() });
    expect(b).toMatchObject({
      lane: 2,
      holder: 'Nimbus-P0',
      estimateMin: 9,
      takenAt: new Date(T0 + 60_000).toISOString(),
    });
    expect(proseHolders(TWO)).toEqual(['Lumen-Camera', 'Nimbus-P0']);
    expect(proseHolders('HELD by Zeus: env prep only (5 min); One lane is free. NEXT: Robin')).toEqual(['Zeus']);
    const one = twoLanes(T0);
    one.lanes[1] = null;
    writeFileSync(join(L, SIDECAR), JSON.stringify(one));
    await box.tick();
    expect(box.snapshot().lanes[1]).toMatchObject({ lane: 2, held: false });
    rmSync(dir, { recursive: true });
  });

  it('released is judged per lane: lane 2 cut its sentence, lane 1 did not', async () => {
    const { dir, L } = setup(TWO, twoLanes(T0));
    rewrite(
      L,
      'HELD by Lumen-Camera: terraform commit hook then a push (15 min); One lane is free. NEXT: Lumen-Rebuild\n',
      T0 + 5 * 60_000,
    );
    const clock = { t: T0 + 5 * 60_000 + 1000 };
    const box = boxAt(L, clock, { list: [] });
    await box.tick();
    const [a, b] = box.snapshot().lanes;
    expect(a).toMatchObject({ held: true, holder: 'Lumen-Camera' });
    expect(a.released).toBeUndefined();
    expect(b).toMatchObject({
      held: false,
      released: { holder: 'Nimbus-P0', at: new Date(T0 + 5 * 60_000).toISOString() },
      waitingSince: new Date(clock.t).toISOString(), // free while Lumen-Rebuild is in line: the red state
    });
    rmSync(dir, { recursive: true });
  });

  it('without a sidecar, the prose second HELD sentence is lane 2', async () => {
    const { dir, L } = setup(TWO);
    const box = boxAt(L, { t: T0 + 60_000 }, { list: [] });
    await box.tick();
    expect(box.snapshot().lanes.map((l) => [l.holder, l.estimateMin])).toEqual([
      ['Lumen-Camera', 15],
      ['Nimbus-P0', 9],
    ]);
    rmSync(dir, { recursive: true });
  });

  it('terraform under lefthook in the holder worktree is activity, placed by its cwd', async () => {
    const { dir, L } = setup('HELD by Lumen-Camera: terraform commit hook (15 min)\n');
    const box = new Box({
      emit: () => {},
      now: () => T0 + 5 * 60_000,
      lockFile: L,
      procs: {
        ps: async () => [{ pid: 4100, ppid: 1, etime: '00:40', command: 'terraform test -no-color' }],
        docker: async () => [],
      },
      holderInfo: () => ({ cwd: '/x/code/lumen-infra-sms' }),
      cwdOfPid: (pid) => (pid === 4100 ? '/x/code/lumen-infra-sms/infra' : null),
    });
    await box.tick();
    const lane = box.snapshot().lanes[0];
    expect(lane.activity.map((a) => a.tool)).toEqual(['terraform']);
    expect(lane.stale).toBe('ok');
    rmSync(dir, { recursive: true });
  });

  it('a holder with no registered session is not called gone: it is judged by its processes alone', async () => {
    const { dir, L } = setup(PROSE);
    const box = new Box({
      emit: () => {},
      now: () => T0 + 60_000,
      lockFile: L,
      procs: { ps: async () => [], docker: async () => [] },
      isLive: () => true, // Watcher passes "unknown names count as live"; an in-process agent has no registry entry
    });
    await box.tick();
    expect(box.snapshot().lanes[0].stale).toBe('ok');
    rmSync(dir, { recursive: true });
  });
});

describe('holderActivity', () => {
  it('lists test-ish processes under the holder or in its worktree with a safe detail, never the command', () => {
    const rows = [
      {
        pid: 10,
        ppid: 1,
        etime: '03:12',
        command: 'node /x/code/smt/node_modules/.bin/playwright test --project e2e',
      },
      { pid: 11, ppid: 1, etime: '00:40', command: 'dotnet test /x/code/lumen/Lumen.Security.Tests.csproj' },
      { pid: 12, ppid: 1, etime: '00:02', command: 'node /x/code/smt/node_modules/.bin/vitest run src/a.test.ts' },
      { pid: 13, ppid: 1, etime: '00:09', command: 'pnpm test:local' },
      { pid: 14, ppid: 1, etime: '00:01', command: 'node /x/code/other/server.js' },
      { pid: 15, ppid: 1, etime: '00:01', command: 'node /Users/x/code/FleetGalaxy/node_modules/.bin/vitest run' },
    ];
    const inTree = (pid) => pid === 11 || pid === 13 || pid === 15;
    const act = holderActivity(rows, inTree, '/x/code/smt');
    expect(act).toEqual([
      { pid: 10, tool: 'playwright', detail: 'e2e', etime: '03:12' },
      { pid: 11, tool: 'dotnet test', detail: 'Lumen.Security.Tests.csproj', etime: '00:40' },
      { pid: 12, tool: 'vitest', detail: 'a.test.ts', etime: '00:02' },
      { pid: 13, tool: 'test:local', detail: '', etime: '00:09' },
    ]);
    expect(JSON.stringify(act)).not.toMatch(/node_modules|\/x\/code/);
  });
  // Tonight's rows, 2026-10-27 ~02:10 EDT, while Paul held the box for a Gemini eval-corpus run: the run is three
  // processes deep, and his session also carries two @playwright/mcp tool servers 35 hours old. Session ids and the
  // output file are redacted; the shapes are as ps printed them.
  const SID = '00000000-0000-4000-8000-000000000000';
  const tonight = [
    {
      pid: 57561,
      ppid: 56849,
      etime: '01:35',
      command: `npm exec tsx evals/multi-turn-runner.ts --scenario em-change-002 --repeat 3 --json --output /private/tmp/claude-501/-Users-sam-code-Orbit-mail/${SID}/scratchpad/corpus2661/out/m-before-em-change-002.json`,
    },
    {
      pid: 57586,
      ppid: 57561,
      etime: '01:35',
      command: `node /private/tmp/claude-501/-Users-sam-code-Orbit-mail/${SID}/scratchpad/corpus2661/wt-5cb0efb4/node_modules/.bin/tsx evals/multi-turn-runner.ts --scenario em-change-002 --repeat 3 --json --output /private/tmp/claude-501/-Users-sam-code-Orbit-mail/${SID}/scratchpad/cor`,
    },
    {
      pid: 57587,
      ppid: 57586,
      etime: '01:35',
      command:
        '/Users/sam/.nvm/versions/node/v24.18.0/bin/node --require /Users/sam/code/Orbit-mail/.claude/worktrees/ag-evalhost/node_modules/tsx/dist/preflight.cjs --import file:///Users/sam/code/Orbit-mail/.claude/worktrees/ag-evalhost/node_modules/tsx/dist/loader.mjs evals/multi-turn-runner.ts --scenario em-change-002 --repeat 3 --j',
    },
    { pid: 62351, ppid: 62289, etime: '01-11:24:51', command: 'npm exec @playwright/mcp@latest' },
    {
      pid: 62397,
      ppid: 62351,
      etime: '01-11:24:51',
      command: 'node /Users/sam/.npm/_npx/9833c18b2d85bc59/node_modules/.bin/playwright-mcp',
    },
  ];
  const paulsTree = (pid) => [57561, 57586, 57587, 62351, 62397].includes(pid);
  it("tonight's eval run is one activity line; the tool servers in the holder's session are not runs", () => {
    const act = holderActivity(tonight, paulsTree, '/Users/sam/code/Orbit-mail/.claude/worktrees/ag-evalhost');
    expect(act).toEqual([{ pid: 57561, tool: 'eval', detail: 'multi-turn-runner.ts', etime: '01:35' }]);
    expect(JSON.stringify(act)).not.toMatch(/em-change|corpus|scratchpad|\/Users|@/);
  });
  it('an eval detail is the runner file name only when it plainly names a runner, never a customer or an address', () => {
    const one = (command) => holderActivity([{ pid: 1, etime: '00:10', command }], () => true, undefined)[0];
    expect(one('npx tsx evals/acme-corp-threads.ts').detail).toBe('');
    expect(one('npx tsx evals/jane.doe@example.com.ts').detail).toBe('');
    expect(one('node evals/sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-runner.ts').detail).toBe('');
    expect(one('npx tsx evals/corpus-runner.ts --customer acme').detail).toBe('corpus-runner.ts');
    expect(one('npx tsx evals/acme-corp-threads.ts').tool).toBe('eval');
  });
  it('iOS build and simulator drivers are activity, and their detail never carries the device or scheme', () => {
    const one = (command) => holderActivity([{ pid: 1, etime: '00:10', command }], () => true, undefined)[0];
    const xb = one('xcodebuild test -scheme Teapot -destination "platform=iOS Simulator,name=iPhone 17 Pro"');
    expect(xb).toEqual({ pid: 1, tool: 'xcodebuild', detail: '', etime: '00:10' });
    expect(one('xcrun xcodebuild build -scheme Teapot').tool).toBe('xcodebuild');
    expect(one('xcrun simctl boot "iPhone 17 Pro"')).toEqual({ pid: 1, tool: 'simctl', detail: '', etime: '00:10' });
    expect(one('xcrun simctl launch booted com.teapot.app').tool).toBe('simctl');
    expect(one('swift test --parallel').tool).toBe('swift');
    expect(one('fastlane scan').tool).toBe('fastlane');
    expect(one('flutter test integration_test').tool).toBe('flutter');
    // looking things up is not a run
    expect(one('xcodebuild -list')).toBeUndefined();
    expect(one('xcodebuild -version')).toBeUndefined();
    expect(one('xcrun simctl list devices')).toBeUndefined();
  });
  it('staleness goes warn when only tool servers remain under the holder', () => {
    let now = 2_000_000;
    const box = new Box({
      emit: () => {},
      now: () => now,
      lockFile: '/nonexistent',
      holderInfo: () => ({ pid: 56849, cwd: '/x/wt' }),
      procs: { ps: async () => [], docker: async () => [], ancestorIn: (pid) => (paulsTree(pid) ? 56849 : null) },
    });
    box.lanes[0].lock = { holder: 'Paul', takenAt: new Date(now - TAKE_GRACE_MS).toISOString(), via: 'owner' }; // past the take's grace
    box.rows = tonight;
    box.updateActivity(now);
    expect(box.activity.map((a) => a.tool)).toEqual(['eval']);
    expect(box.staleness(now)).toBe('ok');
    box.rows = tonight.slice(3); // the run finished; only the MCP servers are left
    now += STALE_AFTER_MS + 1;
    box.updateActivity(now);
    expect(box.activity).toEqual([]);
    expect(box.staleness(now)).toBe('warn');
  });
  it('reports staleness: ok while something runs, warn after 3 min, bad after 15 min', () => {
    let now = 1_000_000;
    const box = new Box({
      emit: () => {},
      now: () => now,
      lockFile: '/nonexistent',
      holderInfo: () => ({ pid: 1, cwd: '/x/wt' }),
      procs: { ps: async () => [], docker: async () => [], ancestorIn: () => null },
    });
    box.lanes[0].lock = { holder: 'Pathfinder', takenAt: new Date(now - TAKE_GRACE_MS).toISOString(), via: 'owner' }; // past the take's grace
    box.rows = [{ pid: 2, etime: '00:01', command: 'node /x/wt/node_modules/.bin/vitest run' }];
    box.updateActivity(now);
    expect(box.staleness(now)).toBe('ok');
    box.rows = [];
    now += STALE_AFTER_MS + 1;
    box.updateActivity(now);
    expect(box.staleness(now)).toBe('warn');
    now += 4 * STALE_AFTER_MS;
    expect(box.staleness(now)).toBe('bad');
  });
});

describe('pgContainers', () => {
  it('matches the throwaway Postgres names only', () => {
    expect(
      pgContainers(['build3079-push-pg', 'pg-gate154', 'orb-ci-runner-3', 'cal3079-pg', 'redis-x', 'quill-ci-dind-2']),
    ).toEqual(['build3079-push-pg', 'pg-gate154', 'cal3079-pg']);
  });
});

describe('parseUsageStatus', () => {
  it('reads the limits and today’s totals from the CLI text', () => {
    const text = `daemon: running (pid 70423, port 47291, version 0.1.156)
overall: warn
limits error: rate_limited — next attempt after 2026-10-27T01:14:03.698Z
limits:
  session               49%  ok        resets 2026-10-27T02:50:00.000Z
  weekly_all            87%  warn      resets 2026-10-27T03:00:00.000Z
  weekly_scoped:fable   55%  ok        resets 2026-10-27T03:00:00.418Z
today: 1,293 messages, in 9,590 / out 666,120, cache 4,985,514 created / 210,845,813 read
pair a phone: claude-usage pair`;
    const u = parseUsageStatus(text);
    expect(u).toMatchObject({ overall: 'warn', sessionPct: 49, weeklyPct: 87, weeklyScoped: { fable: 55 } });
    expect(u.resets.weekly_all).toBe('2026-10-27T03:00:00.000Z');
    expect(u.today).toEqual({
      messages: 1293,
      input: 9590,
      output: 666120,
      cacheCreated: 4985514,
      cacheRead: 210845813,
    });
  });
  it('returns nulls for unrecognised text', () => {
    expect(parseUsageStatus('command not found')).toMatchObject({ sessionPct: null, weeklyPct: null, today: null });
  });
});

describe('the shared process table is this user’s only', () => {
  it('asks ps for one uid', () => {
    expect(psArgs(501)).toEqual(['-x', '-U', '501', '-o', 'pid,ppid,etime,command']);
  });
  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')(
    'lists this process and not launchd/init (root)',
    async () => {
      const rows = await new Procs().ps();
      expect(rows.some((r) => r.pid === process.pid)).toBe(true);
      if (process.getuid?.() !== 0) expect(rows.some((r) => r.pid === 1)).toBe(false);
    },
  );
});
