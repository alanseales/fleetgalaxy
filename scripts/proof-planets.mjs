// @ts-check
// Proof for plan 2 (planets): a 20-seed contact sheet drawn by the page's own drawPlanet, the cost of drawing 20
// planets per frame, the one-off render cost per planet, a same-name-same-look check across two page loads, and
// the live shot. Waits on the shared vitest lock and takes it for one pass.
//   node scripts/proof-planets.mjs   → docs/screenshots/proof-planets-{sheet,live}.png and proof-planets.json
import fs from 'node:fs';
import { chromium } from 'playwright';
import { localUrl, withoutToken } from '../src/token.mjs';
import { releaseLane, waitForLane } from './box-lane.mjs';

const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
// The live server keeps serving main; the page under test gets this branch's app.js, so nobody sees unmerged art.
const APP = new URL('../web/app.js', import.meta.url).pathname;
const URL_ = process.env.FG_URL || localUrl();
const NAMES = [
  ['Paul', 'Quill'],
  ['Mike', 'Orbit'],
  ['build-3074', 'Orbit'],
  ['build-3071', 'Orbit'],
  ['galaxy-live', 'Orbit'],
  ['Pathfinder', 'SMT'],
  ['Dumping', 'Teapot'],
  ['Manus import', 'Manus'],
  ['FleetGalaxy', 'FleetGalaxy'],
  ['b-3018ui', 'Quill'],
  ['bee12', 'lumen'],
  ['bee19', 'lumen'],
  ['bee141', 'lumen'],
  ['bee142', 'lumen'],
  ['review141', 'lumen'],
  ['audit2', 'lumen'],
  ['smallbugs', 'lumen'],
  ['BB/ALC', 'lumen'],
  ['Kai', 'Orbit'],
  ['Ledger', 'Quill'],
];

const lane = await waitForLane(); // a free lane, claimed `FleetGalaxy: proof`; emptied below, the directory untouched
try {
  const browser = await chromium.launch();
  const open = async () => {
    const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
    await page.addInitScript(() => {
      const w = /** @type {any} */ (window),
        raf = w.requestAnimationFrame.bind(w);
      w.__paused = false;
      w.requestAnimationFrame = (/** @type {FrameRequestCallback} */ cb) =>
        raf((t) => (w.__paused ? w.requestAnimationFrame(cb) : cb(t)));
    });
    await page.route('**/app.js', (r) => r.fulfill({ path: APP, contentType: 'application/javascript' }));
    await page.goto(URL_);
    await page.waitForTimeout(3000);
    return page;
  };
  /** Pause the loop, render every sheet now, and return per-planet render ms and a pixel fingerprint per name. */
  const prep = (/** @type {import('playwright').Page} */ page) =>
    page.evaluate((names) => {
      const w = /** @type {any} */ (window);
      w.__paused = true;
      return names.map(([name, repo]) => {
        // biome-ignore lint/security/noGlobalEval: reaching the page's script-scope bindings from a proof
        const [planetSpec, renderPlanet, planets] = globalThis.eval('[planetSpec, renderPlanet, planets]');
        const pl = planetSpec(name, repo),
          t0 = performance.now();
        renderPlanet(pl);
        planets.set(`${name}|${repo}`, pl);
        const px = pl.sheet.getContext('2d').getImageData(0, 0, 64, 64).data;
        let h = 0x811c9dc5;
        for (let i = 0; i < px.length; i++) h = Math.imul(h ^ px[i], 0x01000193);
        return {
          name,
          repo,
          kind: pl.kind,
          rings: !!pl.rings,
          ms: +(performance.now() - t0).toFixed(1),
          print: (h >>> 0).toString(16),
        };
      });
    }, NAMES);

  const a = await open();
  const first = await prep(a);
  const cost = await a.evaluate((names) => {
    // biome-ignore lint/security/noGlobalEval: as above
    const [drawPlanet, ctx, sessions] = globalThis.eval('[drawPlanet, ctx, sessions]');
    const nodes = names.map(([name, repo], i) => ({
      name,
      repo,
      x: 600 + (i % 5) * 220,
      y: 260 + Math.floor(i / 5) * 230,
      vis: 1,
    }));
    const zeus = sessions.get('Zeus');
    if (zeus) sessions.delete('Zeus'); // light the sheet from the top left
    const t0 = performance.now(),
      N = 300;
    for (let k = 0; k < N; k++) for (const n of nodes) drawPlanet(n, 14.4);
    const perFrame = (performance.now() - t0) / N;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#05070d';
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
    for (const n of nodes) drawPlanet(n, 24);
    ctx.font = '600 18px ui-monospace, Menlo, monospace';
    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'center';
    for (const n of nodes) ctx.fillText(n.name, n.x, n.y + 100);
    if (zeus) sessions.set('Zeus', zeus);
    return { drawMsPer20Planets: +perFrame.toFixed(3) };
  }, NAMES);
  await a.screenshot({ path: `${OUT}proof-planets-sheet.png`, clip: { x: 420, y: 120, width: 1160, height: 1080 } });
  await a.close();

  const b = await open(); // a fresh load: the same names must give the same pixels
  const second = await prep(b);
  await b.close();
  const live = await open();
  await live.waitForTimeout(3000);
  await live.screenshot({ path: `${OUT}proof-planets-live.png` });
  await browser.close();

  const mismatched = first.filter((p, i) => p.print !== second[i].print).map((p) => p.name);
  /** @type {Record<string, number>} */
  const kinds = {};
  for (const p of first) kinds[p.kind] = (kinds[p.kind] || 0) + 1;
  const renderMs = first.map((p) => p.ms).sort((x, y) => x - y);
  const report = {
    url: withoutToken(URL_),
    at: new Date().toISOString(),
    ...cost,
    renderMsMedian: renderMs[10],
    renderMsMax: renderMs[19],
    kinds,
    ringed: first.filter((p) => p.rings).length,
    sameLookAcrossLoads: mismatched.length === 0,
    mismatched,
    planets: first,
  };
  fs.writeFileSync(`${OUT}proof-planets.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ...report, planets: undefined }));
} finally {
  releaseLane(lane);
}
