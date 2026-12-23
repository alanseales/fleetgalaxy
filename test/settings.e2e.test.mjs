import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../src/server.mjs';
import { SETTINGS } from '../src/settings.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { chromium } from './browser.mjs';

// Headless Chromium against the real server: the orchestrator's name, the shared Chrome profile and the clock's zone
// come from the settings, so a fleet whose orchestrator is not called Zeus still gets its sun and its words.

describe.skipIf(!chromium)('pages follow config/settings.json', () => {
  const saved = { ...SETTINGS };
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-set-')), 'e.jsonl'));
  const now = Date.now();
  const state = {
    now,
    sessions: [
      { name: 'Atlas', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: now },
      { name: 'Mike', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: now },
    ],
    surfaces: [],
    fleet: { runners: [] },
    box: {
      lanes: [{ lane: 1, held: false, released: { holder: 'Mike', at: new Date(now - 30_000).toISOString() } }],
      queue: [],
    },
  };
  const http = createServer({ events, state: () => state }, { port: 0 });
  let browser;
  let base;
  beforeAll(async () => {
    Object.assign(SETTINGS, { orchestrator: 'Atlas', sharedChromeProfile: 'Robin', timeZone: 'Asia/Tokyo' });
    await http.listen();
    base = `http://127.0.0.1:${http.server.address().port}`;
    browser = await chromium.launch();
  }, 60_000);
  afterAll(async () => {
    Object.assign(SETTINGS, saved);
    await browser?.close();
    await http.close();
  });

  it('/api/state carries the page settings', async () => {
    const j = await (await fetch(`${base}/api/state`)).json();
    expect(j.settings).toEqual({
      powerRate: null,
      powerCurrency: 'USD',
      hostedRate: 0.006,
      orchestrator: 'Atlas',
      sharedChromeProfile: 'Robin',
      timeZone: 'Asia/Tokyo',
    });
  });

  it('the galaxy: the configured orchestrator is the sun, held at the centre; the demo name is gone', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // the sun is pulled to the centre each frame; any other star is pushed off it
    await page.waitForFunction(
      () => {
        const a = window.__fg.sessions.get('Atlas');
        return a && Math.abs(a.x - innerWidth / 2) < 5; // centred across; SUN_Y sets its height
      },
      null,
      { timeout: 10_000 },
    );
    const r = await page.evaluate(() => {
      const atlas = window.__fg.sessions.get('Atlas');
      return {
        names: [...window.__fg.sessions.keys()].sort(),
        dx: Math.abs(atlas.x - innerWidth / 2),
      };
    });
    expect(r.names).toEqual(['Atlas', 'Mike']);
    expect(r.dx).toBeLessThan(5);
    expect(errors).toEqual([]);
    await page.close();
  }, 30_000);

  it('the CI timeline: the orchestrator by name and the clock in the configured zone', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/ci.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__ci?.state?.settings, null, { timeout: 10_000 });
    await page.waitForFunction(() => /GMT\+9/.test(document.getElementById('clock').textContent), null, {
      timeout: 10_000,
    });
    await page.waitForFunction(() => /waiting for Atlas/.test(document.body.textContent), null, { timeout: 10_000 });
    expect(await page.textContent('body')).not.toMatch(/waiting for Zeus/);
    await page.close();
  }, 30_000);
});
