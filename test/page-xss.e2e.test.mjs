import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../src/server.mjs';
import { SETTINGS } from '../src/settings.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { chromium } from './browser.mjs';

// Headless Chromium against the real server. Hostile strings arrive both ways the page reads data (the /api/state
// snapshot and a live SSE event) and must render as inert text: no element, no attribute, no script URL.

const IMG = '<img src=x onerror="document.body.dataset.pwned=1">';
const JS = 'javascript:document.body.dataset.pwned=2';
const ENT = '&lt;b&gt;bold&lt;/b&gt; &amp; co';
const payload = `${IMG} ${JS} ${ENT}`;
const LOOK = { '&': '＆', '<': '‹', '>': '›', '"': '″', "'": '′' };
const look = (s) => s.replace(/[&<>"']/g, (c) => LOOK[c]).replace(/\b(javascript|vbscript|data)\s*:/gi, '$1∶');

describe.skipIf(!chromium)('page renders hostile watcher data as inert text', () => {
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-x-')), 'e.jsonl'));
  const mal = `Mal${IMG}`;
  const state = {
    now: Date.now(),
    repoNames: { 'Orbit-mail': 'Quill' },
    sessions: [
      { name: 'Zeus', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: Date.now() },
      {
        name: mal,
        alive: true,
        kind: 'interactive',
        repo: 'Orbit',
        needsInput: `Allow ${payload}?`,
        lastActivity: Date.now(),
      },
      { name: 'quill-1', alive: true, kind: 'interactive', repo: 'Orbit-mail', lastActivity: Date.now() },
      { name: 'ghost-session', alive: false, kind: 'interactive', repo: 'Ghost' },
    ],
    surfaces: [
      {
        session: mal,
        kind: 'chrome-extension',
        name: 'Sam',
        detail: payload,
        host: payload,
        url: JS,
        since: Date.now(),
      },
    ],
    tokens24h: 1,
    usage: { weeklyPct: 42 },
    fleet: {
      runners: [
        { name: `r${IMG}`, state: 'busy', job: `job ${payload}`, repo: 'Orbit', etaMs: 60000, totalMs: 90000 },
        { name: 'ghost-1', state: 'idle', job: '', repo: 'Ghost', etaMs: 0 },
      ],
      ci: {},
    },
    box: {
      lock: { holder: `H${IMG}`, takenAt: new Date().toISOString() },
      vitest: [{ pid: 1, etime: '0:01', worktree: `w${IMG}`, repo: 'Orbit' }],
      containers: [`c${IMG}`],
    },
  };
  const http = createServer(
    {
      events,
      state: () => state,
      powerHistory: () => [20, 10].map((s) => ({ ts: Date.now() - s * 1000, watts: 90, secs: 10 })),
    },
    { port: 0 },
  );
  // Each test starts from this state, whatever the one before changed or failed to put back: one failure used to
  // leave its sessions behind and fail the next test as well.
  const pristine = structuredClone(state);
  afterEach(() => {
    for (const k of Object.keys(state)) if (!(k in pristine)) delete state[k];
    Object.assign(state, structuredClone(pristine));
  });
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

  it('shows the payloads as look-alike text and never creates an element, handler or script URL', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // live, over SSE: a message ray and a second question, both hostile
    const now = Date.now();
    events.emit({
      type: 'message',
      from: mal,
      to: 'Zeus',
      repo: 'Orbit',
      summary: payload,
      socket: '',
      tokens: 900,
      ts: now,
    });
    events.emit({
      type: 'needs_input',
      from: 'quill-1',
      repo: 'Orbit-mail',
      summary: `Q ${payload}`,
      socket: '',
      ts: now,
    });
    await page.waitForFunction(() => document.querySelectorAll('.alert').length >= 2, null, { timeout: 10_000 });
    await page.waitForTimeout(800);
    const r = await page.evaluate(() => {
      const attrs = [];
      for (const el of document.querySelectorAll('*'))
        for (const a of el.attributes) attrs.push({ tag: el.tagName, name: a.name, value: a.value });
      return {
        imgs: document.querySelectorAll('img').length,
        bolds: document.querySelectorAll('#dock .q b, #fleet b b, #sRows b').length,
        pwned: document.body.dataset.pwned || null,
        handlers: attrs.filter((a) => /^on/i.test(a.name)).map((a) => `${a.tag}.${a.name}`),
        hostileAttrs: attrs
          .filter((a) => /[<>]|javascript:|onerror="/i.test(a.value))
          .map((a) => `${a.tag}.${a.name}=${a.value}`),
        alerts: [...document.querySelectorAll('.alert .q')].map((q) => q.textContent),
        runner: [...document.querySelectorAll('.runner .j')].map((j) => j.textContent),
        box: document.getElementById('fBox')?.textContent,
        surfaces: document.getElementById('sRows')?.textContent,
        rawNames: window.__fg.live.names,
      };
    });
    expect(r.imgs).toBe(0);
    expect(r.bolds).toBe(0);
    expect(r.pwned).toBeNull();
    expect(r.handlers).toEqual([]);
    expect(r.hostileAttrs).toEqual([]);
    expect(r.alerts).toContain(look(`Allow ${payload}?`));
    expect(r.alerts).toContain(look(`Q ${payload}`));
    // a busy runner's own row: repo · job (idle runners are one line per fleet)
    expect(r.runner.some((t) => t.includes(look(`job ${payload}`)))).toBe(true);
    expect(r.runner).toContain('1 / 1 idle');
    expect(r.box).toContain(look(`H${IMG}`));
    expect(r.box).toContain(look(`w${IMG}`));
    expect(r.surfaces).toContain(look(payload));
    expect(r.rawNames).toContain(mal); // ground truth stays raw; only the render copy is substituted
    expect(errors).toEqual([]);
    const res = await page.request.get(`${base}/`);
    expect(res.headers()['content-security-policy']).toMatch(/script-src 'self';/);
  }, 60_000);

  it('a repo with no living star gets no cloud, legend entry or ring slot, but its runner colour resolves', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => ({
      ring: Object.keys(REPOS),
      anchors: Object.keys(anchors),
      captions: Object.keys(captions),
      legend: document.getElementById('legend').textContent,
      ghostColour: REPOS.Ghost?.color,
      ghostBar: document.querySelector('.runner[data-fleet="ghost"]')?.getAttribute('style'), // idle: its fleet's line
      stars: [...sessions.keys()],
    }));
    expect(r.ring).toEqual(['Orbit', 'Quill']);
    expect(r.anchors).not.toContain('Ghost');
    expect(r.captions).not.toContain('Ghost');
    expect(r.legend).not.toContain('Ghost');
    expect(r.legend).toContain('Quill'); // the friendly name, not Orbit-mail
    expect(r.ghostColour).toMatch(/^#[0-9a-f]{6}$/);
    expect(r.ghostBar).toContain(`--rc:${r.ghostColour}`);
    expect(r.stars).not.toContain('ghost-session');
  }, 60_000);

  it('idle runners are one line per fleet; a busy one keeps its row; a fleet with none online and runs queued is red', async () => {
    const saved = state.fleet;
    const started = new Date(Date.now() - 120_000).toISOString();
    state.fleet = {
      runners: [
        { name: 'orb-1', state: 'idle', job: '', repo: 'Orbit', etaMs: 0 },
        {
          name: 'orb-2',
          state: 'busy',
          job: 'unit',
          branch: 'dev',
          attempt: 2,
          startedAt: started,
          repo: 'Orbit',
          etaMs: 60_000,
          totalMs: 90_000,
        },
        { name: 'orb-3', state: 'idle', job: '', repo: 'Orbit', etaMs: 0 },
        { name: 'quill-1', state: 'idle', job: '', repo: 'Orbit-mail', etaMs: 0 },
        { name: 'quill-2', state: 'idle', job: '', repo: 'Orbit-mail', etaMs: 0 },
      ],
      ci: {},
      health: {
        Orbit: { fleet: 'orb', online: 3, expected: 3, queued: 0, noRunner: false },
        'Orbit-mail': { fleet: 'quill', online: 2, expected: 2, queued: 0, noRunner: false },
        ledgerly: { fleet: 'ledger', online: 0, expected: 2, queued: 1, noRunner: true },
      },
    };
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('#fRunners .runner')].map((e) => ({
        key: e.dataset.name || `fleet:${e.dataset.fleet}`,
        text: e.querySelector('.j').textContent,
        red: e.classList.contains('down'),
      })),
    );
    expect(rows.map((r) => r.key)).toEqual(['orb-2', 'fleet:orb', 'fleet:quill', 'fleet:ledger']);
    expect(rows[2]).toEqual({ key: 'fleet:quill', text: '2 / 2 idle', red: false });
    // GitHub's started_at drives the clock: two minutes in, and the re-run says so
    expect(rows[0].text).toMatch(/^Orbit · dev · unit · attempt 2 · since \d{1,2}:\d\d\s[AP]M \S+, 2:0\d in$/);
    expect(await page.$eval('.runner[data-name="orb-2"] .e', (e) => e.textContent)).toMatch(/^~(1:00|0:5\d) left$/);
    expect(rows[1]).toEqual({ key: 'fleet:orb', text: '2 idle', red: false });
    expect(rows[3]).toEqual({ key: 'fleet:ledger', text: '0 / 2 online · 1 queued · no runner', red: true });
    state.fleet = saved;
    await page.close();
  }, 60_000);
  it('B, the CI timeline: hostile names in lanes, queue, pushes and runners are inert text; both lanes drawn', async () => {
    const saved = {
      box: state.box,
      pushes: state.pushes,
      cpu: state.cpu,
      power: state.power,
      ciMinutes: state.ciMinutes,
      relay: state.relay,
      fleet: state.fleet,
    };
    const now = Date.now();
    state.box = {
      lanes: [
        {
          lane: 1,
          held: true,
          holder: mal,
          takenAt: new Date(now - 600_000).toISOString(),
          estimateMin: 30,
          stale: 'ok',
        },
        {
          lane: 2,
          held: true,
          holder: 'Robin',
          takenAt: new Date(now - 300_000).toISOString(),
          stale: 'ok',
          waitingOn: `CI ${IMG}`,
        },
        { lane: 3, held: false }, // a third lane (2026-12-07): drawn like the others, never assumed away
      ],
      queue: [{ session: `Q${IMG}`, estimateMin: 10 }],
      next: [`Q${IMG}`],
    };
    state.pushes = {
      flying: [
        {
          pushPid: 7,
          session: mal,
          dock: `d${IMG}`,
          branch: `b${IMG}`,
          sha: 'abc123def',
          startedAt: now - 60_000,
          approach: 2,
          steps: [IMG],
        },
      ],
      done: [],
    };
    state.cpu = { ts: now, busy: 22, cores: 24, pct: 92, load: [20, 18, 15] };
    state.power = {
      status: 'ok',
      watts: 91.6,
      today: { kwh: 1, hours: 10 },
      month: { kwh: 20, hours: 200 },
      last24: { kwh: 2, hours: 20 },
      total: { kwh: 10.5, hours: 120, since: `${new Date(now).getUTCFullYear()}-12-01` },
      split: null,
    };
    state.ciMinutes = { jobs: 900, minutes: 5000, since: `${new Date(now).getUTCFullYear()}-09-21`, complete: true };
    state.relay = { on: true, since: new Date(now - 3600_000).toISOString() };
    state.fleet = {
      runners: [
        {
          name: `r${IMG}-1`,
          state: 'busy',
          job: `job ${IMG}`,
          repo: 'Orbit',
          startedAt: new Date(now - 120_000).toISOString(),
          etaMs: 60_000,
        },
      ],
      ci: {},
      health: { ledgerly: { fleet: 'ledger', online: 0, expected: 2, queued: 1, noRunner: true } },
    };
    const page = await browser.newPage({ viewport: { width: 1400, height: 1200 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(`${base}/ci.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__ci?.live, null, { timeout: 10_000 });
    events.emit({ type: 'box', lanes: state.box.lanes, queue: state.box.queue, summary: 'box', ts: Date.now() });
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => ({
      imgs: document.querySelectorAll('img').length,
      pwned: document.body.dataset.pwned || null,
      handlers: [...document.querySelectorAll('*')].flatMap((el) =>
        [...el.attributes].filter((a) => /^on/i.test(a.name)).map((a) => a.name),
      ),
      cards: [...document.querySelectorAll('#answer .panel')].map((e) => e.textContent),
      lanes: [...document.querySelectorAll('.lane .l')].map((e) => e.textContent),
      guards: document.getElementById('guards').textContent,
      group: document.querySelector('.sec.cpu .sechead')?.textContent,
      power: document.querySelector('.sec.power')?.textContent,
      powerLines: document.querySelectorAll('.sec.power svg path').length,
      testHead: document.querySelector('.sec.test .sechead')?.textContent,
      sections: [...document.querySelectorAll('#chart section.sec')].map((e) => e.className),
      flight: document.getElementById('flyRows').textContent,
      planned: [...document.querySelectorAll('.blk.plan')].map((e) => e.textContent),
      red: [...document.querySelectorAll('.blk.down')].map((e) => e.getAttribute('aria-label')),
    }));
    expect(r.imgs).toBe(0);
    expect(r.pwned).toBeNull();
    expect(r.handlers).toEqual([]);
    expect(r.cards[0]).toBe('Money10.5 kWh power since Dec 1$30.00 saved since Sep 21');
    expect(r.cards[1]).toContain(`Lane 1 ${mal}`); // the name, as text
    expect(r.cards[1]).toContain(`waiting on: CI ${IMG}`);
    expect(r.cards[2]).toContain(`Q${IMG}`);
    expect(r.cards[3]).toContain('22.0 of 24 cores · 92%');
    expect(r.cards[4]).toContain('1 repo queued, no runner');
    expect(r.lanes.slice(0, 3)).toEqual(['Lane 1held · 1 in line', `Lane 2held · waiting on: CI ${IMG}`, 'Lane 3free']);
    expect(r.cards[1]).toContain('Lane 3 free');
    expect(r.lanes).toContain('ledgerlyledger · 0 / 2 online · 1 queued ● down');
    // The processor is its own card, first; the test box header no longer carries the cores
    expect(r.group).toBe(
      '⠿🖥️Processorcores busy on this machine: test suites, runner jobs and builds all share them22.0 of 24 cores busy (92%)↑↓',
    );
    expect(r.power).toContain('92 W now · 1.00 kWh today');
    expect(r.power).toContain('Last 24 h2.00 kWh (20.0 h measured)');
    expect(r.powerLines).toBe(2); // the samples from /api/power, as a line and its fill
    expect(r.testHead).toBe('⠿🧪Test box3 lanes on this machine that sessions book to run test suites↑↓');
    expect(r.sections).toEqual(['sec cpu', 'sec power', 'sec test', 'sec locks', 'sec ci', 'sec push']);
    expect(r.guards).toContain('Watcher on since');
    expect(r.flight).toContain(`approach 2 · at ${IMG}`);
    expect(r.planned).toEqual(expect.arrayContaining([mal, `Q${IMG}`]));
    expect(r.red).toEqual([expect.stringMatching(/^queued with no runner online .+–now$/)]);
    // the cards keep one height, so the page never jumps; the timeline eases when it grows
    // found and measured in one step: $$eval and boundingBox() take two, and a redraw in between replaces the elements
    const cardHeights = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('#answer .panel')].map((e) => Math.round(e.getBoundingClientRect().height)),
      );
    await page.setViewportSize({ width: 760, height: 900 }); // two cards a row: where long lines used to wrap
    await page.waitForTimeout(300);
    const before = await cardHeights();
    expect(new Set(before).size).toBe(1);
    const longer = { ...state.box.lanes[0], waitingOn: 'the staging deploy and a second review' };
    events.emit({
      type: 'box',
      lanes: [longer, ...state.box.lanes.slice(1)],
      queue: [],
      summary: 'box',
      ts: Date.now(),
    });
    await page.waitForTimeout(800);
    expect(await cardHeights()).toEqual(before);
    const eased = await page.evaluate(() => {
      const chart = document.getElementById('chart');
      const extra = document.createElement('div');
      extra.style.blockSize = '200px';
      const seen = [];
      const anim = chart.animate;
      chart.animate = function (...args) {
        seen.push(args[0].map((k) => k.blockSize));
        return anim.apply(this, args);
      };
      window.__ci.growSmoothly(chart, () => chart.append(extra));
      const clipped = chart.style.overflowY;
      chart.animate = anim;
      extra.remove();
      return { seen, clipped };
    });
    expect(eased.seen).toHaveLength(1);
    expect(Number.parseFloat(eased.seen[0][1]) - Number.parseFloat(eased.seen[0][0])).toBe(200);
    expect(eased.clipped).toBe('clip');
    // owner.json names a holder the owner file no longer does: the lane says so, in red
    const unsure = {
      lane: 3,
      held: true,
      holder: 'Paul',
      takenAt: new Date(now - 300_000).toISOString(),
      stale: 'ok',
      filesDisagreeSince: new Date(now - 90_000).toISOString(),
    };
    state.box.lanes = [...state.box.lanes.slice(0, 2), unsure]; // the page re-reads /api/state on a box event
    events.emit({
      type: 'box',
      lanes: state.box.lanes,
      queue: [],
      summary: 'box',
      ts: Date.now(),
    });
    await page.waitForFunction(() => /files disagree/.test(document.querySelector('#chart')?.textContent || ''), null, {
      timeout: 10_000,
    });
    const disagree = await page.$$eval('.lane', (els) =>
      els
        .filter((e) => /^Lane 3/.test(e.querySelector('.l')?.textContent || ''))
        .map((e) => ({ label: e.querySelector('.l').textContent, red: e.querySelector('.l').className })),
    );
    expect(disagree[0].label).toBe('Lane 3held? the lock files disagree');
    expect(disagree[0].red).toBe('l bad');
    // A card collapses to its header and a one-line state, by keyboard; the cards reorder by the
    // handle's arrow keys, the up / down buttons and a drag; order and collapse survive a reload
    const order = () => page.$$eval('#chart > section.sec', (els) => els.map((e) => e.dataset.card));
    const head = (kind) =>
      page.$eval(`.sec.${kind}`, (e) => ({
        expanded: e.querySelector('.disc').getAttribute('aria-expanded'),
        hidden: e.querySelector('.secbody').hidden,
        sum: e.querySelector('.sum')?.textContent ?? null,
      }));
    await page.focus('.sec.test .disc');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    expect(await head('test')).toEqual({ expanded: 'false', hidden: true, sum: '3 held · 1 in line' });
    await page.waitForTimeout(1200); // a redraw later the button keeps the focus
    expect(await page.evaluate(() => document.activeElement?.dataset.k)).toBe('card|test|disc');
    await page.keyboard.press('Space');
    await page.waitForTimeout(200);
    expect(await head('test')).toEqual({ expanded: 'true', hidden: false, sum: null });
    await page.keyboard.press('Enter'); // and closed again, for the reload
    await page.focus('.sec.test .grip');
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press('ArrowUp'); // past Power, then past the processor
      await page.waitForTimeout(700);
    }
    expect(await order()).toEqual(['test', 'cpu', 'power', 'locks', 'ci', 'push']);
    expect(await page.evaluate(() => document.activeElement?.dataset.k)).toBe('card|test|grip');
    expect(await page.textContent('#cardsSay')).toBe('Test box moved to place 1 of 6');
    expect(await page.getAttribute('.sec.test .mv[data-step="-1"]', 'aria-disabled')).toBe('true');
    await page.keyboard.press('ArrowUp'); // already first: nothing moves
    await page.click('.sec.cpu .mv[data-step="1"]');
    await page.waitForTimeout(400);
    expect(await order()).toEqual(['test', 'power', 'cpu', 'locks', 'ci', 'push']);
    await page.setViewportSize({ width: 1400, height: 1800 }); // both ends of the drag on screen
    const { grip, top } = await page.evaluate(() => {
      const box = (sel) => document.querySelector(sel).getBoundingClientRect().toJSON();
      return { grip: box('.sec.push .grip'), top: box('.sec.test') };
    });
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, top.y + 10, { steps: 8 });
    expect(await page.evaluate(() => 'drop' in document.getElementById('chart').dataset)).toBe(true);
    await page.mouse.up();
    await page.waitForTimeout(400);
    expect(await order()).toEqual(['push', 'test', 'power', 'cpu', 'locks', 'ci']);
    expect(await page.evaluate(() => 'drop' in document.getElementById('chart').dataset)).toBe(false);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelectorAll('#chart > section.sec').length === 6, null, {
      timeout: 10_000,
    });
    expect(await order()).toEqual(['push', 'test', 'power', 'cpu', 'locks', 'ci']);
    expect((await head('test')).expanded).toBe('false');
    expect(errors).toEqual([]);
    // a machine that cannot report its power: the card says so and draws no graph
    state.power = { ...state.power, status: 'unsupported', watts: null };
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.sec.power .facts');
    expect(await page.textContent('.sec.power .facts')).toBe('Powerthis machine does not report its power');
    expect(await page.$$eval('.sec.power svg', (els) => els.length)).toBe(0);
    expect(errors).toEqual([]);
    const res = await page.request.get(`${base}/ci.html`);
    expect(res.headers()['content-security-policy']).toMatch(/script-src 'self';/);
    Object.assign(state, saved);
    await page.close();
  }, 60_000);

  it('B: a session waiting at a prompt gets a red card with its name and repo as text, never its question; it leaves when answered', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/ci.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__ci?.live, null, { timeout: 10_000 });
    const read = () =>
      page.evaluate(() => ({
        cards: [...document.querySelectorAll('#dock .waitCard:not(.leaving)')].map((e) => ({
          name: e.querySelector('b')?.textContent,
          text: e.textContent,
        })),
        imgs: document.querySelectorAll('img').length,
        head: !document.getElementById('dockTitle').hidden,
        title: document.title,
      }));
    const r = await read();
    expect(r.cards.map((c) => c.name)).toEqual([mal]); // the dead and the calm get no card
    expect(r.cards[0].text).toContain('Orbit');
    expect(r.cards[0].text).not.toContain('Allow'); // the question can carry paths: B never shows it
    expect(r.imgs).toBe(0);
    expect(r.head).toBe(true);
    expect(r.title).toMatch(/^\(1\) waiting · /);
    const mine = state.sessions.find((s) => s.name === mal);
    const was = mine.needsInput;
    mine.needsInput = null;
    try {
      events.emit({ type: 'input_cleared', from: mal, repo: 'Orbit', summary: 'answered', ts: Date.now() });
      await page.waitForFunction(() => !document.querySelector('#dock .waitCard'), null, { timeout: 5_000 });
      const after = await read();
      expect(after.head).toBe(false);
      expect(after.title).not.toMatch(/waiting/);
    } finally {
      mine.needsInput = was;
    }
    expect(errors).toEqual([]);
    await page.close();
  });

  it('draws at most five subagents per repo, the most recent, the rest as motes on a belt (no "+N"), and the true count in the HUD', async () => {
    const saved = state.sessions;
    const t = Date.now();
    const subs = Array.from({ length: 7 }, (_, i) => ({
      name: `bee${i + 1}`,
      alive: true,
      kind: 'subagent',
      parent: 'Zeus',
      repo: 'Orbit',
      lastActivity: t - i * 60_000, // bee1 newest … bee7 oldest
    }));
    state.sessions = [saved[0], ...subs];
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForFunction(() => window.__fg.live.belts?.Orbit?.motes.length === 2, null, { timeout: 20_000 });
    const r = await page.evaluate(async () => {
      const fill = ctx.fillText,
        texts = new Set();
      ctx.fillText = function (t, ...rest) {
        texts.add(String(t));
        return fill.call(this, t, ...rest);
      };
      for (let f = 0; f < 10; f++) await new Promise((res) => requestAnimationFrame(res));
      delete ctx.fillText;
      const b = window.__fg.live.belts.Orbit;
      return {
        stars: [...sessions.keys()].sort(),
        parked: window.__fg.live.parked,
        hud: document.getElementById('hSessions').textContent,
        plusN: [...texts].filter((t) => /^\+\d+$/.test(t)),
        motes: b.motes.map((m) => m.name).sort(),
        tip: window.__fg.live.beltTip('Orbit'),
        caption: { ...captions.Orbit },
      };
    });
    // hovering the cloud's name says what the motes are
    await page.mouse.move(r.caption.x + r.caption.w / 2, r.caption.y + r.caption.h / 2);
    await page.waitForFunction(() => document.getElementById('tip').style.display === 'block', null, { timeout: 5000 });
    const tip = await page.evaluate(() => document.getElementById('tip').textContent);
    state.sessions = saved;
    await page.close();
    expect(r.stars).toEqual(['Zeus', 'bee1', 'bee2', 'bee3', 'bee4', 'bee5']);
    expect(r.parked).toBe(2);
    expect(r.hud).toBe('8');
    expect(r.plusN).toEqual([]);
    expect(r.motes).toEqual(['bee6', 'bee7']);
    expect(r.tip).toBe('Orbit 2 more 2 idle'); // over the cap, last wrote 5–6 min ago: idle, not yet parked
    expect(tip).toContain('2 more');
  }, 60_000);

  it('a belt mote is dim and slow when parked, brighter idle, quick busy; a write flares it; no hidden subagents, no belt', async () => {
    const saved = state.sessions;
    const t = Date.now();
    const sub = (name, ago) => ({
      name,
      alive: true,
      kind: 'subagent',
      parent: 'Zeus',
      repo: 'Quill',
      lastActivity: t - ago,
    });
    state.sessions = [
      saved[0],
      ...Array.from({ length: 5 }, (_, i) => sub(`front${i}`, i * 1000)),
      sub('late-busy', 30_000),
      sub('late-idle', 10 * 60_000),
      sub('late-parked', 40 * 60_000),
      { name: 'calm-one', alive: true, kind: 'interactive', repo: 'Teapot', lastActivity: t },
    ];
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    try {
      await page.goto(`${base}/`, { waitUntil: 'load' });
      // streaming, not only hydrated: a write that lands while the page is still hydrating is not drawn
      await page.waitForFunction(() => window.__fg?.live?.streaming, null, { timeout: 10_000 });
      await page.waitForFunction(() => window.__fg.live.belts?.Quill?.motes.length === 3, null, { timeout: 20_000 });
      const states = await page.evaluate(() =>
        Object.fromEntries(window.__fg.live.belts.Quill.motes.map((m) => [m.name, m.state])),
      );
      const tip = await page.evaluate(() => window.__fg.live.beltTip('Quill'));
      const calm = await page.evaluate(() => Object.keys(window.__fg.live.belts));
      // a write from the parked one: it flares on the belt, then takes a planet's place (it is now the newest). Frames
      // stop first: the cap can promote it before a frame is drawn (a slow runner did), and the flare must not wait for one
      await page.evaluate(() => {
        window.requestAnimationFrame = () => 0;
      });
      events.emit({
        type: 'session_seen',
        from: 'late-parked',
        repo: 'Quill',
        kind: 'subagent',
        parent: 'Zeus',
        summary: 'wrote',
        socket: '',
        tokens: 0,
        ts: Date.now(),
      });
      await page.waitForFunction(() => (window.__fg.live.flared || []).includes('late-parked'), null, {
        timeout: 10_000,
      });
      await page.waitForFunction(() => sessions.has('late-parked'), null, { timeout: 10_000 });
      expect(states).toEqual({ 'late-busy': 'busy', 'late-idle': 'idle', 'late-parked': 'parked' });
      expect(tip).toBe('Quill 3 more 1 parked · 1 idle · 1 busy');
      expect(calm).not.toContain('Teapot'); // nothing hidden: nothing drawn, the cloud as it was
    } finally {
      state.sessions = saved; // restored even on failure, or every later test runs against this test's sessions
      await page.close();
    }
  }, 60_000);

  it('two clouds talking light a filament between them with packets on it; older traffic glows less; no traffic, no filament', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      { name: 'quill-one', alive: true, kind: 'interactive', repo: 'Quill', lastActivity: t },
      { name: 'bee-one', alive: true, kind: 'interactive', repo: 'lumen', lastActivity: t },
      { name: 'smt-one', alive: true, kind: 'interactive', repo: 'SMT', lastActivity: t },
      { name: 'dump-one', alive: true, kind: 'interactive', repo: 'Teapot', lastActivity: t },
    ];
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated && window.__fg.live.connected, null, {
      timeout: 10_000,
    });
    await page.waitForFunction(
      () => sessions.has('quill-one') && sessions.has('bee-one') && sessions.has('smt-one'),
      null,
      {
        timeout: 10_000,
      },
    );
    const calm = await page.evaluate(() => Object.keys(window.__fg.live.filaments || {}));
    const msg = (from, to, ts) =>
      events.emit({ type: 'message', from, to, repo: '', summary: 'hello', socket: '', tokens: 10, ts });
    for (let i = 0; i < 3; i++) msg('quill-one', 'bee-one', Date.now());
    msg('smt-one', 'dump-one', Date.now() - 25_000); // one message 25 s old: its share has decayed (τ 30 s)
    await page.waitForFunction(() => window.__fg.live.filaments?.['Quill|lumen']?.level > 0.5, null, {
      timeout: 10_000,
    });
    await page.waitForFunction(() => window.__fg.live.filaments['Quill|lumen'].packets.length > 0, null, {
      timeout: 10_000,
    });
    await page.waitForFunction(() => window.__fg.live.filaments['SMT|Teapot'], null, { timeout: 10_000 });
    const r = await page.evaluate(() => {
      const f = window.__fg.live.filaments;
      return {
        keys: Object.keys(f),
        level: f['Quill|lumen'].level,
        old: f['SMT|Teapot'] ? f['SMT|Teapot'].level : 0,
        points: f['Quill|lumen'].points.length,
      };
    });
    state.sessions = saved;
    await page.close();
    expect(calm).toEqual([]);
    expect(r.keys).toContain('Quill|lumen');
    expect(r.level).toBeGreaterThan(0.5);
    expect(r.old).toBeGreaterThan(0.05); // 0.4 × e^(−25/30) ≈ 0.17 when it arrived, less since
    expect(r.old).toBeLessThan(0.2);
    expect(r.points).toBeGreaterThan(10);
  }, 60_000);

  it('the harbour: a busy runner is a lit station beaming to its cloud, the held box a reactor tethered to its holder; calm draws nothing', async () => {
    const saved = { sessions: state.sessions, fleet: state.fleet, box: state.box };
    const t = Date.now();
    state.sessions = [
      saved.sessions[0],
      { name: 'mike', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: t },
      { name: 'paul', alive: true, kind: 'interactive', repo: 'Quill', lastActivity: t },
    ];
    state.fleet = { runners: [{ name: 'orb-1', state: 'idle', job: '', repo: 'Orbit', etaMs: 0 }], ci: {} };
    state.box = { lock: null, vitest: [], containers: [] };
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated && window.__fg.live.harbour, null, {
      timeout: 10_000,
    });
    const calm = await page.evaluate(() => window.__fg.live.harbour);
    // the fleet wakes up: two jobs on two repos' runners, the box held by mike with two vitests and paul waiting
    for (const [name, repo, etaMs] of [
      ['orb-2', 'Orbit', 30_000],
      ['quill-2', 'Quill', 90_000],
    ])
      events.emit({
        type: 'runner',
        name,
        state: 'busy',
        job: `ci / ${name}`,
        repo,
        etaMs,
        totalMs: 120_000,
        ts: Date.now(),
      });
    events.emit({
      type: 'box',
      lock: { holder: 'mike', takenAt: new Date().toISOString() },
      vitest: [
        { pid: 1, etime: '0:10', worktree: 'w', repo: 'Orbit' },
        { pid: 2, etime: '0:11', worktree: 'w', repo: 'Orbit' },
      ],
      next: ['paul'],
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(
      () => window.__fg.live.harbour.stations.length === 2 && window.__fg.live.harbour.reactor?.tether.length > 10,
      null,
      { timeout: 10_000 },
    );
    const r = await page.evaluate(() => {
      const h = window.__fg.live.harbour,
        m = sessions.get('mike');
      return {
        stations: h.stations.map((s) => ({ name: s.name, repo: s.repo, progress: s.progress, end: s.beam.at(-1) })),
        anchors: { Orbit: { ...anchors.Orbit }, Quill: { ...anchors.Quill } },
        reactor: {
          held: h.reactor.held,
          holder: h.reactor.holder,
          sparks: h.reactor.sparks.length,
          queue: h.reactor.queue.map((q) => q.name),
        },
        tetherEnd: h.reactor.tether.at(-1),
        mike: { x: m.x, y: m.y },
        H,
      };
    });
    state.sessions = saved.sessions;
    state.fleet = saved.fleet;
    state.box = saved.box;
    await page.close();
    expect(calm).toEqual({ stations: [], reactor: null }); // nothing running, box free: nothing drawn
    expect(r.stations.map((s) => s.name).sort()).toEqual(['orb-2', 'quill-2']);
    for (const s of r.stations) {
      const a = r.anchors[s.repo];
      expect(Math.hypot(s.end[0] - a.x, s.end[1] - a.y)).toBeLessThan(30); // its beam reaches its own cloud
    }
    const p = Object.fromEntries(r.stations.map((s) => [s.name, s.progress]));
    expect(p['orb-2']).toBeGreaterThan(p['quill-2']); // 30 s left of 120 is further along than 90 s left
    expect(r.reactor).toEqual({ held: true, holder: 'mike', sparks: 2, queue: ['paul'] });
    expect(Math.hypot(r.tetherEnd[0] - r.mike.x, r.tetherEnd[1] - r.mike.y)).toBeLessThan(30);
  }, 60_000);

  it('a cold load never draws a subagent it is about to hide: from the first frame, at most five per repo and no parked one', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      { name: 'lead', alive: true, kind: 'interactive', repo: 'Quill', lastActivity: t },
      ...Array.from({ length: 12 }, (_, i) => ({
        name: `quill-sub${i}`,
        alive: true,
        kind: 'subagent',
        parent: 'lead',
        repo: 'Quill',
        lastActivity: i < 3 ? t - i * 1000 : t - 40 * 60_000, // three live, nine parked
      })),
    ];
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated && window.__fg.live.frames > 90, null, {
      timeout: 20_000,
    });
    // the page's own tally: the most subagents each cloud has drawn on any frame since load
    const r = await page.evaluate(() => ({
      max: window.__fg.live.peakSubs?.Quill || 0,
      parked: window.__fg.live.parked,
    }));
    state.sessions = saved;
    await page.close();
    expect(r.parked).toBe(9);
    expect(r.max).toBeLessThanOrEqual(3); // the three live ones; the parked nine never flash in
  }, 60_000);

  it('a label on its way to a new slot fades over to it rather than cross another label', async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // in one step, so no frame of the page's own runs in between: a label under its planet moves to above it, with
    // another label on either side of the way round
    const r = await page.evaluate(() => {
      /* global sessions, labelDraws */
      window.__fg.live.at = 1; // long settled
      const [X, Y, w, h] = [-5000, -5000, 80, 24];
      const node = (name, x) => ({ name, x, y: Y, vis: 1, labelA: 1, repo: 'lumen' });
      const slot = (n, dy) => ({ x: n.x - w / 2, y: n.y + dy - h / 2, w, h });
      const mover = node('mover', X);
      const sides = [node('left', X - 100), node('right', X + 100)];
      for (const n of [mover, ...sides]) sessions.set(n.name, n);
      for (const n of sides) labelDraws(n, slot(n, 0));
      labelDraws(mover, slot(mover, 30));
      const crossed = [];
      let faded = false;
      for (let i = 0; i < 120; i++) {
        const [[x, y], ...old] = labelDraws(mover, slot(mover, -30));
        faded ||= old.length > 0;
        for (const s of sides.map((n) => slot(n, 0)))
          if (x < s.x + w && x + w > s.x && y < s.y + h && y + h > s.y) crossed.push(i);
      }
      const end = window.__fg.live.labels.mover.drawn;
      return { crossed, faded, end: [end.x, end.y], slot: [X - w / 2, Y - 30 - h / 2] };
    });
    await page.close();
    expect(r.crossed).toEqual([]);
    expect(r.faded).toBe(true);
    expect(r.end).toEqual(r.slot);
  }, 60_000);

  it('labels in one cloud never overlap each other or any planet in it, rings included, through the settle and 4 s after it', async () => {
    const saved = state.sessions;
    const t = Date.now();
    const subs = ['bee19', 'audit2', 'smallbugs', 'bee12', 'bee141'].map((name, i) => ({
      name,
      alive: true,
      kind: 'subagent',
      parent: 'BB/ALC',
      repo: 'lumen',
      lastActivity: t - i * 1000,
    }));
    state.sessions = [
      saved[0],
      { name: 'BB/ALC', alive: true, kind: 'interactive', repo: 'lumen', lastActivity: t },
      ...subs,
    ];
    const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(2500);
    const hits = (a, b) =>
      a.x < b.x + b.w - 0.5 && a.x + a.w > b.x + 0.5 && a.y < b.y + b.h - 0.5 && a.y + a.h > b.y + 0.5;
    const bad = [];
    let ringed = 0;
    let shown = 6;
    for (let k = 0; k < 14; k++) {
      const f = await page.evaluate(() => ({
        labels: window.__fg.live.labels,
        planets: window.__fg.live.planetBoxes,
      }));
      const all = Object.entries(f.labels).filter(([n, l]) => l.repo === 'lumen' && f.planets[n]);
      const labels = all.filter(([, l]) => !l.yielded); // a label with no free spot on its body yields instead
      const planets = Object.entries(f.planets).filter(([, p]) => p.repo === 'lumen');
      ringed = Math.max(ringed, planets.filter(([, p]) => p.boxes.length > 1).length);
      for (const [n, l] of labels) {
        for (const [kind, r] of [
          ['box', l.box],
          ['drawn', l.drawn],
        ]) {
          for (const [m, o] of labels) if (m !== n && hits(r, o.box)) bad.push(`${k} ${kind}: ${n} on label ${m}`);
          for (const [m, p] of planets)
            for (const b of p.boxes) if (hits(r, b)) bad.push(`${k} ${kind}: ${n} on planet ${m}`);
        }
      }
      expect(all.length).toBe(6);
      shown = Math.min(shown, labels.length); // six crowd labels: the cloud spreads, nobody yields
      await page.waitForTimeout(500);
    }
    state.sessions = saved;
    await page.close();
    expect(ringed).toBeGreaterThan(0); // the ring is the widest obstacle
    expect(shown).toBe(6);
    expect(bad).toEqual([]);
  }, 60_000);

  it('labels read in three steps: cloud name dim, session name bright, subagent small and in its repo colour', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      { name: 'BB/ALC', alive: true, kind: 'interactive', repo: 'lumen', lastActivity: t },
      { name: 'bee-nudge', alive: true, kind: 'subagent', parent: 'BB/ALC', repo: 'lumen', lastActivity: t },
    ];
    const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(6000); // past the settle, labels faded fully in
    const r = await page.evaluate(() => {
      const L = window.__fg.live;
      // the brightest pixel and the mean colour of the lit pixels inside a box
      const ink = (b) => {
        const p = ctx.getImageData(
          Math.round(b.x * DPR),
          Math.round(b.y * DPR),
          Math.round(b.w * DPR),
          Math.round(b.h * DPR),
        ).data;
        let n = 0,
          rs = 0,
          gs = 0,
          bs = 0;
        const ys = [];
        for (let i = 0; i < p.length; i += 4) {
          const y = 0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2];
          ys.push(y);
          if (y > 60) {
            n++;
            rs += p[i];
            gs += p[i + 1];
            bs += p[i + 2];
          }
        }
        // the ink's level: the 98th percentile, so a star or ray crossing the box is not read as the text
        ys.sort((a, b) => a - b);
        const max = ys[Math.floor(ys.length * 0.98)] ?? 0;
        return { max, rgb: n ? [rs / n, gs / n, bs / n] : null };
      };
      const px = (f) => +/(\d+)px/.exec(f)[1];
      return {
        style: L.labelStyle,
        sizes: Object.fromEntries(Object.entries(L.labelStyle).map(([k, s]) => [k, px(s.font)])),
        repo: REPOS.lumen.rgb,
        session: ink(L.labels['BB/ALC'].drawn),
        sub: ink(L.labels['bee-nudge'].drawn),
        caption: ink(captions.lumen),
      };
    });
    state.sessions = saved;
    await page.close();
    expect(r.sizes['bee-nudge']).toBeLessThanOrEqual((r.sizes['BB/ALC'] * 2) / 3); // ~60%: 14 px of 21, the floor wins over the ratio
    expect(r.sizes['bee-nudge']).toBeGreaterThanOrEqual(14); // the legibility floor (14 px, not 13)
    expect(r.sizes.Zeus).toBeGreaterThanOrEqual(r.sizes['BB/ALC']);
    expect(r.style['bee-nudge'].rgb).toEqual(r.repo);
    expect(r.caption.max).toBeLessThan(r.session.max); // the cloud name is the dimmest step
    // the subagent's ink is its repo's hue, not white: closer to the repo colour than to grey of the same level
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const m = r.sub.rgb,
      grey = (m[0] + m[1] + m[2]) / 3,
      s = (m[0] + m[1] + m[2]) / (r.repo[0] + r.repo[1] + r.repo[2]);
    expect(
      dist(
        m,
        r.repo.map((c) => c * s),
      ),
    ).toBeLessThan(dist(m, [grey, grey, grey]));
  }, 60_000);

  it('a subagent silent 31 min is parked and counted idle; one that wrote a minute ago is a bright star', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      { name: 'BB/ALC', alive: true, kind: 'interactive', repo: 'lumen', lastActivity: t - 3 * 3600_000 },
      {
        name: 'quiet-mate',
        alive: true,
        kind: 'subagent',
        parent: 'BB/ALC',
        repo: 'lumen',
        lastActivity: t - 31 * 60_000,
      },
      { name: 'busy-mate', alive: true, kind: 'subagent', parent: 'BB/ALC', repo: 'lumen', lastActivity: t - 60_000 },
    ];
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(2500); // the cap runs on its interval
    const r = await page.evaluate(() => ({
      bright: [...sessions.values()].filter((n) => n.vis >= 0.05).map((n) => n.name),
      parked: window.__fg.live.parked,
      hud: document.getElementById('hSessions').textContent,
      idleHidden: document.getElementById('hIdleRow')?.hidden,
      idle: document.getElementById('hIdleRow')?.lastChild.textContent,
    }));
    state.sessions = saved;
    await page.close();
    expect(r.bright).toContain('busy-mate');
    expect(r.bright).not.toContain('quiet-mate');
    expect(r.bright).toContain('BB/ALC'); // an interactive session never parks on silence
    expect(r.parked).toBe(1);
    expect(r.hud).toBe('3'); // Zeus, BB/ALC, busy-mate
    expect(r.idleHidden).toBe(false);
    expect(r.idle).toBe('1');
  }, 60_000);

  it('a planet on screen never waits behind one that is parked or hidden', async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(2500);
    const r = await page.evaluate(async () => {
      const n = [...sessions.values()].find((x) => x.name !== 'Zeus' && x.vis >= 0.05);
      const hidden = ['ghost-1', 'ghost-2', 'ghost-3'].map((g) => planetSpec(g, n.repo)),
        seen = planetSpec(n.name, n.repo);
      planetQueue.push(...hidden, seen);
      pumpPlanets();
      await new Promise((res) => setTimeout(res, 8)); // one task: one planet
      return { seen: !!seen.sheet, hidden: hidden.map((p) => !!p.sheet) };
    });
    await page.close();
    expect(r.seen).toBe(true);
    expect(r.hidden).toEqual([false, false, false]);
  }, 60_000);

  it('a cloud too full even at its widest lets a label yield, and that planet carries a dot', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      ...Array.from({ length: 30 }, (_, i) => ({
        name: `lumen-long-worker-name-${String(i).padStart(2, '0')}`,
        alive: true,
        kind: 'interactive',
        repo: 'lumen',
        lastActivity: t - i * 1000,
      })),
    ];
    const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(3000);
    let widest = 0,
      everYielded = 0;
    const bad = [];
    for (let k = 0; k < 10; k++) {
      const r = await page.evaluate(() => {
        const L = window.__fg.live;
        return {
          spread: L.spread.lumen,
          yielded: Object.entries(L.labels)
            .filter(([n, l]) => l.repo === 'lumen' && l.yielded && sessions.get(n)?.vis >= 0.05)
            .map(([n]) => n),
          dots: L.dots,
        };
      });
      widest = Math.max(widest, r.spread);
      everYielded += r.yielded.length;
      if (r.yielded.length && r.spread < 2.2 - 1e-9) bad.push(`${k}: yielded at spread ${r.spread}`);
      for (const n of r.yielded) if (!r.dots.includes(n)) bad.push(`${k}: ${n} yielded without a dot`);
      await page.waitForTimeout(400);
    }
    state.sessions = saved;
    await page.close();
    expect(widest).toBeCloseTo(2.2, 5); // widened to the cloud radius first
    expect(everYielded).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  }, 60_000);

  it('every label touches its own planet: within the disc and rings plus LABEL_REACH, on the 20-seed sheet', async () => {
    const saved = state.sessions;
    const t = Date.now();
    const sheet = [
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
    state.sessions = [
      saved[0],
      ...sheet.map(([name, repo], i) => ({ name, alive: true, kind: 'interactive', repo, lastActivity: t - i * 1000 })),
    ];
    const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(7000); // every sheet rendered, the settle over, labels arrived
    const far = [];
    let checked = 0;
    for (let k = 0; k < 6; k++) {
      const f = await page.evaluate(() => {
        const L = window.__fg.live;
        const on = Object.keys(L.labels).filter((n) => {
          const s = sessions.get(n);
          return s && s.vis >= 0.05 && s.labelA >= 0.05 && L.planetBoxes[n] && !L.labels[n].yielded;
        });
        return { reach: L.labelReach, on: on.map((n) => [n, L.labels[n].drawn, L.planetBoxes[n].boxes]) };
      });
      for (const [n, r, boxes] of f.on) {
        const d = boxes[0],
          cx = d.x + d.w / 2,
          cy = d.y + d.h / 2;
        let hx = 0,
          hy = 0;
        for (const b of boxes) {
          hx = Math.max(hx, Math.abs(b.x - cx), Math.abs(b.x + b.w - cx));
          hy = Math.max(hy, Math.abs(b.y - cy), Math.abs(b.y + b.h - cy));
        }
        const gx = Math.max(0, r.x - (cx + hx), cx - hx - (r.x + r.w)),
          gy = Math.max(0, r.y - (cy + hy), cy - hy - (r.y + r.h)),
          gap = Math.hypot(gx, gy);
        checked++;
        if (gap > f.reach) far.push(`${k} ${n}: ${gap.toFixed(1)} px off its planet`);
      }
      await page.waitForTimeout(500);
    }
    state.sessions = saved;
    await page.close();
    expect(checked).toBeGreaterThan(6 * 15);
    expect(far).toEqual([]);
  }, 60_000);

  it('Zeus sits 45% down and the clouds ring him: no empty quadrant, no caption within a caption-height of an edge', async () => {
    const saved = state.sessions;
    const t = Date.now();
    const repos = ['Orbit', 'Quill', 'lumen', 'SMT', 'Teapot', 'FleetGalaxy', 'Manus'];
    state.sessions = [
      saved[0],
      ...repos.flatMap((repo, i) =>
        [0, 1].map((j) => ({
          name: `${repo}-s${j}`,
          alive: true,
          kind: 'interactive',
          repo,
          lastActivity: t - i * 1000,
        })),
      ),
    ];
    const page = await browser.newPage({ viewport: { width: 2000, height: 1340 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // The sun and the clouds ease a fraction of the way each frame, so a slow runner (few frames) takes longer to
    // arrive: wait until they have, not for a fixed time (a 7 s wait left Zeus 4.8 px short on CI).
    await page.waitForFunction(
      () => {
        const z = sessions.get('Zeus'),
          goal = window.__fg.live.goal || {};
        const sunHome = Math.hypot(z.x - innerWidth / 2, z.y - innerHeight * 0.45) < 1;
        const keys = Object.keys(goal);
        return (
          sunHome &&
          keys.length >= 7 &&
          keys.every((k) => anchors[k] && Math.hypot(anchors[k].x - goal[k].x, anchors[k].y - goal[k].y) < 2)
        );
      },
      null,
      { timeout: 45_000 },
    );
    await page.waitForTimeout(500); // captions follow their anchors
    const r = await page.evaluate(() => {
      const z = sessions.get('Zeus');
      return {
        W: innerWidth,
        H: innerHeight,
        zeus: [z.x, z.y],
        anchors: Object.fromEntries(Object.entries(anchors).map(([k, a]) => [k, [a.x, a.y]])),
        captions: Object.fromEntries(Object.entries(captions).map(([k, c]) => [k, { ...c }])),
      };
    });
    state.sessions = saved;
    await page.close();
    expect(Math.abs(r.zeus[0] - r.W / 2)).toBeLessThan(4);
    expect(Math.abs(r.zeus[1] - r.H * 0.45)).toBeLessThan(4);
    const quadrants = new Set(
      repos.map((k) => `${r.anchors[k][0] > r.zeus[0] ? 'R' : 'L'}${r.anchors[k][1] > r.zeus[1] ? 'B' : 'T'}`),
    );
    expect([...quadrants].sort()).toEqual(['LB', 'LT', 'RB', 'RT']);
    const near = [];
    for (const k of repos) {
      const c = r.captions[k];
      if (c.y < c.h || c.y + c.h > r.H - c.h || c.x + c.w > r.W - c.h) near.push(`${k} ${JSON.stringify(c)}`);
    }
    expect(near).toEqual([]);
  }, 60_000);

  it('a busy cloud glows wider and brighter, an idle one recedes, easing in over about 10 s', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      ...['a', 'b', 'c'].map((x) => ({
        name: `busy-${x}`,
        alive: true,
        kind: 'interactive',
        repo: 'Quill',
        lastActivity: t,
      })),
      { name: 'lone', alive: true, kind: 'interactive', repo: 'Teapot', lastActivity: t - 600_000 },
    ];
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(1500);
    const early = await page.evaluate(() => ({ ...window.__fg.live.glow }));
    await page.waitForTimeout(12_000);
    const late = await page.evaluate(() => ({ ...window.__fg.live.glow }));
    state.sessions = saved;
    await page.close();
    expect(Math.abs(early.Quill - 1)).toBeLessThan(0.15); // no pop: it eases
    expect(Math.abs(early.Teapot - 1)).toBeLessThan(0.15);
    expect(late.Quill).toBeGreaterThan(1.15);
    expect(late.Teapot).toBeLessThan(0.9);
  }, 60_000);

  it('no cloud caption, belt, filament, packet or harbour piece sits under a panel: a caption that would slides clear of it, away from its side', async () => {
    const saved = state.sessions;
    const t = Date.now();
    const repos = ['Orbit', 'Quill', 'lumen', 'SMT', 'Teapot', 'FleetGalaxy', 'Manus', 'Claude tooling'];
    state.sessions = [
      saved[0],
      ...repos.flatMap((repo) =>
        [0, 1].map((j) => ({ name: `${repo}-s${j}`, alive: true, kind: 'interactive', repo, lastActivity: t })),
      ),
      ...repos.flatMap((repo) =>
        Array.from({ length: 8 }, (_, j) => ({
          name: `${repo}-sub${j}`,
          alive: true,
          kind: 'subagent',
          parent: `${repo}-s0`,
          repo,
          lastActivity: t - j * 60_000,
        })),
      ),
    ];
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForFunction(() => Object.keys(window.__fg.live.belts || {}).length >= 4, null, { timeout: 20_000 });
    // every cloud talks to every other: filaments cross the field, some of them past the panels
    for (const a of repos)
      for (const b of repos)
        if (a < b)
          events.emit({
            type: 'message',
            from: `${a}-s1`,
            to: `${b}-s1`,
            repo: '',
            summary: 'x',
            socket: '',
            tokens: 1,
            ts: Date.now(),
          });
    await page.waitForFunction(() => Object.keys(window.__fg.live.filaments || {}).length >= 10, null, {
      timeout: 20_000,
    });
    const r = await page.evaluate(async () => {
      const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      const under = [],
        belts = new Set(),
        fils = new Set();
      let harb = 0;
      for (let f = 0; f < 20; f++) {
        await new Promise((res) => requestAnimationFrame(res));
        for (const [k, c] of Object.entries(captions)) {
          for (const p of panelRects()) if (hit(c, p)) under.push(k);
        }
        const hb = window.__fg.live.harbour;
        if (hb && (hb.stations.length || hb.reactor)) {
          harb++;
          const pts = [
            ...hb.stations.flatMap((st) => [[st.x, st.y], ...st.beam]),
            ...(hb.reactor
              ? [
                  [hb.reactor.x, hb.reactor.y],
                  ...hb.reactor.sparks,
                  ...hb.reactor.tether,
                  ...hb.reactor.queue.map((q) => [q.x, q.y]),
                ]
              : []),
          ];
          for (const [x, y] of pts)
            for (const p of panelRects()) if (hit({ x: x - 2, y: y - 2, w: 4, h: 4 }, p)) under.push('harbour');
        }
        for (const [k, f] of Object.entries(window.__fg.live.filaments || {})) {
          fils.add(k);
          const pts = [...f.points, ...f.packets.filter((q) => q.drawn).map((q) => [q.x, q.y])];
          for (const [x, y] of pts)
            for (const p of panelRects()) if (hit({ x: x - 2, y: y - 2, w: 4, h: 4 }, p)) under.push(`${k} filament`);
        }
        for (const [k, b] of Object.entries(window.__fg.live.belts || {})) {
          belts.add(k);
          const pts = [...b.dust, ...b.motes.filter((m) => m.drawn).map((m) => [m.x, m.y])];
          for (const [x, y] of pts)
            for (const p of panelRects()) if (hit({ x: x - 2, y: y - 2, w: 4, h: 4 }, p)) under.push(`${k} belt`);
        }
      }
      // forced: a caption half under the left panel and one under the right-hand dock each slide clear, outward
      const [left] = panelRects().filter((p) => p.x + p.w / 2 < W / 2);
      captions.__probeL = { x: left.x + left.w - 60, y: left.y + 40, w: 200, h: 24 };
      const dl = capShift('__probeL');
      const right = { x: W - 300, y: 200, w: 300, h: 200 };
      panelRects(); // fresh, so the probe panel is not dropped by a re-read
      panelCache.rects.push(right);
      captions.__probeR = { x: W - 380, y: 260, w: 200, h: 24 };
      const dr = capShift('__probeR');
      panelCache.rects.pop();
      delete captions.__probeL;
      delete captions.__probeR;
      return {
        under: [...new Set(under)],
        belts: [...belts],
        fils: [...fils],
        harb,
        dl,
        needL: left.x + left.w + 12 - (left.x + left.w - 60),
        dr,
        needR: W - 300 - 12 - (W - 380 + 200),
      };
    });
    state.sessions = saved;
    await page.close();
    expect(r.under).toEqual([]);
    expect(r.belts.length).toBeGreaterThan(0); // the belts were there to be checked
    expect(r.fils.length).toBeGreaterThan(0); // and the filaments
    expect(r.harb).toBeGreaterThan(0); // and the harbour (the default state has a busy runner and a held box)
    expect(r.dl).toBe(r.needL); // pushed right, just clear of the left panel
    expect(r.dr).toBe(r.needR); // pushed left, just clear of a right-hand panel
  }, 60_000);

  it('the working cloud says so in its name: near-white caption; an idle one at 60% hue still clears 3:1 at the brightest nebula', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      ...['a', 'b'].map((x) => ({
        name: `cal-${x}`,
        alive: true,
        kind: 'interactive',
        repo: 'Orbit',
        lastActivity: t,
      })),
      { name: 'quill-quiet', alive: true, kind: 'interactive', repo: 'Quill', lastActivity: t - 600_000 },
    ];
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // the captions and names faded fully in and the ease settled: a loaded box runs fewer frames, so wait on the state
    await page.waitForFunction(
      () =>
        window.__fg.live.capTone?.Orbit?.work > 0.9 &&
        window.__fg.live.capTone?.Quill?.work < 0.1 &&
        capState.Orbit?.a > 0.99 &&
        capState.Quill?.a > 0.99 &&
        cloudAlpha('Orbit') > 0.99 &&
        cloudAlpha('Quill') > 0.99 &&
        sessions.get('cal-a')?.labelA > 0.99 &&
        sessions.get('cal-a')?.vis > 0.9,
      null,
      { timeout: 40_000 },
    );
    const r = await page.evaluate(() => {
      const L = window.__fg.live;
      const lum = (p, i) => 0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2];
      const ink = (b) => {
        const p = ctx.getImageData(
          Math.round(b.x * DPR),
          Math.round(b.y * DPR),
          Math.round(b.w * DPR),
          Math.round(b.h * DPR),
        ).data;
        const ys = [];
        for (let i = 0; i < p.length; i += 4) ys.push(lum(p, i));
        ys.sort((a, b) => a - b);
        return ys[Math.floor(ys.length * 0.98)] ?? 0; // the ink's level, not a star crossing the box
      };
      // the worst case for an idle caption: its own nebula at its brightest, three blobs stacked at the busiest glow
      const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      const rel = (p, i) => 0.2126 * lin(p[i]) + 0.7152 * lin(p[i + 1]) + 0.0722 * lin(p[i + 2]);
      const worst = {};
      for (const [k, { rgb }] of Object.entries(REPOS)) {
        const c = document.createElement('canvas');
        c.width = 400;
        c.height = 60;
        const x = c.getContext('2d');
        x.fillStyle = '#000';
        x.fillRect(0, 0, 400, 60);
        for (let i = 0; i < 3; i++) {
          x.fillStyle = `rgba(${rgb.join(',')},${0.085 * 1.25})`;
          x.fillRect(0, 0, 400, 60);
        }
        const bg = x.getImageData(2, 2, 1, 1).data;
        x.font = CAPTION_FONT;
        x.fillStyle = `rgba(${rgb.join(',')},${idleCapA(rgb)})`; // the idle tone the page draws
        x.fillText('MMMM', 10, 45);
        const p = x.getImageData(10, 20, 200, 30).data;
        let peak = 0;
        for (let i = 0; i < p.length; i += 4) peak = Math.max(peak, rel(p, i));
        worst[k] = (peak + 0.05) / (rel(bg, 0) + 0.05);
      }
      return {
        tone: L.capTone,
        busy: ink(captions.Orbit),
        idle: ink(captions.Quill),
        session: ink(L.labels['cal-a'].drawn),
        worst,
      };
    });
    state.sessions = saved;
    await page.close();
    expect(r.tone.Orbit.work).toBeGreaterThan(0.9);
    expect(r.tone.Quill.work).toBeLessThan(0.1);
    expect(Math.min(...r.tone.Orbit.rgb)).toBeGreaterThanOrEqual(160); // most of the way to white
    expect(r.tone.Quill.rgb).toEqual([167, 139, 250]); // idle keeps its hue
    expect(r.tone.Quill.a).toBeGreaterThanOrEqual(0.6);
    expect(r.busy, JSON.stringify({ busy: r.busy, idle: r.idle, session: r.session })).toBeGreaterThan(r.idle + 40); // one glance: that one is working
    expect(r.busy, JSON.stringify({ busy: r.busy, idle: r.idle, session: r.session })).toBeLessThan(r.session); // still the dimmest step of the hierarchy
    for (const [k, c] of Object.entries(r.worst)) expect(c, k).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('an idle planet keeps its lit and night sides; only its glow and label dim', async () => {
    const saved = state.sessions;
    const t = Date.now();
    state.sessions = [
      saved[0],
      { name: 'quiet-one', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: t - 600_000 },
    ];
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // the planet sheet renders and vis settles toward the idle floor: wait for the dim, not for a fixed time (3.5 s was
    // not enough on a loaded CI runner), then give the sheet a frame to draw at it
    await page.waitForFunction(() => sessions.get('quiet-one')?.vis < 0.45, null, { timeout: 20_000 });
    await page.waitForTimeout(100);
    const r = await page.evaluate(() => {
      const n = sessions.get('quiet-one'),
        sun = sessions.get('Zeus');
      const d = Math.hypot(sun.x - n.x, sun.y - n.y),
        ux = (sun.x - n.x) / d,
        uy = (sun.y - n.y) / d;
      const lum = (x, y) => {
        const p = ctx.getImageData(Math.round(x * DPR) - 1, Math.round(y * DPR) - 1, 3, 3).data;
        let s = 0;
        for (let i = 0; i < p.length; i += 4) s += 0.2126 * p[i] + 0.7152 * p[i + 1] + 0.0722 * p[i + 2];
        return s / 9;
      };
      return {
        vis: n.vis,
        day: lum(n.x + ux * 9, n.y + uy * 9),
        night: lum(n.x - ux * 9, n.y - uy * 9),
        labelA: n.labelA * n.vis,
      };
    });
    state.sessions = saved;
    await page.close();
    expect(r.vis).toBeLessThan(0.45); // it is idle: dimmed
    expect(r.day).toBeGreaterThan(r.night * 4); // a hard terminator, not a flat disc
    expect(r.day).toBeGreaterThan(40);
  }, 60_000);

  it('the test-box tile names the holder the watcher read, in its star colour, with a padlock on its star', async () => {
    const takenAt = new Date(Date.now() - 203_000).toISOString(); // 3:23 ago
    const rows = [
      { pid: 11, etime: '0:30', worktree: 'quill-wt', repo: 'Orbit-mail', kind: 'unit' },
      { pid: 12, etime: '0:20', worktree: 'smt-wt-sso', repo: 'smt-wt-sso', kind: 'integration' },
      { pid: 13, etime: '0:20', worktree: 'smt-wt-sso', repo: 'smt-wt-sso', kind: 'integration' },
      { pid: 14, etime: '0:10', worktree: '?', repo: null, kind: 'unit' },
    ];
    const saved = state.box;
    state.box = { lock: { holder: 'quill-1', takenAt, via: 'owner' }, next: ['Zeus'], vitest: rows, containers: [] };
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    // the holder's repo is named once the watcher's sessions are drawn: wait for it, not for a fixed time
    await page.waitForFunction(() => /\(Quill\)/.test(document.getElementById('fBox')?.textContent || ''), null, {
      timeout: 15_000,
    });
    const held = await page.evaluate(() => ({
      text: document.getElementById('fBox').textContent,
      colour: document.querySelector('#fBox .lock b')?.getAttribute('style'),
      quill: REPOS.Quill.color,
      glyph: window.__fg.live.lockOn,
      also: [...document.querySelectorAll('#fBox .also')].map((e) => [e.textContent, e.getBoundingClientRect().height]),
    }));
    expect(held.text).toMatch(/held by quill-1 \(Quill\) · 3:2\d/);
    expect(held.colour).toBe(`color:${held.quill}`);
    expect(held.text).toContain('next Zeus');
    expect(held.text).toContain('vitest · quill-wt'); // the holder's repo, as a row
    expect(held.text).toContain('also running:');
    // one suite per line, never wrapped mid-item
    expect(held.also.map(([t]) => t)).toEqual(['smt-wt-sso (smt-wt-sso) vitest ×2', 'unidentified vitest']);
    for (const [, h] of held.also) expect(h).toBeLessThan(20);
    expect(held.text).not.toContain('?');
    expect(held.glyph).toBe('quill-1');
    // nobody claimed it: the name is withheld, everything else stays; no recency guess
    state.box = { lock: { holder: null, takenAt, via: null }, next: ['Zeus'], vitest: rows, containers: [] };
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const unknown = await page.evaluate(() => ({
      text: document.getElementById('fBox').textContent,
      glyph: window.__fg.live.lockOn,
      also: [...document.querySelectorAll('#fBox .also')].map((e) => e.textContent),
    }));
    expect(unknown.text).toMatch(/held · holder unknown · 3:2\d/);
    expect(unknown.text).toContain('next Zeus');
    expect(unknown.also).toEqual([
      'Quill (quill-wt) vitest',
      'smt-wt-sso (smt-wt-sso) vitest ×2',
      'unidentified vitest',
    ]); // Orbit is home when nobody is named
    expect(unknown.text).not.toMatch(/held by/);
    expect(unknown.glyph ?? null).toBeNull();
    // held by name for something that is not vitest: say what it runs; with nothing seen, say so neutrally
    state.box = {
      lock: { holder: 'quill-1', takenAt, via: 'owner' },
      next: [],
      vitest: [],
      containers: [],
      activity: [{ pid: 57561, tool: 'eval', detail: 'multi-turn-runner.ts', etime: '01:35' }],
    };
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const evalRun = await page.evaluate(() => [...document.querySelectorAll('#fBox .run')].map((e) => e.textContent));
    const evalText = await page.evaluate(() => document.getElementById('fBox').textContent);
    expect(evalRun).toEqual(['running: eval · multi-turn-runner.ts · 01:35']);
    expect(evalText).not.toContain('no vitest running');
    state.box = {
      lock: { holder: 'quill-1', takenAt, via: 'owner' },
      next: [],
      vitest: [],
      containers: [],
      activity: [],
    };
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const quiet = await page.evaluate(() => document.getElementById('fBox').textContent);
    expect(quiet).toContain('no holder process seen');
    expect(quiet).not.toContain('no vitest running');
    state.box = saved;
    await page.close();
  }, 60_000);

  it('two lanes: each held lane is tethered to its own holder, a free lane says free, and the queue is one queue', async () => {
    const saved = { sessions: state.sessions, fleet: state.fleet, box: state.box };
    const t = Date.now();
    const takenAt = new Date(t - 203_000).toISOString(); // 3:23 ago
    state.sessions = [
      saved.sessions[0],
      { name: 'mike', alive: true, kind: 'interactive', repo: 'Orbit', lastActivity: t },
      { name: 'paul', alive: true, kind: 'interactive', repo: 'Quill', lastActivity: t },
    ];
    state.fleet = { runners: [{ name: 'orb-1', state: 'idle', job: '', repo: 'Orbit', etaMs: 0 }], ci: {} };
    const rows = [
      { pid: 11, etime: '0:30', worktree: 'cal-wt', repo: 'Orbit', kind: 'unit' },
      { pid: 12, etime: '0:20', worktree: 'quill-wt', repo: 'Orbit-mail', kind: 'unit' },
      { pid: 13, etime: '0:10', worktree: 'quill-wt', repo: 'Orbit-mail', kind: 'unit' },
    ];
    const lane1 = {
      lane: 1,
      held: true,
      holder: 'mike',
      purpose: 'full gate',
      takenAt,
      via: 'owner',
      stale: 'ok',
      activity: [{ pid: 9, tool: 'tsc', detail: '', etime: '00:40' }],
    };
    const lane2 = {
      lane: 2,
      held: true,
      holder: 'paul',
      purpose: `CI ${IMG}`,
      takenAt: new Date(t - 60_000).toISOString(),
      via: 'owner',
      stale: 'warn',
      activity: [],
    };
    // (a) both lanes held, by different sessions; `lock` is the one-lock field an older page would read
    state.box = {
      lanes: [lane1, lane2],
      lock: { holder: 'mike', takenAt },
      next: ['Zeus'],
      vitest: rows,
      containers: [],
    };
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await page.goto(`${base}/`, { waitUntil: 'load' });
    await page.waitForFunction(
      () => {
        const rs = window.__fg?.live?.hydrated && window.__fg.live.harbour?.reactors;
        return rs && rs.length === 2 && rs.every((r) => r.tether.length > 10); // the snapshot, not a replayed event
      },
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(1200); // the tile is redrawn on the page's own render tick
    const read = () =>
      page.evaluate(() => {
        const h = window.__fg.live.harbour;
        return {
          cls: document.getElementById('fBox').className,
          lanes: [...document.querySelectorAll('#fBox .lane')].map((e) => ({ cls: e.className, text: e.textContent })),
          text: document.getElementById('fBox').textContent,
          imgs: document.querySelectorAll('#fBox img').length,
          pwned: document.body.dataset.pwned || null,
          reactors: (h.reactors || []).map((r) => {
            const n = r.holder && sessions.get(r.holder);
            const end = r.tether.at(-1);
            return {
              lane: r.lane,
              held: r.held,
              holder: r.holder,
              sparks: r.sparks.length,
              queue: r.queue.map((q) => q.name),
              tether: r.tether.length,
              off: n && end ? Math.hypot(end[0] - n.x, end[1] - n.y) : null,
              x: r.x,
            };
          }),
          primary: h.reactor?.holder ?? null,
          locks: window.__fg.live.locksOn,
        };
      });
    const both = await read();
    expect(both.cls).toBe('box held');
    expect(both.lanes.map((l) => l.cls)).toEqual(['lane held', 'lane held']);
    expect(both.lanes[0].text).toMatch(/^lane 1 held by mike \(Orbit\) · 3:2\d/);
    expect(both.lanes[0].text).toContain('for full gate');
    expect(both.lanes[0].text).toContain('running: tsc · 00:40'); // lane 1's own activity
    expect(both.lanes[0].text).toContain('vitest · cal-wt'); // its repo's suite, under it
    expect(both.lanes[0].text).not.toContain('quill-wt');
    expect(both.lanes[0].text).not.toContain('holder idle');
    expect(both.lanes[1].text).toMatch(/^lane 2 held by paul \(Quill\) · 1:0\d · holder idle/); // per-lane staleness
    expect(both.lanes[1].text).toContain(`for ${look(`CI ${IMG}`)}`); // a hostile purpose is text
    expect(both.lanes[1].text).toContain('vitest · quill-wt');
    expect(both.lanes[1].text).not.toContain('tsc');
    expect([both.imgs, both.pwned]).toEqual([0, null]);
    expect(both.text.match(/next Zeus/g)).toHaveLength(1); // one queue, not one per lane
    expect(both.text).not.toContain('also running');
    expect(both.reactors.map((r) => [r.lane, r.held, r.holder, r.sparks])).toEqual([
      [1, true, 'mike', 1],
      [2, true, 'paul', 2],
    ]);
    for (const r of both.reactors) {
      expect(r.off).toBeLessThan(30); // each tether ends on its own holder
      expect(r.queue).toEqual(['Zeus']);
    }
    expect(both.reactors[1].x).toBeGreaterThan(both.reactors[0].x + 20); // two cores, side by side
    expect(both.locks.sort()).toEqual(['mike', 'paul']); // a padlock on each holder's star
    // (b) lane 1 released, lane 2 still held
    events.emit({
      type: 'box',
      lanes: [
        { lane: 1, held: false },
        { ...lane2, purpose: 'CI rerun', stale: 'bad' },
      ],
      lock: { holder: 'paul', takenAt },
      next: [],
      vitest: rows.slice(1),
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(() => window.__fg.live.harbour.reactors?.[0]?.held === false, null, { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const one = await read();
    expect(one.cls).toBe('box held');
    expect(one.lanes.map((l) => l.cls)).toEqual(['lane free', 'lane held']);
    expect(one.lanes[0].text).toBe('lane 1 free');
    expect(one.lanes[1].text).toMatch(/^lane 2 held by paul \(Quill\) · \d:\d\d · stale lock\?/);
    expect(one.lanes[1].text).toContain('for CI rerun');
    expect(one.text).not.toContain('mike');
    expect(one.reactors.map((r) => [r.lane, r.held, r.holder, r.tether > 10])).toEqual([
      [1, false, null, false], // a free lane has a core and no tether
      [2, true, 'paul', true],
    ]);
    expect(one.primary).toBe('paul');
    expect(one.locks).toEqual(['paul']);
    // (b2) lane 1 let go while somebody is in line: red, how long, who released it; lane 2 says held for vs idle for
    events.emit({
      type: 'box',
      lanes: [
        {
          lane: 1,
          held: false,
          released: { holder: `mike${IMG}`, at: new Date(t - 30_000).toISOString() },
          waitingSince: new Date(Date.now() - 200_000).toISOString(),
        },
        {
          ...lane2,
          purpose: 'CI rerun',
          stale: 'warn',
          estimateMin: 40,
          idleSince: new Date(Date.now() - 150_000).toISOString(),
          lastRun: { tool: 'terraform', detail: '' },
        },
      ],
      lock: { holder: 'paul', takenAt },
      next: ['Zeus'],
      vitest: [],
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(() => /in line/.test(document.getElementById('fBox').textContent), null, {
      timeout: 10_000,
    });
    const waiting = await read();
    expect(waiting.lanes[0].text).toMatch(/^lane 1 free · free for 3:2\d while someone is in line/);
    expect(waiting.lanes[0].text).toContain('waiting for Zeus');
    expect(waiting.imgs).toBe(0); // the released holder's name is text, never markup
    expect(waiting.lanes[1].text).toMatch(/· 1:0\d of ~40 min · idle 2:3\d \(last: terraform\) · holder idle/);
    // (b3) lane 2 held but waiting on purpose (the orchestrator's waiting_on): calm words, no "holder idle", no "no holder process"
    events.emit({
      type: 'box',
      lanes: [
        { lane: 1, held: false },
        { ...lane2, stale: 'ok', waitingOn: `dev CI re-run ${IMG}` },
      ],
      lock: { holder: 'paul', takenAt },
      next: [],
      vitest: [],
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(() => /waiting on:/.test(document.getElementById('fBox').textContent), null, {
      timeout: 10_000,
    });
    const calmWait = await read();
    expect(calmWait.lanes[1].text).toContain(`waiting on: dev CI re-run ${look(IMG)}`);
    expect(calmWait.lanes[1].text).not.toMatch(/holder idle|stale lock|no holder process/);
    expect(calmWait.imgs).toBe(0);
    // (c) every lane free, nothing running or waiting: the tile says so and the harbour draws nothing; the count grew
    // to three (2026-12-07) and the tile follows it with no reload
    events.emit({
      type: 'box',
      lanes: [
        { lane: 1, held: false },
        { lane: 2, held: false },
        { lane: 3, held: false },
      ],
      lock: null,
      next: [],
      vitest: [],
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(() => window.__fg.live.harbour.reactor === null, null, { timeout: 10_000 });
    await page.waitForTimeout(1200);
    const free = await read();
    expect(free.cls).toBe('box');
    expect(free.lanes.map((l) => [l.cls, l.text])).toEqual([
      ['lane free', 'lane 1 free'],
      ['lane free', 'lane 2 free'],
      ['lane free', 'lane 3 free'],
    ]);
    expect(free.text).not.toMatch(/held|unknown/);
    expect(free.reactors).toEqual([]);
    expect(free.locks).toEqual([]);
    // (d) a runner is busy, lane 2 is held, then released: the harbour is still drawn (for the runner), and the
    // place where lane 2's core was must not go on answering the hover with "held by paul"
    events.emit({
      type: 'runner',
      name: 'orb-1',
      state: 'busy',
      job: 'ci / unit',
      repo: 'Orbit',
      etaMs: 60_000,
      totalMs: 120_000,
      ts: Date.now(),
    });
    events.emit({
      type: 'box',
      lanes: [{ lane: 1, held: false }, lane2],
      lock: { holder: 'paul', takenAt },
      next: [],
      vitest: [],
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(
      () => window.__fg.live.harbour.reactors?.[1]?.held && window.__fg.live.harbour.stations.length === 1,
      null,
      { timeout: 10_000 },
    );
    const core = await page.evaluate(() => {
      const r = window.__fg.live.harbour.reactors[1];
      return { x: r.x, y: r.y };
    });
    const hover = async () => {
      await page.mouse.move(5, 5);
      await page.evaluate(() => {
        document.getElementById('tip').style.display = 'none';
      });
      await page.mouse.move(core.x, core.y);
      await page.waitForTimeout(200);
      return page.evaluate(() => {
        const tip = document.getElementById('tip');
        return tip.style.display === 'block' ? tip.textContent : '';
      });
    };
    expect(await hover()).toMatch(/test box · lane 2.*held by paul/); // while it is held, the hover says so
    events.emit({
      type: 'box',
      lanes: [
        { lane: 1, held: false },
        { lane: 2, held: false },
      ],
      lock: null,
      next: [],
      vitest: [],
      containers: [],
      ts: Date.now(),
    });
    await page.waitForFunction(
      () => window.__fg.live.harbour.reactor === null && window.__fg.live.harbour.stations.length === 1,
      null,
      { timeout: 10_000 },
    );
    expect(await hover()).not.toMatch(/test box|held by/);
    state.sessions = saved.sessions;
    state.fleet = saved.fleet;
    state.box = saved.box;
    await page.close();
  }, 60_000);
});

// The paths the block above does not reach: every hover tooltip (star, ray, surface chip, belt, runner station, box
// core), the settings (orchestrator, shared Chrome profile), the shared-Chrome conflict warning, the friendly repo
// names (the values of repoNames), the box-lane fields, and names equal to the built-in object keys.
describe.skipIf(!chromium)('tooltips, settings, conflicts, box lanes and built-in key names stay inert', () => {
  const savedSettings = { ...SETTINGS };
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-x2-')), 'e.jsonl'));
  const t0 = Date.now();
  const ORCH = `Z${IMG}`; // the configured sun
  const PROFILE = `P${IMG}`; // the configured shared Chrome profile
  const FRIENDLY = `Q${IMG}`; // a repoNames value: the repo's shown name
  const A = `A${IMG}`;
  const B = `B${IMG}`;
  const lane1 = {
    lane: 1,
    held: true,
    holder: A,
    purpose: `p ${payload}`,
    takenAt: new Date(t0 - 200_000).toISOString(),
    via: 'owner',
    stale: 'warn',
    idleSince: new Date(t0 - 90_000).toISOString(),
    lastRun: { tool: `L${IMG}`, detail: '' },
    activity: [{ pid: 9, tool: `T${IMG}`, detail: payload, etime: `E${IMG}` }],
  };
  const lane2 = { lane: 2, held: false, released: { holder: `R${IMG}`, at: new Date(t0 - 30_000).toISOString() } };
  const subs = Array.from({ length: 6 }, (_, i) => ({
    name: `s${i}${IMG}`,
    alive: true,
    kind: 'subagent',
    parent: A,
    repo: 'orbit-src',
    lastActivity: t0 - i * 60_000,
  }));
  const state = {
    now: t0,
    repoNames: { 'orbit-src': FRIENDLY },
    sessions: [
      { name: ORCH, alive: true, kind: 'interactive', repo: 'orbit-src', lastActivity: t0 },
      {
        name: A,
        alive: true,
        kind: 'interactive',
        repo: 'orbit-src',
        needsInput: `Allow ${payload}?`,
        lastActivity: t0,
      },
      { name: B, alive: true, kind: 'interactive', repo: 'orbit-src', lastActivity: t0 },
      ...subs,
    ],
    // both hold the shared profile at once: the conflict warning names them
    surfaces: [
      {
        session: A,
        kind: 'chrome-extension',
        name: PROFILE,
        detail: payload,
        host: payload,
        url: JS,
        since: t0 - 60_000,
      },
      {
        session: B,
        kind: 'chrome-extension',
        name: PROFILE,
        detail: payload,
        host: payload,
        url: JS,
        since: t0 - 10_000,
      },
    ],
    tokens24h: 1,
    fleet: {
      runners: [
        { name: `r${IMG}`, state: 'busy', job: `job ${payload}`, repo: 'orbit-src', etaMs: 60_000, totalMs: 120_000 },
      ],
      ci: {},
    },
    box: { lanes: [lane1, lane2], next: [`N${IMG}`], vitest: [], containers: [] },
  };
  const http = createServer({ events, state: () => state }, { port: 0 });
  // Each test starts from this state, whatever the one before changed or failed to put back: one failure used to
  // leave its sessions behind and fail the next test as well.
  const pristine = structuredClone(state);
  afterEach(() => {
    for (const k of Object.keys(state)) if (!(k in pristine)) delete state[k];
    Object.assign(state, structuredClone(pristine));
  });
  let browser;
  let base;
  beforeAll(async () => {
    Object.assign(SETTINGS, { orchestrator: ORCH, sharedChromeProfile: PROFILE });
    await http.listen();
    base = `http://127.0.0.1:${http.server.address().port}`;
    browser = await chromium.launch();
  }, 60_000);
  afterAll(async () => {
    Object.assign(SETTINGS, savedSettings);
    await browser?.close();
    await http.close();
  });

  const openPage = async (path, viewport = { width: 1600, height: 1000 }) => {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(`${base}${path}`, { waitUntil: 'load' });
    return { page, errors };
  };
  // the whole document: no element, handler or hostile attribute value came from the data
  const sweep = (page) =>
    page.evaluate(() => {
      const attrs = [];
      for (const el of document.querySelectorAll('*'))
        for (const a of el.attributes) attrs.push({ tag: el.tagName, name: a.name, value: a.value });
      return {
        imgs: document.querySelectorAll('img').length,
        pwned: document.body.dataset.pwned || null,
        handlers: attrs.filter((a) => /^on/i.test(a.name)).map((a) => `${a.tag}.${a.name}`),
        hostileAttrs: attrs
          .filter((a) => /[<>]|javascript:|onerror="/i.test(a.value))
          .map((a) => `${a.tag}.${a.name}=${a.value}`),
      };
    });
  // hover one point of the page and read #tip as the page left it
  const tipAt = async (page, x, y) => {
    await page.mouse.move(2, 2);
    await page.evaluate(() => {
      document.getElementById('tip').style.display = 'none';
    });
    await page.mouse.move(x, y);
    await page.waitForTimeout(150);
    return page.evaluate(() => {
      const tip = document.getElementById('tip');
      return {
        shown: tip.style.display === 'block',
        text: tip.textContent,
        imgs: tip.querySelectorAll('img').length,
        bs: tip.querySelectorAll('b').length,
        handlers: [...tip.querySelectorAll('*')].flatMap((el) =>
          [...el.attributes].filter((a) => /^on/i.test(a.name)).map((a) => a.name),
        ),
        pwned: document.body.dataset.pwned || null,
      };
    });
  };
  const inert = (tip) => {
    expect(tip.shown).toBe(true);
    expect(tip.imgs).toBe(0);
    expect(tip.bs).toBe(1); // the tooltip's own heading, nothing the data made
    expect(tip.handlers).toEqual([]);
    expect(tip.pwned).toBeNull();
  };

  it('every hover tooltip (star, ray, surface chip, belt, runner station, box core) shows hostile data as look-alike text', async () => {
    const { page, errors } = await openPage('/');
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    const a = look(A);
    const b = look(B);
    await page
      .waitForFunction(
        ([a, b]) =>
          sessions.get(a)?.vis > 0.2 &&
          sessions.get(b)?.vis > 0.2 &&
          window.__fg.live.harbour?.stations?.length === 1 &&
          window.__fg.live.harbour?.reactors?.length === 2 &&
          Object.values(window.__fg.live.belts || {}).some((x) => x.n > 0),
        [a, b],
        { timeout: 20_000 },
      )
      .catch(async (e) => {
        const why = await page.evaluate(
          ([a, b]) => ({
            va: sessions.get(a)?.vis,
            vb: sessions.get(b)?.vis,
            h: window.__fg.live.harbour?.stations?.length,
            r: window.__fg.live.harbour?.reactors?.length,
            belts: Object.keys(window.__fg.live.belts || {}),
            parked: window.__fg.live.parked,
          }),
          [a, b],
        );
        throw new Error(`${e.message} ${JSON.stringify(why).slice(0, 800)}`);
      });
    await page.waitForTimeout(1500); // settle, then hold the picture still
    await page.evaluate(() => {
      window.__fg.freeze = true;
    });
    // a message ray from A to B, live
    events.emit({
      type: 'message',
      from: A,
      to: B,
      repo: 'orbit-src',
      summary: payload,
      socket: '',
      tokens: 900,
      ts: Date.now(),
    });
    await page.waitForFunction(() => window.__fg.rays.length > 0, null, { timeout: 10_000 });
    await page.waitForTimeout(300);
    const at = await page.evaluate(
      ([a, k]) => {
        const free = (x, y, far = 30) =>
          document.elementFromPoint(x, y) === canvas &&
          [...sessions.values()].every((n) => n.vis <= 0.1 || Math.hypot(n.x - x, n.y - y) > far);
        const r = window.__fg.rays.find((r) => r.from === a);
        let ray = null;
        for (let i = 1; i < 20 && r && !ray; i++) {
          const [x, y] = bez(r, i / 20);
          if (free(x, y)) ray = { x, y };
        }
        const n = sessions.get(a);
        const chip = n.chip.getBoundingClientRect();
        const h = window.__fg.live.harbour;
        const cap = captions[k];
        return {
          star: { x: n.x, y: n.y },
          ray,
          chip: { x: chip.left + chip.width / 2, y: chip.top + chip.height / 2 },
          station: { x: h.stations[0].x, y: h.stations[0].y },
          core: { x: h.reactors[0].x, y: h.reactors[0].y },
          belt: cap && {
            x: cap.x + cap.w / 2,
            y: cap.y + cap.h / 2,
            free: free(cap.x + cap.w / 2, cap.y + cap.h / 2, 22),
          },
          beltKeys: Object.keys(window.__fg.live.belts),
        };
      },
      [a, look(FRIENDLY)],
    );
    expect(at.beltKeys).toEqual([look(FRIENDLY)]); // the friendly name is the cloud's key, neutralised

    const star = await tipAt(page, at.star.x, at.star.y);
    inert(star);
    expect(star.text).toContain(a);
    expect(star.text).toContain(look(FRIENDLY)); // its repo, by the friendly name
    expect(star.text).toContain(`⚠ ${look(`Allow ${payload}?`)}`);
    expect(star.text).toContain(`${look(PROFILE)}`); // the surface it holds
    expect(star.text).toContain(look(payload));

    expect(at.ray).not.toBeNull();
    const ray = await tipAt(page, at.ray.x, at.ray.y);
    inert(ray);
    expect(ray.text).toContain(`${a} → ${b}`);
    expect(ray.text).toContain(`“${look(payload)}”`);

    const chip = await tipAt(page, at.chip.x, at.chip.y);
    inert(chip);
    expect(chip.text).toContain(a);
    expect(chip.text).toContain(look(PROFILE));
    expect(chip.text).toContain(look(payload));
    expect(chip.text).not.toContain('javascript:');

    const station = await tipAt(page, at.station.x, at.station.y);
    inert(station);
    expect(station.text).toContain(look(`r${IMG}`));
    expect(station.text).toContain(look(FRIENDLY));
    expect(station.text).toContain(look(`job ${payload}`));

    const core = await tipAt(page, at.core.x, at.core.y);
    inert(core);
    expect(core.text).toContain(`test box · lane 1 held by ${a}`);
    expect(core.text).toContain(`for ${look(lane1.purpose)}`);
    expect(core.text).toContain(`next ${look(`N${IMG}`)}`);

    expect(at.belt?.free).toBe(true);
    const belt = await tipAt(page, at.belt.x, at.belt.y);
    inert(belt);
    expect(belt.text).toMatch(new RegExp(`^${look(FRIENDLY).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} 1 more`));

    expect(await sweep(page)).toEqual({ imgs: 0, pwned: null, handlers: [], hostileAttrs: [] });
    expect(errors).toEqual([]);
    await page.close();
  }, 90_000);

  it('a hostile orchestrator, shared Chrome profile, conflict, friendly repo name and box-lane fields render as text', async () => {
    const { page, errors } = await openPage('/');
    await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('.alert.warn'), null, { timeout: 10_000 });
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => ({
      sun: SUN,
      profile: SHARED_PROFILE,
      stars: [...sessions.keys()],
      warn: document.querySelector('.alert.warn').textContent,
      warnQ: document.querySelector('.alert.warn .q').textContent,
      warnBs: document.querySelectorAll('.alert.warn b').length,
      surfaces: document.getElementById('sRows').textContent,
      legend: document.getElementById('legend').textContent,
      lanes: [...document.querySelectorAll('#fBox .lane')].map((e) => e.textContent),
      box: document.getElementById('fBox').textContent,
      boxBs: [...document.querySelectorAll('#fBox b')].map((e) => e.textContent),
      runner: [...document.querySelectorAll('.runner .j')].map((e) => e.textContent),
    }));
    expect(r.sun).toBe(look(ORCH)); // the render copy; the sun is the configured session
    expect(r.stars).toContain(look(ORCH));
    expect(r.profile).toBe(look(PROFILE));
    // the shared-Chrome conflict: both holders and the host are text
    expect(r.warn).toContain(`shared Chrome (${look(PROFILE)})`);
    expect(r.warnQ).toBe(`${look(B)} tried the shared Chrome while ${look(A)} holds it on ${look(payload)}`);
    expect(r.warnBs).toBe(2); // "Browser conflict" and the first holder: the mockup's own
    expect(r.surfaces).toContain(look(PROFILE));
    expect(r.surfaces).toContain('SHARED');
    // the friendly name (a repoNames value) in the legend, the lane and the runner row
    expect(r.legend).toContain(look(FRIENDLY));
    expect(r.legend).not.toContain('orbit-src');
    expect(r.runner.some((t) => t.startsWith(`${look(FRIENDLY)} · ${look(`job ${payload}`)}`))).toBe(true);
    // the box lanes, field by field
    expect(r.lanes[0]).toMatch(new RegExp(`^lane 1 held by ${look(A).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(`));
    expect(r.lanes[0]).toContain(`(${look(FRIENDLY)})`);
    expect(r.lanes[0]).toContain(`(last: ${look(`L${IMG}`)})`);
    expect(r.lanes[0]).toContain(`for ${look(lane1.purpose)}`);
    expect(r.lanes[0]).toContain(`running: ${look(`T${IMG}`)} · ${look(payload)} · ${look(`E${IMG}`)}`);
    expect(r.lanes[1]).toContain(`released by ${look(`R${IMG}`)}, waiting for ${look(ORCH)}`);
    expect(r.box).toContain(`next ${look(`N${IMG}`)}`);
    expect(r.boxBs).toEqual([look(A), 'free']); // the holder's name and the free lane's word: nothing else bold
    expect(await sweep(page)).toEqual({ imgs: 0, pwned: null, handlers: [], hostileAttrs: [] });
    expect(errors).toEqual([]);
    await page.close();
    // the CI timeline reads the same settings and lanes, as textContent
    const ci = await openPage('/ci.html', { width: 1400, height: 1200 });
    await ci.page.waitForFunction(() => window.__ci?.state?.settings, null, { timeout: 10_000 });
    await ci.page.waitForTimeout(1500);
    const c = await ci.page.evaluate(() => ({
      chart: document.getElementById('chart').textContent,
      answer: document.getElementById('answer').textContent,
    }));
    expect(c.chart).toContain(`released, waiting for ${ORCH}`);
    expect(c.chart).toContain(`Shared browser · ${PROFILE}`);
    expect(c.answer).toContain(A);
    // ci.js puts names in title attributes with setAttribute, where markup is only text: no element, no handler
    const cs = await sweep(ci.page);
    expect([cs.imgs, cs.pwned, cs.handlers]).toEqual([0, null, []]);
    expect(ci.errors).toEqual([]);
    await ci.page.close();
  }, 90_000);

  it('repo, session, runner and fleet names equal to built-in object keys draw without an error or a write to Object.prototype', async () => {
    const saved = { ...state };
    const t = Date.now();
    const KEYS = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];
    const s = (name, repo) => ({ name, alive: true, kind: 'interactive', repo, lastActivity: t });
    Object.assign(state, {
      // computed keys: a literal `__proto__:` would set the prototype; these are own keys, as JSON.parse makes them
      repoNames: { constructor: 'valueOf', toString: 'hasOwnProperty', ['__proto__']: 'isPrototypeOf' },
      sessions: [s(ORCH, 'orbit-src'), ...KEYS.map((k) => s(k, k)), s('isPrototypeOf', 'valueOf')],
      surfaces: [{ session: 'constructor', kind: 'chrome-extension', name: 'toString', host: '__proto__', since: t }],
      fleet: {
        runners: [
          { name: 'constructor-1', state: 'busy', job: 'unit', repo: 'hasOwnProperty', etaMs: 60_000, totalMs: 90_000 },
          { name: '__proto__-1', state: 'idle', job: '', repo: '__proto__', etaMs: 0 },
          { name: 'toString-2', state: 'idle', job: '', repo: 'toString', etaMs: 0 },
        ],
        ci: {
          constructor: { queued: 1, running: 1 },
          toString: { queued: 2, running: 0 },
          ['__proto__']: { queued: 1, running: 0 },
        },
        health: {
          constructor: { fleet: 'toString', online: 0, expected: 1, queued: 1, noRunner: true },
          hasOwnProperty: { fleet: 'valueOf', online: 1, expected: 1, queued: 0, noRunner: false },
          ['__proto__']: { fleet: '__proto__', online: 0, expected: 1, queued: 0, noRunner: true },
        },
      },
      box: {
        lanes: [
          {
            lane: 1,
            held: true,
            holder: 'constructor',
            purpose: 'toString',
            takenAt: new Date(t - 60_000).toISOString(),
            stale: 'ok',
          },
          { lane: 2, held: false, released: { holder: '__proto__', at: new Date(t - 30_000).toISOString() } },
        ],
        next: ['__proto__', 'hasOwnProperty'],
        vitest: [{ pid: 3, etime: '0:10', worktree: 'toString', repo: 'constructor' }],
        containers: ['valueOf'],
      },
      pushes: {
        flying: [
          {
            pushPid: 7,
            session: 'constructor',
            dock: '__proto__',
            branch: 'toString',
            sha: 'abc1234',
            startedAt: t - 30_000,
            approach: 1,
            steps: ['hasOwnProperty'],
          },
        ],
        done: [],
      },
    });
    // what a fresh page's Object.prototype looks like, to compare against
    const blank = await browser.newPage();
    const proto = () => ({
      own: Object.getOwnPropertyNames(Object.prototype).sort(),
      builtins: ['constructor', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf'].map((k) => typeof {}[k]),
      plain: Object.getPrototypeOf({}) === Object.prototype && Object.prototype.toString.call([]) === '[object Array]',
      polluted: ['color', 'rgb', 'n', 'a', 'x', 'y', 'fleet', 'q', 'r'].filter((k) => k in {}),
    });
    const fresh = await blank.evaluate(proto);
    await blank.close();
    expect(fresh.builtins).toEqual(['function', 'function', 'function', 'function', 'function']);
    expect(fresh.polluted).toEqual([]);
    try {
      const { page, errors } = await openPage('/');
      await page.waitForFunction(() => window.__fg?.live?.hydrated, null, { timeout: 10_000 });
      await page.waitForTimeout(3000); // the 1 s cap/hide timers and the render tick, several times over
      // a live round too: the same names over SSE
      events.emit({
        type: 'message',
        from: 'constructor',
        to: '__proto__',
        repo: 'toString',
        summary: 'hasOwnProperty',
        socket: '',
        tokens: 900,
        ts: Date.now(),
      });
      events.emit({
        type: 'runner',
        name: 'toString-1',
        state: 'busy',
        job: 'constructor',
        repo: '__proto__',
        etaMs: 30_000,
        totalMs: 60_000,
        ts: Date.now(),
      });
      events.emit({ type: 'ci', repo: 'hasOwnProperty', queued: 1, running: 0, ts: Date.now() });
      events.emit({
        type: 'fleet_health',
        fleets: { toString: { fleet: 'constructor', online: 0, expected: 1, queued: 1, noRunner: true } },
        ts: Date.now(),
      });
      events.emit({
        type: 'session_seen',
        from: 'valueOf',
        repo: 'constructor',
        kind: 'interactive',
        summary: 'session started',
        socket: '',
        ts: Date.now(),
      });
      await page.waitForTimeout(2500);
      const r = await page.evaluate(() => ({
        stars: [...sessions.keys()].map((k) => k.replace('⁠', '')).sort(),
        legend: document.getElementById('legend').textContent,
        box: document.getElementById('fBox').textContent,
        runners: [...document.querySelectorAll('#fRunners .runner')].length,
      }));
      const after = await page.evaluate(proto);
      expect(errors).toEqual([]);
      expect(after).toEqual(fresh);
      for (const k of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'])
        expect(r.stars).toContain(k);
      // the legend shows friendly names: constructor→valueOf, toString→hasOwnProperty, and __proto__→isPrototypeOf now
      // that the server keeps a `__proto__` key
      for (const k of ['valueOf', 'isPrototypeOf', 'hasOwnProperty']) expect(r.legend).toContain(k);
      expect(r.box).toMatch(/lane 1 held by ⁠constructor/);
      expect(r.box).toContain('released by ⁠__proto__');
      expect(r.runners).toBeGreaterThan(0);
      await page.close();
      // the CI timeline reads the raw names (textContent, null-prototype maps)
      const ci = await openPage('/ci.html', { width: 1400, height: 1200 });
      await ci.page.waitForFunction(() => window.__ci?.live, null, { timeout: 10_000 });
      events.emit({
        type: 'box',
        lanes: state.box.lanes,
        queue: [{ session: 'constructor', estimateMin: 5 }],
        summary: 'box',
        ts: Date.now(),
      });
      events.emit({
        type: 'runner',
        name: 'hasOwnProperty-1',
        state: 'busy',
        job: 'toString',
        repo: 'constructor',
        etaMs: 30_000,
        ts: Date.now(),
      });
      events.emit({
        type: 'fleet_health',
        fleets: { constructor: { fleet: 'toString', online: 0, expected: 1, queued: 1, noRunner: true } },
        ts: Date.now(),
      });
      await ci.page.waitForTimeout(2000);
      const chart = await ci.page.evaluate(() => document.getElementById('chart').textContent);
      const ciAfter = await ci.page.evaluate(proto);
      expect(ci.errors).toEqual([]);
      expect(ciAfter).toEqual(fresh);
      expect(chart).toContain('constructor');
      expect(chart).toContain('toString');
      expect(chart).toContain('__proto__');
      await ci.page.close();
    } finally {
      for (const k of Object.keys(state)) delete state[k];
      Object.assign(state, saved);
    }
  }, 90_000);
});
