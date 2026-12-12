// @ts-check
// Proof for plan 3 ("Everything should fade, cosmically"): a 6 s capture of the live page at 2000×1340.
// Every fillText is recorded with its frame and globalAlpha. Two failures are counted:
//   double: one text drawn twice in one frame, both copies at ≥ 0.95 alpha (a label shown in two places)
//   pop:    one text's summed alpha rising by > 0.2 between consecutive frames (a 0→1 snap instead of a fade)
// A text first drawn in the capture is a birth and counts as a pop only after its first frame.
//   node scripts/proof-fade.mjs   → docs/screenshots/proof-fade-{0,3,6}s.png and proof-fade.json
import fs from 'node:fs';
import { chromium } from 'playwright';
import { localUrl, withoutToken } from '../src/token.mjs';
import { releaseLane, waitForLane } from './box-lane.mjs';

const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
const URL_ = process.env.FG_URL || localUrl();

const lane = await waitForLane(); // a free lane, claimed `FleetGalaxy: proof`; emptied below, the directory untouched
try {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
  await page.addInitScript(() => {
    const w = /** @type {any} */ (window);
    w.__draws = [];
    w.__frame = 0;
    w.__rec = false;
    const raf = w.requestAnimationFrame.bind(w);
    w.requestAnimationFrame = (/** @type {FrameRequestCallback} */ cb) =>
      raf((t) => {
        w.__frame++;
        cb(t);
      });
    const ft = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, m) {
      if (w.__rec && this.canvas.width > 1000)
        w.__draws.push([w.__frame, String(text), this.globalAlpha, Math.round(x), Math.round(y)]);
      return m === undefined ? ft.call(this, text, x, y) : ft.call(this, text, x, y, m);
    };
  });
  await page.goto(URL_);
  await page.waitForTimeout(4000); // hydrate and let new clouds finish fading in
  await page.evaluate(() => {
    /** @type {any} */ (window).__rec = true;
  });
  for (const s of [0, 3, 6]) {
    if (s) await page.waitForTimeout(3000);
    await page.screenshot({ path: `${OUT}proof-fade-${s}s.png` });
  }
  /** @type {[number, string, number, number, number][]} */
  const draws = await page.evaluate(() => /** @type {any} */ (window).__draws);
  await browser.close();

  const byFrame = new Map();
  for (const [f, t, a] of draws) {
    const m = byFrame.get(f) || byFrame.set(f, new Map()).get(f);
    (m.get(t) || m.set(t, []).get(t)).push(a);
  }
  const frames = [...byFrame.keys()].toSorted((a, b) => a - b);
  let double = 0,
    pop = 0;
  const examples = [];
  /** @type {Map<string, number>} */ let prev = new Map();
  for (const f of frames) {
    const m = byFrame.get(f),
      sums = new Map();
    for (const [t, as] of m) {
      if (as.filter((a) => a >= 0.95).length > 1 && t.trim()) {
        double++;
        if (examples.length < 10) examples.push({ f, t, kind: 'double', as });
      }
      sums.set(
        t,
        as.reduce((x, y) => x + y, 0),
      );
    }
    for (const [t, s] of sums)
      if (prev.has(t) && s - (prev.get(t) ?? 0) > 0.2) {
        pop++;
        if (examples.length < 10) examples.push({ f, t, kind: 'pop', from: prev.get(t), to: s });
      }
    for (const [t, s] of prev) if (!sums.has(t)) sums.set(t, 0 * s); // a text that vanished starts again from 0
    prev = sums;
  }
  const report = {
    url: withoutToken(URL_),
    at: new Date().toISOString(),
    frames: frames.length,
    draws: draws.length,
    double,
    pop,
    examples,
  };
  fs.writeFileSync(`${OUT}proof-fade.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
} finally {
  releaseLane(lane);
}
