// @ts-check
// Opens the live page in headless Chromium against a running server, watches the console for
// 30 s, fails on any error, and writes docs/screenshots/live.png.
//   node scripts/headless-check.mjs [url] [seconds] [out.png]
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { localUrl, withoutToken } from '../src/token.mjs';
import { waitForFreeLane } from './box-lane.mjs';

const url = process.argv[2] || localUrl();
const seconds = Number(process.argv[3] || 30);
const out = process.argv[4]
  ? path.resolve(process.argv[4])
  : path.resolve(new URL('../docs/screenshots/live.png', import.meta.url).pathname);
fs.mkdirSync(path.dirname(out), { recursive: true });

// The shared test box: a headless Chromium pass is load the Orbit gates feel, so it waits until a lane is free.
// The lock directory is permanent now; a lane is held while its file (owner, owner-2) holds text. This only reads.
await waitForFreeLane();
const browser = await chromium.launch();
const [vw, vh] = (process.env.FG_VIEWPORT || '1600x1000').split('x').map(Number); // e.g. FG_VIEWPORT=2000x1340
const page = await browser.newPage({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
/** @type {string[]} */
const errors = [];
/** @type {string[]} */
const warnings = [];
const scrub = (/** @type {string} */ t) => t.replace(/([?&#](?:k|t)=)[\w-]+/g, '$1…'); // a logged URL may carry the key
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(scrub(m.text()));
  else if (m.type() === 'warning') warnings.push(scrub(m.text()));
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('requestfailed', (r) => errors.push(`requestfailed: ${withoutToken(r.url())} ${r.failure()?.errorText}`));
page.on('response', (r) => {
  if (r.status() >= 400) errors.push(`http ${r.status()} ${withoutToken(r.url())}`);
});

await page.goto(url, { waitUntil: 'load' });
const t0 = Date.now();
let last = null;
while (Date.now() - t0 < seconds * 1000) {
  await page.waitForTimeout(5000);
  last = await page.evaluate(() => {
    const fg = /** @type {any} */ (window).__fg;
    const alive = [...fg.sessions.values()].filter((s) => s.alive);
    return {
      connected: fg.live?.connected ?? null,
      hydrating: fg.live?.hydrating ?? null,
      replayed: fg.live?.replayed ?? null,
      parseErrors: fg.live?.errors ?? null,
      sessions: alive.length,
      names: alive.map((s) => s.name).slice(0, 40),
      rays: fg.rays.length,
      log: fg.log.length,
      hud: {
        sessions: document.getElementById('hSessions')?.textContent,
        rate: document.getElementById('hRate')?.textContent,
        tokens: document.getElementById('hTokens')?.textContent,
        quota: document.getElementById('hQuota')?.textContent,
      },
      runners: document.querySelectorAll('.runner').length,
      box: document.getElementById('fBox')?.textContent?.slice(0, 120),
      alerts: Array.from(document.querySelectorAll('.alert b')).map((b) => b.textContent),
      surfaces: document.getElementById('sRows')?.textContent?.slice(0, 200),
    };
  });
  console.log(`t+${Math.round((Date.now() - t0) / 1000)}s`, JSON.stringify(last));
}
// After 10 s of layout, no live star may sit under a panel (HUD, Runners & Box, alert dock, controls, comms log).
const under = await page.evaluate(() => {
  const fg = /** @type {any} */ (window).__fg;
  const rects = ['hud', 'fleet', 'dock', 'controls', 'comms']
    .map((id) => document.getElementById(id)?.getBoundingClientRect())
    .filter((r) => r && r.width >= 8 && r.height >= 8);
  return [...fg.sessions.values()]
    .filter((n) => n.alive && n.vis > 0.1)
    .filter((n) => rects.some((r) => n.x > r.left && n.x < r.right && n.y > r.top && n.y < r.bottom))
    .map((n) => `${n.name}@${Math.round(n.x)},${Math.round(n.y)}`);
});
if (under.length) errors.push(`stars under a panel: ${under.join(' ')}`);
const edges = await page.evaluate(() => {
  const fg = /** @type {any} */ (window).__fg;
  const W = innerWidth,
    H = innerHeight;
  return [...fg.sessions.values()]
    .filter((n) => n.alive && n.vis > 0.1 && n.name !== 'Zeus')
    .filter((n) => n.x < 48 || n.y < 48 || n.x > W - 48 || n.y > H - 48)
    .map((n) => `${n.name}@${Math.round(n.x)},${Math.round(n.y)}`);
});
if (edges.length) errors.push(`stars within 48 px of a viewport edge: ${edges.join(' ')}`);
await page.screenshot({ path: out });
await browser.close();
console.log(`screenshot: ${out}`);
if (warnings.length) console.log(`console warnings (${warnings.length}):`, warnings.slice(0, 5));
if (errors.length) {
  console.error(`console/page errors (${errors.length}):`);
  for (const e of errors.slice(0, 20)) console.error('  ', e);
  process.exit(1);
}
if (!last?.connected && !/[?&]demo=1/.test(url) && !url.startsWith('file:')) {
  console.error('page never connected to /events');
  process.exit(1);
}
console.log('OK: zero console errors, connected live');
