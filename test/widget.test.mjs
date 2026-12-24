import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { infoPlist, SOURCES } from '../scripts/widget.mjs';
import { createServer } from '../src/server.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { chromium } from './browser.mjs';

const swift = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'swiftc']).status === 0;
const tmp = () => mkdtempSync(join(tmpdir(), 'fg-widget-'));

describe('the widget app', () => {
  it('Info.plist: the port and the key file path, escaped; a bad port is refused', () => {
    const p = infoPlist({ port: 5000, tokenFile: '/a & b/<data>/token' });
    expect(p).toContain('<key>FGPort</key><integer>5000</integer>');
    expect(p).toContain('<string>/a &amp; b/&lt;data&gt;/token</string>');
    expect(() => infoPlist({ port: Number('x'), tokenFile: '' })).toThrow(/not a port/);
    expect(() => infoPlist({ port: 70_000, tokenFile: '' })).toThrow(/not a port/);
  });

  it.skipIf(!swift)(
    'the Swift sources typecheck',
    () => {
      execFileSync('swiftc', ['-typecheck', ...SOURCES], { stdio: 'pipe' });
    },
    120_000,
  );

  it.skipIf(!swift)(
    'the strip: full height on either side, width clamped to the display, the dragged edge under the mouse',
    () => {
      const dir = tmp();
      // a display to the right of the main one, with a 40-point Dock below and a 30-point menu bar above
      writeFileSync(
        join(dir, 'main.swift'),
        `import AppKit
let a = CGRect(x: 1000, y: 40, width: 1600, height: 830)
func show(_ r: CGRect) { print(Int(r.minX), Int(r.minY), Int(r.width), Int(r.height)) }
show(Placement.frame(width: 400, side: .left, in: a))
show(Placement.frame(width: 400, side: .right, in: a))
show(Placement.frame(width: 10, side: .right, in: a))
show(Placement.frame(width: 9999, side: .right, in: a))
show(Placement.frame(width: .nan, side: .left, in: a))
print(Int(Placement.width(draggedTo: 1500, side: .left, in: a)), Int(Placement.width(draggedTo: 2000, side: .right, in: a)))
// the grip itself, in a window 300 points from the left: a drag reports the mouse's place on screen, a release ends it
let w = NSWindow(contentRect: CGRect(x: 300, y: 0, width: 400, height: 500), styleMask: .borderless, backing: .buffered, defer: true)
let g = Grip(frame: CGRect(x: 0, y: 0, width: 8, height: 500))
w.contentView!.addSubview(g)
var log: [String] = []
g.onDrag = { log.append("drag \\(Int($0))") }
g.onDrop = { log.append("drop") }
func mouse(_ t: NSEvent.EventType, _ x: CGFloat) -> NSEvent {
  NSEvent.mouseEvent(with: t, location: CGPoint(x: x, y: 9), modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber,
    context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
}
g.mouseDown(with: mouse(.leftMouseDown, 4))
g.mouseDragged(with: mouse(.leftMouseDragged, -96))
g.mouseUp(with: mouse(.leftMouseUp, -96))
print(log.joined(separator: ", "))
`,
      );
      const exe = join(dir, 'placement');
      execFileSync('swiftc', ['-o', exe, join(dir, 'main.swift'), ...SOURCES.filter((f) => !f.endsWith('main.swift'))]);
      expect(execFileSync(exe, { encoding: 'utf8' }).trim().split('\n')).toEqual([
        '1000 40 400 830',
        '2200 40 400 830',
        '2320 40 280 830',
        '1000 40 1600 830',
        '1000 40 420 830',
        '500 600',
        'drag 204, drop',
      ]);
    },
    120_000,
  );

  it.skipIf(!swift)(
    "the key goes only to this user's own listener: not to another account's, nor to a port nobody holds",
    async () => {
      const dir = tmp();
      writeFileSync(
        join(dir, 'main.swift'),
        `import Foundation
let port = Int(CommandLine.arguments[1])!
listens(on: port) { mine in
  listens(on: port, uid: getuid() + 1) { other in
    print(mine, other)
    exit(0)
  }
}
dispatchMain()
`,
      );
      const exe = join(dir, 'listens');
      execFileSync('swiftc', [
        '-o',
        exe,
        join(dir, 'main.swift'),
        ...SOURCES.filter((f) => f.endsWith('Listener.swift')),
      ]);
      const held = createTcp();
      await new Promise((r) => held.listen(0, '127.0.0.1', () => r(undefined)));
      const { port } = held.address();
      const ask = () => execFileSync(exe, [String(port)], { encoding: 'utf8' }).trim();
      expect(ask()).toBe('true false');
      await new Promise((r) => held.close(r));
      expect(ask()).toBe('false false');
    },
    120_000,
  );

  it.skipIf(!swift)(
    "FleetGalaxy's address opens in the browser only while this user holds the port; other links always do",
    async () => {
      const dir = tmp();
      writeFileSync(
        join(dir, 'main.swift'),
        `import Foundation
let port = Int(CommandLine.arguments[1])!
let own = URL(string: "http://127.0.0.1:\\(port)/ci.html")!
func ask(_ url: URL, _ uid: uid_t, _ next: @escaping () -> Void) {
  ifSafe(url, port: port, uid: uid, open: { print("open"); next() }, refuse: { print("refuse"); next() })
}
ask(own, getuid()) { ask(own, getuid() + 1) { ask(URL(string: "https://example.com/")!, getuid() + 1) { exit(0) } } }
dispatchMain()
`,
      );
      const exe = join(dir, 'safe');
      const listener = SOURCES.filter((f) => f.endsWith('Listener.swift'));
      execFileSync('swiftc', ['-o', exe, join(dir, 'main.swift'), ...listener]);
      const held = createTcp();
      await new Promise((r) => held.listen(0, '127.0.0.1', () => r(undefined)));
      const { port } = held.address();
      const ask = () =>
        execFileSync(exe, [String(port)], { encoding: 'utf8' })
          .trim()
          .split('\n');
      expect(ask()).toEqual(['open', 'refuse', 'open']); // ours, then as if another user's process held it
      await new Promise((r) => held.close(r));
      expect(ask()).toEqual(['refuse', 'refuse', 'open']);
      // the app has no other way to the browser
      const app = readFileSync(
        SOURCES.find((f) => f.endsWith('main.swift')),
        'utf8',
      );
      expect(app.match(/NSWorkspace\.shared\.open/g)).toHaveLength(1);
      expect(app).toMatch(/ifSafe\(url, port: port, open: \{ NSWorkspace\.shared\.open\(url\) \}/);
    },
    120_000,
  );
});

describe.skipIf(!chromium)('/ci.html?widget fits the strip', () => {
  const now = Date.now();
  const iso = (min) => new Date(now - min * 60_000).toISOString();
  const state = {
    now,
    sessions: [{ name: 'Robin', alive: true, kind: 'interactive', repo: 'Orbit', needsInput: true, lastActivity: now }],
    surfaces: [{ kind: 'chrome', name: 'a-shared-profile', session: 'Robin', since: now - 600_000 }],
    fleet: {
      runners: [{ name: 'orbit-1', fleet: 'orbit', repo: 'a-long-organisation-name/orbit' }],
      health: {},
    },
    box: {
      lanes: [
        { lane: 1, held: true, holder: 'Robin', takenAt: iso(20), estimateMin: 30 },
        { lane: 2, held: false },
      ],
      queue: ['Quill'],
    },
    cpu: { ts: now, busy: 5, cores: 10, pct: 50, load: [5, 5, 5] },
  };
  const http = createServer({ events: new EventLog(join(tmp(), 'e.jsonl')), state: () => state }, { port: 0 });
  let browser;
  let base;
  beforeAll(async () => {
    await http.listen();
    base = `http://127.0.0.1:${http.server.address().port}`;
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
    await http.close();
  });
  const open = async (path, width, at) => {
    const page = await browser.newPage({ viewport: { width, height: 1200 } });
    if (at) await page.clock.setFixedTime(at);
    await page.goto(base + path, { waitUntil: 'load' });
    await page.waitForSelector('#chart .sec');
    return page;
  };
  const sizes = (page) =>
    page.evaluate(() => {
      const s = document.querySelector('.scroll');
      const top = (sel) => document.querySelector(sel).getBoundingClientRect();
      return {
        page: document.documentElement.scrollWidth - innerWidth,
        chart: s.scrollWidth - s.clientWidth,
        // what ci.js subtracts from the chart to know a track's width, against the label column as drawn
        labelOff: Math.round(
          Number.parseFloat(getComputedStyle(document.getElementById('chart')).getPropertyValue('--lbl')) -
            top('.sec.test .lane .l').width,
        ),
        dockCoversAnswers: top('.dock').bottom > top('#answer').top,
      };
    });

  it('nothing scrolls sideways, and the waiting cards cover nothing, from the narrowest strip to a wide one', async () => {
    for (const width of [272, 420, 1000]) {
      const page = await open('/ci.html?widget=1', width);
      await page.waitForSelector('.waitCard');
      expect({ width, ...(await sizes(page)) }).toEqual({
        width,
        page: 0,
        chart: 0,
        labelOff: 0,
        dockCoversAnswers: false,
      });
      await page.close();
    }
  }, 60_000);

  it('nor does an hour whose label falls on the right edge, as one does just after every hour', async () => {
    const hour = 3_600_000;
    const page = await open('/ci.html?widget=1', 272, Math.floor(now / hour) * hour + 60_000);
    expect((await sizes(page)).chart).toBe(0);
    await page.close();
  }, 30_000);

  it('that label stays whole inside the edge, in the strip and in a browser, where the chart does not scroll either', async () => {
    const hour = 3_600_000;
    for (const [path, width, past] of [
      ['/ci.html', 1400, 5_000],
      ['/ci.html', 1400, 180_000],
      ['/ci.html?widget=1', 272, 5_000],
    ]) {
      const page = await open(path, width, Math.floor(now / hour) * hour + past);
      expect({ path, past, chart: (await sizes(page)).chart }).toEqual({ path, past, chart: 0 });
      const spill = await page.evaluate(() => {
        const edge = document.querySelector('.axis .hours').getBoundingClientRect().right;
        return [...document.querySelectorAll('.axis .hours .hr')].at(-1).getBoundingClientRect().right - edge;
      });
      expect(spill).toBeLessThanOrEqual(0);
      expect(spill).toBeGreaterThan(-12); // held at the edge, not moved away from it
      await page.close();
    }
  }, 60_000);

  it('a lost server: the page hands over to the app and its stream never reconnects by itself', async () => {
    const own = createServer({ events: new EventLog(join(tmp(), 'e.jsonl')), state: () => state }, { port: 0 });
    await own.listen();
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.lost = 0;
      window.webkit = { messageHandlers: { offline: { postMessage: () => window.lost++ } } };
      const Real = window.EventSource;
      window.EventSource = class extends Real {
        constructor(u) {
          super(u);
          window.stream = this;
        }
      };
    });
    await page.goto(`http://127.0.0.1:${own.server.address().port}/ci.html?widget=1`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__ci.live);
    await own.close();
    await page.waitForFunction(() => window.lost > 0);
    expect(await page.evaluate(() => window.stream.readyState)).toBe(2); // CLOSED, not CONNECTING
    await page.close();
  }, 30_000);

  it('in a browser the chart still keeps its 820px and scrolls', async () => {
    const page = await open('/ci.html', 420);
    expect((await sizes(page)).chart).toBeGreaterThan(300);
    await page.close();
  }, 30_000);
});
