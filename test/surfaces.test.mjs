import { describe, expect, it } from 'vitest';
import { classifySurface, HOLD_MS, SurfaceTracker } from '../src/watcher/surfaces.mjs';

describe('classifySurface', () => {
  it('maps Claude in Chrome calls to the shared profile by default and reads tab id, host and title', () => {
    expect(classifySurface('mcp__claude-in-chrome__tabs_context_mcp', { createIfEmpty: true })).toEqual({
      kind: 'chrome-extension',
      name: 'Sam',
    });
    const nav = classifySurface('mcp__claude-in-chrome__navigate', {
      tabId: 2047648281,
      url: 'https://staging.example.com/dashboard/bookings',
    });
    expect(nav).toEqual({ kind: 'chrome-extension', name: 'Sam', id: 'tab 2047648281', host: 'staging.example.com' });
    const res =
      '{"availableTabs":[{"tabId":99,"title":"Bookings · staging","url":"https://staging.example.com/x"}],"tabGroupId":1}';
    expect(classifySurface('mcp__claude-in-chrome__tabs_context_mcp', {}, res)).toEqual({
      kind: 'chrome-extension',
      name: 'Sam',
      id: 'tab 99',
      detail: 'Bookings · staging',
      host: 'staging.example.com',
    });
  });
  it('honours an explicit profile', () => {
    expect(classifySurface('mcp__claude-in-chrome__select_browser', { profile: 'Work' })).toEqual({
      kind: 'chrome-extension',
      name: 'Work',
    });
  });
  it('maps Playwright and DevTools MCP calls', () => {
    expect(
      classifySurface('mcp__plugin_playwright_playwright__browser_navigate', { url: 'http://localhost:3000/' }),
    ).toEqual({ kind: 'playwright', name: 'playwright', host: 'localhost:3000' });
    expect(
      classifySurface(
        'mcp__plugin_playwright_playwright__browser_snapshot',
        {},
        '- Page URL: http://localhost:3000/x\n- Page Title: lumen — dev\n',
      ),
    ).toMatchObject({ kind: 'playwright', host: 'localhost:3000', detail: 'lumen — dev' });
    expect(
      classifySurface('mcp__plugin_chrome-devtools-mcp_chrome-devtools__navigate_page', { url: 'https://a.b/c' }),
    ).toEqual({ kind: 'devtools', name: 'devtools', host: 'a.b' });
  });
  it('a page or tab title is redacted before it is shortened', () => {
    const title = `${'x'.repeat(60)} sk-ant-${'A'.repeat(40)}`;
    const pw = classifySurface('mcp__plugin_playwright_playwright__browser_snapshot', {}, `- Page Title: ${title}\n`);
    expect(pw.detail).toMatch(/^x+ /);
    expect(pw.detail).not.toContain('sk-ant-A'); // cut first, the key's first 12 characters showed
    const tab = classifySurface(
      'mcp__claude-in-chrome__tabs_context_mcp',
      {},
      `{"availableTabs":[{"tabId":7,"title":"${title}","url":"http://localhost:3000/"}]}`,
    );
    expect(tab.detail).toMatch(/^x+ /);
    expect(tab.detail).not.toContain('sk-ant-A');
  });
  it('maps simulator, Xcode and emulator Bash commands to a device/scheme name, never the command', () => {
    const sim = classifySurface('Bash', {
      command: 'xcrun simctl boot "iPhone 17 Pro" && xcrun simctl launch booted com.teapot.app',
    });
    expect(sim).toEqual({ kind: 'ios-simulator', name: 'iPhone 17 Pro' });
    expect(classifySurface('Bash', { command: 'open -a Simulator' })).toEqual({
      kind: 'ios-simulator',
      name: 'Simulator',
    });
    expect(
      classifySurface('Bash', {
        command: 'cd /x && xcodebuild -scheme Teapot -destination "platform=iOS Simulator,name=iPhone 17 Pro" build',
      }),
    ).toEqual({ kind: 'xcode-build', name: 'Teapot' });
    expect(classifySurface('Bash', { command: 'swift build -c release' })).toEqual({
      kind: 'xcode-build',
      name: 'swift build',
    });
    expect(classifySurface('Bash', { command: 'emulator -avd Pixel_8 -no-snapshot' })).toEqual({
      kind: 'android-emulator',
      name: 'Pixel_8',
    });
    expect(classifySurface('Bash', { command: 'adb -s emulator-5554 install app.apk' })).toEqual({
      kind: 'android-emulator',
      name: 'emulator-5554',
    });
  });
  it('does not treat listing commands or ordinary shell as a surface', () => {
    expect(classifySurface('Bash', { command: 'xcrun simctl list devices | grep A434' })).toBeNull();
    expect(classifySurface('Bash', { command: 'xcodebuild -list' })).toBeNull();
    expect(classifySurface('Bash', { command: 'git status' })).toBeNull();
    expect(classifySurface('Read', { file_path: '/x' })).toBeNull();
  });
  it('maps computer-use tools to a desktop app', () => {
    expect(classifySurface('mcp__computer-use__screenshot', { app: 'Notes' })).toEqual({
      kind: 'desktop-app',
      name: 'Notes',
    });
    expect(classifySurface('mcp__remote-devices__computer_click', {})).toEqual({
      kind: 'desktop-app',
      name: 'desktop',
    });
  });
});

describe('SurfaceTracker', () => {
  it('emits holding on first sight, nothing on a repeat, released after 90 s idle', () => {
    let t = 1000;
    const tr = new SurfaceTracker(() => t);
    const s = { kind: 'chrome-extension', name: 'Sam', host: 'staging.example.com' };
    expect(tr.observe('Mike', s)).toEqual([
      { type: 'surface', session: 'Mike', state: 'holding', surface: s, ts: 1000 },
    ]);
    t = 5000;
    expect(tr.observe('Mike', { kind: 'chrome-extension', name: 'Sam' })).toEqual([]); // learned nothing new: keeps the host
    expect(tr.snapshot()[0]).toMatchObject({ session: 'Mike', host: 'staging.example.com', since: 1000, last: 5000 });
    t = 5000 + HOLD_MS - 1;
    expect(tr.sweep()).toEqual([]);
    t = 5000 + HOLD_MS + 1;
    expect(tr.sweep()).toEqual([
      {
        type: 'surface',
        session: 'Mike',
        state: 'released',
        surface: { kind: 'chrome-extension', name: 'Sam' },
        ts: t,
      },
    ]);
    expect(tr.snapshot()).toEqual([]);
  });
  it('re-emits holding when the detail changes and releases everything on session_gone', () => {
    const tr = new SurfaceTracker(() => 1);
    tr.observe('D', { kind: 'xcode-build', name: 'Teapot' });
    expect(tr.observe('D', { kind: 'xcode-build', name: 'Teapot', detail: 'Debug' })).toHaveLength(1);
    tr.observe('D', { kind: 'ios-simulator', name: 'iPhone 17 Pro' });
    const rel = tr.release('D', 9);
    expect(rel.map((e) => e.surface.kind).sort()).toEqual(['ios-simulator', 'xcode-build']);
    expect(rel[0]).toMatchObject({ state: 'released', ts: 9 });
    expect(tr.release('D')).toEqual([]);
  });
});
