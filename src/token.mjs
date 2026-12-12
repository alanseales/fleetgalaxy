// @ts-check
// The access key. The server answers only on 127.0.0.1, but other local clients (another macOS account, a Docker
// container reaching the host through host.docker.internal) can still connect and send `Host: localhost`. So the data
// (/api/*, /events) needs a key: printed in the start link's fragment (`#t=`, never sent to a server), kept in
// data/token (mode 0600) so the link survives a restart. The pages keep it in localStorage, which is per origin, port
// included, and send it as a header. Never a cookie: browsers send cookies to every port of a host.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
export const DATA_DIR = path.join(ROOT, 'data');

/** Makes `dir` private to this user (0700), creating it if needed; the event log and offsets name sessions and paths. */
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Reads data/token, or creates it (32 random bytes, base64url, mode 0600). */
export function loadToken(dataDir = DATA_DIR) {
  const file = path.join(privateDir(dataDir), 'token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (/^[\w-]{32,}$/.test(t)) {
      fs.chmodSync(file, 0o600);
      return t;
    }
  } catch {}
  const t = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(file, `${t}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return t;
}

/** The local page URL with the key in its fragment, for scripts that drive the running server. */
export function localUrl(port = Number(process.env.PORT || 4777), dataDir = DATA_DIR) {
  let t = '';
  try {
    t = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  } catch {}
  return `http://127.0.0.1:${port}/${t ? `#t=${t}` : ''}`;
}

/** A URL safe to log or save in a report: the access key (`t` in the query or the fragment, `k`) removed. */
export function withoutToken(/** @type {string} */ u) {
  const x = new URL(u);
  x.searchParams.delete('t');
  x.searchParams.delete('k');
  const frag = new URLSearchParams(x.hash.slice(1));
  if (frag.has('t')) {
    frag.delete('t');
    x.hash = frag.toString();
  }
  return x.href;
}

/** The key of the local server, for scripts that call its data routes directly (as the KEY_HEADER value). */
export function localKey(dataDir = DATA_DIR) {
  try {
    return fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  } catch {
    return '';
  }
}

/** Constant-time comparison of a presented token with the expected one. */
export function tokenMatches(presented, expected) {
  if (typeof presented !== 'string' || !expected) return false;
  const a = Buffer.from(presented),
    b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
