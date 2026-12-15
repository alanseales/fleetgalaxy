import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Box, ciShaOf, ciTarget, STALE_AFTER_MS, TAKE_GRACE_MS } from '../src/watcher/box.mjs';
import { descendants, lastCommitAt, latestEdit, worktreeRoot } from '../src/watcher/work.mjs';

// A rule of "no test process for 2 min" would fire on a builder who is editing or committing. A lane is
// active while a holder process runs, a file in the holder's worktree changed, a commit landed there, or waiting_on.
const T0 = Date.parse('2026-12-08T03:50:00Z');
const touch = (f, t) => utimesSync(f, t / 1000, t / 1000);

const tree = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fg-work-'));
  const home = join(dir, 'home');
  const wt = join(home, 'code', 'Orbit-nimbus');
  const gitdir = join(home, 'code', 'Orbit', '.git', 'worktrees', 'nimbus');
  mkdirSync(join(wt, 'src', 'deep'), { recursive: true });
  mkdirSync(join(wt, 'node_modules', 'x'), { recursive: true });
  mkdirSync(join(gitdir, 'logs'), { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`); // a worktree's .git is a file naming its gitdir
  writeFileSync(join(gitdir, 'logs', 'HEAD'), 'x\n');
  writeFileSync(join(wt, 'src', 'deep', 'a.ts'), 'x');
  writeFileSync(join(wt, 'node_modules', 'x', 'i.js'), 'x');
  for (const f of [
    join(wt, 'src', 'deep', 'a.ts'),
    join(wt, 'node_modules', 'x', 'i.js'),
    join(gitdir, 'logs', 'HEAD'),
  ])
    touch(f, T0 - 60 * 60_000);
  return { dir, home, wt, gitdir };
};

describe('work in a worktree: edits and commits, read from mtimes only', () => {
  it('finds the worktree a directory is in, never the home directory or ~/code', () => {
    const { dir, home, wt } = tree();
    expect(worktreeRoot(join(wt, 'src', 'deep'), home)).toBe(wt);
    expect(worktreeRoot(join(home, 'code'), home)).toBeNull();
    expect(worktreeRoot('relative/path', home)).toBeNull();
    rmSync(dir, { recursive: true });
  });

  it('an edit counts; node_modules and .git do not; a commit is the HEAD reflog, through a worktree gitdir', () => {
    const { dir, wt, gitdir } = tree();
    const since = T0 - 3 * 60_000;
    expect(latestEdit(wt, since)).toBe(0);
    touch(join(wt, 'node_modules', 'x', 'i.js'), T0); // a dependency install is not the builder's work
    expect(latestEdit(wt, since)).toBe(0);
    touch(join(wt, 'src', 'deep', 'a.ts'), T0 - 60_000);
    expect(latestEdit(wt, since)).toBe(T0 - 60_000);
    expect(lastCommitAt(wt)).toBe(T0 - 60 * 60_000);
    touch(join(gitdir, 'logs', 'HEAD'), T0 - 30_000);
    expect(lastCommitAt(wt)).toBe(T0 - 30_000);
    expect(lastCommitAt(join(dir, 'nowhere'))).toBe(0);
    rmSync(dir, { recursive: true });
  });

  it('descendants walks the process tree under a holder, not beside it', () => {
    const rows = [
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10 },
      { pid: 12, ppid: 11 },
      { pid: 20, ppid: 1 },
    ];
    expect(descendants(rows, 10)).toEqual([11, 12]);
    expect(descendants(rows, 20)).toEqual([]);
  });
});

describe('a quiet holder who is editing or committing is not stale', () => {
  const make = (L, clock, info, work = {}) =>
    new Box({
      emit: () => {},
      now: () => clock.t,
      lockFile: L,
      holderInfo: (n) => info[n] || null,
      procs: { ps: async () => [{ pid: 30, ppid: 7, etime: '00:01', command: 'zsh' }], docker: async () => [] },
      work,
    });

  it('an edit in the session worktree keeps the lane ok; a commit too; with neither for 3 min it is stale', async () => {
    const { dir, home, wt, gitdir } = tree();
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'Nimbus-P0: cookie bar\n');
    touch(join(L, 'owner'), T0);
    const clock = { t: T0 };
    const box = make(L, clock, { 'Nimbus-P0': { cwd: wt } }, { worktreeRoot: (d) => worktreeRoot(d, home) });
    await box.tick();
    clock.t = T0 + STALE_AFTER_MS + 1000;
    touch(join(wt, 'src', 'deep', 'a.ts'), T0 + STALE_AFTER_MS - 20_000); // edited 20 s before the line
    await box.tick();
    expect(box.publicLanes(clock.t)[0]).toMatchObject({ stale: 'ok', lastRun: { tool: 'editing' } });
    clock.t += STALE_AFTER_MS + 1000; // nothing for another 3 min
    await box.tick();
    expect(box.publicLanes(clock.t)[0].stale).toBe('warn');
    touch(join(gitdir, 'logs', 'HEAD'), clock.t - 5000); // a commit lands
    clock.t += 31_000;
    await box.tick();
    expect(box.publicLanes(clock.t)[0]).toMatchObject({ stale: 'ok', lastRun: { tool: 'git commit' } });
    rmSync(dir, { recursive: true });
  });

  it('the worktrees come from the cwd of processes under the holder, too; a waiting lane is never scanned', async () => {
    const { dir, home, wt } = tree();
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'Robin: commits\n');
    touch(join(L, 'owner'), T0);
    const clock = { t: T0 };
    const asked = [];
    const box = make(
      L,
      clock,
      { Robin: { pid: 7, cwd: join(home, 'code', 'Orbit') } }, // the session's own directory: not where it edits
      {
        worktreeRoot: (d) => worktreeRoot(d, home),
        cwdsOfPids: (pids) => {
          asked.push(...pids);
          return new Map([[30, join(wt, 'src')]]); // its shell runs in the worktree
        },
      },
    );
    await box.tick();
    clock.t = T0 + STALE_AFTER_MS + 1000;
    touch(join(wt, 'src', 'deep', 'a.ts'), clock.t - 10_000);
    await box.tick();
    expect(asked).toEqual([7, 30]);
    expect(box.lanes[0].dirs).toEqual(new Set([join(home, 'code', 'Orbit'), wt])); // both are git checkouts
    expect(box.publicLanes(clock.t)[0]).toMatchObject({ stale: 'ok', lastRun: { tool: 'editing' } });
    // held on purpose (waiting_on): calm, and its worktrees are not even read
    let scans = 0;
    box.work.latestEdit = () => {
      scans++;
      return 0;
    };
    box.lanes[0].lock = { ...box.lanes[0].lock, waitingOn: 'CI re-run' };
    clock.t += 10 * 60_000;
    box.updateWork(clock.t);
    expect(scans).toBe(0);
    expect(box.staleness(clock.t)).toBe('ok');
    rmSync(dir, { recursive: true });
  });
});

describe("an in-process subagent's runs: under its parent's pid, told apart by the directory they run in", () => {
  const lanes = () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-sub-'));
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'Nimbus-P0: cookie bar suite\n');
    writeFileSync(join(L, 'owner-2'), 'Quill-P1: evals\n');
    return { dir, L };
  };
  const rows = [
    { pid: 50, ppid: 10, etime: '01:10', command: 'npm exec vitest run' },
    { pid: 51, ppid: 50, etime: '01:09', command: 'node vitest run' },
  ];

  it("Zeus's two subagents share his pid: the suite in Orbit-nimbus is Nimbus-P0's alone, in one lookup", async () => {
    const { dir, L } = lanes();
    const looked = [];
    const box = new Box({
      emit: () => {},
      now: () => T0,
      lockFile: L,
      // both subagents report the parent's pid and its directory; each has its own worktree
      holderInfo: (n) =>
        ({
          'Nimbus-P0': { pid: 10, cwd: '/x/code/Orbit', dirs: ['/x/code/Orbit-nimbus'] },
          'Quill-P1': { pid: 10, cwd: '/x/code/Orbit', dirs: ['/x/code/Orbit-quill'] },
        })[n] || null,
      procs: {
        ps: async () => rows,
        docker: async () => [],
        ancestorIn: (pid) => (pid === 50 || pid === 51 ? 10 : null),
      },
      cwdOfPid: () => '/x/code/Orbit-nimbus', // the suite rows' own lookup, for where the box is used from
      cwdsOfPids: (pids) => {
        looked.push(pids);
        return new Map(pids.map((p) => [p, '/x/code/Orbit-nimbus']));
      },
    });
    await box.tick();
    expect(looked).toHaveLength(1); // twelve workers or two: one call (the vitest row's own cwd is already cached)
    expect(looked[0]).toContain(50);
    expect(box.lanes.map((l) => l.activity.length > 0)).toEqual([true, false]);
    expect(box.publicLanes(T0).map((l) => l.stale)).toEqual(['ok', 'ok']);
    rmSync(dir, { recursive: true });
  });

  it("a run under its holders' shared pid stays theirs, even in a deeper directory a third holder works in", async () => {
    const { dir, L } = lanes();
    writeFileSync(join(L, 'owner-3'), 'Robin: e2e\n');
    const box = new Box({
      emit: () => {},
      now: () => T0,
      lockFile: L,
      holderInfo: (n) =>
        ({
          'Nimbus-P0': { pid: 10, cwd: '/x/code/Orbit', dirs: ['/x/code/Orbit-nimbus'] },
          'Quill-P1': { pid: 10, cwd: '/x/code/Orbit', dirs: ['/x/code/Orbit-quill'] },
          Robin: { pid: 20, cwd: '/x/code/Orbit-nimbus/apps' },
        })[n] || null,
      procs: {
        ps: async () => rows,
        docker: async () => [],
        ancestorIn: (pid) => (pid === 50 || pid === 51 ? 10 : null),
      },
      cwdOfPid: () => '/x/code/Orbit-nimbus/apps/web',
      cwdsOfPids: (pids) => new Map(pids.map((p) => [p, '/x/code/Orbit-nimbus/apps/web'])),
    });
    await box.tick();
    expect(box.lanes.map((l) => l.lock?.holder)).toEqual(['Nimbus-P0', 'Quill-P1', 'Robin']);
    expect(box.lanes.map((l) => l.activity.length > 0)).toEqual([true, false, false]);
    rmSync(dir, { recursive: true });
  });

  it('with no pid at all, the process cwd alone says whose the run is', async () => {
    const { dir, L } = lanes();
    const box = new Box({
      emit: () => {},
      now: () => T0,
      lockFile: L,
      holderInfo: (n) =>
        ({
          'Nimbus-P0': { cwd: '/x/code/Orbit', dirs: ['/x/code/Orbit-nimbus'] },
          'Quill-P1': { cwd: '/x/code/Orbit-quill' },
        })[n] || null,
      procs: { ps: async () => rows, docker: async () => [], ancestorIn: () => null },
      cwdsOfPids: (pids) => new Map(pids.map((p) => [p, '/x/code/Orbit-nimbus/apps/web'])),
    });
    await box.tick();
    expect(box.lanes.map((l) => l.activity.map((a) => a.tool))).toEqual([['vitest'], []]);
    rmSync(dir, { recursive: true });
  });
});

describe('a holder kept across jobs: the overrun runs from the sidecar since, which Zeus resets per job', () => {
  it('a new since for the same holder is a fresh take for the estimate, and a fresh overrun episode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-since-'));
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'HELD by Robin: job one (15 min);\n');
    touch(join(L, 'owner'), T0 - 60 * 60_000);
    const side = (since, what) => ({
      lane_count: 1,
      lanes: [{ lane: 1, holder: 'Robin', what, since: new Date(since).toISOString(), estimate_min: 15 }],
      queue: [],
      written_at: new Date(since).toISOString(),
    });
    writeFileSync(join(L, 'owner.json'), JSON.stringify(side(T0 - 30 * 60_000, 'job one')));
    const clock = { t: T0 };
    const box = new Box({ emit: () => {}, now: () => clock.t, lockFile: L });
    await box.tick();
    expect(box.publicLanes(clock.t)[0].takenAt).toBe(new Date(T0 - 30 * 60_000).toISOString()); // 15 min over
    writeFileSync(join(L, 'owner.json'), JSON.stringify(side(T0 - 60_000, 'job two')));
    clock.t += 6000;
    await box.tick();
    expect(box.publicLanes(clock.t)[0]).toMatchObject({
      holder: 'Robin',
      takenAt: new Date(T0 - 60_000).toISOString(),
    });
    rmSync(dir, { recursive: true });
  });
});

describe('a lane held for CI on the local runners is busy while GitHub has a run for that commit', () => {
  it('ciShaOf reads the commit only from a purpose that names CI on runners', () => {
    expect(ciShaOf('dev CI for 3837a3147 on the local runners (no dev pushes until it is green)')).toBe('3837a3147');
    expect(ciShaOf('dev CI on the local runners')).toBeNull(); // no commit named: no credit
    expect(ciShaOf('commit 3837a3147 to dev')).toBeNull(); // not CI
    expect(ciShaOf('CI-free cleanup 3837a3147')).toBeNull(); // no runners
    expect(ciShaOf(null)).toBeNull();
    // a GitHub Actions run that takes the lane itself is named by its run id
    expect(ciTarget('GitHub Actions run 48216045083-staging', null)).toEqual({ runId: 48216045083 });
    expect(ciTarget('Paul', 'dev CI for 3837a3147 on the local runners')).toEqual({ sha: '3837a3147' });
    expect(ciTarget('Paul', 'push')).toBeNull();
  });

  it('stays ok while the run is queued or running, and goes stale 3 min after it is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-ci-'));
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'Zeus: dev CI for 3837a3147 on the local runners\n');
    touch(join(L, 'owner'), T0);
    const clock = { t: T0 };
    const live = new Set(['3837a3147']);
    const box = new Box({
      emit: () => {},
      now: () => clock.t,
      lockFile: L,
      procs: { ps: async () => [], docker: async () => [] },
      ciRunFor: ({ sha }) => live.has(sha),
    });
    await box.tick();
    clock.t = T0 + 10 * STALE_AFTER_MS; // four shards and integration for half an hour, nothing under Zeus
    await box.tick();
    expect(box.publicLanes(clock.t)[0]).toMatchObject({ stale: 'ok', lastRun: { tool: 'CI on the local runners' } });
    live.clear(); // the run finished
    clock.t += STALE_AFTER_MS + 1000;
    await box.tick();
    expect(box.publicLanes(clock.t)[0].stale).toBe('warn');
    rmSync(dir, { recursive: true });
  });
});

describe('a fresh take is never stale: a push hook suite can run 3-4 min unseen', () => {
  it('no warn before 5 min held, warn after when nothing was seen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-grace-'));
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'Paul: push\n');
    touch(join(L, 'owner'), T0);
    const clock = { t: T0 };
    const box = new Box({
      emit: () => {},
      now: () => clock.t,
      lockFile: L,
      procs: { ps: async () => [], docker: async () => [] },
    });
    await box.tick();
    clock.t = T0 + TAKE_GRACE_MS - 1000; // past 3 min idle, inside the grace
    await box.tick();
    expect(box.publicLanes(clock.t)[0].stale).toBe('ok');
    clock.t = T0 + TAKE_GRACE_MS + 1000;
    await box.tick();
    expect(box.publicLanes(clock.t)[0].stale).toBe('warn');
    rmSync(dir, { recursive: true });
  });
});

describe('a lane taken by a GitHub Actions run itself is busy while a runner job runs on this Mac', () => {
  it('ok while a Runner.Worker is in the process table, stale 3 min after it exits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-gha-'));
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(
      join(L, 'owner'),
      'HELD by GitHub Actions run 48216045083-staging: Staging, build, deploy and smoke\n',
    );
    touch(join(L, 'owner'), T0);
    const clock = { t: T0 };
    let rows = [
      {
        pid: 79053,
        ppid: 1,
        etime: '12:58',
        command: '/Users/x/actions-runner/smt/bin/Runner.Worker spawnclient 1 2',
      },
    ];
    const box = new Box({
      emit: () => {},
      now: () => clock.t,
      lockFile: L,
      procs: { ps: async () => rows, docker: async () => [] },
    });
    await box.tick();
    clock.t = T0 + 4 * TAKE_GRACE_MS;
    await box.tick();
    expect(box.publicLanes(clock.t)[0]).toMatchObject({ stale: 'ok', lastRun: { tool: 'CI on the local runners' } });
    rows = [];
    clock.t += STALE_AFTER_MS + 11_000;
    await box.tick();
    expect(box.publicLanes(clock.t)[0].stale).toBe('warn');
    rmSync(dir, { recursive: true });
  });
});

describe('a run started in the background: outside every session tree, credited by the CLAUDE_PID it carries', () => {
  // Lumen-Camera's lefthook pre-commit ran in lumen-infra, reparented to launchd, while the
  // session's own directory was lumen-live: neither the tree nor the directory said whose it was
  const setup = (claudePidsOf) => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-bg-'));
    const L = join(dir, 'lock');
    mkdirSync(L);
    writeFileSync(join(L, 'owner'), 'Lumen-Camera: tests\n');
    const box = new Box({
      emit: () => {},
      now: () => T0,
      lockFile: L,
      holderInfo: (n) => (n === 'Lumen-Camera' ? { pid: 10, cwd: '/x/code/lumen-live' } : null),
      procs: {
        ps: async () => [
          { pid: 50, ppid: 1, etime: '04:35', command: 'lefthook run pre-commit' },
          { pid: 51, ppid: 50, etime: '04:35', command: 'bash scripts/test.sh' },
          { pid: 52, ppid: 51, etime: '01:17', command: 'bash relay/test/front-args.test.sh' },
        ],
        docker: async () => [],
        ancestorIn: () => null,
      },
      cwdOfPid: () => '/x/code/lumen-infra',
      cwdsOfPids: (pids) => new Map(pids.map((p) => [p, '/x/code/lumen-infra'])),
      ...(claudePidsOf ? { claudePidsOf } : {}),
    });
    return { dir, box };
  };

  it('is the holder whose session pid it carries', async () => {
    const asked = [];
    const { dir, box } = setup((pids) => {
      asked.push(pids);
      return new Map(pids.map((p) => [p, 10]));
    });
    await box.tick();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual(expect.arrayContaining([50, 51, 52]));
    expect(box.lanes[0].activity.length).toBeGreaterThan(0);
    rmSync(dir, { recursive: true });
  });

  it("a hook's bash children, whose environment macOS hides, are credited through the hook above them", async () => {
    const { dir, box } = setup((pids) => new Map(pids.filter((p) => p === 50).map((p) => [p, 10])));
    await box.tick();
    expect(box.lanes[0].activity).toHaveLength(3);
    rmSync(dir, { recursive: true });
  });

  it('without that pid it is nobody’s, as before', async () => {
    const { dir, box } = setup(null);
    await box.tick();
    expect(box.lanes[0].activity).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});

describe('claudePidsOf: reads only CLAUDE_PID out of a real process environment', () => {
  it('finds the pid a child carries and nothing for one that carries none', async () => {
    const { spawn } = await import('node:child_process');
    const { claudePidsOf } = await import('../src/watcher/work.mjs');
    const env = { ...process.env };
    delete env.CLAUDE_PID;
    // node, not sleep: macOS hides a platform binary's environment from ps
    const hold = ['-e', 'setTimeout(() => {}, 5000)'];
    const a = spawn(process.execPath, hold, { env: { ...env, CLAUDE_PID: '424242' } });
    const b = spawn(process.execPath, hold, { env });
    // a child's environment shows in ps only once it has exec'd: wait for the one that carries it, not for 300 ms
    const { until } = await import('./until.mjs');
    const got = await until(
      () => {
        const g = claudePidsOf([a.pid, b.pid]);
        return g.get(a.pid) === 424242 && g;
      },
      { what: 'the child carrying CLAUDE_PID' },
    ).finally(() => {
      a.kill();
      b.kill();
    });
    expect(got.get(a.pid)).toBe(424242);
    expect(got.has(b.pid)).toBe(false);
  });
});
