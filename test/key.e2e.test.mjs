import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../src/server.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { chromium } from './browser.mjs';

// Headless Chromium against a keyed server: the start link's `#t=` lands in this origin's localStorage, leaves the
// address bar, never becomes a cookie, and both pages then reach their data with it. Without it they say so.

describe.skipIf(!chromium)('the access key in the browser', () => {
  const TOKEN = 'e2eKey_'.padEnd(43, 'x');
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-key-')), 'e.jsonl'));
  const now = Date.now();
  const state = {
    now,
    sessions: [{ name: 'Atlas', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: now }],
  };
  const http = createServer({ events, state: () => state }, { port: 0, token: TOKEN });
  let browser;
  let base;
  beforeAll(async () => {
    await http.listen();
    base = `http://127.0.0.1:${http.server.address().port}`;
    browser = await chromium.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await http.close();
  });

  it('#t= is stored per origin, dropped from the URL, sent as a header, and never set as a cookie', async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const statuses = [];
    page.on('response', (r) => {
      if (new URL(r.url()).pathname.startsWith('/api/') || r.url().includes('/events')) statuses.push(r.status());
    });
    await page.goto(`${base}/#t=${TOKEN}`, { waitUntil: 'load' });
    await expect.poll(() => statuses.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(page.url()).toBe(`${base}/`);
    expect(await page.evaluate(() => localStorage.getItem('fleetgalaxy-key'))).toBe(TOKEN);
    expect(await ctx.cookies()).toEqual([]);
    // the CI page in the same browser reuses the stored key
    const ci = await ctx.newPage();
    const ciStatuses = [];
    ci.on('response', (r) => {
      if (new URL(r.url()).pathname === '/api/state') ciStatuses.push(r.status());
    });
    await ci.goto(`${base}/ci.html`, { waitUntil: 'load' });
    await expect.poll(() => ciStatuses[0], { timeout: 10_000 }).toBe(200);
    expect(statuses.every((s) => s === 200)).toBe(true);
    await ctx.close();
  }, 30_000);

  it('without the key the page says how to get one instead of showing an empty sky', async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${base}/`, { waitUntil: 'load' });
    const alert = page.getByRole('alert');
    await expect
      .poll(async () => ((await alert.count()) ? await alert.first().textContent() : ''), { timeout: 10_000 })
      .toMatch(/needs its key/);
    const ci = await ctx.newPage();
    await ci.goto(`${base}/ci.html`, { waitUntil: 'load' });
    await expect.poll(() => ci.locator('#conn').textContent(), { timeout: 10_000 }).toMatch(/needs its key/);
    await ctx.close();
  }, 30_000);
});
