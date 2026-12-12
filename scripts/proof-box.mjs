// @ts-check
// Proof for the test-box tile against the live watcher, twice, on whichever lane is free:
//   1. the fleet claim, `FleetGalaxy: proof` in a free lane file: "lane N held by FleetGalaxy" and "for proof"
//   2. that lane released (the file emptied; the file and the directory stay): "lane N free"
// It never creates or removes the lock directory and never touches the other lane. ("Holder unknown" is no longer
// something a script should stage in the fleet's real lane: it is covered by test/collectors.test.mjs.)
//   node scripts/proof-box.mjs   → docs/screenshots/proof-box-{owner,released}.png and proof-box.json
import fs from 'node:fs';
import { chromium } from 'playwright';
import { localUrl, withoutToken } from '../src/token.mjs';
import { releaseLane, waitForLane } from './box-lane.mjs';

const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
const URL_ = process.env.FG_URL || localUrl();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const lane = await waitForLane();
const browser = await chromium.launch();
const report = {};
try {
  const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
  await page.goto(URL_);
  await wait(5_000);
  const shot = async (name) => {
    await wait(14_000); // a ps poll (10 s) and a box event (5 s) at most
    await page.screenshot({ path: `${OUT}proof-box-${name}.png` });
    report[name] = await page.evaluate(() => ({
      tile: document.getElementById('fBox')?.textContent,
      glyph: /** @type {any} */ (window).__fg.live.lockOn ?? null,
    }));
  };
  await shot('owner');
  releaseLane(lane);
  await wait(6_000);
  await shot('released');
} finally {
  releaseLane(lane); // a no-op once released: it only empties a file still holding this claim
  await browser.close();
}
fs.writeFileSync(
  `${OUT}proof-box.json`,
  `${JSON.stringify({ url: withoutToken(URL_), at: new Date().toISOString(), ...report }, null, 2)}\n`,
);
console.log(JSON.stringify(report));
