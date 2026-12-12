// @ts-check
// Proof for item 1 (label spacing): the live page at 2000×1340 after the settle, plus every same-cloud overlap the
// page's own boxes report (labels on labels, labels on planet discs and ring arcs). Run it while holding the
// shared vitest lock; it does not take the lock itself.
//   node scripts/proof-labels.mjs   → docs/screenshots/proof-labels.png and proof-labels.json
import fs from 'node:fs';
import { chromium } from 'playwright';
import { localUrl } from '../src/token.mjs';

const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
const APP = new URL('../web/app.js', import.meta.url).pathname; // this checkout's page, whatever the server runs
const URL_ = process.env.FG_URL || localUrl();
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
  await page.route('**/app.js', (r) => r.fulfill({ path: APP, contentType: 'application/javascript' }));
  await page.goto(URL_);
  await page.waitForTimeout(20000);
  await page.screenshot({ path: `${OUT}proof-labels.png` });
  const r = await page.evaluate(() => {
    const L = /** @type {any} */ (window).__fg.live,
      // only labels on screen now: L.labels keeps the last box of a parked or faded star
      labels = Object.entries(L.labels || {}).filter(([n]) => {
        // biome-ignore lint/security/noGlobalEval: reading the page's script-scope bindings for a proof
        const s = globalThis.eval('sessions').get(n);
        return s && s.vis >= 0.05 && s.labelA >= 0.05;
      }),
      planets = Object.entries(L.planetBoxes || {});
    /** @param {any} a @param {any} b */
    const hits = (a, b) =>
      a.x < b.x + b.w - 0.5 && a.x + a.w > b.x + 0.5 && a.y < b.y + b.h - 0.5 && a.y + a.h > b.y + 0.5;
    const overlaps = [];
    for (const [n, l] of labels) {
      for (const [m, o] of labels)
        if (m !== n && o.repo === l.repo && hits(l.drawn, o.drawn)) overlaps.push(`${n} on label ${m}`);
      for (const [m, p] of planets)
        if (p.repo === l.repo) for (const b of p.boxes) if (hits(l.drawn, b)) overlaps.push(`${n} on planet ${m}`);
    }
    return { labels: labels.length, ringed: planets.filter(([, p]) => p.boxes.length > 1).length, overlaps };
  });
  fs.writeFileSync(
    `${OUT}proof-labels.json`,
    `${JSON.stringify({ at: new Date().toISOString(), viewport: '2000x1340', ...r }, null, 2)}\n`,
  );
  console.log(JSON.stringify(r));
} finally {
  await browser.close();
}
