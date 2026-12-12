// @ts-check
// Proof for order 4: one cold load of the live page at 2000×1340 and what it drew (stars by repo, parked
// subagents, the HUD count), next to /api/state's living sessions at the same minute. Compare with ListAgents.
//   node scripts/proof-cold.mjs   → docs/screenshots/proof-cold.png and proof-cold.json
import fs from 'node:fs';
import { chromium } from 'playwright';
import { localKey, localUrl } from '../src/token.mjs';

const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
const URL_ = process.env.FG_URL || localUrl();
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
  await page.goto(URL_);
  await page.waitForFunction(() => /** @type {any} */ (window).__fg?.live?.hydrated, null, { timeout: 15_000 });
  await page.waitForTimeout(9000); // cap applied (1 s), clouds faded in and glided home at headless frame rates
  await page.screenshot({ path: `${OUT}proof-cold.png` });
  const drawn = await page.evaluate(() => {
    const w = /** @type {any} */ (window);
    // biome-ignore lint/security/noGlobalEval: reading the page's script-scope bindings for a proof
    const [sessions, anchors, REPOS] = globalThis.eval('[sessions, anchors, REPOS]');
    const byRepo = {};
    for (const n of sessions.values())
      (byRepo[n.repo] = byRepo[n.repo] || []).push(n.kind === 'subagent' ? `${n.name}*` : n.name);
    const a = Object.keys(REPOS)
      .filter((k) => anchors[k])
      .map((k) => {
        const p = w.__fg.live.goal?.[k] || anchors[k]; // where each cloud is settling (the glide may still be finishing)
        return /** @type {[string, number, number]} */ ([k, Math.round(p.x), Math.round(p.y)]);
      });
    // the four diagonals are the mockup's own layout; the 380 px rule is for every later (organic) cloud
    let minGap = Infinity;
    for (let i = 4; i < a.length; i++)
      for (let j = 0; j < i; j++) minGap = Math.min(minGap, Math.hypot(a[i][1] - a[j][1], a[i][2] - a[j][2]));
    return {
      byRepo,
      parked: w.__fg.live.parked,
      hud: document.getElementById('hSessions')?.textContent,
      anchors: a,
      minOrganicGap: Math.round(minGap),
    };
  });
  const st = await (
    await page.request.get(new URL('/api/state', URL_).href, {
      // the local key goes only to the local server: FG_URL may name another one
      headers: new URL(URL_).origin === new URL(localUrl()).origin ? { 'X-FleetGalaxy-Key': localKey() } : {},
    })
  ).json();
  const live = st.sessions.filter((s) => s.alive);
  const report = {
    at: new Date().toISOString(),
    api: {
      topLevel: live
        .filter((s) => s.kind !== 'subagent')
        .map((s) => s.name)
        .sort(),
      subagentsByParent: live
        .filter((s) => s.kind === 'subagent')
        .reduce(
          (m, s) => {
            m[s.parent] = (m[s.parent] || 0) + 1;
            return m;
          },
          /** @type {Record<string, number>} */ ({}),
        ),
    },
    drawn,
  };
  fs.writeFileSync(`${OUT}proof-cold.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
}
