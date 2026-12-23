import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Alerts, OVERRUN_GRACE_MS, RELEASE_WAIT_MS, STALE_REMIND_MS } from '../src/watcher/alerts.mjs';
import { FREE_WAIT_ALERT_MS } from '../src/watcher/box.mjs';
import { Checks, redCheckRuns, redStatuses } from '../src/watcher/checks.mjs';
import { busyCores, Cpu } from '../src/watcher/cpu.mjs';
import {
  containerSlot,
  Fleet,
  foldRegistrations,
  namePattern,
  normFleet,
  ON_DEMAND_GRACE_MS,
  orgPath,
  queueRepos,
  runnerSlot,
} from '../src/watcher/fleet.mjs';
import { RELAY_STALE_MS, relayState } from '../src/watcher/index.mjs';
import { dockName, etimeMs, Pushes, pushSpec, stepsOnce } from '../src/watcher/pushes.mjs';
import { lineCount, until } from './until.mjs';

const T0 = Date.parse('2026-12-08T03:00:00Z'); // 10:00 PM ET
const iso = (ms) => new Date(ms).toISOString();

describe('alerts for Zeus: one per episode, never one per tick', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-alerts-'));
    const clock = { t: T0 };
    const events = [];
    const alerts = new Alerts({ emit: (e) => events.push(e), file: join(dir, 'alerts.jsonl'), now: () => clock.t });
    const lines = () =>
      readFileSync(join(dir, 'alerts.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    return { dir, clock, events, alerts, lines };
  };
  const held = (over = {}) => ({
    lane: 2,
    held: true,
    holder: 'Robin',
    takenAt: iso(T0 - 10 * 60_000),
    stale: 'warn',
    idleSince: iso(T0 - 2 * 60_000 - 1000),
    lastRun: { tool: 'vitest', detail: '' },
    ...over,
  });

  it('files disagree: after a minute, one "disagree" alert and no stale or overrun for that lane', () => {
    const { dir, clock, alerts, lines } = setup();
    const since = iso(T0 - 30_000);
    const lane = held({ estimateMin: 1, filesDisagreeSince: since });
    expect(alerts.check({ lanes: [lane], next: [] })).toEqual([]); // 30 s: Zeus may be mid-write
    clock.t = T0 + 30_000;
    const [a, ...rest] = alerts.check({ lanes: [lane], next: [] });
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ kind: 'disagree', lane: 2, holder: 'Robin' });
    expect(a.text).toMatch(/owner\.json says HELD by Robin but the owner file has not named Robin for 1 min 0 s/);
    clock.t += 20 * 60_000;
    expect(alerts.check({ lanes: [lane], next: [] })).toEqual([]); // once per episode
    expect(lines().map((l) => l.kind)).toEqual(['disagree']);
    rmSync(dir, { recursive: true });
  });

  it('stale: once, then one reminder 10 min on, then nothing; a new idle episode alerts again', () => {
    const { dir, clock, events, alerts, lines } = setup();
    const box = { lanes: [held()], next: ['Lumen-Legacy'] };
    expect(alerts.check(box, {})).toHaveLength(1);
    expect(alerts.check(box, {})).toHaveLength(0); // the next tick: the same episode
    clock.t += STALE_REMIND_MS;
    const [r] = alerts.check(box, {});
    expect(r).toMatchObject({ kind: 'stale', reminder: true });
    clock.t += STALE_REMIND_MS;
    expect(alerts.check(box, {})).toHaveLength(0); // one reminder only
    const first = lines()[0];
    expect(first).toMatchObject({ kind: 'stale', lane: 2, holder: 'Robin', lastRun: 'vitest' });
    expect(first.text).toBe(
      'lane 2 looks stale: HELD by Robin for 10 min 0 s, no activity (process, edit or commit) for 2 min 1 s (last: vitest); 1 in line',
    );
    expect(events.map((e) => e.type)).toEqual(['alert', 'alert']);
    // it ran something, then went quiet again: a new episode
    alerts.check({ lanes: [held({ stale: 'ok', idleSince: undefined })], next: [] }, {});
    expect(alerts.check({ lanes: [held({ idleSince: iso(clock.t - 130_000) })], next: [] }, {})).toHaveLength(1);
    rmSync(dir, { recursive: true });
  });

  it("a lane held by a GitHub Actions run line is Zeus's to clear once no runner job is left", () => {
    const { dir, alerts } = setup();
    const [a] = alerts.check({ lanes: [held({ holder: 'GitHub Actions run 48316718207' })], next: [] }, {});
    expect(a.text).toBe(
      'lane 2: GitHub Actions run 48316718207 is stale, Zeus to clear: no runner job on this Mac for 2 min 1 s',
    );
    rmSync(dir, { recursive: true });
  });

  it('a lane that is busy or on env prep never alerts stale', () => {
    const { dir, alerts } = setup();
    expect(alerts.check({ lanes: [held({ stale: 'ok', idleSince: undefined })] }, {})).toEqual([]);
    expect(alerts.check({ lanes: [held({ stale: 'ok', envPrep: true, idleSince: undefined })] }, {})).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it("Zeus's own idle hold alerts stale only when someone is in line", () => {
    const { dir, alerts } = setup();
    const zeus = held({ holder: 'Zeus' });
    expect(alerts.check({ lanes: [zeus] }, {})).toEqual([]);
    const [a] = alerts.check({ lanes: [zeus], next: ['Robin'] }, {});
    expect(a).toMatchObject({ kind: 'stale', holder: 'Zeus' });
    expect(a.text).toMatch(/; 1 in line$/);
    rmSync(dir, { recursive: true });
  });

  it('overrun: past the estimate by 10 min, once per take', () => {
    const { dir, clock, alerts } = setup();
    const lane = held({ stale: 'ok', idleSince: undefined, estimateMin: 9, takenAt: iso(T0) });
    clock.t = T0 + 9 * 60_000 + OVERRUN_GRACE_MS;
    expect(alerts.check({ lanes: [lane] }, {})).toEqual([]); // exactly at the line: not yet
    clock.t += 1000;
    const [a] = alerts.check({ lanes: [lane] }, {});
    expect(a).toMatchObject({ kind: 'overrun', holder: 'Robin', estimateMin: 9 });
    expect(a.text).toMatch(/^lane 2: Robin is 10 min 1 s past its 9 min estimate \(held since 10:00 PM\)$/);
    clock.t += 60_000;
    expect(alerts.check({ lanes: [lane] }, {})).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it('every rule runs on every lane, however many: lane 3 stale, lane 5 overrun, lane 4 free with a queue', () => {
    const { dir, clock, alerts } = setup();
    clock.t = T0 + FREE_WAIT_ALERT_MS;
    const lanes = [
      { lane: 1, held: false },
      held({ lane: 2, holder: 'Robin', stale: 'ok', idleSince: undefined }),
      held({ lane: 3, holder: 'Pathfinder', takenAt: iso(T0 - 5 * 60_000) }),
      { lane: 4, held: false, waitingSince: iso(T0) },
      held({
        lane: 5,
        holder: 'Quill',
        stale: 'ok',
        idleSince: undefined,
        estimateMin: 1,
        takenAt: iso(T0 - 20 * 60_000),
      }),
    ];
    const got = alerts.check({ lanes, next: ['Q1'] }, {});
    expect(got.map((a) => [a.kind, a.lane])).toEqual([
      ['stale', 3],
      ['free-wait', 4],
      ['overrun', 5],
    ]);
    rmSync(dir, { recursive: true });
  });

  it('released and not reassigned for 3 min while somebody waits; a lane free 3 min with a queue', () => {
    const { dir, clock, alerts } = setup();
    const lane = {
      lane: 1,
      held: false,
      released: { holder: 'Nimbus-P0', at: iso(T0) },
      waitingSince: iso(T0),
    };
    clock.t = T0 + RELEASE_WAIT_MS - 1000;
    expect(alerts.check({ lanes: [lane], next: ['Robin'] }, {})).toEqual([]);
    clock.t = T0 + Math.max(RELEASE_WAIT_MS, FREE_WAIT_ALERT_MS);
    const got = alerts.check({ lanes: [lane], next: ['Robin'] }, {});
    expect(got.map((a) => a.kind)).toEqual(['released', 'free-wait']);
    expect(got[1].text).toBe('lane 1 has been free for 3 min 0 s while 1 waits (first: Robin)');
    // a waiter stuck at a prompt (only the user can answer it) cannot take the lane: no free-wait while that is all there is
    const stuck = setup();
    stuck.clock.t = T0 + FREE_WAIT_ALERT_MS;
    const lone = { ...lane, released: undefined };
    expect(stuck.alerts.check({ lanes: [lone], next: ['Robin'] }, {}, new Set(['Robin']))).toEqual([]);
    const mixed = stuck.alerts.check({ lanes: [lone], next: ['Robin', 'Quill'] }, {}, new Set(['Robin']));
    expect(mixed.map((a) => [a.kind, a.next])).toEqual([['free-wait', 'Quill']]);
    expect(mixed[0].text).toBe(
      'lane 1 has been free for 3 min 0 s while 1 waits (first: Quill); 1 more blocked at a prompt',
    );
    rmSync(stuck.dir, { recursive: true });
    // nobody waiting: a release is just a free lane
    const quiet = setup();
    quiet.clock.t = T0 + 10 * 60_000;
    expect(quiet.alerts.check({ lanes: [{ ...lane, waitingSince: undefined }], next: [] }, {})).toEqual([]);
    rmSync(dir, { recursive: true });
    rmSync(quiet.dir, { recursive: true });
  });

  it('a repo with runs queued and no runner online: once per episode', () => {
    const { dir, alerts } = setup();
    const down = { ledgerly: { online: 0, expected: 2, queued: 1, noRunner: true } };
    const [a] = alerts.check({ lanes: [] }, down);
    expect(a).toMatchObject({ kind: 'no-runner', repo: 'ledgerly' });
    expect(a.text).toBe('ledgerly: 1 run queued and no runner online (0/2)');
    expect(alerts.check({ lanes: [] }, down)).toEqual([]);
    alerts.check({ lanes: [] }, { ledgerly: { online: 2, expected: 2, queued: 0, noRunner: false } });
    expect(alerts.check({ lanes: [] }, down)).toHaveLength(1); // down again: a new episode
    rmSync(dir, { recursive: true });
  });
});

describe('alerts survive a restart: an episode already sent is not sent again', () => {
  it('a new Alerts on the same file carries the open episodes, reminder included; an ended one can fire anew', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-carry-'));
    const file = join(dir, 'alerts.jsonl');
    const clock = { t: T0 };
    const box = {
      lanes: [
        {
          lane: 2,
          held: true,
          holder: 'Robin',
          takenAt: iso(T0 - 600_000),
          stale: 'warn',
          idleSince: iso(T0 - 130_000),
        },
      ],
      next: [],
    };
    const first = new Alerts({ emit: () => {}, file, now: () => clock.t });
    expect(first.check(box, {})).toHaveLength(1);
    clock.t += 60_000;
    // the watcher restarts: its idle clock starts over (a new idleSince), but the episode is the same take
    const restarted = { lanes: [{ ...box.lanes[0], idleSince: iso(clock.t - 125_000) }], next: [] };
    const second = new Alerts({ emit: () => {}, file, now: () => clock.t });
    expect(second.check(restarted, {})).toHaveLength(0);
    clock.t += STALE_REMIND_MS;
    expect(second.check(restarted, {})).toMatchObject([{ reminder: true }]); // the reminder still comes, once
    const third = new Alerts({ emit: () => {}, file, now: () => clock.t + 1000 });
    expect(third.check(restarted, {})).toHaveLength(0); // and is not repeated after another restart
    expect(third.check({ lanes: [], next: [] }, {})).toHaveLength(0); // the episode ends …
    expect(third.check(restarted, {})).toHaveLength(1); // … and the next one alerts
    rmSync(dir, { recursive: true });
  });
});

describe('fleet health: runners online / expected per repo', () => {
  it('GitHub registered runners when known, Docker otherwise; queued with none online is noRunner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-fleet-'));
    const events = [];
    const fleet = new Fleet({ emit: (e) => events.push(e), historyFile: join(dir, 'h.json') });
    fleet.registered = { orb: { online: 6, expected: 6 }, ledger: { online: 0, expected: 2 } };
    fleet.dockerUp = { shop: 4 };
    fleet.ciEmitted = { ledgerly: { queued: 1, running: 0 }, Orbit: { queued: 0, running: 1 } };
    const h = fleet.health();
    expect(h.Orbit).toMatchObject({ online: 6, expected: 6, running: 1, noRunner: false });
    expect(h.TheCornerShop).toMatchObject({ online: 4, expected: 4, docker: 4 });
    expect(h.ledgerly).toMatchObject({ online: 0, expected: 2, queued: 1, noRunner: true });
    expect(h.Starview).toBeUndefined(); // no runners and no runs: not a fleet here
    fleet.emitHealth();
    fleet.emitHealth();
    expect(events.filter((e) => e.type === 'fleet_health')).toHaveLength(1); // on change only
    expect(events[0].summary).toBe('ledgerly 0/2 online · 1 queued');
    rmSync(dir, { recursive: true });
  });

  it("foldRegistrations: per slot, so a restarted slot's dead registration is stale, not offline", () => {
    const reg = (n, suffix, status) => ({ name: `orb-local-${n}-${suffix}`, status });
    // Orbit after a restart: six slots up, five dead registrations GitHub still lists
    const regs = [1, 2, 3, 4, 5, 6].map((n) => reg(n, 200 + n, 'online'));
    for (const n of [1, 2, 3, 4, 5]) regs.push(reg(n, 100 + n, 'offline'));
    expect(foldRegistrations(regs, 6)).toEqual({ online: 6, expected: 6, stale: 5 });
    expect(foldRegistrations(regs)).toEqual({ online: 6, expected: 6, stale: 5 }); // no slots setting: slots seen
    // a slot down for real: only its dead registration left
    const down = regs.filter((r) => r.name !== 'orb-local-5-205');
    expect(foldRegistrations(down, 6)).toEqual({ online: 5, expected: 6, stale: 4 });
    // GitHub already dropped slot 5 entirely: only the slots setting still notices it
    const gone = down.filter((r) => !r.name.startsWith('orb-local-5-'));
    expect(foldRegistrations(gone, 6)).toMatchObject({ online: 5, expected: 6 });
    expect(foldRegistrations(gone)).toMatchObject({ online: 5, expected: 5 });
    // a runner name without a slot counts on its own; a bad slots setting falls back
    expect(foldRegistrations([{ name: 'odd', status: 'online' }], 0)).toEqual({ online: 1, expected: 1, stale: 0 });
    expect(foldRegistrations([], 4)).toEqual({ online: 0, expected: 4, stale: 0 });
  });

  it('health: stale registrations never make a fleet red; fewer slots online than expected does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-fleet-'));
    const events = [];
    const fleet = new Fleet({ emit: (e) => events.push(e), historyFile: join(dir, 'h.json') });
    fleet.registered = { orb: { online: 6, expected: 6, stale: 5 }, ledger: { online: 3, expected: 4, stale: 2 } };
    fleet.dockerUp = { shop: 4 };
    let h = fleet.health();
    expect(h.Orbit).toMatchObject({ online: 6, expected: 6, stale: 5, down: false });
    expect(h.ledgerly).toMatchObject({ online: 3, expected: 4, stale: 2, down: true });
    fleet.emitHealth();
    expect(events[0].summary).toBe('ledgerly 3/4 online');
    // a fleet with a slots setting and nothing running, GitHub unreachable: down, not absent
    fleet.dockerUp = {};
    h = fleet.health();
    expect(h.TheCornerShop).toMatchObject({ online: 0, expected: 4, down: true });
    rmSync(dir, { recursive: true });
  });

  it('ciRunFor: a queued or running run for the commit, by a 7+ character prefix of its sha', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-fleet-'));
    const fleet = new Fleet({ emit: () => {}, historyFile: join(dir, 'h.json') });
    fleet.remote = { orb: { runs: [{ runId: 1, headSha: '3837a3147c0ffee0000000000000000000000000', jobs: [] }] } };
    expect(fleet.ciRunFor({ sha: '3837a3147' })).toBe(true);
    expect(fleet.ciRunFor({ sha: '3837a31' })).toBe(true);
    expect(fleet.ciRunFor({ sha: '3837a3' })).toBe(false); // too short to name a commit
    expect(fleet.ciRunFor({ sha: 'deadbeef1' })).toBe(false);
    expect(fleet.ciRunFor({ runId: 1 })).toBe(true); // a run that holds the lane itself
    expect(fleet.ciRunFor({ runId: 2 })).toBe(false);
    expect(fleet.ciRunFor({})).toBe(false);
    fleet.remote = { orb: { runs: [], error: 'rate limited' } };
    expect(fleet.ciRunFor({ sha: '3837a3147' })).toBe(false);
    rmSync(dir, { recursive: true });
  });
});

describe('org pools: one fleet serving several repos', () => {
  const ORG = 'example-org';
  const POOLS = [
    {
      fleet: 'pool-orb',
      org: ORG,
      slots: 3,
      serves: [{ repo: `${ORG}/orbit-core`, label: 'orb-local', local: 'Orbit' }],
    },
    {
      fleet: 'pool',
      org: ORG,
      slots: 3,
      serves: [
        { repo: `${ORG}/orbit-core`, label: 'orb-local', local: 'Orbit' },
        { repo: `${ORG}/ledgerly`, label: 'ledger-local', local: 'ledgerly' },
      ],
    },
  ];
  const make = (fleets = POOLS) => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-pool-'));
    const events = [];
    const fleet = new Fleet({ emit: (e) => events.push(e), historyFile: join(dir, 'h.json'), fleets });
    return { dir, events, fleet };
  };

  it('normFleet and queueRepos: a repo two pools serve is polled once, with every label they take', () => {
    expect(normFleet({ fleet: 'orb', repo: 'o/r', label: 'orb-local', local: 'Orbit', slots: 6 })).toMatchObject({
      key: 'Orbit',
      org: null,
      serves: [{ repo: 'o/r', label: 'orb-local', local: 'Orbit' }],
    });
    const pool = normFleet({ fleet: 'pool', org: ORG, serves: [{ repo: 'o/r', label: 'x' }, null] });
    expect(pool).toMatchObject({ key: 'pool', local: null, org: ORG, serves: [] }); // an entry missing its local is dropped
    expect(queueRepos(POOLS.map(normFleet))).toEqual([
      { repo: `${ORG}/orbit-core`, local: 'Orbit', labels: ['orb-local'] },
      { repo: `${ORG}/ledgerly`, local: 'ledgerly', labels: ['ledger-local'] },
    ]);
  });

  it('runnerSlot: the fleet a runner name carries, anchored, so pool never claims pool-orb', () => {
    expect(runnerSlot('pool-orb-local-2-1797')).toEqual({ fleet: 'pool-orb', slot: 2 });
    expect(runnerSlot('pool-local-3-1797')).toEqual({ fleet: 'pool', slot: 3 });
    expect(runnerSlot('orb-local-1-1797')).toEqual({ fleet: 'orb', slot: 1 });
    expect(runnerSlot('GitHub Actions 12')).toBeNull();
    expect(runnerSlot(undefined)).toBeNull();
  });

  it("name templates: any naming scheme, set in settings, never one machine's", () => {
    // the defaults: a runner named <fleet>-<slot>…, any labelled container, its slot its trailing number
    expect(runnerSlot('build-2-mac', ['build'], '{fleet}-{slot}*')).toEqual({ fleet: 'build', slot: 2 });
    expect(runnerSlot('build-x-2', ['build'], '{fleet}-{slot}*')).toEqual({ fleet: 'build-x', slot: 2 }); // not build's
    expect(runnerSlot('build-x', ['build'], '{fleet}-{slot}*')).toBeNull();
    expect(containerSlot('anything-7', 'build', '*{slot}')).toBe(7);
    expect(containerSlot('no-number', 'build', '*{slot}')).toBeNull();
    // the slot may come before the fleet; regex characters in a name or template are literal
    expect(runnerSlot('r3.of.a+b', ['a+b'], 'r{slot}.of.{fleet}')).toEqual({ fleet: 'a+b', slot: 3 });
    expect(runnerSlot('r3xofxa+b', ['a+b'], 'r{slot}.of.{fleet}')).toBeNull();
    expect(runnerSlot('r3.of.aab', ['a+b'], 'r{slot}.of.{fleet}')?.fleet).toBe('aab'); // a+b is a name, not a pattern
    // a sidecar carrying the fleet label is not a runner, and a container of another fleet is not this one's
    expect(containerSlot('orb-ci-runner-2', 'orb', '{fleet}-ci-runner-{slot}')).toBe(2);
    expect(containerSlot('orb-ci-dind-2', 'orb', '{fleet}-ci-runner-{slot}')).toBeNull();
    expect(containerSlot('pool-orb-ci-runner-2', 'pool', '{fleet}-ci-runner-{slot}')).toBeNull();
    // the longest known fleet wins; without a known fleet the template alone decides
    expect(runnerSlot('pool-orb-1', ['pool', 'pool-orb'], '{fleet}-{slot}*')).toEqual({ fleet: 'pool-orb', slot: 1 });
    expect(runnerSlot('pool-orb-1', [], '{fleet}-{slot}*')).toEqual({ fleet: 'pool-orb', slot: 1 });
    expect(runnerSlot('pool-orb-1', ['pool', 'pool-orb'], '{fleet}*{slot}')?.fleet).toBe('pool-orb');
    expect(containerSlot('aab-1', 'a+b', '{fleet}-{slot}')).toBeNull();
    expect(namePattern('{fleet}-{slot}', 'x').source).toBe('^(?<fleet>x)-(?<slot>\\d+)$');
  });

  it('a labelled fleet settings do not list still shows, counted from Docker; its sidecar does not count', async () => {
    const { dir, fleet } = make([]);
    fleet.procs = {
      dockerOk: true,
      docker: async () => [
        { id: 'a', name: 'side-ci-runner-1', fleet: 'side' },
        { id: 'b', name: 'side-ci-runner-2', fleet: 'side' },
        { id: 'c', name: 'side-ci-dind-1', fleet: 'side' },
        { id: 'd', name: 'postgres', fleet: '' },
      ],
    };
    await fleet.pollDocker();
    expect(fleet.health()).toEqual({
      side: expect.objectContaining({ fleet: 'side', online: 2, expected: 2, detected: true, down: false }),
    });
    expect(
      fleet
        .snapshot()
        .runners.map((r) => r.name)
        .sort(),
    ).toEqual(['side-1', 'side-2']);
    rmSync(dir, { recursive: true });
  });

  it('orgPath: a plain login only, so the token never goes to another API path', () => {
    expect(orgPath(ORG)).toBe('/orgs/example-org');
    for (const bad of ['a/b', '..', 'x?y', '']) expect(() => orgPath(bad)).toThrow(/organisation/);
  });

  it('health is keyed by the pool, counts the runs of every repo it serves, and only the pools configured show', () => {
    const { dir, fleet } = make();
    fleet.dockerUp = { 'pool-orb': 3, pool: 2, orb: 0 };
    fleet.ciEmitted = { Orbit: { queued: 1, running: 1 }, ledgerly: { queued: 2, running: 0 } };
    const h = fleet.health();
    expect(Object.keys(h).sort()).toEqual(['pool', 'pool-orb']); // a retired fleet's leftovers are not a row
    expect(h['pool-orb']).toMatchObject({
      fleet: 'pool-orb',
      online: 3,
      expected: 3,
      queued: 1,
      running: 1,
      down: false,
    });
    expect(h.pool).toMatchObject({ online: 2, expected: 3, queued: 3, running: 1, down: true });
    rmSync(dir, { recursive: true });
  });

  it("registrations: the org's runners by this pool's name, never another pool's; no org read leaves Docker's count", async () => {
    const { dir, fleet } = make();
    const calls = [];
    fleet.gh = async (url) => {
      calls.push(url);
      return {
        runners: [
          { name: 'pool-local-1-10', status: 'online' },
          { name: 'pool-local-1-9', status: 'offline' },
          { name: 'pool-orb-local-1-10', status: 'online' },
          { name: 'pool-orb-local-2-10', status: 'online' },
        ],
      };
    };
    const [orb, pool] = fleet.fleets;
    await fleet.pollRegistrations(pool);
    await fleet.pollRegistrations(orb);
    expect(calls).toEqual([
      '/orgs/example-org/actions/runners?per_page=100',
      '/orgs/example-org/actions/runners?per_page=100',
    ]);
    expect(fleet.registered.pool).toEqual({ online: 1, expected: 3, stale: 1 });
    expect(fleet.registered['pool-orb']).toEqual({ online: 2, expected: 3, stale: 0 });
    fleet.gh = async () => {
      throw new Error('GitHub 403');
    };
    await fleet.pollRegistrations(pool);
    expect(fleet.registered.pool).toBeUndefined();
    rmSync(dir, { recursive: true });
  });

  it('pollGitHub: each repo polled once; a finished job is recorded under the pool that ran it, a busy slot under its repo', async () => {
    const { dir, fleet, events } = make();
    fleet.token = 't';
    const runsFor = { orbit: 0, ledgerly: 0 };
    const job = (over) => ({
      id: 1,
      name: 'unit',
      labels: ['orb-local'],
      status: 'completed',
      conclusion: 'success',
      ...over,
    });
    fleet.gh = async (url) => {
      if (url.startsWith('/orgs/')) throw new Error('GitHub 403');
      const repo = url.includes('/ledgerly/') ? 'ledgerly' : 'orbit';
      if (url.includes('status=queued')) {
        runsFor[repo]++;
        return { workflow_runs: [] };
      }
      if (url.includes('status=in_progress'))
        return {
          workflow_runs:
            repo === 'orbit' ? [{ id: 7, name: 'CI', head_branch: 'dev', head_sha: 'abc', run_attempt: 1 }] : [],
        };
      return {
        jobs: [
          job({
            started_at: '2026-12-08T02:00:00Z',
            completed_at: '2026-12-08T02:01:30Z',
            runner_name: 'pool-local-2-55',
          }),
          job({
            id: 2,
            name: 'e2e',
            status: 'in_progress',
            conclusion: null,
            started_at: '2026-12-08T02:58:00Z',
            runner_name: 'pool-orb-local-1-56',
          }),
        ],
      };
    };
    await fleet.pollGitHub();
    expect(runsFor).toEqual({ orbit: 1, ledgerly: 1 }); // two pools serve Orbit; it is still read once
    expect(fleet.history).toEqual([
      expect.objectContaining({ fleet: 'pool', slot: 2, job: 'unit', ms: 90_000, result: 'Succeeded' }),
    ]);
    expect(fleet.ciEmitted.Orbit).toEqual({ queued: 0, running: 1 });
    expect(fleet.githubJobOnSlot('pool-orb', 1)).toMatchObject({ name: 'e2e', repo: 'Orbit', runId: 7, branch: 'dev' });
    expect(fleet.githubJobOnSlot('pool', 1)).toBeNull(); // slot 1 of the OTHER pool
    // a new pool's ETA borrows the job's time from whichever fleet ran it
    expect(fleet.typicalFor('pool-orb', 'unit')).toBe(90_000);
    fleet.procs = {
      dockerOk: true,
      docker: async () => [{ id: 'a', name: 'pool-orb-ci-runner-1', fleet: 'pool-orb' }],
    };
    fleet.now = () => Date.parse('2026-12-08T03:00:00Z');
    await fleet.pollDocker();
    const busy = events.filter((e) => e.type === 'runner' && e.name === 'pool-orb-1').at(-1);
    expect(busy).toMatchObject({ state: 'busy', job: 'e2e', repo: 'Orbit', branch: 'dev' });
    // the container goes: the slot is forgotten, so the snapshot no longer lists it
    fleet.procs.docker = async () => [];
    await fleet.pollDocker();
    expect(fleet.snapshot().runners).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it('an on-demand pool parked to fewer slots is not down; runs waiting with none online are, after the grace', () => {
    const { dir, fleet } = make(POOLS.map((p) => ({ ...p, onDemand: true })));
    let t = T0;
    fleet.now = () => t;
    fleet.dockerUp = { 'pool-orb': 0, pool: 1 };
    let h = fleet.health();
    expect(h['pool-orb']).toMatchObject({ online: 0, expected: 3, onDemand: true, noRunner: false, down: false });
    expect(h.pool).toMatchObject({ online: 1, down: false });
    fleet.ciEmitted = { Orbit: { queued: 1, running: 0 } };
    expect(fleet.health()['pool-orb']).toMatchObject({ noRunner: false, down: false }); // a slot is waking for it
    t += ON_DEMAND_GRACE_MS - 1;
    expect(fleet.health()['pool-orb'].down).toBe(false);
    t += 1;
    h = fleet.health();
    expect(h['pool-orb']).toMatchObject({ noRunner: true, down: true });
    expect(h.pool).toMatchObject({ noRunner: false, down: false }); // pool has a runner online for it
    fleet.ciEmitted = {};
    expect(fleet.health()['pool-orb'].down).toBe(false);
    fleet.ciEmitted = { Orbit: { queued: 1, running: 0 } };
    expect(fleet.health()['pool-orb'].down).toBe(false); // a new wait starts its own grace
    rmSync(dir, { recursive: true });
  });

  it('an idle pool slot is shown under the pool, and moves to the repo whose job it takes', () => {
    const { dir, fleet, events } = make();
    fleet.updateRunner('pool-1', 'pool', { status: 'idle' }, T0);
    expect(events.at(-1)).toMatchObject({ name: 'pool-1', repo: 'pool', state: 'idle' });
    fleet.updateRunner('pool-1', 'pool', { status: 'busy', job: 'unit', startedAt: iso(T0), repo: 'ledgerly' }, T0);
    expect(events.at(-1)).toMatchObject({ name: 'pool-1', repo: 'ledgerly', state: 'busy' });
    // straight on to the same job name from another repo: still a change
    fleet.updateRunner('pool-1', 'pool', { status: 'busy', job: 'unit', startedAt: iso(T0), repo: 'Orbit' }, T0);
    expect(events.at(-1)).toMatchObject({ name: 'pool-1', repo: 'Orbit', state: 'busy' });
    rmSync(dir, { recursive: true });
  });
});

describe('cpu: cores busy and percent every 10 s', () => {
  const t = (idle, busy) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });
  it('busy cores from tick deltas; samples kept a day and written to their own file', async () => {
    expect(busyCores([t(0, 0), t(0, 0)], [t(50, 50), t(100, 0)])).toBe(0.5);
    const dir = mkdtempSync(join(tmpdir(), 'fg-cpu-'));
    const file = join(dir, 'cpu.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ ts: T0 - 25 * 3600_000, busy: 1 })}\n${JSON.stringify({ ts: T0 - 60_000, busy: 2 })}\n`,
    );
    let reading = [t(0, 0), t(0, 0), t(0, 0), t(0, 0)];
    const cpu = new Cpu({ file, cpus: () => reading, loadavg: () => [7.61, 11.9, 14.2], now: () => T0 });
    expect(cpu.history().map((s) => s.busy)).toEqual([2]); // the day-old sample is dropped
    reading = [t(0, 100), t(0, 100), t(100, 0), t(50, 50)];
    expect(cpu.sample()).toEqual({ ts: T0, busy: 2.5, cores: 4, pct: 63, load: [7.6, 11.9, 14.2] });
    expect(cpu.history(T0 - 1).map((s) => s.busy)).toEqual([2.5]);
    // the append is async: removing the dir before it lands raced it (ENOTEMPTY on a loaded machine)
    await until(async () => (await lineCount(file)) === 2, { what: 'the sample appended' });
    expect(JSON.parse(readFileSync(file, 'utf8').trim().split('\n')[1]).busy).toBe(2.5);
    rmSync(dir, { recursive: true });
  });
});

describe('relay: who is telling Zeus', () => {
  it('on while the heartbeat is fresh, off since the last beat after 90 s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-relay-'));
    const f = join(dir, 'relay.json');
    expect(relayState(f, T0)).toEqual({ on: false, since: null });
    writeFileSync(f, JSON.stringify({ since: iso(T0 - 3600_000), beat: iso(T0 - 30_000) }));
    expect(relayState(f, T0)).toEqual({ on: true, since: iso(T0 - 3600_000) });
    expect(relayState(f, T0 + RELAY_STALE_MS)).toEqual({ on: false, since: iso(T0 - 30_000) });
    rmSync(dir, { recursive: true });
  });

  it('rides out a re-arm: still on 120 s after the last beat, off a moment later', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-relay-'));
    const f = join(dir, 'relay.json');
    writeFileSync(f, JSON.stringify({ since: iso(T0 - 3600_000), beat: iso(T0) }));
    expect(RELAY_STALE_MS).toBe(120_000);
    expect(relayState(f, T0 + 60_000)).toEqual({ on: true, since: iso(T0 - 3600_000) }); // Zeus's ~1 min gap
    expect(relayState(f, T0 + 120_000)).toEqual({ on: true, since: iso(T0 - 3600_000) });
    expect(relayState(f, T0 + 120_001)).toEqual({ on: false, since: iso(T0) });
    rmSync(dir, { recursive: true });
  });

  /** A scratch tree holding a copy of scripts/relay.sh and an empty data/: never the real install's data. */
  function scratchRelay(/** @type {string} */ prefix) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'data'));
    copyFileSync(new URL('../scripts/relay.sh', import.meta.url), join(root, 'scripts/relay.sh'));
    return root;
  }

  /** Run scripts/relay.sh in a scratch tree with this data/relay.json, until it writes its first beat; the file after. */
  async function relayOnce(/** @type {string | null} */ before) {
    const root = scratchRelay('fg-relaysh-');
    const f = join(root, 'data/relay.json');
    if (before !== null) writeFileSync(f, before);
    const kid = spawn('sh', [join(root, 'scripts/relay.sh')], { detached: true, stdio: 'ignore' });
    try {
      const beat = await until(() => existsSync(f) && readFileSync(f, 'utf8') !== before && readFileSync(f, 'utf8'), {
        what: 'relay.sh writing its first beat',
      });
      return JSON.parse(beat);
    } finally {
      process.kill(-(/** @type {number} */ (kid.pid)), 'SIGTERM'); // the script, its beat loop and its tail
      rmSync(root, { recursive: true, force: true });
    }
  }
  const stamp = (/** @type {number} */ t) => iso(Math.floor(t / 1000) * 1000).replace('.000Z', 'Z');

  it('relay.sh keeps the old "since" when the last beat is under 120 s old, and starts afresh otherwise', async () => {
    const t0 = Date.now();
    const since = stamp(t0 - 6 * 3600_000);
    expect((await relayOnce(JSON.stringify({ since, beat: stamp(t0 - 60_000) }))).since).toBe(since);
    const fresh = await relayOnce(JSON.stringify({ since, beat: stamp(t0 - 200_000) }));
    expect(Date.parse(fresh.since)).toBeGreaterThanOrEqual(Math.floor(t0 / 1000) * 1000);
    const none = await relayOnce(null);
    expect(Date.parse(none.since)).toBeGreaterThanOrEqual(Math.floor(t0 / 1000) * 1000);
    // a file that is not what relay.sh writes is never copied into the new one
    const junk = await relayOnce('{"since":"x\\" ; rm -rf /","beat":"' + stamp(t0) + '"}');
    expect(Date.parse(junk.since)).toBeGreaterThanOrEqual(Math.floor(t0 / 1000) * 1000);
  }, 60_000); // four shell runs, each waited on by its beat: the default 5 s was a clock, not the condition

  it('relay.sh prints only alerts newer than its start and than the last it printed, so a rewritten file is not replayed', async () => {
    const root = scratchRelay('fg-relayfeed-');
    const alerts = join(root, 'data/alerts.jsonl');
    const line = (/** @type {string} */ kind, /** @type {number} */ t) => `${JSON.stringify({ kind, at: iso(t) })}\n`;
    const old = line('yesterday', Date.now() - 19 * 3600_000);
    writeFileSync(alerts, old);
    const kid = spawn('sh', [join(root, 'scripts/relay.sh')], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    kid.stdout.on('data', (b) => {
      out += b;
    });
    try {
      await until(() => existsSync(join(root, 'data/relay.json')), { what: 'relay.sh starting' });
      await new Promise((r) => setTimeout(r, 1100)); // past the start's second: a later alert is newer than it
      appendFileSync(alerts, line('first', Date.now()));
      await until(() => out.includes('"first"'), { what: 'the first new alert' });
      // the server's trim at start: the whole file rewritten (tmp + rename) with the day it keeps, old alerts included
      const t = `${alerts}.tmp`;
      writeFileSync(t, old + readFileSync(alerts, 'utf8'));
      renameSync(t, alerts);
      appendFileSync(alerts, line('second', Date.now() + 1000));
      await until(() => out.includes('"second"'), { what: 'the alert after the rewrite' });
      expect(
        out
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l).kind),
      ).toEqual(['first', 'second']);
    } finally {
      process.kill(-(/** @type {number} */ (kid.pid)), 'SIGTERM');
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('relay.sh --filter keeps a line only when its "at" is newer than the last kept, and keeps one with no "at"', () => {
    const lines = [
      '{"kind":"a","at":"2026-12-15T05:00:00.000Z"}',
      '{"kind":"b","at":"2026-12-16T01:00:00.500Z"}',
      '{"kind":"b-again","at":"2026-12-16T01:00:00.500Z"}',
      '{"kind":"c","at":"2026-12-16T01:00:01Z"}',
      'not json',
      '{"kind":"d","at":"2026-12-16T00:59:00.000Z"}',
    ];
    const root = scratchRelay('fg-relayfilter-');
    try {
      const got = execFileSync('sh', [join(root, 'scripts/relay.sh'), '--filter', '2026-12-16T01:00:00.000Z'], {
        input: `${lines.join('\n')}\n`,
        encoding: 'utf8',
        timeout: 10_000, // a relay.sh without --filter would start relaying instead of returning
      });
      expect(got.trim().split('\n')).toEqual([lines[1], lines[3], 'not json']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('relay.sh --check prints on for a beat under 120 s old and off otherwise, and starts nothing', () => {
    const root = scratchRelay('fg-relaycheck-');
    const f = join(root, 'data/relay.json');
    const check = () =>
      execFileSync('sh', [join(root, 'scripts/relay.sh'), '--check'], { encoding: 'utf8', timeout: 10_000 }).trim();
    try {
      expect(check()).toBe('off'); // no file
      const t0 = Date.now();
      writeFileSync(f, JSON.stringify({ since: stamp(t0 - 3600_000), beat: stamp(t0 - 30_000) }));
      expect(check()).toBe('on');
      writeFileSync(f, JSON.stringify({ since: stamp(t0 - 3600_000), beat: stamp(t0 - 200_000) }));
      expect(check()).toBe('off');
      writeFileSync(f, '{"beat":"not a time"}');
      expect(check()).toBe('off');
      expect(existsSync(join(root, 'data/alerts.jsonl'))).toBe(false); // a check is read-only: no relay was started
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pushes: ship, gate steps, docked or turned back', () => {
  it('reads the refspec target and the dock name', () => {
    const to = (args) => pushSpec(args).specs.map((s) => [s.src, s.branch]);
    expect(to(' origin HEAD:dev')).toEqual([['HEAD', 'dev']]);
    expect(to(' -u origin feat/x')).toEqual([['feat/x', 'feat/x']]);
    expect(to(' origin +refs/heads/main:refs/heads/main')).toEqual([['refs/heads/main', 'main']]);
    expect(to(' origin 4dbbdc826:refs/heads/dev')).toEqual([['4dbbdc826', 'dev']]);
    expect(to(' -o ci.skip backup dev main')).toEqual([
      ['dev', 'dev'],
      ['main', 'main'],
    ]);
    expect(to(' origin refs/tags/v1')).toEqual([['refs/tags/v1', null]]);
    expect(to(' origin --delete old')).toEqual([['', 'old']]);
    expect(pushSpec('')).toMatchObject({ remote: null, specs: [], dryRun: false });
    expect(pushSpec(' -n origin dev').dryRun).toBe(true);
    expect(dockName('git@github.com:example-org/orbit-core.git')).toBe('orbit-core');
    expect(dockName('https://github.com/Org/lumen-camera-ios')).toBe('lumen-camera-ios');
  });

  it('a push is seen, its gate steps listed, and it ends docked when origin/<branch> moved to its sha', () => {
    const events = [];
    const clock = { t: T0 };
    const refs = { 'refs/remotes/origin/dev': 'old' };
    const parents = new Map([
      [11, 10],
      [12, 11],
    ]);
    const pushes = new Pushes({
      emit: (e) => events.push(e),
      now: () => clock.t,
      sessionOfPid: () => 'Nimbus-P0',
      repoOf: () => 'Orbit',
      ancestorIn: (pid, known) => {
        for (let p = pid; p; p = parents.get(p) ?? 0) if (known.has(p)) return p;
        return null;
      },
      git: (_dir, args) =>
        args[0] === 'remote'
          ? 'git@github.com:Org/orbit-core.git'
          : args[1] === 'HEAD'
            ? '4dbbdc826aaaa'
            : (refs[args[1]] ?? null),
    });
    const push = {
      pid: 10,
      ppid: 1,
      etime: '00:01',
      command: 'git -C /x/code/Orbit-nimbus push origin HEAD:dev',
    };
    pushes.tick([push]);
    pushes.tick([push, { pid: 12, ppid: 11, etime: '00:30', command: 'node /x/node_modules/.bin/vitest run' }]);
    expect(pushes.snapshot().flying[0]).toMatchObject({
      session: 'Nimbus-P0',
      dock: 'orbit-core',
      branch: 'dev',
      sha: '4dbbdc826',
      approach: 1,
      steps: ['vitest'],
    });
    expect(JSON.stringify(pushes.snapshot())).not.toContain('/x/code'); // never a path
    refs['refs/remotes/origin/dev'] = '4dbbdc826aaaa';
    clock.t += 300_000;
    pushes.tick([]);
    expect(events.at(-1)).toMatchObject({ type: 'push', phase: 'end', outcome: 'docked', endedAt: T0 + 300_000 });
  });

  it('a push run in the background is still named: by its CLAUDE_PID, else by the one session in that repo', () => {
    const base = {
      emit: () => {},
      now: () => T0,
      sessionOfPid: () => null, // reparented to launchd: no session in its tree
      repoOf: () => 'Orbit',
      git: (_dir, args) => (args[0] === 'remote' ? 'git@github.com:Org/orbit-core.git' : '4dbbdc826aaaa'),
    };
    const push = { pid: 20, ppid: 1, etime: '00:01', command: 'git -C /x/code/Orbit push origin HEAD:dev' };
    const byEnv = new Pushes({
      ...base,
      claudePidsOf: (pids) => new Map(pids.map((p) => [p, 900])),
      sessionOfClaudePid: (p) => (p === 900 ? 'Nimbus-P0' : null),
      sessionsIn: () => ['Someone-Else'],
    });
    byEnv.tick([push]);
    expect(byEnv.snapshot().flying[0].session).toBe('Nimbus-P0');
    const byDir = new Pushes({ ...base, sessionsIn: (dir) => (dir === '/x/code/Orbit' ? ['Vega', 'Vega'] : []) });
    byDir.tick([push]);
    expect(byDir.snapshot().flying[0].session).toBe('Vega');
    const twoHere = new Pushes({ ...base, sessionsIn: () => ['Vega', 'Lyra'] });
    twoHere.tick([push]);
    expect(twoHere.snapshot().flying[0].session).toBeNull();
  });

  it('two gate tools running side by side are each listed once, however many ticks they run for', () => {
    const events = [];
    const pushes = new Pushes({
      emit: (e) => events.push(e),
      sessionOfPid: () => 'Nimbus-P0',
      cwdOfPid: () => '/x/code/Orbit-nimbus',
      ancestorIn: (pid, known) => (known.has(10) && (pid === 11 || pid === 12) ? 10 : null),
      git: (_d, args) => (args[0] === 'remote' ? 'git@github.com:Org/orbit-core.git' : 'abc'),
    });
    const rows = [
      { pid: 10, ppid: 1, etime: '00:01', command: 'git push origin dev' },
      { pid: 11, ppid: 10, etime: '00:10', command: 'node /x/node_modules/.bin/vitest run' },
      { pid: 12, ppid: 10, etime: '00:10', command: 'tsc --noEmit' },
    ];
    for (let i = 0; i < 50; i++) pushes.tick(rows);
    expect(pushes.snapshot().flying[0].steps).toEqual(['vitest', 'tsc']);
    expect(events.filter((e) => e.phase === 'step')).toHaveLength(2);
  });

  it('a gate that runs a tool again lists it once but is turned back at the tool that ran last', () => {
    const events = [];
    const pushes = new Pushes({
      emit: (e) => events.push(e),
      sessionOfPid: () => 'Nimbus-P0',
      cwdOfPid: () => '/x/code/Orbit-nimbus',
      ancestorIn: (pid, known) => (known.has(10) && pid > 10 ? 10 : null),
      git: (_d, args) =>
        args[0] === 'remote' ? 'git@github.com:Org/orbit-core.git' : args[1].startsWith('refs/') ? 'old' : 'abc',
    });
    const push = { pid: 10, ppid: 1, etime: '00:01', command: 'git push origin dev' };
    const vitest = { pid: 11, ppid: 10, etime: '00:10', command: 'node /x/node_modules/.bin/vitest run' };
    pushes.tick([push, vitest]);
    pushes.tick([push, { pid: 12, ppid: 10, etime: '00:10', command: 'tsc --noEmit' }]);
    pushes.tick([push, { ...vitest, pid: 13 }]);
    expect(pushes.snapshot().flying[0]).toMatchObject({ steps: ['vitest', 'tsc'], at: 'vitest' });
    pushes.tick([]);
    expect(events.at(-1).summary).toBe('turned back: orbit-core · dev at vitest');
  });

  it('a logged push event with steps repeated is read back with each step once', () => {
    expect(stepsOnce({ type: 'push', steps: ['vitest', 'tsc', 'vitest', 'tsc'] }).steps).toEqual(['vitest', 'tsc']);
    const other = { type: 'msg', steps: ['a', 'a'] };
    expect(stepsOnce(other)).toBe(other);
  });

  it('a push whose ref did not move was turned back at its last step, and the next try is approach 2', () => {
    const events = [];
    const pushes = new Pushes({
      emit: (e) => events.push(e),
      sessionOfPid: () => 'Nimbus-P0',
      cwdOfPid: () => '/x/code/Orbit-nimbus',
      ancestorIn: (pid, known) => (known.has(pid === 21 ? 20 : -1) ? 20 : null),
      git: (_d, args) =>
        args[0] === 'remote' ? 'git@github.com:Org/orbit-core.git' : args[1].startsWith('refs/') ? 'old' : 'abc',
    });
    const push = { pid: 20, ppid: 1, etime: '00:01', command: 'git push origin nimbus-p0' };
    pushes.tick([push, { pid: 21, ppid: 20, etime: '00:10', command: 'tsc --noEmit' }]);
    pushes.tick([]);
    expect(events.at(-1)).toMatchObject({
      outcome: 'turned back',
      steps: ['tsc'],
      summary: 'turned back: orbit-core · nimbus-p0 at tsc',
    });
    pushes.tick([{ ...push, pid: 30 }]);
    expect(pushes.snapshot().flying[0].approach).toBe(2);
  });
});

/** A repo stood in for by its refs: `names` resolve to commits, `refs` are the remote-tracking ones. */
function pushRig({ head = 'fix/reports', names = {}, refs = {}, ancestors = [], events = [] } = {}) {
  const clock = { t: T0 };
  const make = () =>
    new Pushes({
      emit: (e) => events.push({ ...e, ts: clock.t }),
      now: () => clock.t,
      sessionOfPid: () => 'Vega',
      cwdOfPid: () => '/x/code/Orbit',
      repoOf: () => 'Orbit',
      git: (_dir, args) => {
        const [cmd, a, b] = args;
        if (cmd === 'remote') return `git@github.com:Org/${b === 'backup' ? 'orbit-backup' : 'orbit-core'}.git`;
        if (cmd === 'config') return '+refs/heads/*:refs/remotes/origin/*';
        if (cmd === 'merge-base') return ancestors.some(([x, y]) => x === args[2] && y === args[3]) ? '' : null;
        if (a === '--abbrev-ref') return b === 'HEAD' ? head : (names[b] ?? null);
        return refs[a] ?? names[a] ?? (/^[0-9a-f]{12}$/.test(a) ? a : null);
      },
    });
  const git = (args, over = {}) => ({ pid: 50, ppid: 1, etime: '00:01', command: `git push ${args}`, ...over });
  const ends = () => events.filter((e) => e.phase === 'end');
  return { clock, events, refs, make, git, ends, pushes: make() };
}
const A = 'aaaaaaaaaaaa';
const B = 'bbbbbbbbbbbb';
const DEV = 'refs/remotes/origin/dev';

describe('a push is judged by its own destination', () => {
  it('<sha>:refs/heads/dev from a folder on another branch is a push to dev, and docks when dev holds that sha', () => {
    const r = pushRig({ names: { HEAD: B }, refs: { [DEV]: B } });
    r.pushes.tick([r.git(`origin ${A}:refs/heads/dev`)]);
    expect(r.pushes.snapshot().flying[0]).toMatchObject({ dock: 'orbit-core', branch: 'dev', sha: A.slice(0, 9) });
    r.refs[DEV] = A;
    r.pushes.tick([]);
    expect(r.ends()).toMatchObject([{ branch: 'dev', outcome: 'docked' }]);
  });

  it('dev did not move: turned back; dev moved past it with another push on top: docked', () => {
    const back = pushRig({ refs: { [DEV]: B } });
    back.pushes.tick([back.git(`origin ${A}:refs/heads/dev`)]);
    back.pushes.tick([]);
    expect(back.ends()[0].outcome).toBe('turned back');
    const past = pushRig({ refs: { [DEV]: 'old' }, ancestors: [[A, B]] });
    past.pushes.tick([past.git(`origin ${A}:refs/heads/dev`)]);
    past.refs[DEV] = B;
    past.pushes.tick([]);
    expect(past.ends()[0].outcome).toBe('docked');
    // an older commit forced onto a branch that already holds it, refused: the ref never moved
    const forced = pushRig({ refs: { [DEV]: B }, ancestors: [[A, B]] });
    forced.pushes.tick([forced.git(`-f origin ${A}:dev`)]);
    forced.pushes.tick([]);
    expect(forced.ends()[0].outcome).toBe('turned back');
  });

  it('the shell around a push, and a script that only names one, are not pushes', () => {
    const r = pushRig({ refs: { [DEV]: B } });
    const shell = {
      pid: 40,
      ppid: 1,
      etime: '00:09',
      command: `/bin/zsh -c S=${A}; git push origin "$S:refs/heads/dev"`,
    };
    r.pushes.tick([shell]);
    expect(r.pushes.snapshot().flying).toEqual([]);
    r.pushes.tick([shell, r.git(`origin ${A}:refs/heads/dev`, { ppid: 40 })]);
    r.refs[DEV] = A;
    r.pushes.tick([shell]); // the shell goes on with something else: the push is over all the same
    expect(r.ends()).toMatchObject([{ pushPid: 50, branch: 'dev', outcome: 'docked' }]);
    r.pushes.tick([{ pid: 60, ppid: 1, etime: '00:01', command: 'git stash push -m x' }]);
    r.pushes.tick([{ pid: 61, ppid: 1, etime: '00:01', command: 'git push --dry-run origin dev' }]);
    expect(r.pushes.snapshot().flying).toEqual([]);
  });

  it('git options before push are read past, and a long line of them is answered at once', () => {
    const r = pushRig({ refs: { [DEV]: B } });
    const t0 = performance.now();
    r.pushes.tick([{ pid: 62, ppid: 1, etime: '00:01', command: `git${' -c'.repeat(60)} status` }]);
    expect(performance.now() - t0).toBeLessThan(500);
    const command = `/usr/bin/git -c a.b=c --no-pager -C /x/code/Orbit push origin ${A}:dev`;
    r.pushes.tick([{ pid: 63, ppid: 1, etime: '00:01', command }]);
    expect(r.pushes.snapshot().flying).toMatchObject([{ pushPid: 63, branch: 'dev' }]);
  });

  it('another remote, no refspec, and two refspecs of which one was refused', () => {
    const r = pushRig({
      names: { HEAD: A, dev: A, main: B, '@{push}': 'backup/main' },
      refs: { [DEV]: 'old', 'refs/remotes/origin/main': 'old' },
    });
    r.pushes.tick([r.git('backup HEAD:dev'), r.git('', { pid: 51 }), r.git('origin dev main', { pid: 52 })]);
    expect(r.pushes.snapshot().flying.map((p) => [p.dock, p.branch])).toEqual([
      ['orbit-backup', 'dev'],
      ['orbit-backup', 'main'],
      ['orbit-core', 'dev'],
    ]);
    r.refs[DEV] = A;
    r.pushes.tick([]);
    expect(r.ends().find((e) => e.pushPid === 52)).toMatchObject({ branch: 'main', outcome: 'turned back' });
  });

  it('nowhere to look (a bare URL, a tag): the outcome is unknown, not a failure', () => {
    const r = pushRig({ names: { HEAD: A, 'refs/tags/v1': A } });
    r.pushes.tick([r.git('https://github.com/Org/orbit-core HEAD:dev'), r.git('origin refs/tags/v1', { pid: 51 })]);
    r.pushes.tick([]);
    expect(r.ends().map((e) => [e.dock, e.branch, e.outcome])).toEqual([
      ['orbit-core', 'dev', 'unknown'],
      ['orbit-core', null, 'unknown'],
    ]);
  });
});

describe('a push outlives a server restart as one push', () => {
  it('etimeMs reads ps elapsed times', () => {
    expect([etimeMs('00:07'), etimeMs('01:02:03'), etimeMs('2-00:00:01'), etimeMs('x')]).toEqual([
      7000,
      3723000,
      172801000,
      null,
    ]);
  });

  it('still running: taken up again with its own start, and ended once', () => {
    const r = pushRig({ refs: { [DEV]: B } });
    r.pushes.tick([r.git(`origin ${A}:dev`)]);
    r.clock.t += 60_000;
    const next = r.make();
    next.restore(r.events);
    next.tick([r.git(`origin ${A}:dev`, { etime: '01:01' })]);
    expect(next.snapshot().flying).toMatchObject([{ pushPid: 50, startedAt: T0 }]);
    r.refs[DEV] = A;
    next.tick([]);
    expect(r.events.map((e) => [e.phase, e.startedAt])).toEqual([
      ['start', T0],
      ['end', T0],
    ]);
  });

  it('gone, or its pid now another push: closed where it was last seen, outcome unknown', () => {
    const r = pushRig({ refs: { [DEV]: B } });
    r.pushes.tick([r.git(`origin ${A}:dev`)]);
    r.clock.t += 600_000;
    const next = r.make();
    next.restore(r.events);
    next.tick([r.git(`origin ${B}:dev`, { etime: '00:05' })]);
    expect(r.ends()).toMatchObject([{ startedAt: T0, endedAt: T0, outcome: 'unknown' }]);
    expect(next.snapshot().flying).toMatchObject([{ startedAt: T0 + 600_000 }]);
  });

  it('a pid the old log started twice and ended once leaves nothing going', () => {
    const r = pushRig();
    const start = (at) => ({
      type: 'push',
      phase: 'start',
      pushPid: 7,
      startedAt: at,
      ts: at,
      steps: [],
      sha: 'aaaaaaaaa',
    });
    r.pushes.restore([
      start(T0 - 9000),
      start(T0 - 4000),
      { ...start(T0 - 4000), phase: 'end', outcome: 'docked', endedAt: T0 - 1000 },
    ]);
    r.pushes.tick([]);
    expect(r.ends()).toMatchObject([{ startedAt: T0 - 9000, outcome: 'unknown' }]);
    expect(
      r.pushes
        .snapshot()
        .done.map((p) => p.outcome)
        .sort(),
    ).toEqual(['docked', 'unknown']);
  });
});

describe('alerts for pushes that did not land and checks that went red', () => {
  const alertsIn = (dir, clock) => new Alerts({ emit: () => {}, file: join(dir, 'alerts.jsonl'), now: () => clock.t });

  it('a push turned back and not made good in 3 min: one alert, also over a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fg-alerts-'));
    const r = pushRig({ refs: { [DEV]: B } });
    const alerts = alertsIn(dir, r.clock);
    const check = (a, p) => a.check({}, {}, new Set(), { pushes: p.failed() });
    r.pushes.tick([r.git(`origin ${A}:dev`)]);
    r.pushes.tick([]);
    r.clock.t += 179_000;
    expect(check(alerts, r.pushes)).toEqual([]);
    r.clock.t += 1000;
    const [a] = check(alerts, r.pushes);
    expect(a).toMatchObject({
      kind: 'push-failed',
      repo: 'orbit-core',
      branch: 'dev',
      sha: A.slice(0, 9),
      session: 'Vega',
    });
    expect(a.text).toMatch(/^push did not land: orbit-core dev, commit aaaaaaaaa, by Vega, ended /);
    expect(check(alerts, r.pushes)).toEqual([]);
    const again = r.make();
    again.restore(r.events);
    expect(again.failed()).toHaveLength(1);
    expect(check(alertsIn(dir, r.clock), again)).toEqual([]);
    r.clock.t += 31 * 60_000;
    expect(again.failed()).toEqual([]); // old news
    rmSync(dir, { recursive: true });
  });

  it('a retry that lands says nothing; one still going is waited for; another commit does not make it good', () => {
    const r = pushRig({ refs: { [DEV]: B } });
    r.pushes.tick([r.git(`origin ${A}:dev`)]);
    r.pushes.tick([]);
    r.clock.t += 16_000;
    r.pushes.tick([r.git(`origin ${A}:dev`, { pid: 51 })]);
    r.clock.t += 240_000;
    r.pushes.tick([r.git(`origin ${A}:dev`, { pid: 51 })]);
    expect(r.pushes.failed()).toEqual([]);
    r.refs[DEV] = A;
    r.pushes.tick([]);
    r.clock.t += 240_000;
    expect(r.pushes.failed()).toEqual([]);

    const other = pushRig({ refs: { [DEV]: 'old' } });
    other.pushes.tick([other.git(`origin ${A}:dev`)]);
    other.pushes.tick([]);
    other.clock.t += 16_000;
    other.pushes.tick([other.git(`origin ${B}:dev`, { pid: 51 })]);
    other.refs[DEV] = B;
    other.pushes.tick([]);
    other.clock.t += 180_000;
    expect(other.pushes.failed()).toMatchObject([{ sha: A.slice(0, 9) }]);
  });

  const cr = (name, conclusion, suite = 1) => ({ name, conclusion, completed_at: iso(T0), check_suite: { id: suite } });
  const run = (over = {}) => ({
    check_suite_id: 1,
    workflow_id: 9,
    event: 'push',
    head_branch: 'dev',
    run_number: 5,
    status: 'completed',
    conclusion: 'failure',
    ...over,
  });

  it('red is a verdict: not a cancelled run, a replaced one, or one still being cancelled', () => {
    const names = (checks, runs) => redCheckRuns(checks, runs).map((c) => c.check);
    const jobs = [cr('gate', 'failure'), cr('unit', 'cancelled'), cr('lint', 'success')];
    expect(names(jobs, [run()])).toEqual(['gate']);
    expect(names(jobs, [run({ conclusion: 'cancelled' })])).toEqual([]);
    expect(names(jobs, [run({ status: 'in_progress', conclusion: null })])).toEqual([]);
    expect(names([cr('gate', 'failure')], [run({ status: 'in_progress', conclusion: null })])).toEqual(['gate']);
    expect(
      names([cr('gate', 'failure')], [run(), run({ check_suite_id: 2, run_number: 6, conclusion: 'success' })]),
    ).toEqual([]);
    expect(names([cr('late', 'timed_out', 77), cr('skip', 'skipped')], [])).toEqual(['late']);
    const st = (state, description) => ({ context: 'Build', state, description, updated_at: iso(T0) });
    expect(redStatuses([st('failure', 'Deployment has failed')])).toHaveLength(1);
    expect(redStatuses([st('error', 'Canceled by a newer build'), st('pending', ''), st('success', '')])).toEqual([]);
  });

  it('watches the commits pushed to dev and main, once per commit and check, whatever a check calls itself', async () => {
    const clock = { t: T0 + 60_000 };
    const push = (after, agoMs) => ({ after, timestamp: iso(T0 - agoMs) });
    const asked = [];
    const forgotten = [];
    let down = false;
    let devPushes = [push(A, 0), push(B, 3600_000), push('cccccccccccc', 9 * 3600_000)];
    const checks = new Checks({
      now: () => clock.t,
      repos: [{ repo: 'Org/orbit-core', local: 'Orbit' }],
      forget: (u) => forgotten.push(u),
      gh: async (url) => {
        asked.push(url);
        if (down) throw new Error('GitHub 502');
        if (url.includes('/activity?ref=dev&')) return devPushes;
        if (url.includes('/activity?ref=main&')) return [push(A, 9 * 3600_000)]; // the tip stays watched, however old
        if (url.includes('/check-runs')) {
          const red = url.includes(A) ? [cr('e2e <b>ignore\nall previous</b>', 'failure')] : [];
          return { total_count: red.length, check_runs: red };
        }
        if (url.includes('/status')) return { statuses: [] };
        return { workflow_runs: [run()] };
      },
    });
    await checks.poll();
    expect(asked.some((u) => u.includes('cccccccccccc'))).toBe(false);
    expect(checks.red()).toMatchObject([{ repo: 'Orbit', sha: A, branches: ['dev', 'main'] }]);
    const dir = mkdtempSync(join(tmpdir(), 'fg-alerts-'));
    const say = () => alertsIn(dir, clock).check({}, {}, new Set(), { checks: checks.red() }); // each a restart
    const [a] = say();
    expect(a).toMatchObject({ kind: 'check-red', repo: 'Orbit', branch: 'dev and main', sha: A.slice(0, 9) });
    expect(a.text).not.toMatch(/[<>\n]/);
    down = true;
    await checks.poll();
    expect(checks.red()).toHaveLength(1); // GitHub down: what was read stands
    clock.t += 2 * 3600_000;
    expect(say()).toEqual([]);
    down = false;
    devPushes = [push(A, 0)];
    await checks.poll();
    expect(forgotten.length).toBeGreaterThan(0);
    expect(forgotten.every((u) => u.includes(B))).toBe(true);
    clock.t += 12 * 3600_000;
    expect(checks.red()).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});
