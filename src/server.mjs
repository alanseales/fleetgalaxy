// @ts-check
// Loopback-only HTTP server: the page, /events (SSE: replay then live) and /api/state.
// Binds 127.0.0.1, refuses any Host header that is not localhost, wants the access key on every data request, and runs
// every outgoing string through the redactor. The pages, scripts and styles are the public repo's files and stay open.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { redact } from './redact.mjs';
import { pageSettings } from './settings.mjs';
import { tokenMatches } from './token.mjs';

export const DEFAULT_PORT = 4777;
const WEB_DIR = new URL('../web/', import.meta.url);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

/**
 * Free and total space on the boot volume, in bytes: the same "Avail" `df -g /` reads, so the CI page and the orchestrator's
 * 30 GB stop line agree. Numbers only.
 * @param {(p: string) => { bavail: number|bigint, blocks: number|bigint, bsize: number|bigint }} [statfs]
 */
export function diskSpace(statfs = fs.statfsSync) {
  const s = statfs('/');
  const bsize = Number(s.bsize);
  return { freeBytes: Number(s.bavail) * bsize, totalBytes: Number(s.blocks) * bsize };
}

/** @param {string|undefined} host */
export function hostAllowed(host) {
  if (!host) return false;
  const h = host
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

// No <style> element and no inline script can run; style attributes can (the mockup's renderers write them, from
// fixed or computed values only).
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

/** The key a data request presents: the X-FleetGalaxy-Key header (pages, curl), or `?k=` (EventSource sends no headers). */
export const KEY_HEADER = 'x-fleetgalaxy-key';

/** At most this many live event streams at once, and a stream that has this much unsent is dropped (it stopped reading). */
export const MAX_STREAMS = 32;
export const MAX_UNSENT = 8 * 1024 * 1024;

/** Resolves a URL path inside web/ or returns null (traversal, missing, directory). */
export function staticPath(urlPath) {
  let clean;
  try {
    clean = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null; // malformed percent-encoding is a 404, not a crash
  }
  const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
  if (rel.includes('..') || rel.includes('\0')) return null;
  const root = path.resolve(new URL(WEB_DIR).pathname);
  const full = path.resolve(root, rel);
  if (!full.startsWith(`${root}${path.sep}`) && full !== path.join(root, 'index.html')) return null;
  try {
    if (!fs.statSync(full).isFile()) return null;
  } catch {
    return null;
  }
  return full;
}

/** @param {string|undefined} header @param {string} name a cookie's value (only to expire the old key cookie) */
export function cookie(header, name) {
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * A request for data from another site is refused before any work: a page elsewhere cannot read the answer (no CORS),
 * but it could still make the server redact and serialise the whole ring over and over. A browser marks its own
 * fetches `same-origin` and a typed or bookmarked URL `none`; clients that send no Sec-Fetch-Site pass.
 * @param {string|string[]|undefined} site
 */
export const crossSite = (site) => typeof site === 'string' && site !== 'same-origin' && site !== 'none';

/** `?limit=` for the SSE replay: a whole number from 1 to 20 000, else 4000. */
export const replayLimit = (/** @type {string|null} */ raw) => {
  const n = Math.trunc(Number(raw));
  return n >= 1 ? Math.min(20_000, n) : 4000;
};

/**
 * @param {{events: import('./watcher/events.mjs').EventLog, state: () => any, cpuHistory?: (since: number) => any[],
 *   powerHistory?: (since: number) => any[]}} watcher
 * @param {{port?: number, host?: string, token?: string}} [opts] token: when set, every data request (/api/*, /events)
 *   must present it (see KEY_HEADER); the pages keep it in localStorage, never in a cookie
 */
export function createServer(watcher, opts = {}) {
  const port = opts.port ?? DEFAULT_PORT;
  const host = opts.host ?? '127.0.0.1';
  const token = opts.token;
  /** @type {Set<http.ServerResponse>} */
  const streams = new Set();
  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (_e) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('error\n');
    }
  });
  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  function handle(req, res) {
    if (!hostAllowed(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('FleetGalaxy answers only to localhost\n');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY'); // every response, not only the pages' frame-ancestors
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    const data = url.pathname === '/events' || url.pathname.startsWith('/api/');
    if (data && crossSite(req.headers['sec-fetch-site'])) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('cross-site request refused\n');
    }
    // Versions before 2026-12-12 kept the key in a cookie, which the browser also sends to every other local port:
    // expire it wherever it still turns up.
    const legacy = `fg${/** @type {any} */ (server.address())?.port ?? port}`;
    if (cookie(req.headers.cookie, legacy) !== undefined)
      res.setHeader('Set-Cookie', `${legacy}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
    if (token && data) {
      const k = req.headers[KEY_HEADER];
      const presented = typeof k === 'string' ? k : url.searchParams.get('k');
      if (!tokenMatches(presented ?? undefined, token)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(
          'FleetGalaxy needs its key: open the link it printed at start (…/#t=…) once, or send the X-FleetGalaxy-Key header.\n',
        );
      }
    }
    if (url.pathname === '/events') {
      if (streams.size >= MAX_STREAMS) {
        res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '5' });
        return res.end('too many open event streams\n');
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        return res.end();
      }
      return sse(res, url, watcher.events, streams);
    }
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      // settings: who the orchestrator is, the shared browser profile and the clock, for both pages
      return res.end(JSON.stringify(redact({ ...watcher.state(), settings: pageSettings() })));
    }
    if (url.pathname === '/api/cpu' || url.pathname === '/api/power') {
      // the processor or power samples since ?since= (epoch ms), for the CI timeline; numbers only
      const since = Number(url.searchParams.get('since') || 0) || 0;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      const rows = url.pathname === '/api/cpu' ? watcher.cpuHistory?.(since) : watcher.powerHistory?.(since);
      return res.end(JSON.stringify(redact(rows || [])));
    }
    if (url.pathname === '/api/disk') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(diskSpace()));
    }
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, events: watcher.events.ring.length }));
    }
    const file = staticPath(url.pathname);
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found\n');
    }
    const ext = path.extname(file).toLowerCase(); // the volume may not care about case; the type and the CSP must
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
    headers['Content-Security-Policy'] = CSP;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file)
      .on('error', () => res.destroy()) // removed between the stat and the open: drop this response, not the server
      .pipe(res);
  }
  server.on('clientError', (_e, socket) => socket.destroy());
  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(`http://${host}:${port}/`));
      }),
    close: () =>
      new Promise((r) => {
        server.close(() => r(undefined));
        server.closeAllConnections?.(); // open SSE streams would otherwise keep the process alive after SIGTERM
      }),
  };
}

/**
 * Server-Sent Events: replays the ring (ts > since, newest `limit`), then streams live events. A client that stops
 * reading is dropped once MAX_UNSENT bytes wait for it, so it cannot grow the server's memory.
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {import('./watcher/events.mjs').EventLog} events
 * @param {Set<http.ServerResponse>} streams
 */
function sse(res, url, events, streams) {
  const since = Number(url.searchParams.get('since') || 0) || 0;
  const limit = replayLimit(url.searchParams.get('limit'));
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  streams.add(res);
  const write = (/** @type {string} */ chunk) => {
    if (res.destroyed) return;
    if (res.writableLength > MAX_UNSENT) return res.destroy();
    res.write(chunk);
  };
  const send = (ev) => write(`data: ${JSON.stringify(redact(ev))}\n\n`);
  const replay = events.since(since, limit);
  write(
    `event: replay\ndata: ${JSON.stringify({ count: replay.length, from: replay[0]?.ts ?? null, to: replay.at(-1)?.ts ?? null })}\n\n`,
  );
  for (const ev of replay) send(ev);
  write('event: live\ndata: {}\n\n');
  const unsub = events.subscribe(send);
  const beat = setInterval(() => write(': ping\n\n'), 15_000);
  res.on('close', () => {
    clearInterval(beat);
    unsub();
    streams.delete(res);
  });
}
