import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  answers,
  barDetail,
  boxHistory,
  CARD_IDS,
  ciSummary,
  cpuRuns,
  cpuSummary,
  DEFAULT_EST_MIN,
  dayText,
  diskReading,
  dropCard,
  fleetChip,
  fleetDown,
  fleetJobs,
  fmtDuration,
  inLineDuring,
  isDown,
  keepLabels,
  laneCountChanges,
  laneTracks,
  lockSummary,
  money,
  moneyCard,
  moveCard,
  nearestRect,
  onlineLabel,
  outageLabel,
  ownerColour,
  packRows,
  pct,
  plan,
  powerCard,
  pushLanes,
  pushSummary,
  queueOf,
  readCardPrefs,
  sinceText,
  spanText,
  testSummary,
  textPx,
  timeText,
  watcherPrompt,
  wattsTop,
  zoneText,
} from '../web/ci-model.mjs';

// B live, the pure part: blocks on one axis from the watcher's events and state.
const NOW = Date.UTC(2026, 11, 8, 3, 30);
const iso = (t) => new Date(t).toISOString();
const min = (n) => n * 60_000;
const fmtTime = (t) => iso(t).slice(11, 16);

describe('the test box lanes, past and planned', () => {
  it('each take is one block; a new holder closes it; a free lane with someone in line is its own red block', () => {
    const t1 = NOW - min(90);
    const events = [
      {
        ts: t1,
        lanes: [
          { lane: 1, held: true, holder: 'Robin', takenAt: iso(t1) },
          { lane: 2, held: false },
        ],
      },
      {
        ts: t1 + min(5),
        lanes: [
          { lane: 1, held: true, holder: 'Robin', takenAt: iso(t1) },
          { lane: 2, held: false },
        ],
      },
      {
        ts: t1 + min(30),
        lanes: [
          { lane: 1, held: false, waitingSince: iso(t1 + min(30)) },
          { lane: 2, held: true, holder: 'Nimbus-P0', takenAt: iso(t1 + min(29)) },
        ],
      },
      {
        ts: t1 + min(40),
        lanes: [
          { lane: 1, held: true, holder: 'Lumen-Rebuild', takenAt: iso(t1 + min(40)), estimateMin: 45 },
          { lane: 2, held: false, released: { holder: 'Nimbus-P0', at: iso(t1 + min(39)) } },
        ],
      },
    ];
    const h = boxHistory(events, null, NOW);
    expect(h[1].map((b) => [b.kind, b.who, b.from, b.to, b.open])).toEqual([
      ['held', 'Robin', t1, t1 + min(30), false], // a rewrite with the same take is the same block
      ['free-wait', undefined, t1 + min(30), t1 + min(40), false],
      ['held', 'Lumen-Rebuild', t1 + min(40), NOW, true],
    ]);
    expect(h[2].map((b) => [b.kind, b.who, b.open])).toEqual([
      ['held', 'Nimbus-P0', false],
      ['released', 'Nimbus-P0', true],
    ]);
  });

  it('a holder logged as "HELD by X" before the parse fix reads as X', () => {
    const h = boxHistory(
      [{ ts: NOW - min(5), lanes: [{ lane: 1, held: true, holder: 'HELD by Robin', takenAt: iso(NOW - min(5)) }] }],
      null,
      NOW,
    );
    expect(h[1][0].who).toBe('Robin');
  });

  it('the old one-lock shape reads as lane 1', () => {
    const h = boxHistory([{ ts: NOW - min(10), lock: { holder: 'zeus', takenAt: iso(NOW - min(10)) } }], null, NOW);
    expect(h[1]).toMatchObject([{ kind: 'held', who: 'zeus', open: true }]);
    expect(h[2]).toBeUndefined(); // the one-lock shape had one lane: there is no lane 2 to draw
  });

  it('plans: each holder to its estimate, then the queue into whichever lane frees first; no estimate is a guess', () => {
    const box = {
      lanes: [
        { lane: 1, held: true, holder: 'A', takenAt: iso(NOW - min(10)), estimateMin: 30 }, // free at +20
        { lane: 2, held: true, holder: 'B', takenAt: iso(NOW - min(5)), estimateMin: 10 }, // free at +5
      ],
      queue: [
        { session: 'A', estimateMin: 99 }, // a holder is never also planned as waiting
        { session: 'C', estimateMin: 30 },
        { session: 'D' },
      ],
    };
    const p = plan(box, NOW);
    expect(p[1]).toEqual([
      { who: 'A', from: NOW, to: NOW + min(20), guess: false },
      { who: 'D', from: NOW + min(20), to: NOW + min(20 + DEFAULT_EST_MIN), guess: true },
    ]);
    expect(p[2]).toEqual([
      { who: 'B', from: NOW, to: NOW + min(5), guess: false },
      { who: 'C', from: NOW + min(5), to: NOW + min(35), guess: false },
    ]);
  });
});

describe('runner fleets and pushes', () => {
  it('a fleet or repo named like a built-in object key is just a name (no crash, no prototype write)', () => {
    const s = (n) => iso(NOW - min(n));
    for (const fleet of ['__proto__', 'constructor', 'toString']) {
      const j = fleetJobs(
        [{ ts: NOW - min(9), name: `${fleet}-1`, fleet, state: 'busy', job: 'unit', startedAt: s(9) }],
        [],
        NOW,
      );
      expect(Object.keys(j)).toEqual([fleet]);
      expect(j[fleet].map((x) => x.job)).toEqual(['unit']);
      const down = { [fleet]: { online: 0, expected: 1, queued: 1, noRunner: true } };
      const d = fleetDown(
        [{ ts: NOW - min(9), fleets: JSON.parse(JSON.stringify(down)) }],
        JSON.parse(JSON.stringify(down)),
        NOW,
      );
      expect(d[fleet]).toHaveLength(1);
    }
    expect(/** @type {any} */ ({}).unit).toBeUndefined();
  });
  it('jobs from runner events; overlapping jobs get their own rows; a still-busy runner is open', () => {
    const s = (n) => iso(NOW - min(n));
    const ev = [
      { ts: NOW - min(60), name: 'orb-1', state: 'busy', job: 'unit', startedAt: s(60) },
      { ts: NOW - min(55), name: 'orb-2', state: 'busy', job: 'e2e', startedAt: s(55), branch: 'dev' },
      { ts: NOW - min(50), name: 'orb-1', state: 'idle' },
      { ts: NOW - min(40), name: 'orb-1', state: 'busy', job: 'lint', startedAt: s(40) },
    ];
    const j = fleetJobs(ev, [{ name: 'orb-1', state: 'busy', job: 'lint', startedAt: s(40) }], NOW).orb;
    expect(j.map((x) => [x.runner, x.job, x.row, x.open])).toEqual([
      ['orb-1', 'unit', 0, false],
      ['orb-2', 'e2e', 1, true], // never ended: still open at the end of history
      ['orb-1', 'lint', 0, true],
    ]);
    expect(j[1].branch).toBe('dev');
  });

  it("isDown: the server's down when it says; older events read against the running containers", () => {
    expect(isDown({ online: 6, expected: 6, stale: 5, down: false })).toBe(false);
    expect(isDown({ online: 3, expected: 4, stale: 0, down: true })).toBe(true);
    // before `down`: expected counted dead registrations (ledgerly after its restart, 4 of 8)
    expect(isDown({ online: 4, expected: 8, docker: 4, noRunner: false })).toBe(false);
    expect(isDown({ online: 0, expected: 4, docker: 0, noRunner: false })).toBe(true); // the real outage
    expect(isDown({ online: 2, expected: 4, docker: 4, noRunner: false })).toBe(true);
    expect(isDown({ online: 0, expected: 0, docker: 0, queued: 1, noRunner: true })).toBe(true);
    expect(isDown(null)).toBe(false);
    expect(onlineLabel({ online: 6, expected: 6, stale: 5 })).toBe('6 / 6 online · 5 stale');
    expect(onlineLabel({ online: 3, expected: 4, stale: 0 })).toBe('3 / 4 online');
    // an on-demand pool's slot between two jobs is not a lost one, unless the pool is down
    const pool = { online: 4, expected: 6, stale: 0, onDemand: true, down: false };
    expect(onlineLabel(pool)).toBe('4 / 6 online · 2 between jobs');
    expect(onlineLabel({ ...pool, online: 6 })).toBe('6 / 6 online');
    expect(onlineLabel({ ...pool, online: 7 })).toBe('7 / 6 online');
    expect(onlineLabel({ ...pool, online: 0, noRunner: true, down: true })).toBe('0 / 6 online');
  });

  it('a slot re-registering between jobs is not an outage; a longer offline spell or a stranded queue is', () => {
    const ok = { online: 6, expected: 6, stale: 0, down: false };
    const gap = { online: 5, expected: 6, stale: 0, down: true };
    const d = fleetDown(
      [
        { ts: NOW - min(30), fleets: { Orbit: gap } },
        { ts: NOW - min(30) + 20_000, fleets: { Orbit: ok } }, // 20 s: a slot between jobs
        { ts: NOW - min(20), fleets: { Orbit: gap } },
        { ts: NOW - min(17), fleets: { Orbit: ok } }, // 3 min: down for real
        {
          ts: NOW - min(10),
          fleets: { Orbit: { online: 0, expected: 6, queued: 1, noRunner: true, down: true } },
        },
        { ts: NOW - min(10) + 5_000, fleets: { Orbit: ok } }, // a queue with no runner counts however short
        { ts: NOW - 30_000, fleets: { Orbit: gap } }, // open, but only 30 s so far
      ],
      null,
      NOW,
    );
    expect(d.Orbit).toEqual([
      { from: NOW - min(20), to: NOW - min(17), open: false, noRunner: false },
      { from: NOW - min(10), to: NOW - min(10) + 5_000, open: false, noRunner: true },
    ]);
  });

  it("a restart's dead registrations do not keep the band red once the slots are back", () => {
    const d = fleetDown(
      [
        { ts: NOW - min(60), fleets: { ledgerly: { online: 0, expected: 4, docker: 0, noRunner: false } } },
        { ts: NOW - min(40), fleets: { ledgerly: { online: 4, expected: 8, docker: 4, noRunner: false } } },
        { ts: NOW - min(20), fleets: { ledgerly: { online: 4, expected: 4, stale: 4, docker: 4, down: false } } },
      ],
      { ledgerly: { online: 4, expected: 4, stale: 0, docker: 4, down: false } },
      NOW,
    );
    expect(d.ledgerly).toEqual([{ from: NOW - min(60), to: NOW - min(40), open: false, noRunner: false }]);
  });

  it('a fleet is red while offline or queued with none online, from the health events', () => {
    const d = fleetDown(
      [
        { ts: NOW - min(30), fleets: { ledgerly: { online: 0, expected: 2, queued: 1, noRunner: true } } },
        { ts: NOW - min(10), fleets: { ledgerly: { online: 2, expected: 2, queued: 0, noRunner: false } } },
        { ts: NOW - min(5), fleets: { ledgerly: { online: 1, expected: 2, queued: 0, noRunner: false } } },
      ],
      { ledgerly: { online: 1, expected: 2, queued: 0, noRunner: false } },
      NOW,
    );
    expect(d.ledgerly).toEqual([
      { from: NOW - min(30), to: NOW - min(10), open: false, noRunner: true },
      { from: NOW - min(5), to: NOW, open: true, noRunner: false },
    ]);
  });

  it('pushes: one lane per session → dock · branch, turned-back approaches kept, flying one open', () => {
    const base = { session: 'Nimbus-P0', dock: 'orbit-core', branch: 'nimbus-p0' };
    const lanes = pushLanes(
      {
        done: [
          {
            ...base,
            pushPid: 1,
            startedAt: NOW - min(30),
            endedAt: NOW - min(20),
            outcome: 'turned back',
            approach: 1,
            steps: ['vitest', 'tsc'],
            at: 'vitest', // ran vitest again after tsc: it is where it was turned back
          },
        ],
        flying: [{ ...base, pushPid: 2, startedAt: NOW - min(5), approach: 2, steps: [] }],
      },
      [{ ...base, pushPid: 2, startedAt: NOW - min(5), approach: 2, phase: 'step', steps: ['tsc'] }],
      NOW,
    );
    expect(lanes).toHaveLength(1);
    expect(lanes[0].pushes.map((p) => [p.approach, p.outcome, p.open, p.at])).toEqual([
      [1, 'turned back', false, 'vitest'],
      [2, null, true, 'tsc'],
    ]);
  });
});

describe('the answer cards', () => {
  it('names the holders, the next up, the red fleets and the guard rails; a deliberate wait is calm', () => {
    const a = answers({
      box: {
        lanes: [
          { lane: 1, held: true, holder: 'A', takenAt: iso(NOW - min(50)), estimateMin: 30, stale: 'ok' },
          { lane: 2, held: true, holder: 'B', takenAt: iso(NOW - min(20)), stale: 'ok', waitingOn: 'CI re-run' },
        ],
        queue: [{ session: 'C', estimateMin: 10 }],
        devFrozen: true,
      },
      health: {
        ledgerly: { fleet: 'ledger', online: 0, expected: 2, queued: 1, noRunner: true },
        Orbit: { fleet: 'orb', online: 6, expected: 6, queued: 0, noRunner: false },
      },
      cpu: { busy: 22, cores: 24, pct: 92, load: [1, 2, 3] },
      relay: { on: true, since: iso(NOW - min(60)) },
      now: NOW,
      fmtTime,
      timeZone: 'UTC',
    });
    expect(a.lanes[0]).toMatchObject({ who: 'A', bad: true }); // 20 min past its estimate
    expect(a.lanes[0].line).toBe('held 50 min · 20 min over estimate');
    expect(a.lanes[1]).toMatchObject({ who: 'B', bad: false, calm: true, line: 'held 20 min · waiting on: CI re-run' });
    expect(a.next).toMatchObject([{ who: 'C' }]);
    expect(a.ci).toMatchObject({
      bad: true,
      line: '1 repo queued, no runner',
      detail: 'ledgerly 0 / 2 online · 1 queued',
    });
    expect(a.guards.map((g) => [g.text, g.level])).toEqual([
      ['Dev frozen', 'warn'],
      ['Estimate overrun', 'bad'],
      ['Watcher on since 02:30', 'ok'],
    ]);
  });

  it('a free lane while someone is in line says so, in red', () => {
    const a = answers({
      box: {
        lanes: [
          { lane: 1, held: false, waitingSince: iso(NOW - min(4)) },
          { lane: 2, held: false },
        ],
        next: ['C'],
      },
      health: {},
      cpu: null,
      relay: { on: false, since: iso(NOW - min(2)) },
      now: NOW,
      fmtTime,
      timeZone: 'UTC',
    });
    expect(a.lanes[0]).toMatchObject({ bad: true, line: 'free 4 min while someone is in line' });
    expect(a.guards[2]).toMatchObject({ text: 'Watcher off since 03:28', level: 'bad' });
    expect(a.guards[2].watcherPrompt).toContain("Monitor tool to run `sh 'scripts/relay.sh'`");
  });

  it('watcher off carries the prompt that makes a session the watcher, for this install; on carries none', () => {
    const base = { box: { lanes: [], next: [] }, health: {}, cpu: null, now: NOW, fmtTime, timeZone: 'UTC' };
    const off = answers({ ...base, relay: { on: false, since: null, script: "/home/sam/it's/fg/scripts/relay.sh" } });
    expect(off.guards[2].text).toBe('Watcher off');
    const p = off.guards[2].watcherPrompt;
    expect(p).toContain("`sh '/home/sam/it'\\''s/fg/scripts/relay.sh'`"); // quoted so a path with a quote still runs
    expect(p).toMatch(/start it again straight away/);
    // the backstop: a cron that checks the beat and restarts a Monitor whose restart was lost, on the same quoted script
    expect(p).toContain('CronCreate');
    expect(p).toContain(
      "run `sh '/home/sam/it'\\''s/fg/scripts/relay.sh' --check`. If it prints off, start the Monitor",
    );
    expect(watcherPrompt('/a/relay.sh')).toBe(p.replaceAll("/home/sam/it'\\''s/fg/scripts", '/a'));
    const on = answers({ ...base, relay: { on: true, since: iso(NOW - min(5)), script: '/a/relay.sh' } });
    expect(on.guards[2]).toEqual({ text: 'Watcher on since 03:25', level: 'ok' });
  });

  it('axis and colours: clamped percent, one stable colour per name', () => {
    expect(pct(50, 0, 100)).toBe(50);
    expect(pct(-5, 0, 100)).toBe(0);
    expect(pct(500, 0, 100)).toBe(100);
    expect(ownerColour('Robin')).toBe(ownerColour('Robin'));
    expect(ownerColour('Robin')).not.toBe(ownerColour('Nimbus-P0'));
  });
});

describe('the processor line', () => {
  it('breaks at a gap in the samples instead of drawing across it', () => {
    const rows = [0, 10, 20, 200, 210].map((s) => ({ ts: NOW - min(60) + s * 1000, busy: 12 }));
    const runs = cpuRuns(rows, NOW - min(120), NOW + min(60), 24);
    expect(runs.map((r) => r.length)).toEqual([3, 2]);
    expect(runs[0][0][1]).toBe(50); // 12 of 24 cores: half way up
  });
});

describe('any number of lanes (they come and go)', () => {
  const box = (n, held = []) => ({
    lanes: Array.from({ length: n }, (_, i) =>
      held.includes(i + 1)
        ? { lane: i + 1, held: true, holder: `L${i + 1}`, takenAt: iso(NOW - min(10)), estimateMin: 10 + 10 * (i + 1) }
        : { lane: i + 1, held: false, waitingSince: iso(NOW - min(4)) },
    ),
    queue: [{ session: 'Q1', estimateMin: 5 }],
  });

  it.each([1, 2, 3, 5])('%i lanes: one track, one card line and one plan per lane; every free lane is red', (n) => {
    const b = box(
      n,
      [1, 3, 5].filter((k) => k <= n),
    );
    const tracks = laneTracks(boxHistory([{ ts: NOW - min(5), ...b }], b, NOW), b);
    expect(tracks).toEqual(Array.from({ length: n }, (_, i) => ({ lane: i + 1, removed: false })));
    const a = answers({ box: b, health: {}, cpu: null, relay: null, now: NOW, fmtTime });
    expect(a.lanes.map((l) => l.lane)).toEqual(tracks.map((t) => t.lane));
    for (const l of a.lanes.filter((x) => !x.who))
      expect(l).toMatchObject({ bad: true, line: 'free 4 min while someone is in line' });
    const p = plan(b, NOW);
    expect(Object.keys(p).map(Number)).toEqual(tracks.map((t) => t.lane));
    // the one in line goes to whichever lane frees first: a free lane if there is one, else lane 1 (it ends soonest)
    const into = Object.entries(p).find(([, bs]) => bs.some((x) => x.who === 'Q1'))?.[0];
    expect(Number(into)).toBe(n === 1 ? 1 : 2);
  });

  it("the count shrinking keeps the removed lane's past bars, closes them when it went, and marks the change", () => {
    const t3 = NOW - min(60);
    const events = [
      { ts: NOW - min(90), ...box(2, [1]) },
      { ts: t3, ...box(3, [1, 3]) },
      { ts: NOW - min(20), ...box(2, [1]), laneCountChanged: { from: 3, to: 2, at: iso(NOW - min(20)) } },
    ];
    const cur = box(2, [1]);
    const hist = boxHistory(events, cur, NOW);
    expect(hist[3]).toEqual([expect.objectContaining({ kind: 'held', who: 'L3', open: false, to: NOW - min(20) })]);
    expect(laneTracks(hist, cur)).toEqual([
      { lane: 1, removed: false },
      { lane: 2, removed: false },
      { lane: 3, removed: true },
    ]);
    expect(laneCountChanges(events, cur, NOW)).toEqual([
      { at: t3, from: 2, to: 3 },
      { at: NOW - min(20), from: 3, to: 2 },
    ]);
  });
});

describe("B page CSS: the timeline's free-wait bar is not styled as a dock card", () => {
  it('every .wait selector is the timeline bar (.blk.wait); the dock card is .waitCard', () => {
    const css = readFileSync(new URL('../web/ci.css', import.meta.url), 'utf8');
    // 2026-12-09: the dock card's `.wait` rule (padding, border, pulse, slide-in) also matched the bars, so past
    // free-wait bars drew as oversized red alert cards that spilled into other rows and never went away
    const bare = [...css.matchAll(/(.{0,4})\.wait(?![\w-])/g)].filter((m) => !m[1].endsWith('.blk'));
    expect(bare.map((m) => m[0])).toEqual([]);
    expect(css).toMatch(/\.waitCard\s*\{/);
  });
});

describe('diskReading', () => {
  it('reads GB free and total in df -g units (GiB), and is amber under 50 GB and red under the 30 GB stop line', () => {
    const r = (free) => diskReading({ freeBytes: free * 2 ** 30, totalBytes: 926 * 2 ** 30 });
    expect(r(120)).toMatchObject({ free: '120', total: '926', level: 'ok' });
    expect(r(50).level).toBe('ok');
    expect(r(49.9)).toMatchObject({ free: '49', level: 'warn' });
    expect(r(30).level).toBe('warn');
    expect(r(29.9).level).toBe('bad');
    expect(r(4.25)).toMatchObject({ free: '4.3', level: 'bad' });
    expect(r(463).share).toBeCloseTo(0.5);
  });
  it('has no reading without numbers', () => {
    expect(diskReading(null)).toBeNull();
    expect(diskReading({})).toBeNull();
    expect(diskReading({ freeBytes: 1, totalBytes: 0 })).toBeNull();
  });
});

describe('bars never paint over each other', () => {
  it('overlapping intervals go to different rows; ones that do not overlap reuse row 0', () => {
    // a long approach with its turned-back and docked bars on top of it, as on the screenshot
    const items = [
      { from: 0, to: 100 },
      { from: 20, to: 40 },
      { from: 50, to: 60 },
      { from: 100, to: 120 }, // starts as the first ends: row 0 again
      { from: 30, to: 55 }, // overlaps both the long one and the 20–40 one
    ];
    expect(packRows(items)).toEqual([0, 1, 1, 0, 2]);
    expect(
      packRows([
        { from: 0, to: 10 },
        { from: 10, to: 20 },
        { from: 30, to: 40 },
      ]),
    ).toEqual([0, 0, 0]);
    expect(packRows([])).toEqual([]);
  });
  it('rows are by start time whatever order the items come in, and no two items on a row overlap', () => {
    const items = [
      { from: 50, to: 60 },
      { from: 0, to: 100 },
      { from: 20, to: 40 },
    ];
    const rows = packRows(items);
    expect(rows).toEqual([1, 0, 1]);
    for (let i = 0; i < items.length; i++)
      for (let k = i + 1; k < items.length; k++)
        if (rows[i] === rows[k]) expect(items[i].to <= items[k].from || items[k].to <= items[i].from).toBe(true);
  });
  it('a bar drawn wider than its time (minSpan) keeps the next one off its row', () => {
    const items = [
      { from: 0, to: 1 },
      { from: 3, to: 10 },
    ];
    expect(packRows(items)).toEqual([0, 0]);
    expect(packRows(items, 5)).toEqual([0, 1]);
  });
});

describe('the detail panel behind every bar', () => {
  it('who was in line while a lane sat free, and for how much of it', () => {
    const t = NOW - min(60);
    const events = [
      {
        ts: t - min(10),
        lanes: [{ lane: 1, held: true, holder: 'Robin' }],
        queue: [{ session: 'Juno', what: 'a note' }],
      },
      { ts: t, lanes: [{ lane: 1, held: false, waitingSince: iso(t) }], queue: [{ session: 'Juno' }] },
      { ts: t + min(5), lanes: [{ lane: 1, held: false, waitingSince: iso(t) }], queue: ['Juno', 'Vega'] },
      { ts: t + min(12), lanes: [{ lane: 1, held: true, holder: 'Juno' }], queue: [{ session: 'Vega' }] },
    ];
    expect(inLineDuring(events, null, t, t + min(12), NOW)).toEqual([
      { who: 'Juno', ms: min(12) },
      { who: 'Vega', ms: min(7) },
    ]);
    // the state before the window does not leak in when it ended exactly at the start
    expect(
      inLineDuring(
        [
          { ts: t - min(5), queue: ['Juno'] },
          { ts: t, queue: [] },
        ],
        null,
        t,
        t + min(5),
        NOW,
      ),
    ).toEqual([]);
    expect(queueOf({ next: ['A', 'B'] }).map((q) => q.session)).toEqual(['A', 'B']);
    expect(queueOf({ queue: [null, { session: '' }, 'C'] }).map((q) => q.session)).toEqual(['C']);
  });

  it('a push bar shows session, dock, branch, sha, approach, outcome, steps and times, untruncated', () => {
    const d = barDetail(
      {
        kind: 'push',
        who: 'Nimbus-P0',
        dock: 'orbit-core',
        branch: 'nimbus-p0',
        sha: 'abc1234',
        approach: 1,
        outcome: 'turned back',
        open: false,
        at: 'vitest',
        steps: ['tsc', 'vitest'],
        from: NOW - min(30),
        to: NOW - min(20),
      },
      { fmtTime, now: NOW },
    );
    expect(d.title).toBe('Nimbus-P0 → orbit-core · approach 1 · turned back');
    expect(Object.fromEntries(d.rows)).toEqual({
      Session: 'Nimbus-P0',
      Dock: 'orbit-core',
      Branch: 'nimbus-p0',
      Sha: 'abc1234',
      Approach: '1',
      Outcome: 'turned back',
      'Turned back at': 'vitest',
      'Steps run': 'tsc → vitest',
      Started: fmtTime(NOW - min(30)),
      Ended: fmtTime(NOW - min(20)),
      Duration: '10 min',
    });
  });

  it('a free-wait bar says what was waiting and how long; an open bar says it is still going', () => {
    const d = barDetail(
      { kind: 'free-wait', lane: 2, from: NOW - min(75), to: NOW, open: true, waiting: [{ who: 'Juno', ms: min(70) }] },
      { fmtTime, now: NOW },
    );
    const rows = Object.fromEntries(d.rows);
    expect(d.title).toBe('Lane 2 · free while someone was in line');
    expect(rows.Waiting).toBe('Juno (1 h 10 min of it)');
    expect(rows['Taken again']).toBe(`still going (now ${fmtTime(NOW)})`);
    expect(rows.Duration).toBe('1 h 15 min so far');
    expect(
      Object.fromEntries(
        barDetail({ kind: 'free-wait', lane: 1, from: 0, to: 1, open: false }, { fmtTime, now: NOW }).rows,
      ).Waiting,
    ).toBe('not recorded');
  });

  it('held, planned, job, down and lock bars each carry their facts; unknowns are left out, not blank', () => {
    const ctx = { fmtTime, now: NOW };
    const held = Object.fromEntries(
      barDetail(
        {
          kind: 'held',
          who: 'Robin',
          lane: 1,
          from: NOW - min(50),
          to: NOW,
          open: true,
          estimateMin: 30,
          repo: 'orbit-core',
        },
        ctx,
      ).rows,
    );
    expect(held).toMatchObject({ Session: 'Robin', Repo: 'orbit-core', Lane: '1', 'Over estimate by': '20 min' });
    expect(held.Estimate).toBe(`30 min, done ~${fmtTime(NOW - min(20))}`);
    const plan = barDetail({ kind: 'plan', who: 'Vega', lane: 2, from: NOW, to: NOW + min(20), guess: true }, ctx);
    expect(Object.fromEntries(plan.rows)).toEqual({
      Session: 'Vega',
      Lane: '2',
      'Expected start': `~${fmtTime(NOW)}`,
      'Expected end': `~${fmtTime(NOW + min(20))}`,
      Estimate: 'none given: drawn 20 min',
    });
    const job = Object.fromEntries(
      barDetail(
        {
          kind: 'job',
          repo: 'orbit-core',
          runner: 'orb-1',
          job: 'unit',
          from: NOW - min(9),
          to: NOW - min(2),
          open: false,
        },
        ctx,
      ).rows,
    );
    expect(job).toMatchObject({ Repo: 'orbit-core', Runner: 'orb-1', Job: 'unit', Duration: '7 min' });
    expect(job.Branch).toBeUndefined();
    expect(barDetail({ kind: 'down', repo: 'ledgerly', noRunner: true, from: 0, to: 1, open: false }, ctx).title).toBe(
      'ledgerly · queued with no runner online',
    );
    expect(
      barDetail({ kind: 'lock', label: 'orbit staging', who: null, frozen: true, from: 0, to: NOW, open: true }, ctx)
        .title,
    ).toBe('orbit staging · frozen');
  });

  it('fmtDuration reads in minutes, hours past sixty', () => {
    expect([
      fmtDuration(0),
      fmtDuration(min(59)),
      fmtDuration(min(60)),
      fmtDuration(min(125)),
      fmtDuration(-5),
    ]).toEqual(['0 min', '59 min', '1 h 0 min', '2 h 5 min', '0 min']);
  });
});

describe('the four sections each draw their own shape', () => {
  const line = (top) => ({ left: 100, right: 160, top, bottom: top + 4 });
  it('a press between packed job lines opens the line nearest it, not whichever 24px hit area is on top', () => {
    const rows = [line(8), line(14), line(20)]; // 6px apart: every hit area overlaps its neighbours
    expect(nearestRect(rows, 130, 15)).toBe(1); // on the middle line
    expect(nearestRect(rows, 130, 9)).toBe(0);
    expect(nearestRect(rows, 130, 23)).toBe(2);
    expect(nearestRect(rows, 130, 34)).toBe(2); // 10px under the last line: still within reach
    expect(nearestRect(rows, 90, 15)).toBe(1); // left of the lines, level with the middle one
    // two jobs on one row with a gap between: the nearer end wins
    const row = [
      { left: 0, right: 50, top: 8, bottom: 12 },
      { left: 70, right: 120, top: 8, bottom: 12 },
    ];
    expect(nearestRect(row, 55, 10)).toBe(0);
    expect(nearestRect(row, 66, 10)).toBe(1);
  });
  it('inside two drawn boxes, the later one (painted on top) wins; nothing within reach is -1', () => {
    const big = { left: 0, right: 200, top: 0, bottom: 24 };
    expect(nearestRect([big, line(8)], 130, 10)).toBe(1);
    expect(nearestRect([line(8)], 130, 40)).toBe(-1);
    expect(nearestRect([], 0, 0)).toBe(-1);
  });
  it('an outage on the gauge is labelled only where its red segment holds the words', () => {
    const spell = { from: NOW - min(240), to: NOW, noRunner: true };
    expect(outageLabel(spell, 400)).toBe('queued, no runner · 4 h 0 min');
    expect(outageLabel(spell, textPx('queued, no runner · 4 h 0 min') + 8)).toBe('queued, no runner · 4 h 0 min');
    expect(outageLabel(spell, textPx('queued, no runner · 4 h 0 min') + 7)).toBeNull();
    expect(outageLabel({ ...spell, noRunner: false, from: NOW - min(5) }, 400)).toBe('runners offline · 5 min');
    expect(textPx('abc')).toBeCloseTo(20.4);
  });
  it("a fleet's chip: down now, was down in view, or ok", () => {
    const up = { online: 2, expected: 2, down: false };
    expect(fleetChip({ ...up, down: true }, [])).toEqual({ text: '● down', level: 'bad' });
    expect(fleetChip(up, [{ from: 1, to: 2 }])).toEqual({ text: '● was down', level: 'bad' });
    expect(fleetChip(up, [])).toEqual({ text: '● ok', level: 'ok' });
    expect(fleetChip(null, [])).toEqual({ text: '● ok', level: 'ok' });
  });
  it("axis marks that would touch keep the first one's words and drop the later ones", () => {
    // NOW at 500 (60px wide), a lane change at 520 (80px) touches it, one at 700 does not
    expect(
      keepLabels([
        { x: 500, w: 60 },
        { x: 520, w: 80 },
        { x: 700, w: 80 },
      ]),
    ).toEqual([true, false, true]);
    // within the gap counts as touching; just past it does not
    expect(
      keepLabels([
        { x: 0, w: 20 },
        { x: 25, w: 20 },
      ]),
    ).toEqual([true, false]);
    expect(
      keepLabels([
        { x: 0, w: 20 },
        { x: 27, w: 20 },
      ]),
    ).toEqual([true, true]);
  });
});

describe('the cards: order, collapse and summaries', () => {
  it('reads a saved order: known ids in its order, unknown and repeated dropped, missing ones at the end', () => {
    expect(readCardPrefs(null)).toEqual({ order: CARD_IDS, collapsed: [] });
    expect(readCardPrefs('not json')).toEqual({ order: CARD_IDS, collapsed: [] });
    expect(readCardPrefs('{"order":"push"}').order).toEqual(CARD_IDS);
    const p = readCardPrefs(
      JSON.stringify({ order: ['push', 'gone', 'test', 'push', 7], collapsed: ['ci', 'gone', 'ci'] }),
    );
    expect(p.order).toEqual(['push', 'test', 'cpu', 'power', 'locks', 'ci']);
    // the power card joins an order saved before it existed, under the processor wherever that is
    const old = JSON.stringify({ order: ['test', 'cpu', 'locks', 'ci', 'push'] });
    expect(readCardPrefs(old).order).toEqual(['test', 'cpu', 'power', 'locks', 'ci', 'push']);
    expect(p.collapsed).toEqual(['ci']);
    // a card added later (not in an older saved order) goes at the end
    expect(readCardPrefs(JSON.stringify({ order: ['b', 'a'] }), ['a', 'b', 'new']).order).toEqual(['b', 'a', 'new']);
  });

  it('moves a card one step past the next card shown; unchanged at either end', () => {
    const o = ['cpu', 'test', 'locks', 'ci', 'push'];
    expect(moveCard(o, 'test', -1)).toEqual(['test', 'cpu', 'locks', 'ci', 'push']);
    expect(moveCard(o, 'test', 1)).toEqual(['cpu', 'locks', 'test', 'ci', 'push']);
    expect(moveCard(o, 'cpu', -1)).toBe(o);
    expect(moveCard(o, 'push', 1)).toBe(o);
    // locks not drawn: test steps past it to below ci, and ci steps up past it to above test
    const shown = ['cpu', 'test', 'ci', 'push'];
    expect(moveCard(o, 'test', 1, shown)).toEqual(['cpu', 'locks', 'ci', 'test', 'push']);
    expect(moveCard(o, 'ci', -1, shown)).toEqual(['cpu', 'ci', 'test', 'locks', 'push']);
    expect(moveCard(o, 'nope', 1)).toBe(o);
  });

  it('drops a card in front of another, or at the end', () => {
    const o = ['cpu', 'test', 'locks', 'ci', 'push'];
    expect(dropCard(o, 'push', 'test')).toEqual(['cpu', 'push', 'test', 'locks', 'ci']);
    expect(dropCard(o, 'cpu', null)).toEqual(['test', 'locks', 'ci', 'push', 'cpu']);
    expect(dropCard(o, 'ci', 'ci')).toBe(o);
    expect(dropCard(o, 'ci', 'gone')).toBe(o);
  });

  it('sums each card up in one line', () => {
    expect(testSummary({ held: 2, free: 1, inLine: 1 })).toBe('2 held · 1 free · 1 in line');
    expect(testSummary({ held: 0, free: 3, inLine: 0 })).toBe('3 free');
    expect(testSummary({ held: 0, free: 0, inLine: 0 })).toBe('no lanes');
    expect(ciSummary([{ down: false }, { down: false }, { down: false }, { down: false }])).toBe(
      '4 fleets · all online',
    );
    expect(ciSummary([{ down: false }, { down: true }])).toBe('2 fleets · 1 down');
    expect(ciSummary([{ down: false }])).toBe('1 fleet · all online');
    expect(ciSummary([])).toBe('no runners');
    expect(pushSummary({ open: 3, docked: 5, refused: 0, hours: 3 })).toBe('3 open · 5 docked · last 3 h');
    expect(pushSummary({ open: 0, docked: 0, refused: 1, hours: 3 })).toBe('1 turned back · last 3 h');
    expect(pushSummary({ open: 0, docked: 1, refused: 0, unknown: 2, hours: 3 })).toBe(
      '1 docked · 2 unknown · last 3 h',
    );
    expect(pushSummary({ open: 0, docked: 0, refused: 0, hours: 3 })).toBe('none · last 3 h');
    expect(lockSummary([{ label: 'staging', who: null, frozen: true }])).toBe('staging frozen');
    expect(
      lockSummary([
        { label: 'A prod', who: 'Kim' },
        { label: 'B dev', who: null },
        { label: 'C', who: 'Lee' },
        { label: 'D', who: 'Max' },
      ]),
    ).toBe('A prod: Kim · B dev frozen · +2 more');
    expect(lockSummary([])).toBe('nothing held');
    expect(cpuSummary({ pct: 63 })).toBe('63% busy');
    expect(cpuSummary(null)).toBe('no reading yet');
  });

  it('the power card: watts, energy and money, or energy alone without a price', () => {
    const p = {
      status: 'ok',
      watts: 91.6,
      today: { kwh: 1, hours: 10 },
      month: { kwh: 20, hours: 200 },
      last24: { kwh: 2, hours: 20 },
      split: { idleWatts: 60, perCore: 4 },
    };
    const c = powerCard(p, 0.25, 'USD');
    expect([c.now, c.perHour, c.summary]).toEqual(['92 W', '$0.023/hr', '92 W now · $0.25 today']);
    expect(c.facts).toEqual([
      ['Last 24 h', '2.00 kWh · $0.50 (20.0 h measured)'],
      ['This month', '20.0 kWh · $5.00 (200.0 h measured)'],
      ['A month at this pace, always on', '73.0 kWh · $18.25'], // 100 W for 730 h
      ['Just being on, last 24 h', '~1.20 kWh · $0.30 (~60 W)'],
      ['Processing, last 24 h', '~0.80 kWh · $0.20 (~4.0 W a busy core)'],
    ]);
    const free = powerCard({ ...p, split: null }, null);
    expect([free.perHour, free.summary]).toEqual([null, '92 W now · 1.00 kWh today']);
    expect(JSON.stringify(free)).not.toContain('$');
    expect(free.facts.map((f) => f[0])).toContain('Cost');
    expect(free.facts.find((f) => f[0] === 'Just being on vs processing')?.[1]).toContain('still learning');
    const early = powerCard({ ...p, last24: { kwh: 0.05, hours: 0.5 }, split: null }, 0.25);
    expect(early.facts[0][1]).toBe('0.05 kWh · $0.013 (30 min measured)');
    expect(early.facts.map((f) => f[0])).not.toContain('A month at this pace, always on');
    const none = { kwh: 0, hours: 0 };
    const blank = { status: 'starting', watts: null, today: none, month: none, last24: none, split: null };
    expect(powerCard(blank, 0.25)).toEqual({ now: '–', perHour: null, summary: 'no reading yet', facts: [] });
    expect(powerCard({ ...blank, status: 'unsupported' }, 0.25).summary).toContain('does not report');
    expect(money(0, 'USD')).toBe('$0.00');
    expect(wattsTop([])).toBe(100);
    expect(wattsTop([{ watts: 40 }, { watts: 151 }])).toBe(200);
  });

  it('the Money card: both totals priced, each with its own first day; never a figure it does not have', () => {
    const now = Date.parse('2026-12-23T20:00:00Z');
    const power = { status: 'ok', total: { kwh: 12, hours: 100, since: '2026-12-23' } };
    const ciMinutes = { jobs: 1200, minutes: 5000, since: '2026-09-21', complete: true };
    const settings = { powerRate: 0.25, powerCurrency: 'USD', hostedRate: 0.006 };
    const c = moneyCard({ power, ciMinutes, settings, now });
    expect([c.power.amount, c.power.note]).toEqual(['$3.00', 'power since Dec 23']);
    expect([c.saved.amount, c.saved.note]).toEqual(['$30.00', 'saved since Sep 21']);
    expect(c.saved.title).toContain('1,200 jobs, 5,000 billed minutes');
    expect(moneyCard({ power, ciMinutes: { ...ciMinutes, complete: false }, settings, now }).saved.note).toBe(
      'saved, still counting',
    );
    const bare = moneyCard({ power, ciMinutes, settings: { hostedRate: null }, now });
    expect([bare.power.amount, bare.saved.amount]).toEqual(['12.0 kWh', null]);
    const none = moneyCard({ power: { status: 'unsupported' }, ciMinutes: undefined, settings, now });
    expect([none.power.amount, none.saved.amount]).toEqual([null, null]);
    expect(dayText('2025-12-31', now)).toBe('Dec 31, 2025');
    // a server from before the rate existed: the page says to restart it, not to set a rate that has a default
    expect(moneyCard({ power, ciMinutes: undefined, settings: {}, now }).saved.note).toBe('saved: restart the server');
  });

  it('a time names its zone; a span names it once, or twice when the clocks changed in between', () => {
    const NY = 'America/New_York';
    const plain = (s) => s.replace(/\s/g, ' '); // Intl puts a narrow space before AM and PM
    const t = Date.UTC(2026, 11, 23, 19, 20);
    expect(plain(timeText(t, NY))).toBe('2:20 PM EST');
    expect([zoneText(t, NY), zoneText(t, 'Asia/Tokyo')]).toEqual(['EST', 'GMT+9']);
    expect(plain(spanText(t, t + min(75), { timeZone: NY }))).toBe('2:20 PM–3:35 PM EST');
    expect(plain(spanText(t, t + min(75), { timeZone: NY, sep: ' to ' }))).toBe('2:20 PM to 3:35 PM EST');
    expect(plain(spanText(t, t, { timeZone: NY, open: true }))).toBe('2:20 PM EST–now');
    const fall = Date.UTC(2026, 10, 1, 5, 30); // half an hour before New York sets its clocks back
    expect(plain(spanText(fall, fall + min(40), { timeZone: NY }))).toBe('1:30 AM EDT–1:10 AM EST');
  });

  it('the watcher chip says the date when "since" is not today', () => {
    const t = Date.UTC(2026, 11, 12, 3, 15); // Dec 11, 10:15 PM in New York
    const ft = (/** @type {number} */ x) =>
      new Date(x).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
    expect(sinceText(t, t + min(30), ft, 'America/New_York')).toBe('10:15 PM');
    expect(sinceText(t, Date.UTC(2026, 11, 12, 5, 1), ft, 'America/New_York')).toBe('Dec 11, 10:15 PM'); // just past midnight there
    expect(sinceText(t, Date.UTC(2026, 11, 12, 5, 1), fmtTime, 'UTC')).toBe('03:15'); // the same day in UTC
    const a = answers({
      box: {},
      health: {},
      cpu: null,
      relay: { on: false, since: iso(t) },
      now: Date.UTC(2026, 11, 13, 15),
      fmtTime: ft,
      timeZone: 'America/New_York',
    });
    expect(a.guards[2].text).toBe('Watcher off since Dec 11, 10:15 PM');
  });
});
