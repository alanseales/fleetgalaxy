// @ts-check
// Draws the README's two pictures of the CI timeline from invented data: the real page and server, a made-up fleet and
// a stopped clock, so nothing of this machine is in them and each run draws the same picture.
//   node scripts/ci-demo-shots.mjs [dir]   → docs/screenshots/ci-overview.png and ci-pushes.png
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from '../src/server.mjs';
import { EventLog } from '../src/watcher/events.mjs';

const OUT = path.resolve(process.argv[2] || new URL('../docs/screenshots/', import.meta.url).pathname);
const ZONE = 'America/New_York';
const NOW = Date.parse('2026-12-10T14:36:00-05:00');
const CORES = 24;
const RATE = 0.3;

/** @param {number} min minutes before now */
const ago = (min) => NOW - min * 60_000;
const iso = (/** @type {number} */ min) => new Date(ago(min)).toISOString();

/** Suites that ran on the test box: lane, session, from and to in minutes ago. @type {[number, string, number, number][]} */
const SUITES = [
  [1, 'build-3079', 172, 131],
  [2, 'quill-eval', 164, 118],
  [1, 'Mike', 124, 83],
  [2, 'fix-3105', 106, 69],
  [1, 'smt-core', 76, 34],
];
const HELD = [
  { lane: 1, held: true, holder: 'Robin', takenAt: iso(27), estimateMin: 45, stale: 'ok' },
  { lane: 2, held: true, holder: 'build-3079', takenAt: iso(52), estimateMin: 60, stale: 'ok' },
];

/** Runner jobs: runner, job, branch, from and to in minutes ago (null: still running). @type {[string, string, string, number, number | null][]} */
const JOBS = [
  ['orb-1', 'unit', 'dev', 168, 157],
  ['orb-2', 'lint', 'dev', 168, 164],
  ['orb-3', 'e2e shard 1/2', 'dev', 167, 146],
  ['orb-4', 'e2e shard 2/2', 'dev', 167, 143],
  ['orb-1', 'unit', 'fix-3105', 121, 109],
  ['orb-2', 'lint', 'fix-3105', 121, 117],
  ['orb-3', 'e2e shard 1/2', 'fix-3105', 120, 98],
  ['orb-1', 'unit', 'dev', 64, 52],
  ['orb-2', 'lint', 'dev', 64, 60],
  ['orb-3', 'e2e shard 1/2', 'dev', 63, 41],
  ['orb-4', 'e2e shard 2/2', 'dev', 63, 39],
  ['orb-1', 'unit', 'dev', 9, null],
  ['orb-3', 'e2e shard 1/2', 'dev', 8, null],
  ['orb-4', 'e2e shard 2/2', 'dev', 8, null],
  ['quill-1', 'check', 'main', 152, 139],
  ['quill-2', 'build', 'main', 151, 133],
  ['quill-1', 'check', 'dev', 47, 35],
  ['quill-2', 'build', 'dev', 46, 27],
  ['lumen-1', 'test', 'dev', 134, 121],
  ['lumen-1', 'test', 'dev', 58, 44],
  ['lumen-2', 'deploy preview', 'dev', 43, 37],
];
/** Lumen's two runners offline, minutes ago. */
const OUTAGE = [104, 78];

/** @type {any[]} pushes: times in minutes ago */
const PUSHES = [
  { session: 'build-3079', dock: 'Orbit', branch: 'dev', from: 180, to: 169, outcome: 'docked', at: 'push' },
  { session: 'fix-3105', dock: 'Orbit', branch: 'fix-3105', from: 146, to: 140, outcome: 'turned back', at: 'lint' },
  { session: 'fix-3105', dock: 'Orbit', branch: 'fix-3105', from: 133, to: 122, outcome: 'docked', approach: 2 },
  { session: 'quill-eval', dock: 'Quill', branch: 'dev', from: 61, to: 48, outcome: 'docked' },
  { session: 'Mike', dock: 'Orbit', branch: 'dev', from: 80, to: 65, outcome: 'docked' },
  { session: 'lumen-ci', dock: 'lumen', branch: 'dev', from: 92, to: 84, outcome: 'turned back', at: 'unit tests' },
  { session: 'lumen-ci', dock: 'lumen', branch: 'dev', from: 72, to: 59, outcome: 'docked', approach: 2 },
  { session: 'smt-core', dock: 'SMT', branch: 'main', from: 14, to: null, steps: ['lint', 'typecheck', 'unit tests'] },
].map(({ from, to, ...p }, i) => ({
  approach: 1,
  steps: [],
  ...p,
  pushPid: 4000 + i,
  sha: ((0x9e3779b1 * (i + 3)) >>> 0).toString(16).padStart(8, '0'),
  startedAt: ago(from),
  endedAt: to === null ? undefined : ago(to),
}));

const runner = (/** @type {string} */ name) => {
  const fleet = name.replace(/-\d+$/, '');
  return { name, fleet, repo: { orb: 'Orbit', quill: 'Quill', lumen: 'lumen' }[fleet] };
};
const health = (/** @type {boolean} */ lumenDown) => ({
  Orbit: { fleet: 'orb', online: 4, expected: 4, queued: 0, down: false },
  Quill: { fleet: 'quill', online: 2, expected: 2, queued: 0, down: false },
  lumen: { fleet: 'lumen', online: lumenDown ? 0 : 2, expected: 2, queued: 0, down: lumenDown },
});

/** Cores busy at a moment, from what was running then, with a little repeatable noise. @param {number} min minutes ago */
function busyAt(min) {
  const suites =
    SUITES.filter(([, , a, b]) => min <= a && min > b).length +
    HELD.filter((l) => ago(min) >= Date.parse(l.takenAt)).length;
  const jobs = JOBS.filter(([, , , a, b]) => min <= a && min > (b ?? -1)).length;
  const noise = Math.sin(min * 2.1) * 0.7 + Math.sin(min * 0.47) * 1.1 + Math.sin(min * 7.3) * 0.4;
  return Math.min(CORES - 0.6, Math.max(0.8, 1.9 + suites * 6.2 + jobs * 1.7 + noise));
}
const samples = Array.from({ length: 181 * 6 }, (_, i) => 181 - i / 6).map((min) => {
  const busy = busyAt(min);
  return { ts: ago(min), busy, cores: CORES, pct: Math.round((busy / CORES) * 100), load: [14.2, 12.8, 11.1] };
});
const watts = (/** @type {number} */ busy) => 41 + busy * 3.2;
const cpu = samples[samples.length - 1];

const state = {
  now: NOW,
  settings: { orchestrator: 'Zeus', powerRate: RATE, powerCurrency: 'USD', hostedRate: 0.006 },
  sessions: ['Zeus', 'Robin', 'Mike', 'build-3079', 'fix-3105'].map((name) => ({ name, alive: true, repo: 'Orbit' })),
  surfaces: [{ kind: 'chrome', name: 'Sam', session: 'Mike', since: ago(38) }],
  envs: {
    lanes: [
      { app: 'Orbit', env: 'staging', lock: { holder: 'Robin', since: iso(71) } },
      { app: 'Quill', env: 'local', lock: { holder: 'quill-eval', since: iso(24) } },
    ],
  },
  box: {
    lanes: HELD,
    queue: [
      { session: 'Pathfinder', estimateMin: 25 },
      { session: 'fix-3105', estimateMin: 20 },
    ],
  },
  fleet: {
    runners: ['orb-1', 'orb-2', 'orb-3', 'orb-4', 'quill-1', 'quill-2', 'lumen-1', 'lumen-2'].map((name) => {
      const job = JOBS.find((j) => j[0] === name && j[4] === null);
      return {
        ...runner(name),
        ...(job ? { state: 'busy', job: job[1], branch: job[2], startedAt: iso(job[3]) } : { state: 'idle' }),
      };
    }),
    health: health(false),
  },
  cpu,
  power: {
    status: 'ok',
    watts: watts(cpu.busy),
    today: { kwh: 0.93, hours: 14.6 },
    month: { kwh: 14.6, hours: 229.8 },
    last24: { kwh: 1.52, hours: 24 },
    total: { kwh: 57.4, hours: 912, since: '2026-11-02' },
    split: { idleWatts: 41, perCore: 3.2 },
  },
  ciMinutes: { jobs: 3912, minutes: 21_480, since: '2026-11-02', complete: true },
  pushes: { flying: PUSHES.filter((p) => !p.endedAt), done: PUSHES.filter((p) => p.endedAt) },
  relay: { on: true, since: iso(312) },
};

/** The history the page replays: lanes taken and freed, jobs started and finished, the outage. */
const history = [
  ...SUITES.flatMap(([lane, holder, a, b]) => [
    { ts: ago(a), type: 'box', set: { lane, held: true, holder, takenAt: iso(a) } },
    { ts: ago(b), type: 'box', set: { lane, held: false } },
  ]),
  ...HELD.map((l) => ({ ts: Date.parse(l.takenAt), type: 'box', set: l })),
  ...JOBS.flatMap(([name, job, branch, a, b]) => [
    { ts: ago(a), type: 'runner', ...runner(name), state: 'busy', job, branch, startedAt: iso(a) },
    ...(b === null ? [] : [{ ts: ago(b), type: 'runner', ...runner(name), state: 'idle' }]),
  ]),
  { ts: ago(180), type: 'fleet_health', fleets: health(false) },
  { ts: ago(OUTAGE[0]), type: 'fleet_health', fleets: health(true) },
  { ts: ago(OUTAGE[1]), type: 'fleet_health', fleets: health(false) },
].sort((x, y) => x.ts - y.ts);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-ci-demo-'));
const events = new EventLog(path.join(tmp, 'e.jsonl'));
/** @type {any[]} */
let lanes = [1, 2].map((lane) => ({ lane, held: false }));
for (const { set, .../** @type {any} */ ev } of /** @type {any[]} */ (history)) {
  if (set) lanes = lanes.map((l) => (l.lane === set.lane ? set : l));
  events.emit(ev.type === 'box' ? { ...ev, lanes, queue: [] } : ev);
}

const http = createServer(/** @type {any} */ ({ events, state: () => state }), { port: 0 });
await http.listen();
const base = `http://127.0.0.1:${/** @type {any} */ (http.server.address()).port}/`; // port 0: whichever was free
const browser = await chromium.launch();
/** @type {string[]} */
const errors = [];

/**
 * @param {string} name @param {{order: string[], collapsed: string[]}} cards
 * @param {string} from the first element in the picture @param {string} to the last
 */
async function shot(name, cards, from, to) {
  const page = await browser.newPage({
    viewport: { width: 1360, height: 1900 },
    deviceScaleFactor: 1.5,
    timezoneId: ZONE,
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.clock.setFixedTime(NOW);
  await page.addInitScript((v) => localStorage.setItem('fleetgalaxy.ci.cards', v), JSON.stringify(cards));
  // the readings the server would take from this machine
  await page.route(/\/api\/(cpu|power|disk)\b/, (r) => {
    const kind = new URL(r.request().url()).pathname.split('/').at(-1);
    if (kind === 'disk') return r.fulfill({ json: { freeBytes: 412 * 2 ** 30, totalBytes: 926 * 2 ** 30 } });
    return r.fulfill({
      json: samples.map((s) => (kind === 'cpu' ? s : { ts: s.ts, busy: s.busy, secs: 10, watts: watts(s.busy) })),
    });
  });
  await page.route('**/api/state', (r) => r.fulfill({ json: state }));
  await page.goto(`${base}ci.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => /** @type {any} */ (window).__ci?.live);
  await page.waitForTimeout(2500); // the cards ease to their height, and the graphs get their samples
  const box = await page.evaluate(
    ([a, b]) => {
      const top = document.querySelector(a).getBoundingClientRect().top;
      return { top: Math.max(0, top - 14), bottom: document.querySelector(b).getBoundingClientRect().bottom + 14 };
    },
    [from, to],
  );
  // a reading the page wanted and the invented data lacks shows up as one of these words
  const text = await page.evaluate(() => document.body.textContent);
  const hole = text.match(/.{0,30}(undefined|NaN|unavailable|no reading|Invalid Date).{0,30}/);
  if (hole) errors.push(`${name}: "${hole[0]}"`);
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file, clip: { x: 0, y: box.top, width: 1360, height: box.bottom - box.top } });
  await page.close();
  console.log(`${file} ${Math.round(fs.statSync(file).size / 1024)} KB`);
}

try {
  fs.mkdirSync(OUT, { recursive: true });
  await shot(
    'ci-overview',
    { order: ['cpu', 'power', 'test', 'locks', 'ci', 'push'], collapsed: [] },
    'header.top',
    '.sec.test',
  );
  await shot(
    'ci-pushes',
    { order: ['ci', 'push', 'locks', 'cpu', 'power', 'test'], collapsed: ['cpu', 'power', 'test'] },
    '.axis',
    '.sec.test',
  );
} finally {
  await browser.close();
  await http.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (errors.length) {
  console.error('page errors:', errors);
  process.exit(1);
}
