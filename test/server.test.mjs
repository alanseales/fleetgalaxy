import { mkdtempSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CSP,
  cookie,
  createServer,
  crossSite,
  diskSpace,
  hostAllowed,
  KEY_HEADER,
  MAX_STREAMS,
  replayLimit,
  staticPath,
} from '../src/server.mjs';
import { loadToken, localKey, localUrl, tokenMatches, withoutToken } from '../src/token.mjs';
import { EventLog } from '../src/watcher/events.mjs';
import { until } from './until.mjs';

describe('hostAllowed', () => {
  it('accepts localhost forms only', () => {
    for (const h of ['localhost', 'localhost:4777', '127.0.0.1', '127.0.0.1:4777', '[::1]:4777'])
      expect(hostAllowed(h)).toBe(true);
    for (const h of [undefined, '', 'fleet.local', '192.168.1.20:4777', 'localhost.evil.com', 'evil.com'])
      expect(hostAllowed(h)).toBe(false);
  });
});

describe('diskSpace', () => {
  it('is the space available to a user (bavail, as df reads it), not the free blocks root keeps back', () => {
    const fake = () => ({ bavail: 10n, bfree: 99n, blocks: 100n, bsize: 4096n });
    expect(diskSpace(fake)).toEqual({ freeBytes: 40960, totalBytes: 409600 });
  });
});

describe('staticPath', () => {
  it('serves index.html at / and refuses traversal', () => {
    expect(staticPath('/')).toMatch(/web\/index\.html$/);
    expect(staticPath('/../package.json')).toBeNull();
    expect(staticPath('/%2e%2e/package.json')).toBeNull();
    expect(staticPath('/%E0%A4%A')).toBeNull();
    expect(staticPath('/app.js')).toMatch(/web\/app\.js$/);
    expect(staticPath('/nope.html')).toBeNull();
  });
});

describe('http', () => {
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-h-')), 'e.jsonl'));
  const watcher = {
    events,
    state: () => ({
      sessions: [{ name: 'Zeus', note: 'mail sam@example.com, key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' }],
    }),
  };
  const http = createServer(watcher, { port: 0 });
  let base;
  beforeAll(async () => {
    await http.listen();
    base = `http://127.0.0.1:${http.server.address().port}`;
  });
  afterAll(() => http.close());

  it('refuses a foreign Host header', async () => {
    // fetch() will not send a foreign Host header, so use the raw client
    const status = await new Promise((resolve) => {
      const port = http.server.address().port;
      request({ host: '127.0.0.1', port, path: '/api/state', headers: { Host: 'evil.com' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).end();
    });
    expect(status).toBe(403);
  });
  it('/api/disk serves free and total bytes for the boot volume, numbers only', async () => {
    const j = await (await fetch(`${base}/api/disk`)).json();
    expect(Object.keys(j).sort()).toEqual(['freeBytes', 'totalBytes']);
    expect(j.freeBytes).toBeGreaterThan(0);
    expect(j.totalBytes).toBeGreaterThan(j.freeBytes);
  });
  it('/api/cpu and /api/power each serve their own samples since a time, and [] when there are none', async () => {
    const h = createServer(
      {
        events,
        state: () => ({}),
        cpuHistory: (since) => [{ cpu: since }],
        powerHistory: (since) => [{ power: since }],
      },
      { port: 0 },
    );
    await h.listen();
    const at = `http://127.0.0.1:${h.server.address().port}`;
    expect(await (await fetch(`${at}/api/cpu?since=5`)).json()).toEqual([{ cpu: 5 }]);
    expect(await (await fetch(`${at}/api/power?since=7`)).json()).toEqual([{ power: 7 }]);
    expect(await (await fetch(`${at}/api/power?since=x`)).json()).toEqual([{ power: 0 }]);
    await h.close();
    expect(await (await fetch(`${base}/api/power`)).json()).toEqual([]);
  });
  it('redacts /api/state', async () => {
    const j = await (await fetch(`${base}/api/state`)).json();
    expect(j.sessions[0].note).toBe('mail s**@example.com, key [redacted]');
  });
  it('replays then streams redacted events over SSE', async () => {
    events.emit({
      type: 'message',
      from: 'Zeus',
      to: 'Mike',
      summary: 'token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 ok',
    });
    const ctl = new AbortController();
    const r = await fetch(`${base}/events`, { signal: ctl.signal });
    expect(r.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = r.body.getReader();
    let text = '';
    const read = async (until) => {
      while (!text.includes(until)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await read('event: live');
    expect(text).toMatch(/event: replay\ndata: {"count":1/);
    expect(text).toContain('"summary":"token [redacted] ok"');
    events.emit({ type: 'box', lock: null, vitest: [], containers: [] });
    await read('"type":"box"');
    ctl.abort();
  });
  it('answers 404 to malformed percent-encoding instead of crashing', async () => {
    expect((await fetch(`${base}/%E0%A4%A`)).status).toBe(404);
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
  });
  it('sends the strict CSP on every file: no <style>, no inline script, style attributes only', async () => {
    const page = await fetch(`${base}/`);
    expect(page.headers.get('content-security-policy')).toBe(CSP);
    expect(CSP).toMatch(/script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline';/);
    expect((await fetch(`${base}/app.js`)).headers.get('content-security-policy')).toBe(CSP);
  });
  it('rejects POST', async () => {
    expect((await fetch(`${base}/api/state`, { method: 'POST' })).status).toBe(405);
  });
});

describe('helpers for the token gate and the replay', () => {
  it('replayLimit is a whole number from 1 to 20 000, else 4000', () => {
    expect(replayLimit(null)).toBe(4000);
    expect(replayLimit('-1')).toBe(4000);
    expect(replayLimit('0')).toBe(4000);
    expect(replayLimit('abc')).toBe(4000);
    expect(replayLimit('25.9')).toBe(25);
    expect(replayLimit('999999')).toBe(20_000);
  });
  it('crossSite refuses other sites and sibling ports, passes the page itself, typed URLs and non-browsers', () => {
    for (const s of ['cross-site', 'same-site']) expect(crossSite(s)).toBe(true);
    for (const s of ['same-origin', 'none', undefined]) expect(crossSite(s)).toBe(false);
  });
  it('cookie reads one named value', () => {
    expect(cookie('a=1; fg4777=tok; b=2', 'fg4777')).toBe('tok');
    expect(cookie('xfg4777=no', 'fg4777')).toBeUndefined();
    expect(cookie(undefined, 'fg4777')).toBeUndefined();
  });
  it('tokenMatches is exact', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abd', 'abc')).toBe(false);
    expect(tokenMatches('ab', 'abc')).toBe(false);
    expect(tokenMatches(undefined, 'abc')).toBe(false);
    expect(tokenMatches('abc', '')).toBe(false);
  });
});

describe('token files', () => {
  it('loadToken makes a private data dir and a 0600 token that survives a restart', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'fg-t-')), 'data');
    const t = loadToken(dir);
    expect(t).toMatch(/^[\w-]{43}$/);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'token')).mode & 0o777).toBe(0o600);
    expect(loadToken(dir)).toBe(t);
    expect(localKey(dir)).toBe(t);
    expect(localKey(join(dir, 'none'))).toBe('');
    // the link carries the key in the fragment, which a browser never sends to any server
    expect(localUrl(5000, dir)).toBe(`http://127.0.0.1:5000/#t=${t}`);
    expect(localUrl(5000, join(dir, 'none'))).toBe('http://127.0.0.1:5000/');
    expect(withoutToken(localUrl(5000, dir))).toBe('http://127.0.0.1:5000/');
    expect(withoutToken('http://127.0.0.1:5000/?demo=1&t=abc')).toBe('http://127.0.0.1:5000/?demo=1');
    expect(withoutToken('http://127.0.0.1:5000/events?limit=4&k=abc')).toBe('http://127.0.0.1:5000/events?limit=4');
    expect(withoutToken('http://127.0.0.1:5000/#t=abc&x=1')).toBe('http://127.0.0.1:5000/#x=1');
  });
});

describe('http with a token', () => {
  const events = new EventLog(join(mkdtempSync(join(tmpdir(), 'fg-ht-')), 'e.jsonl'));
  for (let i = 0; i < 5; i++) events.emit({ type: 'message', from: 'a', to: 'b', summary: `m${i}`, ts: Date.now() });
  const TOKEN = 'k'.repeat(43);
  const http = createServer({ events, state: () => ({ sessions: [] }) }, { port: 0, token: TOKEN });
  let base;
  let port;
  beforeAll(async () => {
    await http.listen();
    port = http.server.address().port;
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(() => http.close());
  const get = (path, headers = {}) => fetch(`${base}${path}`, { headers, redirect: 'manual' });
  const KEY = { [KEY_HEADER]: TOKEN };

  it('without the key every data route is 401; the pages, scripts and styles (the public repo files) are open', async () => {
    for (const p of ['/api/state', '/api/cpu', '/api/power', '/api/disk', '/api/health', '/events'])
      expect((await get(p)).status, p).toBe(401);
    for (const p of ['/', '/ci.html', '/?demo=1', '/index.html?demo=1', '/app.js', '/key.js', '/ci.css', '/index.css'])
      expect((await get(p)).status, p).toBe(200);
    expect((await get('/api/state?k=wrong')).status).toBe(401);
    expect((await get('/api/state', { [KEY_HEADER]: 'wrong' })).status).toBe(401);
  });
  it('a cookie never opens anything, even one holding the key: browsers send cookies to every local port', async () => {
    const r = await get('/api/state', { Cookie: `fg${port}=${TOKEN}` });
    expect(r.status).toBe(401);
    // and the old key cookie is expired wherever it turns up
    expect(r.headers.get('set-cookie')).toBe(`fg${port}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
    expect((await get('/', {})).headers.get('set-cookie')).toBeNull();
  });
  it('?t= sets no cookie and redirects nowhere: the page itself moves the key to localStorage', async () => {
    const r = await get(`/ci.html?t=${TOKEN}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('location')).toBeNull();
    // the old post-exchange redirect could be steered off-site (`/.//evil.example`); with no redirect there is none
    expect((await get(`/.//evil.example/?t=${TOKEN}`)).headers.get('location')).toBeNull();
  });
  it('the key in the header or ?k= opens the data', async () => {
    const st = await get('/api/state', KEY);
    expect(st.status).toBe(200);
    expect(await st.json()).toHaveProperty('sessions');
    expect((await get(`/api/health?k=${TOKEN}`)).status).toBe(200);
  });
  it('refuses data requests a browser marks cross-site, before any work, key or not', async () => {
    expect((await get('/api/state', { ...KEY, 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await get('/events', { ...KEY, 'Sec-Fetch-Site': 'same-site' })).status).toBe(403);
    expect((await get('/api/state', { ...KEY, 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
  });
  it('every response forbids framing and sniffing, and every file carries the CSP, whatever the case of its name', async () => {
    for (const p of ['/', '/app.js', '/api/health', '/INDEX.HTML']) {
      const r = await get(p, KEY);
      expect(r.headers.get('x-frame-options'), p).toBe('DENY');
      expect(r.headers.get('x-content-type-options'), p).toBe('nosniff');
    }
    const upper = await get('/INDEX.HTML');
    if (upper.status === 200) {
      // a case-insensitive volume serves it: it must be HTML under the CSP, not an unprotected octet-stream
      expect(upper.headers.get('content-type')).toMatch(/^text\/html/);
      expect(upper.headers.get('content-security-policy')).toBe(CSP);
    }
    expect(CSP).toContain("style-src 'self';");
    expect(CSP).not.toMatch(/style-src 'self' 'unsafe-inline'/);
  });
  it('a negative ?limit= replays the default window, not the whole ring', async () => {
    const ctl = new AbortController();
    const r = await fetch(`${base}/events?limit=-1`, { headers: KEY, signal: ctl.signal });
    const reader = r.body.getReader();
    let text = '';
    expect(r.status).toBe(200);
    while (!text.includes('event: live')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    ctl.abort();
    expect(text).toMatch(/"count":5/);
  });
  it('HEAD on the stream answers headers and closes', async () => {
    const r = await fetch(`${base}/events`, { method: 'HEAD', headers: KEY });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/event-stream');
  });
  it(`at most ${MAX_STREAMS} streams at once, and a closed one frees its place`, async () => {
    const ctls = [];
    for (let i = 0; i < MAX_STREAMS; i++) {
      const ctl = new AbortController();
      const r = await fetch(`${base}/events?limit=1`, { headers: KEY, signal: ctl.signal });
      expect(r.status).toBe(200);
      ctls.push(ctl);
    }
    expect((await get('/events?limit=1', KEY)).status).toBe(503);
    for (const c of ctls) c.abort();
    // the server frees a slot when it sees the close, which takes a moment: wait for that, not for a fixed 100 ms
    await until(
      async () => {
        const ctl = new AbortController();
        const r = await fetch(`${base}/events?limit=1`, { headers: KEY, signal: ctl.signal });
        ctl.abort();
        return r.status === 200;
      },
      { what: 'a stream slot freed after the aborts' },
    );
  });
});
