// The access key, kept in this origin's localStorage and sent as a header. A cookie would not do: browsers send
// cookies to every port on 127.0.0.1, so any other local server the browser visits (a dev server in a Docker container,
// which reaches this one through host.docker.internal) would receive it. localStorage is per origin, port included.
// The start link carries the key in the fragment (`#t=…`), which is never sent to a server; `?t=` still works.
// Loaded first, as a plain script, by both pages.
(() => {
  const STORE = 'fleetgalaxy-key';
  const here = new URL(location.href);
  const frag = new URLSearchParams(here.hash.slice(1));
  const given = frag.get('t') || here.searchParams.get('t');
  if (given) {
    try {
      localStorage.setItem(STORE, given);
    } catch {}
    frag.delete('t');
    here.searchParams.delete('t');
    const h = frag.toString();
    history.replaceState(history.state, '', `${here.pathname}${here.search}${h ? `#${h}` : ''}`); // off the address bar
  }
  let key = '';
  try {
    key = localStorage.getItem(STORE) || '';
  } catch {}
  const withKey = (/** @type {string} */ p) => `${p}${p.includes('?') ? '&' : '?'}k=${encodeURIComponent(key)}`;
  /** @type {any} */ (window).FG = {
    hasKey: !!key,
    /** fetch with the key in a header (not a cookie, see above) */
    fetch: (/** @type {string} */ p, /** @type {RequestInit} */ o = {}) =>
      fetch(p, { ...o, headers: { ...(o.headers || {}), 'X-FleetGalaxy-Key': key } }),
    /** EventSource cannot send headers, so the stream takes the key as `?k=` (same origin, never in history) */
    events: (/** @type {string} */ p) => new EventSource(withKey(p)),
  };
})();
