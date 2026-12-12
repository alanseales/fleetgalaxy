// @ts-check
// Proof B: one headless Chromium pass at 2000×1340, three shots.
//   1. mockup   — mockups/approved/deep-field-ad7d63c.html (its own scripted feed)
//   2. fixture  — the live page on a throwaway loopback server whose state is the mockup's cast
//   3. watcher  — the live page on the running watcher (default http://127.0.0.1:4777/)
// Math.random is seeded identically in 1 and 2 so the starfield and layout draw from the same sequence. Writes
// docs/screenshots/proof-b-*.png plus proof-b.json (pixel-diff %, panel geometry, what the watcher page shows).
//   node scripts/proof-b.mjs [watcherUrl]
import fs, { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServer } from '../src/server.mjs';
import { localUrl } from '../src/token.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { waitForFreeLane } from './box-lane.mjs';

const WATCHER = process.argv[2] || localUrl();
const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
const MOCKUP = new URL('../mockups/approved/deep-field-ad7d63c.html', import.meta.url).href;
const VIEW = { width: 2000, height: 1340 };
const SETTLE_MS = 9000;

// The shared test box: a headless Chromium pass waits until a lane is free (it takes none; this only reads).
await waitForFreeLane();

// The mockup's cast, as watcher state.
const CAST = [
  ['Zeus', 'Orbit'],
  ['build-3079', 'Orbit'],
  ['build-2996', 'Orbit'],
  ['Paul', 'Orbit'],
  ['Mike', 'Orbit'],
  ['Pathfinder', 'Quill'],
  ['Kai', 'Quill'],
  ['quill-eval', 'Quill'],
  ['BB/ALC', 'lumen'],
  ['lumen-ci', 'lumen'],
  ['smt-core', 'SMT'],
  ['smt-docs', 'SMT'],
  ['Teapot', 'Teapot'],
  ['teapot-qa', 'Teapot'],
];
const now = Date.now();
const state = {
  now,
  repoNames: {},
  sessions: CAST.map(([name, repo]) => ({
    name,
    repo,
    alive: true,
    kind: 'interactive',
    lastActivity: now,
    tokens24h: 400_000,
  })),
  surfaces: [],
  tokens24h: 2_418_000,
  usage: { weeklyPct: 80 },
  fleet: {
    runners: [
      ['orb-1', 'Orbit'],
      ['orb-2', 'Orbit'],
      ['quill-1', 'Quill'],
      ['lumen-1', 'lumen'],
      ['smt-1', 'SMT'],
    ].map(([name, repo]) => ({ name, repo, state: 'idle', job: '', etaMs: 0 })),
    ci: {},
  },
  box: { lock: null, vitest: [], containers: [] },
};
const events = new EventLog(path.join(mkdtempSync(path.join(tmpdir(), 'fg-proof-')), 'e.jsonl'));
const fixture = createServer({ events, state: () => state }, { port: 0 });
await fixture.listen();
const fixtureUrl = `http://127.0.0.1:${/** @type {any} */ (fixture.server.address()).port}/`;
// traffic like the mockup's: mostly to and from Zeus, every 0.5–3 s
const names = CAST.map((c) => c[0]);
const pick = (a) => a[(Math.random() * a.length) | 0];
const traffic = setInterval(() => {
  const other = pick(names.filter((n) => n !== 'Zeus'));
  const [from, to] = Math.random() < 0.5 ? ['Zeus', other] : [other, 'Zeus'];
  const repo = CAST.find((c) => c[0] === from)?.[1];
  events.emit({
    type: 'message',
    from,
    to,
    repo,
    summary: 'fixture traffic',
    socket: '',
    tokens: 900 + ((Math.random() * 5000) | 0),
    ts: Date.now(),
  });
}, 1200);

const SEED = `(() => { let a = 0x9e3779b9; Math.random = () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`;

const browser = await chromium.launch();
/** @param {string} url @param {boolean} seed */
async function shoot(name, url, seed) {
  const page = await browser.newPage({ viewport: VIEW, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  if (seed) await page.addInitScript(SEED);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(SETTLE_MS);
  const file = path.join(OUT, `proof-b-${name}.png`);
  await page.screenshot({ path: file });
  const facts = await page.evaluate(() => {
    const fg = /** @type {any} */ (window).__fg;
    const rect = (sel) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null;
    };
    const font = (sel) => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el).font : null;
    };
    const alive = [...fg.sessions.values()].filter((s) => s.alive);
    return {
      panels: {
        hud: rect('#hud'),
        fleet: rect('#fleet'),
        dock: rect('#dock'),
        controls: rect('#controls'),
        legend: rect('#legend'),
      },
      fonts: { hud: font('#hud'), fleet: font('#fleet'), legend: font('#legend') },
      // @ts-expect-error top-level bindings of the page script
      anchors: Object.fromEntries(Object.entries(anchors).map(([k, a]) => [k, [Math.round(a.x), Math.round(a.y)]])),
      // @ts-expect-error
      ring: Object.keys(REPOS),
      stars: alive.map((s) => ({ name: s.name, repo: s.repo, kind: s.kind, parent: s.parent || undefined })),
      hud: {
        sessions: document.getElementById('hSessions')?.textContent,
        tokens: document.getElementById('hTokens')?.textContent,
      },
      quota: document.querySelectorAll('#hud .quota .row span')[1]?.textContent,
      legend: document.getElementById('legend')?.textContent,
      box: document.getElementById('fBox')?.textContent,
      runners: Array.from(document.querySelectorAll('.runner')).map((r) => r.textContent),
      alerts: Array.from(document.querySelectorAll('.alert')).map((a) => a.textContent),
      rawNames: fg.live?.names ?? null,
      live: fg.live ? { connected: fg.live.connected, hydrated: fg.live.hydrated, skipped: fg.live.skipped } : null,
    };
  });
  await page.close();
  return { file, errors, facts };
}

/** Percentage of pixels whose max channel difference exceeds `tol`, overall and inside each panel rect. */
async function pixelDiff(a, b, rects) {
  const page = await browser.newPage();
  const data = (f) => `data:image/png;base64,${fs.readFileSync(f).toString('base64')}`;
  const r = await page.evaluate(
    async ({ a, b, rects }) => {
      const load = (src) =>
        new Promise((res) => {
          const i = new Image();
          i.onload = () => res(i);
          i.src = src;
        });
      const [ia, ib] = await Promise.all([load(a), load(b)]);
      const px = (img) => {
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const x = c.getContext('2d');
        x.drawImage(img, 0, 0);
        return x.getImageData(0, 0, img.width, img.height).data;
      };
      const A = px(ia);
      const B = px(ib);
      const W = ia.width;
      const count = ([x0, y0, w, h], tol = 24) => {
        let n = 0;
        let d = 0;
        for (let y = y0; y < y0 + h; y++)
          for (let x = x0; x < x0 + w; x++) {
            const i = (y * W + x) * 4;
            n++;
            if (Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2])) > tol)
              d++;
          }
        return n ? +((d / n) * 100).toFixed(2) : null;
      };
      const out = { frame: count([0, 0, W, ia.height]) };
      for (const [k, rc] of Object.entries(rects)) if (rc) out[k] = count(rc);
      return out;
    },
    { a: data(a), b: data(b), rects },
  );
  await page.close();
  return r;
}

const mockup = await shoot('mockup', MOCKUP, true);
const live = await shoot('fixture', fixtureUrl, true);
const watcher = await shoot('watcher', WATCHER, false);
clearInterval(traffic);
const diff = await pixelDiff(mockup.file, live.file, mockup.facts.panels);
await browser.close();
await fixture.close();
const report = {
  at: new Date().toISOString(),
  viewport: VIEW,
  settleMs: SETTLE_MS,
  diff,
  mockup,
  fixture: live,
  watcher,
};
fs.writeFileSync(path.join(OUT, 'proof-b.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ diff, errors: [mockup.errors, live.errors, watcher.errors] }, null, 2));
