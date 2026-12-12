import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../src/server.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { chromium } from './browser.mjs';

// Headless Chromium against the real server: both pages carry the same view switch, with the current view marked,
// and the links and the g / t keys move between them.

describe.skipIf(!chromium)('the view switch on both pages', () => {
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-nav-')), 'e.jsonl'));
  const state = { now: Date.now(), sessions: [], surfaces: [], fleet: { runners: [] }, box: { lanes: [], queue: [] } };
  const http = createServer({ events, state: () => state }, { port: 0 });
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

  const views = (page) =>
    page.$$eval('nav.views a', (as) => as.map((a) => [a.getAttribute('href'), a.getAttribute('aria-current')]));

  it('marks the current view, and the link and the keys switch views', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForSelector('#hud nav.views');
    expect(await views(page)).toEqual([
      ['/', 'page'],
      ['/ci.html', null],
    ]);
    await page.click('nav.views a[href="/ci.html"]');
    await page.waitForURL(`${base}/ci.html`);
    await page.waitForSelector('header.top nav.views');
    expect(await views(page)).toEqual([
      ['/', null],
      ['/ci.html', 'page'],
    ]);
    expect(await page.$$eval('link[href="nav.css"]', (l) => l.length)).toBe(1);
    await page.keyboard.press('g');
    await page.waitForURL(`${base}/`);
    await page.waitForSelector('#hud nav.views');
    await page.keyboard.press('t');
    await page.waitForURL(`${base}/ci.html`);
    await page.close();
    expect(errors).toEqual([]);
  }, 30_000);

  it('leaves the keys alone while a form field has focus or a modifier is held', async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/ci.html`, { waitUntil: 'load' });
    await page.waitForSelector('nav.views');
    await page.evaluate(() => document.body.append(Object.assign(document.createElement('input'), { id: 'f' })));
    await page.focus('#f');
    await page.keyboard.press('g');
    await page.evaluate(() => document.getElementById('f').blur());
    await page.keyboard.press('Meta+g');
    await page.waitForTimeout(300);
    expect(new URL(page.url()).pathname).toBe('/ci.html');
    await page.close();
  }, 30_000);
});
