// @ts-check
// Surface classification: which tool calls mean a session is driving something outside its own
// process (a browser tab, a simulator, an Xcode build, an emulator, a desktop app), and the
// holder bookkeeping around them. Pure except for the tracker's clock.
import { redactString } from '../redact.mjs';
import { SETTINGS } from '../settings.mjs';

export const SHARED_PROFILE = SETTINGS.sharedChromeProfile; // settings: sharedChromeProfile
export const HOLD_MS = 90_000; // released after 90 s without a further call of that kind

/**
 * @typedef {{kind: string, name: string, detail?: string, host?: string, id?: string}} Surface
 */

/** @param {string} u */
export function hostOf(u) {
  try {
    return new URL(u).host;
  } catch {
    return undefined;
  }
}

/** A device name from a simctl / flutter / fastlane command line, never the command itself. */
/** @param {string} cmd */
export function simulatorDevice(cmd) {
  const quoted = cmd.match(/(?:boot|install|launch|io|-d|--device|destination)\s+["']([^"']+)["']/)?.[1];
  if (quoted) return quoted;
  const udid = cmd.match(/\b([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})\b/)?.[1];
  if (udid) return udid;
  const named = cmd.match(
    /\b(iPhone(?:\s+\d+)?(?:\s+Pro)?(?:\s+Max)?|iPad(?:\s+\w+)*|Apple Watch[^\s]*|Apple TV)/,
  )?.[1];
  if (named) return named.trim();
  if (/\bbooted\b/.test(cmd)) return 'booted';
  return 'Simulator';
}

/** @param {string} cmd */
export function xcodeScheme(cmd) {
  const scheme = cmd.match(/-scheme\s+["']?([^"'\s]+)/)?.[1];
  if (scheme) return scheme;
  const proj = cmd.match(/([\w.-]+\.(?:xcodeproj|xcworkspace))/)?.[1];
  if (proj) return proj;
  if (/swift build/.test(cmd)) return 'swift build';
  return 'xcodebuild';
}

/** @param {string} cmd */
export function androidDevice(cmd) {
  const avd = cmd.match(/-avd\s+["']?([^"'\s]+)/)?.[1];
  if (avd) return avd;
  const serial = cmd.match(/\badb\s+(?:-s\s+(\S+))/)?.[1];
  return serial || 'emulator';
}

const SIM_RE =
  /\bxcrun\s+simctl\s+(boot|install|launch|io)\b|\bopen\s+-a\s+Simulator\b|\bflutter\s+run\s+-d\b|\bfastlane\b/;
const XCODE_RE = /\bxcodebuild\b(?!\s+-list|\s+-version|\s+-showsdks)|\bswift\s+build\b/;
const ANDROID_RE = /\bemulator\s+-avd\b|\badb\s+(?:-s\s+\S+\s+)?(install|shell\s+am\s+start)\b/;

/**
 * Classify one tool_use (and optionally its result text) as a surface observation.
 * Returns null when the call is not a surface.
 * @param {string} tool
 * @param {any} input
 * @param {string} [resultText]
 * @returns {Surface|null}
 */
export function classifySurface(tool, input, resultText) {
  input = input || {};
  if (tool.startsWith('mcp__claude-in-chrome__')) {
    /** @type {Surface} */
    const s = { kind: 'chrome-extension', name: SHARED_PROFILE || 'Chrome' };
    if (typeof input.profile === 'string' && input.profile) s.name = input.profile;
    if (typeof input.profileName === 'string' && input.profileName) s.name = input.profileName;
    if (input.tabId !== undefined) s.id = `tab ${input.tabId}`;
    if (typeof input.url === 'string') {
      const h = hostOf(input.url);
      if (h) s.host = h;
    }
    if (resultText) {
      const j = resultText.match(/\{"availableTabs":\[(.*?)\]/);
      if (j) {
        const tab = resultText.match(/"tabId":(\d+),"title":"((?:[^"\\]|\\.)*)","url":"((?:[^"\\]|\\.)*)"/);
        if (tab) {
          s.id = s.id || `tab ${tab[1]}`;
          if (tab[2] && tab[2] !== 'New Tab') s.detail = redactString(tab[2]).slice(0, 80);
          const h = hostOf(tab[3]);
          if (h && !s.host) s.host = h;
        }
      }
      const prof = resultText.match(/[Pp]rofile[:\s"]+([A-Za-z][\w .-]{0,30})/);
      if (prof && !input.profile) s.name = prof[1].trim();
    }
    return s;
  }
  if (tool.startsWith('mcp__plugin_playwright_')) {
    /** @type {Surface} */
    const s = { kind: 'playwright', name: 'playwright' };
    if (typeof input.url === 'string') {
      const h = hostOf(input.url);
      if (h) s.host = h;
    }
    if (resultText) {
      const title = resultText.match(/Page Title:\s*(.+)/)?.[1] || resultText.match(/- Page Title:\s*(.+)/)?.[1];
      if (title) s.detail = redactString(title.trim()).slice(0, 80); // redact, then shorten
      const url = resultText.match(/Page URL:\s*(\S+)/)?.[1];
      const h = url && hostOf(url);
      if (h) s.host = h;
    }
    return s;
  }
  if (tool.startsWith('mcp__plugin_chrome-devtools-mcp_')) {
    /** @type {Surface} */
    const s = { kind: 'devtools', name: 'devtools' };
    if (typeof input.url === 'string') {
      const h = hostOf(input.url);
      if (h) s.host = h;
    }
    if (input.pageId !== undefined || input.pageIdx !== undefined) s.id = `page ${input.pageId ?? input.pageIdx}`;
    return s;
  }
  if (tool.startsWith('mcp__computer-use__') || tool.startsWith('mcp__remote-devices__computer_')) {
    const app =
      typeof input.app === 'string'
        ? input.app
        : typeof input.application === 'string'
          ? input.application
          : typeof input.appName === 'string'
            ? input.appName
            : 'desktop';
    return { kind: 'desktop-app', name: app };
  }
  if (tool === 'Bash' && typeof input.command === 'string') {
    const cmd = input.command;
    if (SIM_RE.test(cmd)) return { kind: 'ios-simulator', name: simulatorDevice(cmd) };
    if (XCODE_RE.test(cmd)) return { kind: 'xcode-build', name: xcodeScheme(cmd) };
    if (ANDROID_RE.test(cmd)) return { kind: 'android-emulator', name: androidDevice(cmd) };
  }
  return null;
}

/**
 * Per-session surface holdings. `observe` returns the contract events to emit (0, 1 or 2),
 * `sweep` releases stale holds, `release` drops every surface of a session.
 */
export class SurfaceTracker {
  constructor(now = () => Date.now()) {
    this.now = now;
    /** @type {Map<string, Map<string, {surface: Surface, since: number, last: number}>>} session → kind → hold */
    this.held = new Map();
  }
  /** @param {string} session @param {Surface} s @param {number} [ts] */
  observe(session, s, ts) {
    const t = ts ?? this.now();
    let byKind = this.held.get(session);
    if (!byKind) this.held.set(session, (byKind = new Map()));
    const prev = byKind.get(s.kind);
    // a call that learned nothing new keeps what the last one knew
    /** @type {Surface} */
    const merged = {
      ...(prev ? prev.surface : {}),
      ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)),
      kind: s.kind,
      name: s.name,
    };
    const changed = !prev || JSON.stringify(prev.surface) !== JSON.stringify(merged);
    byKind.set(s.kind, { surface: merged, since: prev ? prev.since : t, last: t });
    return changed ? [{ type: 'surface', session, state: 'holding', surface: merged, ts: t }] : [];
  }
  /** @param {string} session */
  release(session, ts) {
    const byKind = this.held.get(session);
    if (!byKind) return [];
    this.held.delete(session);
    return [...byKind.values()].map((h) => ({
      type: 'surface',
      session,
      state: 'released',
      surface: { kind: h.surface.kind, name: h.surface.name },
      ts: ts ?? this.now(),
    }));
  }
  sweep() {
    const t = this.now();
    const out = [];
    for (const [session, byKind] of this.held) {
      for (const [kind, h] of byKind) {
        if (t - h.last > HOLD_MS) {
          byKind.delete(kind);
          out.push({
            type: 'surface',
            session,
            state: 'released',
            surface: { kind: h.surface.kind, name: h.surface.name },
            ts: t,
          });
        }
      }
      if (!byKind.size) this.held.delete(session);
    }
    return out;
  }
  /** Current holdings, for /api/state. */
  snapshot() {
    const out = [];
    for (const [session, byKind] of this.held)
      for (const h of byKind.values()) out.push({ session, ...h.surface, since: h.since, last: h.last });
    return out;
  }
}
