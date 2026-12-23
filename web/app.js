/* =====================================================================
   FleetGalaxy — "Deep Field" direction.
   2D canvas, no dependencies. Repos are nebula clusters, sessions are
   stars with coronas, Zeus is the bright core. Messages are light arcs
   with a travelling pulse, bloom (blurred offscreen layer) and a decaying
   trail. Everything is driven by a simulated event feed that follows the
   docs/event-log.md contract, so the real watcher can be dropped in.
   ===================================================================== */
// live:begin
// Live wiring. It is everything between live:begin and live:end plus every line ending in `// live`; strip those and
// what remains is the approved mockup script (ad7d63c) byte for byte, which scripts/parity.mjs checks in `npm run check`.
// Without ?demo=1 the scripted feed never starts and the watcher's /api/state and /events drive the same renderers.
const DEMO = new URLSearchParams(location.search).get('demo') === '1';
// Watcher strings are not trusted, and the renderers put them into innerHTML unescaped (as the mockup did). So every
// string from /api/state or /events is neutralised before a renderer sees it: the five HTML metacharacters become
// look-alikes (readable on the canvas and in the DOM, inert in both) and script-capable URL schemes lose their colon.
// Only the render copy is substituted; window.__fg.live.names keeps the raw session names for ground-truth checks.
const LOOK = { '&': '＆', '<': '‹', '>': '›', '"': '″', "'": '′' };
// A name equal to a built-in object key (`constructor`, `__proto__`, …) is used as a lookup key by the renderers, where
// it would read the inherited member (and crash or write to Object.prototype); a word joiner in front makes it a plain key.
const unkey = s => s in Object.prototype ? `\u2060${s}` : s;
const clean = v => typeof v === 'string' ? unkey(v.replace(/[&<>"']/g, c => LOOK[c]).replace(/\b(javascript|vbscript|data)\s*:/gi, '$1∶'))
  : Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), clean(x)])) : v;
// "All of the planets and names can be larger. There's lots of space." The mockup's sizes
// times these; scripts/parity.mjs lists the six mockup lines that read them (SIZE_EDITS), and nothing else may differ.
const STAR = 1.6, NAME_FONT = '600 21px ui-monospace, Menlo, monospace', LENS_FONT = '18px ui-monospace, Menlo, monospace';
const CAPTION_FONT = '700 22px ui-monospace, Menlo, monospace';
// The sun: the orchestrator session, named in config/settings.json. The demo's name until /api/state says otherwise.
let SUN = 'Zeus';
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// live:end

// ---------- Palette & cast -------------------------------------------
const REPOS = {
  Orbit: { color: '#38bdf8', rgb: [56, 189, 248] },
  Quill:        { color: '#a78bfa', rgb: [167, 139, 250] },
  lumen:     { color: '#fbbf24', rgb: [251, 191, 36] },
  SMT:       { color: '#34d399', rgb: [52, 211, 153] },
  Teapot:   { color: '#f472b6', rgb: [244, 114, 182] },
};
const CAST = [
  [SUN, 'Orbit', 'orchestrator'],
  ['build-3079', 'Orbit', 'builder'], ['build-2996', 'Orbit', 'builder'],
  ['Paul', 'Orbit', 'builder'], ['Mike', 'Orbit', 'builder'],
  ['Pathfinder', 'Quill', 'builder'], ['Kai', 'Quill', 'peer'], ['quill-eval', 'Quill', 'peer'],
  ['BB/ALC', 'lumen', 'builder'], ['lumen-ci', 'lumen', 'peer'],
  ['smt-core', 'SMT', 'builder'], ['smt-docs', 'SMT', 'peer'],
  ['Teapot', 'Teapot', 'builder'], ['teapot-qa', 'Teapot', 'peer'],
];
// live:begin
// Zeus keeps the mockup's cast slot (orchestrator, Orbit, the core); every other star comes from the watcher.
// A repo stays in REPOS for its colour but is non-enumerable until a living star is in it: Object.keys/entries (ring
// slots, legend) skip it and it gets no anchor (no cloud), while REPOS[k] lookups (rays, runner bars, CI rows) resolve.
const EXTRA = [[251, 146, 60], [232, 121, 249], [45, 212, 191], [248, 113, 113], [163, 230, 53], [192, 132, 252], [250, 204, 21]];
const hex = rgb => '#' + rgb.map(x => x.toString(16).padStart(2, '0')).join('');
function setRepoShown(k, on) { const d = Object.getOwnPropertyDescriptor(REPOS, k); if (!d || d.enumerable === on) return false;
  Object.defineProperty(REPOS, k, { ...d, enumerable: on }); return true; }
function ensureRepo(k) { if (Object.hasOwn(REPOS, k)) return; const all = Object.getOwnPropertyNames(REPOS), used = new Set(all.map(x => REPOS[x].color));
  const rgb = EXTRA.find(c => !used.has(hex(c))) || EXTRA[all.length % EXTRA.length];
  Object.defineProperty(REPOS, k, { value: { color: hex(rgb), rgb }, enumerable: false, writable: true, configurable: true }); }
if (!DEMO) { CAST.splice(1); for (const k of Object.keys(REPOS)) setRepoShown(k, false); }
// live:end
// live:begin
// "Now the top is too symmetrical. Also when planets move and go and move, the text
// should not jump in and out. Everything should fade, cosmically." The four FADE_EDITS mockup lines call these.
// Labels and captions glide while their spot moves a little; when it jumps (a new slot) the old copy fades out
// where it was while the new one fades in, ~0.6 s each. Clouds fade in and out over ~1.5 s (cloudFade, kept by the
// live layer; 1 in the demo). A label prefers the slot it already has while that slot stays free.
// Seeded per-name randomness (FNV-1a → mulberry32): the same repo or session lands the same way on every load.
function hash32(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
function seeded(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const LABEL_FADE = 1 / 36, CLOUD_FADE = 1 / 90, JUMP_PX = 28;
const cloudFade = {}, capState = {};
const cloudAlpha = k => cloudFade[k] ?? 1;
function fadeDraws(st, x, y) { // st is the owner's {x, y, a, old}: returns [[x, y, alpha], …] to draw this frame
  if (st.a === undefined) Object.assign(st, { x, y, a: 0, old: [] });
  if (Math.hypot(x - st.x, y - st.y) > JUMP_PX) { if (st.a > 0.02) st.old.push({ x: st.x, y: st.y, a: st.a }); Object.assign(st, { x, y, a: 0 }); }
  else { st.x += (x - st.x) * 0.25; st.y += (y - st.y) * 0.25; }
  st.a = Math.min(1, st.a + LABEL_FADE);
  for (let i = st.old.length - 1; i >= 0; i--) if ((st.old[i].a -= LABEL_FADE) <= 0) st.old.splice(i, 1);
  return [[st.x, st.y, st.a], ...st.old.map(o => [o.x, o.y, o.a])];
}
// Labels within one repo take the free side of their planet, and a label never overlaps another label or planet in
// the same cloud; short names glide, not snap. The mockup placer still sizes every
// session as its old star (8·STAR + 10), so a label could sit on a planet or across its rings. Once per frame the
// first call below adds every visible planet's true disc and ring ellipse to the placer's obstacles, then each
// label's slots are rebuilt around its own planet's extent and ordered free side first: away from its cloud's
// centre and from its nearest neighbour in the cloud. The slot it already has leads while it stays free.
const LABEL_REACH = 16, LABEL_EASE = 0.12, OBSTACLES = { w: 0, h: 0, x: -1e6, y: -1e6 }; // a zero-area marker
// A ring is a thin tilted annulus, so it is 16 small boxes, one per arc of the band (each the bounds of that arc's
// inner and outer edges), not one box around the whole ellipse.
function planetExtent(n) { const pl = n.pl, R = n.pR; if (!pl || !R) return null;
  const disc = { x: n.x - R - 1, y: n.y - R - 1, w: 2 * R + 2, h: 2 * R + 2 }, rg = pl.rings; if (!rg) return { boxes: [disc], disc, hx: R + 1, hy: R + 1 };
  const c = Math.cos(pl.tilt), s = Math.sin(pl.tilt), pt = (k, t) => { const ex = R * k * Math.cos(t), ey = R * k * rg.tilt * Math.sin(t); return [n.x + ex * c - ey * s, n.y + ex * s + ey * c]; };
  const boxes = [disc]; let hx = R + 1, hy = R + 1;
  for (let i = 0; i < 16; i++) { const t0 = i / 16 * Math.PI * 2, t1 = (i + 1) / 16 * Math.PI * 2, ps = [pt(rg.inner, t0), pt(rg.inner, t1), pt(rg.outer, t0), pt(rg.outer, t1)];
    const xs = ps.map(p => p[0]), ys = ps.map(p => p[1]), b = { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, w: Math.max(...xs) - Math.min(...xs) + 2, h: Math.max(...ys) - Math.min(...ys) + 2 };
    boxes.push(b); hx = Math.max(hx, Math.abs(b.x - n.x), Math.abs(b.x + b.w - n.x)); hy = Math.max(hy, Math.abs(b.y - n.y), Math.abs(b.y + b.h - n.y)); }
  return { boxes, disc, hx, hy }; }
const planetObs = []; // [name, box] for this frame's planets
function addPlanetObstacles() { if (placedBoxes.includes(OBSTACLES)) return; placedBoxes.push(OBSTACLES); planetObs.length = 0;
  const dbg = window.__fg && window.__fg.live; if (dbg) { dbg.planetBoxes = {}; dbg.labelReach = LABEL_REACH; }
  for (const m of sessions.values()) { if (!(m.vis >= 0.05)) continue; const e = planetExtent(m); if (!e) continue;
    placedBoxes.push(...e.boxes); for (const b of e.boxes) planetObs.push([m.name, b]); if (dbg) dbg.planetBoxes[m.name] = { repo: m.repo, boxes: e.boxes }; } }
function stickySlots(n, slots) { addPlanetObstacles(); const e = planetExtent(n);
  if (e) { const w = 2 * (n.x - slots[0][0]), r = slots[0][1] - n.y - 4, h = slots[0][1] - slots[1][1] - 2 * (r + 4), { hx, hy } = e; // label size, read back from the mockup's slots
    slots = [[n.x - w / 2, n.y + hy + 4], [n.x - w / 2, n.y - hy - 4 - h], [n.x + hx + 6, n.y - h / 2], [n.x - hx - 6 - w, n.y - h / 2],
      [n.x + e.disc.w / 2 - 4, n.y + hy + 4], [n.x - w - e.disc.w / 2 + 4, n.y + hy + 4], [n.x + e.disc.w / 2 - 4, n.y - hy - 4 - h], [n.x - w - e.disc.w / 2 + 4, n.y - hy - 4 - h]];
    // "a label must touch its planet's halo". A crowded cloud no longer steps a label outward; it
    // goes round the same body: 36 positions just clear of the disc and rings, then 36 a step further out (+10 px, so a diagonal corner stays within reach), so no slot is ever further
    // than LABEL_REACH from the planet's extent and the placer's least-overlap fallback stays on the body too.
    for (const m of [4, 10]) for (let i = 0; i < 36; i++) { const t = i / 36 * Math.PI * 2, c = Math.cos(t), sn = Math.sin(t), ex = hx + w / 2 + m, ey = hy + h / 2 + m;
      const d = Math.min(Math.abs(c) > 1e-3 ? ex / Math.abs(c) : Infinity, Math.abs(sn) > 1e-3 ? ey / Math.abs(sn) : Infinity);
      slots.push([n.x + c * d - w / 2, n.y + sn * d - h / 2]); }
    let cx = 0, cy = 0, k = 0, near = null, nd = Infinity; // the cloud's centre and the nearest planet in it
    for (const m of sessions.values()) { if (m.repo !== n.repo || !(m.vis >= 0.05)) continue; cx += m.x; cy += m.y; k++;
      const d = m === n ? Infinity : Math.hypot(m.x - n.x, m.y - n.y); if (d < nd) { nd = d; near = m; } }
    const unit = (x, y) => { const d = Math.hypot(x, y); return d > 1 ? [x / d, y / d] : [0, 0]; };
    const [ox, oy] = unit(n.x - cx / k, n.y - cy / k), [ax, ay] = near ? unit(n.x - near.x, n.y - near.y) : [0, 0];
    const score = ([x, y]) => { const [ux, uy] = unit(x + w / 2 - n.x, y + h / 2 - n.y); return ux * (ox + ax) + uy * (oy + ay); };
    slots = slots.map((sl, i) => [sl, score(sl) - (i < 8 ? 0 : 4) - i * 1e-3]).sort((p, q) => q[1] - p[1]).map(p => p[0]); } // nearer rings first
  if (!n.labOff) return slots; let bi = 0, bd = Infinity;
  slots.forEach(([x, y], i) => { const d = Math.hypot(x - n.x - n.labOff[0], y - n.y - n.labOff[1]); if (d < bd) { bd = d; bi = i; } });
  return [slots[bi], ...slots.filter((_, i) => i !== bi)]; } // the placer takes the first free slot, so it keeps this one only while free
// A label rides with its planet (its state is an offset from the planet, so a drifting planet never leaves its label
// behind) and moves to a new slot by orbiting it: the label's centre turns about the planet while its distance eases,
// held out far enough that the box never crosses the planet's disc or rings on the way. If the way passes over
// another planet or another label, the label fades out where it is and in at the new slot instead.
// (overlapArea and placedBoxes are the mockup placer's, read at call time.)
const hitsPlanet = (n, b) => planetObs.some(([m, o]) => m !== n.name && b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
// Another label's slot and where it is drawn now; one placed later this frame still has last frame's, a frame old at most.
const hitsLabel = (n, b) => { for (const m of sessions.values()) { const l = m.lab; if (m === n || !l || !l.w || l.yield || !m.labOff || !(m.vis >= 0.05) || m.labelA < 0.05) continue;
  for (const [x, y] of [[m.x + m.labOff[0], m.y + m.labOff[1]], [m.x + l.x - l.w / 2, m.y + l.y - l.h / 2]]) if (b.x < x + l.w && b.x + b.w > x && b.y < y + l.h && b.y + b.h > y) return true; }
  return false; };
function labelDraws(n, box) { n.labOff = [box.x - n.x, box.y - n.y]; const st = n.lab || (n.lab = {}), w = box.w, h = box.h;
  const tx = box.x + w / 2 - n.x, ty = box.y + h / 2 - n.y, e = planetExtent(n), hx = (e ? e.hx : 12) + w / 2 + 2, hy = (e ? e.hy : 12) + h / 2 + 2;
  if (st.a === undefined) Object.assign(st, { th: Math.atan2(ty, tx), r: Math.hypot(tx, ty), a: 0, x: tx, y: ty, old: [] });
  let d = Math.atan2(ty, tx) - st.th; d = Math.atan2(Math.sin(d), Math.cos(d)); st.th += d * LABEL_EASE; st.r += (Math.hypot(tx, ty) - st.r) * LABEL_EASE;
  const c = Math.abs(Math.cos(st.th)), sn = Math.abs(Math.sin(st.th)), clear = Math.min(c > 1e-3 ? hx / c : Infinity, sn > 1e-3 ? hy / sn : Infinity);
  const dist = Math.min(Math.max(st.r, clear), clear + LABEL_REACH - 2); // in transit too: never off the body's halo
  let x = Math.cos(st.th) * dist, y = Math.sin(st.th) * dist;
  const L = window.__fg && window.__fg.live, settling = L && (!L.at || Date.now() - L.at < 5000); // a load finding its shape snaps, like the clouds
  const arrived = Math.abs(d) < 0.01 && Math.abs(st.r - Math.hypot(tx, ty)) < 0.5;
  const way = { x: n.x + x - w / 2, y: n.y + y - h / 2, w, h };
  if (!settling && !arrived && (hitsPlanet(n, way) || hitsLabel(n, way))) { if (st.a > 0.02) st.old.push({ x: st.x, y: st.y, a: st.a }); st.a = 0; }
  if (settling || arrived || st.a === 0) { x = tx; y = ty; st.th = Math.atan2(ty, tx); st.r = Math.hypot(tx, ty); } // sit exactly in the slot
  // A crowd with no free spot on the body widens its cloud first (spreadClouds); only a cloud already at its widest
  // lets the later (lower-priority) label yield, fading out and giving its spot back, and that planet then carries a
  // dot so the viewer knows a name is hidden (hovering shows it). The sun, the hovered star and a session that
  // needs input never yield.
  const crowded = overlapArea(box) - w * h > 0.5, keep = n.name === SUN || n === hoverTarget || n.needsInput;
  if (crowded) crowdNow[n.repo] = true;
  st.free = crowded ? 0 : (st.free || 0) + 1; st.yield = !keep && (spread[n.repo] || 1) >= SPREAD_MAX && (crowded || (st.yield && st.free < 30));
  if (st.yield && placedBoxes[placedBoxes.length - 1] === box) placedBoxes.pop();
  st.x = x; st.y = y; st.w = w; st.h = h; st.a = st.yield ? Math.max(0, st.a - LABEL_FADE) : Math.min(1, st.a + LABEL_FADE);
  for (let i = st.old.length - 1; i >= 0; i--) if ((st.old[i].a -= LABEL_FADE) <= 0) st.old.splice(i, 1);
  if (L) (L.labels || (L.labels = {}))[n.name] = { repo: n.repo, yielded: !!st.yield, box: { ...box }, drawn: { x: n.x + x - w / 2, y: n.y + y - h / 2, w, h } };
  return [[n.x + x - w / 2, n.y + y - h / 2, st.a], ...st.old.map(o => [n.x + o.x - w / 2, n.y + o.y - h / 2, o.a])]; }
// "Spread first: when a cloud's planets cannot all carry a label, widen that cloud's planet spacing
// (per cloud, up to its cloud radius) until every label has a ring position." A cloud whose labels found no room
// last frame widens fast (×1 → ×SPREAD_MAX in ~0.4 s); one whose labels have all been free for 3 s narrows back
// slowly. Its planets keep 110 px × spread apart and stay within CLOUD_R of the cloud's centre.
const SPREAD_MAX = 2.2, CLOUD_R = 230, spread = {}, crowdNow = {}, crowdFree = {};
stepLayout = (step => dt => { step(dt); const L = window.__fg && window.__fg.live;
  for (const k of Object.keys(anchors)) { const c = !!crowdNow[k]; crowdFree[k] = c ? 0 : (crowdFree[k] || 0) + 1;
    spread[k] = c ? Math.min(SPREAD_MAX, (spread[k] || 1) + 0.05) : crowdFree[k] > 180 ? Math.max(1, (spread[k] || 1) - 0.0005) : spread[k] || 1; crowdNow[k] = false; }
  if (L) L.spread = { ...spread };
  const by = {}; for (const n of sessions.values()) if (n.name !== SUN && n.vis >= 0.05 && anchors[n.repo]) (by[n.repo] = by[n.repo] || []).push(n);
  for (const [k, ns] of Object.entries(by)) { const sp = spread[k] || 1; if (sp <= 1) continue; const min = 110 * sp, an = anchors[k];
    for (let pass = 0; pass < 2; pass++) for (let i = 0; i < ns.length; i++) for (let j = i + 1; j < ns.length; j++) { const a = ns[i], b = ns[j];
      let dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy) || 0.01; if (d >= min) continue; const push = (min - d) / 2 * 0.5; dx /= d; dy /= d;
      a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push; }
    for (const n of ns) { const dx = n.x - an.x, dy = n.y - an.y, d = Math.hypot(dx, dy); if (d > CLOUD_R) { n.x = an.x + dx / d * CLOUD_R; n.y = an.y + dy / d * CLOUD_R; } } } })(stepLayout);
// the dot on a planet whose name yielded: the viewer knows a name is there; hover shows it
drawNodes = (draw => (time, now) => { draw(time, now); const L = window.__fg && window.__fg.live; if (L) L.dots = [];
  for (const n of sessions.values()) { const st = n.lab; if (!st || !st.yield || !(n.vis >= 0.05)) continue; const [r, g, b] = REPOS[n.repo].rgb, a = Math.min(1, n.vis / IDLE_VIS), R = n.pR || 9 * STAR;
    const x = n.x + R * 0.78, y = n.y - R * 0.78; ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = `rgb(${r},${g},${b})`; ctx.strokeStyle = 'rgba(4,6,13,0.9)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, 4.5, 0, 7); ctx.fill(); ctx.stroke(); ctx.restore(); if (L) L.dots.push(n.name); } })(drawNodes);
// "Let a cloud's nebula breathe with its live work: radius and glow scale with busy sessions …
// ×0.8 for a cloud with nothing busy, ×1.25 for the busiest, easing over 10 s so it never pops." A session is busy
// while it has written in the last 2 min (a message counts: it moves the sender's last-active time). Only the
// mockup's three nebula gradients per cloud are scaled, in radius and alpha; stars, captions, separation and the
// caption-edge rule are untouched.
const GLOW_LO = 0.8, GLOW_HI = 1.25, BUSY_MS = 120_000, nebGlow = {}; let glowAt = 0;
drawNebulae = (draw => t => { const now = Date.now(), score = {}, L = window.__fg && window.__fg.live, p = performance.now();
  const ease = glowAt ? 1 - Math.exp(-Math.min(0.5, (p - glowAt) / 1000) / (10 / 3)) : 0; glowAt = p; // by the clock: ~95% of the way in 10 s
  for (const n of sessions.values()) if (n.name !== SUN && n.alive && now - n.lastActive < BUSY_MS) score[n.repo] = (score[n.repo] || 0) + 1;
  const top = Math.max(0, ...Object.values(score));
  for (const k of Object.keys(anchors)) { const goal = top ? GLOW_LO + (GLOW_HI - GLOW_LO) * (score[k] || 0) / top : GLOW_LO;
    nebGlow[k] = nebGlow[k] === undefined ? 1 : nebGlow[k] + (goal - nebGlow[k]) * ease; }
  for (const k of Object.keys(anchors)) { const goal = score[k] ? 1 : 0; capWork[k] = capWork[k] === undefined ? goal : capWork[k] + (goal - capWork[k]) * ease; }
  if (L) { L.glow = { ...nebGlow }; L.capTone = Object.fromEntries(Object.keys(anchors).filter(k => REPOS[k]).map(k => [k, capTone(k)])); }
  const grad = ctx.createRadialGradient, rect = ctx.fillRect, tagged = new WeakMap();
  const cloudAt = (x, y) => Object.keys(anchors).find(k => Math.hypot(anchors[k].x - x, anchors[k].y - y) < 60);
  ctx.createRadialGradient = function (x0, y0, r0, x1, y1, r1) { const k = cloudAt(x1, y1), m = k ? nebGlow[k] : 1; const g = grad.call(this, x0, y0, r0 * m, x1, y1, r1 * m);
    if (!k) return g; const add = g.addColorStop.bind(g); g.addColorStop = (o, c) => add(o, c.replace(/,\s*([\d.]+)\)$/, (_, a) => `,${Math.min(1, +a * m)})`)); tagged.set(g, [x1, y1, r1 * m]); return g; };
  ctx.fillRect = function (x, y, w, h) { const tg = tagged.get(this.fillStyle); if (tg) return rect.call(this, tg[0] - tg[2], tg[1] - tg[2], tg[2] * 2, tg[2] * 2); return rect.call(this, x, y, w, h); };
  try { draw(t); } finally { delete ctx.createRadialGradient; delete ctx.fillRect; } })(drawNebulae);
// At one glance the glow range alone could not say which cloud is working. The cloud's name says it too:
// a working cloud's caption goes most of the way to white, an idle one sits at 60% of its hue, easing on the same
// clock as the glow. Two floors win over the 60%: the idle tone still clears CAPTION_CONTRAST 3:1 (large-text AA)
// against its own nebula at its brightest (three blobs stacked at ×1.25), and the working tone stays below the session
// name, so the hierarchy still reads cloud < session. A caption is ink laid over its cloud (source-over), not light
// added to it, so its tone is the tone drawn and the floor above is the contrast actually seen.
const CAPTION_IDLE_A = 0.6, CAPTION_BUSY_A = 0.65, CAPTION_WHITE = 0.75, CAPTION_CONTRAST = 3, capWork = {}, capFloor = {};
const relLum = c => c.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((t, v, i) => t + v * [0.2126, 0.7152, 0.0722][i], 0);
const nebPeak = rgb => { const a = 1 - (1 - 0.085 * GLOW_HI) ** 3; return rgb.map(c => c * a); };
function idleCapA(rgb) { const key = rgb.join(','); if (capFloor[key] !== undefined) return capFloor[key];
  const bg = nebPeak(rgb), Lb = relLum(bg); let a = CAPTION_IDLE_A;
  while (a < 1 && (relLum(rgb.map((c, i) => c * a + bg[i] * (1 - a))) + 0.05) / (Lb + 0.05) < CAPTION_CONTRAST) a = Math.min(1, a + 0.01);
  return (capFloor[key] = a); }
function capTone(k) { const rgb = (REPOS[k] || {}).rgb || [200, 214, 234], w = capWork[k] ?? 0, ia = idleCapA(rgb);
  return { rgb: rgb.map(c => Math.round(c + (255 - c) * CAPTION_WHITE * w)), a: +(ia + (CAPTION_BUSY_A - ia) * w).toFixed(3), work: +w.toFixed(3) }; }
const capFill = k => { const t = capTone(k); return `rgba(${t.rgb.join(',')},${t.a})`; };
function captionDraws(k, x, y) { return fadeDraws(capState[k] || (capState[k] = {}), x, y); }
// live:end
// live:begin
// ---------- Planets ------------------------------------------------------
// "Make the spheres actually look like planets. Randomize them … They can rotate slowly
// too." Zeus stays the sun; every other session is a planet whose look is a pure function of its name and repo (an
// FNV-1a seed), so the same session looks the same across reloads and restarts: a type and palette, an axial tilt,
// a spin period of 60–120 s, rings or none. It is rendered ONCE, off the frame loop, into a sprite sheet of
// PLANET_FRAMES rotation frames: an equirectangular map from seeded 3D noise (seamless, since it is sampled on the
// sphere), then sphere-projected and limb-darkened per frame. Drawing one costs two drawImage calls (neighbouring
// frames cross-faded) plus a day/night gradient lit from Zeus, a rim, and its rings: no per-pixel work per frame.
const PLANET_PX = 64, PLANET_FRAMES = 36, MAP_W = 192, MAP_H = 96;
const planets = new Map(), planetQueue = [];
let planetPump = 0;
function fbm3(seed) { // seeded value-noise fBm on R³, 0..1
  const R = seeded(seed), P = new Uint8Array(512), V = new Float32Array(256);
  for (let i = 0; i < 256; i++) { P[i] = i; V[i] = R(); }
  for (let i = 255; i > 0; i--) { const j = (R() * (i + 1)) | 0, t = P[i]; P[i] = P[j]; P[j] = t; }
  for (let i = 0; i < 256; i++) P[i + 256] = P[i];
  const v = (x, y, z) => V[P[P[P[x & 255] + (y & 255)] + (z & 255)]], fade = t => t * t * (3 - 2 * t), L = (a, b, t) => a + (b - a) * t;
  const n = (x, y, z) => { const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z), u = fade(x - X), w = fade(y - Y), s = fade(z - Z);
    return L(L(L(v(X, Y, Z), v(X + 1, Y, Z), u), L(v(X, Y + 1, Z), v(X + 1, Y + 1, Z), u), w),
      L(L(v(X, Y, Z + 1), v(X + 1, Y, Z + 1), u), L(v(X, Y + 1, Z + 1), v(X + 1, Y + 1, Z + 1), u), w), s); };
  return (x, y, z, oct = 5) => { let a = 0, amp = 0.5, f = 1, norm = 0; for (let o = 0; o < oct; o++) { a += amp * n(x * f + 31.7 * o, y * f, z * f); norm += amp; amp *= 0.5; f *= 2.03; } return a / norm; };
}
const mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const ramp = stops => t => { t = Math.max(0, Math.min(1, t)); for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) { const [t0, c0] = stops[i - 1], [t1, c1] = stops[i]; return mixc(c0, c1, (t - t0) / (t1 - t0 || 1)); } return stops[stops.length - 1][1]; };
const stretch = (h, lo = 0.3, hi = 0.7) => (h - lo) / (hi - lo); // value noise clusters around 0.5: spread it
// Each type: palettes to pick from, and a surface function (point on the unit sphere, latitude, two noise fields,
// the planet's random source) → [rgb, emissive 0..1]. Rings are likelier on giants.
const PLANET_TYPES = [
  { kind: 'gas giant', weight: 25, rings: 0.55, size: 1.22, palettes: [
      [[0, [92, 58, 38]], [0.3, [196, 150, 104]], [0.5, [236, 214, 178]], [0.7, [168, 104, 64]], [1, [226, 196, 150]]],
      [[0, [24, 52, 120]], [0.35, [58, 110, 190]], [0.6, [138, 186, 230]], [1, [40, 80, 160]]],
      [[0, [150, 112, 40]], [0.4, [222, 190, 112]], [0.7, [246, 226, 168]], [1, [180, 140, 70]]],
      [[0, [60, 30, 90]], [0.4, [130, 80, 170]], [0.7, [210, 170, 230]], [1, [90, 50, 130]]]],
    surface: (p, lat, f, g, pal, R) => { const turb = f(p.x * 2, p.y * 2, p.z * 2, 4), b = Math.sin(lat * R.bands + turb * 5.5) * 0.5 + 0.5;
      let c = pal(stretch(b * 0.75 + g(p.x * 6, p.y * 14, p.z * 6, 3) * 0.25, 0.1, 0.9));
      if (R.spot) { const d = Math.hypot(p.x - R.spot[0], (p.y - R.spot[1]) * 1.8, p.z - R.spot[2]); if (d < 0.22) c = mixc(c, R.spotC, (1 - d / 0.22) * 0.85); }
      return [c, 0]; } },
  { kind: 'ocean world', weight: 20, rings: 0.08, size: 1, palettes: [
      [[0, [60, 112, 52]], [0.45, [118, 140, 72]], [0.8, [164, 150, 112]], [1, [236, 236, 236]]],
      [[0, [150, 96, 52]], [0.5, [190, 140, 86]], [0.85, [120, 90, 70]], [1, [240, 240, 240]]]],
    surface: (p, lat, f, g, pal, R) => { const h = stretch(f(p.x * 1.8, p.y * 1.8, p.z * 1.8));
      let c = h < R.sea ? mixc([6, 22, 64], [36, 104, 168], Math.max(0, h / R.sea) ** 1.6) : pal((h - R.sea) / (1 - R.sea));
      if (Math.abs(lat) > 1.22 - (h - 0.5) * 0.3) c = [232, 240, 248];
      const cl = stretch(g(p.x * 2.6, p.y * 4.2, p.z * 2.6, 5)); if (cl > 0.62) c = mixc(c, [250, 252, 255], Math.min(0.9, (cl - 0.62) * 2.6));
      return [c, 0]; } },
  { kind: 'cratered rock', weight: 15, rings: 0.06, size: 0.88, palettes: [
      [[0, [58, 54, 52]], [0.5, [120, 114, 106]], [1, [182, 176, 166]]],
      [[0, [70, 44, 34]], [0.5, [140, 92, 66]], [1, [196, 150, 116]]]],
    surface: (p, lat, f, g, pal, R) => { let v = stretch(f(p.x * 3, p.y * 3, p.z * 3), 0.25, 0.75), rim = 0;
      for (const [cx, cy, cz, r] of R.craters) { const d = Math.hypot(p.x - cx, p.y - cy, p.z - cz) / r; if (d < 1) v *= 0.62 + 0.38 * d * d; else if (d < 1.25) rim = Math.max(rim, 1 - (d - 1) / 0.25); }
      return [mixc(pal(v), [235, 230, 220], rim * 0.35), 0]; } },
  { kind: 'ice world', weight: 12, rings: 0.18, size: 0.96, palettes: [
      [[0, [120, 170, 210]], [0.6, [206, 232, 246]], [1, [250, 252, 255]]],
      [[0, [110, 140, 200]], [0.6, [190, 206, 240]], [1, [246, 248, 255]]]],
    surface: (p, lat, f, g, pal) => { const v = stretch(f(p.x * 2.4, p.y * 2.4, p.z * 2.4)), r = 1 - Math.abs(g(p.x * 5, p.y * 5, p.z * 5, 4) - 0.5) * 2;
      return [mixc(pal(v), [40, 80, 140], r > 0.9 ? (r - 0.9) * 7 : 0), 0]; } },
  { kind: 'lava world', weight: 10, rings: 0.05, size: 0.94, palettes: [
      [[0, [255, 236, 140]], [0.5, [255, 140, 40]], [1, [190, 40, 20]]],
      [[0, [255, 250, 200]], [0.5, [255, 90, 60]], [1, [140, 20, 40]]]],
    surface: (p, lat, f, g, pal) => { const base = stretch(f(p.x * 2.5, p.y * 2.5, p.z * 2.5)), r = 1 - Math.abs(g(p.x * 4, p.y * 4, p.z * 4, 5) - 0.5) * 2;
      const crack = r > 0.86 ? Math.min(1, (r - 0.86) * 9) : 0, rock = mixc([22, 16, 18], [74, 52, 48], base);
      return [crack ? mixc(rock, pal(1 - crack), crack) : rock, crack]; } },
  { kind: 'desert', weight: 10, rings: 0.1, size: 1.02, palettes: [
      [[0, [150, 82, 40]], [0.5, [214, 150, 86]], [1, [244, 210, 150]]],
      [[0, [120, 60, 50]], [0.5, [196, 110, 80]], [1, [236, 180, 140]]]],
    surface: (p, lat, f, g, pal) => { const w = f(p.x * 2, p.y * 2, p.z * 2, 3), dune = Math.sin((p.x + p.z) * 22 + w * 14) * 0.5 + 0.5;
      return [pal(stretch(f(p.x * 3 + w, p.y * 3, p.z * 3) * 0.7 + dune * 0.3, 0.2, 0.8)), 0]; } },
  { kind: 'toxic', weight: 8, rings: 0.2, size: 1.08, palettes: [
      [[0, [30, 70, 40]], [0.5, [120, 190, 70]], [1, [220, 240, 120]]],
      [[0, [50, 20, 70]], [0.5, [150, 60, 170]], [1, [240, 150, 220]]]],
    surface: (p, lat, f, g, pal) => { const wx = f(p.x * 1.5, p.y * 1.5, p.z * 1.5, 3) * 3, wy = g(p.x * 1.5, p.y * 1.5, p.z * 1.5, 3) * 3;
      return [pal(stretch(f(p.x * 2 + wx, p.y * 2 + wy, p.z * 2, 5))), 0]; } },
];
const PLANET_WEIGHT = PLANET_TYPES.reduce((t, k) => t + k.weight, 0);
function planetSpec(name, repo) {
  const R = seeded(hash32(`${name}`)), x = R() * PLANET_WEIGHT; let acc = 0, T = PLANET_TYPES[0];
  for (const k of PLANET_TYPES) { acc += k.weight; if (x < acc) { T = k; break; } }
  const pal = ramp(T.palettes[(R() * T.palettes.length) | 0]), seed = hash32(`${name}#noise`);
  const unit = () => { const z = R() * 2 - 1, a = R() * Math.PI * 2, r = Math.sqrt(1 - z * z); return [r * Math.cos(a), z, r * Math.sin(a)]; };
  const extra = { bands: 7 + R() * 9, sea: 0.42 + R() * 0.16, spot: R() < 0.5 ? unit().map((v, i) => (i === 1 ? v * 0.5 : v)) : null,
    spotC: [220, 120 + R() * 60, 90], craters: Array.from({ length: 14 + ((R() * 10) | 0) }, () => [...unit(), 0.08 + R() ** 2 * 0.3]) };
  const tint = (REPOS[repo] || { rgb: [200, 214, 234] }).rgb;
  return { name, repo, T, pal, seed, extra, tint, kind: T.kind, size: T.size * (0.92 + R() * 0.16), tilt: (R() - 0.5) * 0.9,
    period: 60 + R() * 60, dir: R() < 0.85 ? 1 : -1, phase: R(), rings: R() < T.rings ? { tilt: 0.22 + R() * 0.2, inner: 1.35 + R() * 0.15,
      outer: 1.95 + R() * 0.45, bands: Array.from({ length: 9 }, () => 0.15 + R() * 0.6), c: mixc(pal(0.75), [240, 230, 210], 0.4) } : null, sheet: null };
}
function renderPlanet(pl) { // one-off: map, then PLANET_FRAMES projected frames into one sheet
  const f = fbm3(pl.seed), g = fbm3(pl.seed ^ 0x5bd1e995), map = new Float32Array(MAP_W * MAP_H * 4);
  for (let j = 0; j < MAP_H; j++) { const lat = (0.5 - (j + 0.5) / MAP_H) * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
    for (let i = 0; i < MAP_W; i++) { const lon = (i + 0.5) / MAP_W * Math.PI * 2, p = { x: cl * Math.sin(lon), y: sl, z: cl * Math.cos(lon) };
      const [c, e] = pl.T.surface(p, lat, f, g, pl.pal, pl.extra), t = mixc(c, pl.tint, e ? 0 : 0.14), o = (j * MAP_W + i) * 4;
      map[o] = t[0]; map[o + 1] = t[1]; map[o + 2] = t[2]; map[o + 3] = e; } }
  const S = PLANET_PX, sheet = document.createElement('canvas'); sheet.width = S; sheet.height = S * PLANET_FRAMES;
  const sx = sheet.getContext('2d'), img = sx.createImageData(S, S * PLANET_FRAMES), d = img.data, ct = Math.cos(pl.tilt), st = Math.sin(pl.tilt);
  for (let k = 0; k < PLANET_FRAMES; k++) { const th = (k / PLANET_FRAMES) * Math.PI * 2;
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const nx = (x + 0.5) / S * 2 - 1, ny = (y + 0.5) / S * 2 - 1, r2 = nx * nx + ny * ny, edge = (1 - Math.sqrt(r2)) * S / 2 + 0.5;
      if (edge <= 0) continue; const nz = Math.sqrt(Math.max(0, 1 - r2)), vx = nx, vy = -ny;
      const qx = vx * ct + vy * st, qy = -vx * st + vy * ct; // undo the axial tilt
      let lon = Math.atan2(qx, nz) + th; lon = ((lon % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      const lat = Math.asin(Math.max(-1, Math.min(1, qy))), mi = Math.min(MAP_W - 1, (lon / (Math.PI * 2) * MAP_W) | 0), mj = Math.min(MAP_H - 1, ((0.5 - lat / Math.PI) * MAP_H) | 0), o = (mj * MAP_W + mi) * 4;
      const limb = 0.42 + 0.58 * Math.pow(nz, 0.55), e = map[o + 3], lit = limb + e * (1 - limb), p = ((k * S + y) * S + x) * 4;
      d[p] = map[o] * lit; d[p + 1] = map[o + 1] * lit; d[p + 2] = map[o + 2] * lit; d[p + 3] = 255 * Math.min(1, edge); } }
  sx.putImageData(img, 0, 0); pl.sheet = sheet;
}
// Visible first: with 80 sessions the queue holds parked and off-screen stars too, and an on-screen star drawn as a
// plain disc for 20 s while hidden ones render is the wrong order. A star on screen never waits behind one that is not.
const onScreen = pl => { const n = sessions.get(pl.name); return !!n && n.repo === pl.repo && n.vis >= 0.05 && n.x > -60 && n.x < W + 60 && n.y > -60 && n.y < H + 60; };
function pumpPlanets() { if (planetPump) return; planetPump = setTimeout(function next() { const i = Math.max(0, planetQueue.findIndex(onScreen)), pl = planetQueue.splice(i, 1)[0]; if (pl) renderPlanet(pl);
  planetPump = planetQueue.length ? setTimeout(next, 16) : 0; }, 0); } // one planet per task, never inside a frame
function drawRings(pl, x, y, R, half, a) { const rg = pl.rings; if (!rg) return;
  ctx.save(); ctx.translate(x, y); ctx.rotate(pl.tilt); ctx.scale(1, rg.tilt);
  for (let i = 0; i < rg.bands.length; i++) { const rr = R * (rg.inner + (rg.outer - rg.inner) * (i + 0.5) / rg.bands.length);
    ctx.strokeStyle = `rgba(${rg.c[0] | 0},${rg.c[1] | 0},${rg.c[2] | 0},${rg.bands[i] * a})`; ctx.lineWidth = R * (rg.outer - rg.inner) / rg.bands.length * 0.9;
    ctx.beginPath(); ctx.arc(0, 0, rr, half ? 0 : Math.PI, half ? Math.PI : Math.PI * 2); ctx.stroke(); }
  ctx.restore(); }
// Planets read as grey pebbles under big type. So: a planet is never smaller than
// its label's cap height (radius ≥ 16 px, ×1.35 the star size), idle ones stay lit, the sun lights each one with a
// hard terminator (the night side a crescent between the far limb and a half-ellipse, turned away from it), a thin
// rim in the repo colour, and its light visibly falls across the whole field.
// Idle planets lost their terminator in the dimming and went flat. The globe, its night side and
// its rim stay at full strength down to the idle floor (vis 0.3); only the glow and the label dim. Below the floor
// the session is ending, and the planet fades out with it.
const PLANET_SCALE = 1.35, PLANET_MIN_R = 16, TERMINATOR_BULGE = 0.38, IDLE_VIS = 0.3;
// The sun's light across the field: one soft warm wash centred on it, drawn over the nebulae and under the stars.
drawNebulae = (draw => t => { draw(t); const sun = sessions.get(SUN); if (!sun || !(sun.vis > 0.05)) return;
  const r = Math.max(W, H) * 0.75, g = ctx.createRadialGradient(sun.x, sun.y, 0, sun.x, sun.y, r);
  g.addColorStop(0, 'rgba(255,236,200,0.10)'); g.addColorStop(0.25, 'rgba(255,226,180,0.045)'); g.addColorStop(1, 'rgba(255,220,170,0)');
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  // The sun read as a flat white paper disc while every planet had a terminator and
  // a rim; the light source looked weaker, and flatter, than what it lit. So its corona falls off in two stops, a
  // tight hot ring just past the disc and then a wide haze, with twelve long faint rays turning slowly through it;
  // all of it under the mockup's disc. The disc itself gets limb darkening on top (sunLimb, below).
  const core = sunCore(sun, t), v = Math.min(1, sun.vis), haze = ctx.createRadialGradient(sun.x, sun.y, core * 0.9, sun.x, sun.y, core * 4.5);
  haze.addColorStop(0, `rgba(255,244,214,${0.95 * v})`); haze.addColorStop(0.12, `rgba(255,222,160,${0.55 * v})`); // the hot ring, ~1.4 radii
  haze.addColorStop(0.2, `rgba(255,200,130,${0.16 * v})`); haze.addColorStop(0.55, `rgba(255,190,120,${0.05 * v})`); haze.addColorStop(1, 'rgba(255,190,120,0)'); // the haze
  ctx.fillStyle = haze; ctx.beginPath(); ctx.arc(sun.x, sun.y, core * 4.5, 0, 7); ctx.fill(); ctx.lineWidth = 1.5;
  for (let i = 0; i < 12; i++) { const a = t * 0.04 + i * Math.PI / 6, len = core * (6.5 + 2 * Math.sin(t * 0.7 + i * 1.7)), ca = Math.cos(a), sa = Math.sin(a);
    const x0 = sun.x + ca * core, y0 = sun.y + sa * core, x1 = sun.x + ca * len, y1 = sun.y + sa * len, ray = ctx.createLinearGradient(x0, y0, x1, y1);
    ray.addColorStop(0, `rgba(255,236,200,${0.12 * v})`); ray.addColorStop(1, 'rgba(255,236,200,0)'); ctx.strokeStyle = ray; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
  ctx.restore(); })(drawNebulae);
// The sun's disc radius as drawNodes draws it this frame (the mockup's star size with its twinkle).
function sunCore(n, time) { return 16 * STAR * (n.scale || 1) * (1 + (n.bulge || 0) * 0.5) * (1 + 0.12 * Math.sin(time * 3 + (n.twinkle || 0))); }
// Limb darkening: white at the centre, warming and dimming toward the edge, drawn over the mockup's flat disc and
// inside it only, so its label and everything around it are untouched.
drawNodes = (draw => (time, now) => { draw(time, now); const sun = sessions.get(SUN); if (!sun || !(sun.vis > 0.05) || sun.death) return;
  const r = sunCore(sun, time), g = ctx.createRadialGradient(sun.x, sun.y, 0, sun.x, sun.y, r), v = Math.min(1, sun.vis);
  g.addColorStop(0, 'rgba(255,252,240,0)'); g.addColorStop(0.55, `rgba(255,236,196,${0.12 * v})`); g.addColorStop(0.85, `rgba(255,196,120,${0.42 * v})`); g.addColorStop(1, `rgba(236,150,70,${0.7 * v})`);
  ctx.save(); ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sun.x, sun.y, r, 0, 7); ctx.fill(); ctx.restore(); })(drawNodes);
// Draws session n as its planet; false while its sheet is still queued (the mockup's white core shows for those
// few milliseconds instead).
function drawPlanet(n, base) {
  const key = `${n.name}|${n.repo}`; let pl = planets.get(key);
  if (!pl) { if (planets.size > 400) planets.delete(planets.keys().next().value); pl = planetSpec(n.name, n.repo); planets.set(key, pl); planetQueue.push(pl); pumpPlanets(); }
  if (!pl.sheet) return false;
  const R = n.pR = Math.max(PLANET_MIN_R, base * PLANET_SCALE * pl.size), a = Math.min(1, n.vis / IDLE_VIS), sun = sessions.get(SUN);
  n.pl = pl; const t = performance.now() / 1000 / pl.period * pl.dir + pl.phase, fr = ((t % 1) + 1) % 1 * PLANET_FRAMES, i0 = fr | 0, i1 = (i0 + 1) % PLANET_FRAMES, S = PLANET_PX;
  ctx.save(); ctx.globalCompositeOperation = 'source-over';
  drawRings(pl, n.x, n.y, R, false, a * 0.9); // far half, behind the globe
  ctx.globalAlpha = a; ctx.drawImage(pl.sheet, 0, i0 * S, S, S, n.x - R, n.y - R, R * 2, R * 2);
  ctx.globalAlpha = a * (fr - i0); ctx.drawImage(pl.sheet, 0, i1 * S, S, S, n.x - R, n.y - R, R * 2, R * 2);
  let lx = -0.6, ly = -0.8; if (sun && sun !== n) { const dx = sun.x - n.x, dy = sun.y - n.y, d = Math.hypot(dx, dy) || 1; lx = dx / d; ly = dy / d; }
  const day = ctx.createLinearGradient(n.x + lx * R, n.y + ly * R, n.x, n.y); // a warm limb on the side facing the sun
  day.addColorStop(0, 'rgba(255,240,214,0.22)'); day.addColorStop(1, 'rgba(255,240,214,0)');
  ctx.globalAlpha = a; ctx.fillStyle = day; ctx.beginPath(); ctx.arc(n.x, n.y, R, 0, 7); ctx.fill();
  ctx.save(); ctx.translate(n.x, n.y); ctx.rotate(Math.atan2(ly, lx)); // +x now points at Zeus; night is on −x
  ctx.beginPath(); ctx.arc(0, 0, R, -Math.PI / 2, Math.PI / 2, true); ctx.ellipse(0, 0, R * TERMINATOR_BULGE, R, 0, Math.PI / 2, -Math.PI / 2, false); // a crescent: the sun lights the near side too
  ctx.fillStyle = 'rgba(3,5,12,0.84)'; ctx.fill(); ctx.restore();
  const [r, g, b] = REPOS[n.repo].rgb; ctx.globalAlpha = a; ctx.strokeStyle = `rgba(${r},${g},${b},0.85)`; ctx.lineWidth = 1.25; // thin rim, repo colour
  ctx.beginPath(); ctx.arc(n.x, n.y, R + 0.8, 0, 7); ctx.stroke();
  drawRings(pl, n.x, n.y, R, true, a); // near half, in front
  ctx.restore(); return true;
}
// "Make the hierarchy read in three steps: cloud name (tracked caps, dim), session name (bright,
// medium), subagent (small, 60% of the session weight, repo-tinted rather than white)." The sun's own label was the
// quietest word on the field; it takes the session tier, a little larger, in its warm light. The mockup draws every
// name in NAME_FONT; while it places labels, a name it measures or fills is restyled by its node, so the box it
// places is the size of the text actually drawn. Its name does not dim when it is idle; the sun is always lit. needs_input lines are not a bare name and keep the mockup's style.
const SUB_PX = 14;
const tierOf = n => n.name === SUN ? { font: '500 24px ui-monospace, Menlo, monospace', rgb: [255, 214, 150], k: 0.95 }
  : n.kind === 'subagent' ? { font: `400 ${SUB_PX}px ui-monospace, Menlo, monospace`, rgb: (REPOS[n.repo] || {}).rgb || [200, 214, 234], k: 0.95 }
  : { font: '500 21px ui-monospace, Menlo, monospace', rgb: [236, 242, 250], k: 0.95 };
function restyled(fn, style) { const measure = ctx.measureText, fill = ctx.fillText;
  ctx.measureText = function (t) { const s = style(t, 'measure'); if (!s || !s.font) return measure.call(this, t); const f = this.font; this.font = s.font; const m = measure.call(this, t); this.font = f; return m; };
  ctx.fillText = function (t, x, y) { const s = style(t, 'fill'); if (!s) return fill.call(this, t, x, y); this.save(); if (s.font) this.font = s.font; if (s.fill) this.fillStyle = s.fill(this.fillStyle); if (s.alphaK) this.globalAlpha *= s.alphaK; if (s.op) this.globalCompositeOperation = s.op; fill.call(this, t, x + (s.dx || 0), y); this.restore(); };
  try { fn(); } finally { delete ctx.measureText; delete ctx.fillText; } }
placeLabels = (place => () => restyled(place, t => { const n = sessions.get(t); if (!n) return null; const T = tierOf(n), L = window.__fg && window.__fg.live;
  return { font: T.font, fill: cur => { const a = +((/,\s*([\d.]+)\)$/.exec(cur) || [])[1] ?? 0.8), la = n.name === SUN ? 1 : Math.min(1, a / 0.8), c = `rgba(${T.rgb.join(',')},${(T.k * la).toFixed(3)})`;
    if (L) (L.labelStyle || (L.labelStyle = {}))[t] = { font: T.font, rgb: T.rgb, k: T.k }; return c; } }; }))(placeLabels);
// "Make sure no text goes behind the menus." A cloud's caption that would
// run under a panel slides sideways until it clears it, by PANEL_CLEAR px, away from the panel's side of the screen;
// its box moves with it, so the label placer follows. Planet names already treat the panels as obstacles.
const PANEL_CLEAR = 12;
function capShift(k) { const c = captions[k]; if (!c) return 0; let dx = 0;
  for (let pass = 0; pass < 2; pass++) for (const r of panelRects()) { const x0 = c.x + dx, x1 = x0 + c.w;
    if (x1 <= r.x - PANEL_CLEAR || x0 >= r.x + r.w + PANEL_CLEAR || c.y + c.h <= r.y - PANEL_CLEAR || c.y >= r.y + r.h + PANEL_CLEAR) continue;
    dx += r.x + r.w / 2 < W / 2 ? r.x + r.w + PANEL_CLEAR - x0 : r.x - PANEL_CLEAR - x1; }
  return dx; }
drawNebulae = (draw => t => { const shifted = {};
  restyled(() => draw(t), (s, mode) => { const k = mode === 'fill' && Object.keys(REPOS).find(r => r.toUpperCase() === s); if (!k) return null; // its box is set between the measure and the fill
    if (shifted[k] === undefined) { shifted[k] = capShift(k); if (captions[k]) captions[k].x += shifted[k]; }
    return { fill: () => capFill(k), op: 'source-over', dx: shifted[k] }; });
  const L = window.__fg && window.__fg.live; if (L) L.capShift = shifted; })(drawNebulae);
// live:end
const SUMMARIES = [
  'GO: push dev, box slot is yours', 'gate154 green, 3,412 tests', 'need the shared browser for 10 min',
  'CAL-3079 ready for audit', 'migration diff clean, no held-open drops', 'Sentry sweep: nothing new',
  'typecheck OOM in worktree, regenerating client', 'draft reply to Gleap #252 attached', 'box free',
  'holding dev freeze until morning', 'PR #131 checks green, merging', 'eval run 42/60 passing',
  'Quill transcript review: 2 shortfalls', 'suite running, do not mutate', 'staging verified, promote?',
  'token budget at 71%, throttling', 'worktree cleaned up', 'lint fixed, re-running gate',
];
const QUESTIONS = [
  'Allow Bash: git push origin dev?', 'Overwrite .env.tmpl with the vault copy?', 'Which Stripe mode for the smoke run?',
  'Permission: rm -rf .next in worktree?', 'May I restart Docker Desktop?', 'Approve the reply to the customer email?',
];

// ---------- Simulated feed (follows docs/event-log.md) --------------
const sessions = new Map();   // name -> node
const log = [];               // every event, append-only, for replay
const listeners = [];
function emit(ev) { ev.ts = Date.now(); log.push(ev); listeners.forEach(f => f(ev)); }

function rand(a, b) { return a + Math.random() * (b - a); }
function pick(a) { return a[(Math.random() * a.length) | 0]; }

function scheduleMessage() {
  setTimeout(() => {
    const names = [...sessions.values()].filter(s => s.alive).map(s => s.name);
    let from, to;
    if (Math.random() < 0.7) { // most traffic touches Zeus
      const other = pick(names.filter(n => n !== SUN));
      [from, to] = Math.random() < 0.5 ? [SUN, other] : [other, SUN];
    } else { from = pick(names); to = pick(names.filter(n => n !== from)); }
    if (from && to) emit({ type: 'message', from, to, repo: sessions.get(from).repo,
      summary: pick(SUMMARIES), socket: sessions.get(from).socket, tokens: Math.round(rand(200, 6000)) });
    scheduleMessage();
  }, rand(500, 3000));
}
function scheduleNeedsInput() {
  setTimeout(() => {
    const cands = [...sessions.values()].filter(s => s.alive && !s.needsInput && s.name !== SUN);
    const s = pick(cands);
    if (s) {
      emit({ type: 'needs_input', from: s.name, repo: s.repo, summary: pick(QUESTIONS), socket: s.socket });
      setTimeout(() => { if (s.needsInput) emit({ type: 'input_cleared', from: s.name, repo: s.repo, summary: 'answered', socket: s.socket }); }, rand(5000, 9000));
    }
    scheduleNeedsInput();
  }, rand(9000, 16000));
}
function scheduleLifecycle() { // one session dies and later returns, so fade-out is visible
  setTimeout(() => {
    const s = pick([...sessions.values()].filter(x => x.alive && x.role === 'peer'));
    if (!s) return scheduleLifecycle();
    emit({ type: 'session_gone', from: s.name, repo: s.repo, reason: 'idle-timeout', summary: 'idle timeout', socket: s.socket });
    setTimeout(() => emit({ type: 'session_seen', from: s.name, repo: s.repo, kind: 'interactive', summary: 'session started', socket: s.socket, tokens: s.tokens }), rand(12000, 20000));
    scheduleLifecycle();
  }, rand(18000, 30000));
}

// ---------- Scene state ----------------------------------------------
const canvas = document.getElementById('scene'), ctx = canvas.getContext('2d');
const glow = document.createElement('canvas'), gctx = glow.getContext('2d'); // bloom layer, quarter-res
let W = 0, H = 0, DPR = 1, GS = 0.25;
const rays = [];       // in-flight pulses + fading scars
const sparks = [];     // particles shed by pulses (capped)
const MAX_SPARKS = 400;
let tokensToday = 2_418_000, msgTimes = [];
if (!DEMO) tokensToday = 0; // live
let hoverTarget = null;
let replay = null;     // { t0, start, end, speed }
let chime = false, audio = null;

function makeNode(name, repo, role) {
  const a = Math.random() * Math.PI * 2, r = name === SUN ? 0 : rand(140, 260);
  return { name, repo, role, socket: `/tmp/claude-501/${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}.sock`,
    x: W / 2 + Math.cos(a) * r, y: H / 2 + Math.sin(a) * r, vx: 0, vy: 0,
    tokens: Math.round(rand(40_000, 900_000)), lastActive: Date.now(), alive: true, vis: 1,
    needsInput: false, question: '', lastSummary: '', twinkle: Math.random() * 7, alertT: 0, surface: null, lens: 0, chip: null,
    kind: 'interactive', parent: null, scale: 1, birth: null, death: null, labelA: 1, bulge: 0, flicker: 1 };
}

// Repo cluster anchors: four soft nebulae around the core.
const anchors = {};
function layoutAnchors() {
  // four nebulae on the diagonals of an ellipse, clear of the HUD and the alert dock
  const keys = Object.keys(REPOS), rx = W * 0.19, ry = H * 0.17;
  keys.slice(0, 4).forEach((k, i) => { const a = -Math.PI * 3 / 4 + i * (Math.PI / 2);
    anchors[k] = { x: W / 2 + Math.cos(a) * rx, y: H / 2 + Math.sin(a) * ry }; });
  // any further repo sits top-centre between the first two, leaving the four diagonals untouched
  const extra = keys.slice(4); extra.forEach((k, i) => { anchors[k] = { x: W / 2 + (i - (extra.length - 1) / 2) * 220, y: H / 2 - ry * 1.35 }; });
}

function applyEvent(ev) {
  if (ev.type === 'runner' || ev.type === 'box') return; // fleet events belong to the Runners & Box panel
  if (ev.type === 'surface' || ev.type === 'browser') return applySurface(ev); // `browser` is the event's previous name
  let s = sessions.get(ev.from); const isNew = !s;
  if (!s) { const c = CAST.find(c => c[0] === ev.from) || [ev.from, ev.repo, ev.kind === 'subagent' ? 'builder' : 'peer']; s = makeNode(...c); sessions.set(ev.from, s); }
  switch (ev.type) {
    case 'session_seen': { const wasDead = !s.alive; s.alive = true; s.lastActive = ev.ts; if (ev.tokens) s.tokens = ev.tokens;
      if (ev.kind) s.kind = ev.kind; if (ev.parent) s.parent = ev.parent; if (isNew || wasDead) startBirth(s); break; }
    case 'session_gone': s.alive = false; s.needsInput = false; dockRemove(s.name); startDeath(s, ev.reason || 'exited'); break;
    case 'needs_input': s.needsInput = true; s.question = ev.summary; s.alertT = 0; s.lastActive = ev.ts; dockAdd(s); if (chime) ping(); break;
    case 'input_cleared': s.needsInput = false; dockRemove(s.name); break;
    case 'message': {
      const t = sessions.get(ev.to); if (!t) break;
      s.lastActive = ev.ts; t.lastActive = ev.ts; s.lastSummary = ev.summary; s.tokens += ev.tokens; tokensToday += ev.tokens;
      msgTimes.push(ev.ts); fireRay(s, t, ev); break;
    }
  }
}
listeners.push(ev => { if (!replay) applyEvent(ev); });

// ---------- Rays -----------------------------------------------------
function fireRay(a, b, ev) {
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
  // control point bends the arc perpendicular to the chord; side depends on direction for a nice swirl
  const side = (a.name < b.name ? 1 : -1), bend = Math.min(120, len * 0.28) * side;
  rays.push({ a, b, cx: (a.x + b.x) / 2 - dy / len * bend, cy: (a.y + b.y) / 2 + dx / len * bend,
    rgb: REPOS[ev.repo].rgb, width: 2 + Math.min(6, ev.tokens / 900), t: 0,
    dur: 0.3 + len / 1500, scar: 0, summary: ev.summary, tokens: ev.tokens, from: a.name, to: b.name, done: false });
}
function bez(r, t) { const u = 1 - t; return [u * u * r.a.x + 2 * u * t * r.cx + t * t * r.b.x, u * u * r.a.y + 2 * u * t * r.cy + t * t * r.b.y]; }

function stepRays(dt) {
  for (let i = rays.length - 1; i >= 0; i--) {
    const r = rays[i];
    if (!r.done) {
      r.t += dt / r.dur;
      if (sparks.length < MAX_SPARKS && Math.random() < 0.6) { // shed a spark behind the head
        const [x, y] = bez(r, Math.min(1, r.t));
        sparks.push({ x, y, vx: rand(-25, 25), vy: rand(-25, 25), life: rand(0.3, 0.8), rgb: r.rgb });
      }
      if (r.t >= 1) { r.done = true; r.scar = 1; r.b.twinkle += 2; }
    } else { r.scar -= dt / 3; if (r.scar <= 0) rays.splice(i, 1); }
  }
  for (let i = sparks.length - 1; i >= 0; i--) { const p = sparks[i]; p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; if (p.life <= 0) sparks.splice(i, 1); }
}

// Draws every ray onto a context (used for both the sharp pass and the bloom pass).
function drawRays(c, scale) {
  c.save(); c.scale(scale, scale); c.globalCompositeOperation = 'lighter'; c.lineCap = 'round';
  for (const r of rays) {
    const [cr, cg, cb] = r.rgb;
    if (!r.done) {
      const head = Math.min(1, r.t), tail = Math.max(0, head - 0.35);
      // trail: segments from tail to head with rising alpha, falling width
      const N = 14;
      for (let i = 0; i < N; i++) {
        const t0 = tail + (head - tail) * i / N, t1 = tail + (head - tail) * (i + 1) / N, k = i / N;
        const [x0, y0] = bez(r, t0), [x1, y1] = bez(r, t1);
        c.strokeStyle = `rgba(${cr},${cg},${cb},${0.08 + 0.92 * k * k})`; c.lineWidth = r.width * (0.4 + 1.2 * k);
        c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke();
      }
      // the head itself: white-hot core with a chromatic fringe
      const [hx, hy] = bez(r, head), hr = r.width * 1.6 + 2;
      c.fillStyle = `rgba(255,120,120,0.35)`; c.beginPath(); c.arc(hx - 1.5, hy, hr, 0, 7); c.fill();
      c.fillStyle = `rgba(120,140,255,0.35)`; c.beginPath(); c.arc(hx + 1.5, hy, hr, 0, 7); c.fill();
      c.fillStyle = `rgba(255,255,255,0.95)`; c.beginPath(); c.arc(hx, hy, hr * 0.7, 0, 7); c.fill();
    } else { // scar: the full arc, fading
      c.strokeStyle = `rgba(${cr},${cg},${cb},${0.55 * r.scar * r.scar})`; c.lineWidth = r.width * 0.7 * r.scar + 0.3;
      c.beginPath(); c.moveTo(r.a.x, r.a.y); c.quadraticCurveTo(r.cx, r.cy, r.b.x, r.b.y); c.stroke();
    }
  }
  for (const p of sparks) { const [cr, cg, cb] = p.rgb, sz = p.size || 1.5; c.fillStyle = `rgba(${cr},${cg},${cb},${Math.min(1, p.life)})`; c.fillRect(p.x, p.y, sz, sz); }
  c.restore();
}

// ---------- Force layout ---------------------------------------------
function stepLayout(dt) {
  const nodes = [...sessions.values()];
  for (const n of nodes) {
    if (n.name === SUN) { n.x += (W / 2 - n.x) * 0.1; n.y += (H / 2 - n.y) * 0.1; continue; }
    const par = n.kind === 'subagent' && n.parent && sessions.get(n.parent), an = par || anchors[n.repo], k = par ? 0.6 : 0.2; // subagents spring to their parent, the rest weakly to the nebula
    let fx = (an.x - n.x) * k, fy = (an.y - n.y) * k;
    for (const m of nodes) { if (m === n) continue; const dx = n.x - m.x, dy = n.y - m.y, d2 = dx * dx + dy * dy + 40;
      const f = (m.name === SUN ? 14000 : 26000) / d2; fx += dx / Math.sqrt(d2) * f; fy += dy / Math.sqrt(d2) * f; }
    n.vx = (n.vx + fx * dt) * 0.88; n.vy = (n.vy + fy * dt) * 0.88; n.x += n.vx * dt * 2; n.y += n.vy * dt * 2;
  }
  // hard separation: same-cluster stars keep ≥110 px centre to centre, any pair ≥70 px (Zeus stays pinned)
  for (let it = 0; it < 2; it++) for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const a = nodes[i], b = nodes[j], min = a.kind === 'subagent' || b.kind === 'subagent' ? 78 : a.repo === b.repo ? 110 : 70, dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 0.01;
    if (d >= min) continue; const push = (min - d) / 2, ux = dx / d, uy = dy / d;
    if (a.name === SUN) { b.x += ux * push * 2; b.y += uy * push * 2; } else if (b.name === SUN) { a.x -= ux * push * 2; a.y -= uy * push * 2; }
    else { a.x -= ux * push; a.y -= uy * push; b.x += ux * push; b.y += uy * push; }
  }
  for (const n of nodes) { n.x = Math.max(60, Math.min(W - 60, n.x)); n.y = Math.max(60, Math.min(H - 60, n.y)); } // never off-screen
  // stars stay out from under the panels (pushed sideways, the way the panels are arranged)
  for (const r of panelRects()) for (const n of nodes) { if (n.name === SUN) continue;
    if (n.x > r.x - 50 && n.x < r.x + r.w + 50 && n.y > r.y - 30 && n.y < r.y + r.h + 30) { const toRight = r.x + r.w / 2 < W / 2; n.x += (toRight ? (r.x + r.w + 50 - n.x) : (r.x - 50 - n.x)) * 0.3; } }
}

let panelCache = { at: 0, rects: [] };
function panelRects() { // read at most 4× a second; the panels only move when the HUD grows
  if (performance.now() - panelCache.at > 250) { panelCache = { at: performance.now(), rects: ['hud', 'fleet', 'dock', 'controls'].map(id => document.getElementById(id)).filter(Boolean)
    .map(el => el.getBoundingClientRect()).filter(r => r.width).map(r => ({ x: r.left, y: r.top, w: r.width, h: r.height })) }; }
  return panelCache.rects;
}
// ---------- Background: pre-rendered starfield -----------------------
let stars = null;
function buildStars() {
  stars = document.createElement('canvas'); stars.width = W * DPR; stars.height = H * DPR;
  const s = stars.getContext('2d'); s.scale(DPR, DPR);
  const g = s.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.7);
  g.addColorStop(0, '#0a1020'); g.addColorStop(1, '#03050b'); s.fillStyle = g; s.fillRect(0, 0, W, H);
  for (let i = 0; i < 900; i++) { const x = Math.random() * W, y = Math.random() * H, r = Math.random() * 1.1, a = Math.random() * 0.7 + 0.1;
    s.fillStyle = `rgba(${200 + Math.random() * 55 | 0},${210 + Math.random() * 45 | 0},255,${a})`; s.beginPath(); s.arc(x, y, r, 0, 7); s.fill(); }
}
function drawNebulae(time) {
  ctx.save(); ctx.globalCompositeOperation = 'lighter';
  for (const [k, an] of Object.entries(anchors)) { ctx.globalAlpha = cloudAlpha(k);
    const [r, g, b] = REPOS[k].rgb, breathe = 1 + 0.08 * Math.sin(time * 0.4 + k.length), R = 250 * breathe;
    for (let i = 0; i < 3; i++) { // three offset blobs make an irregular cloud
      const ox = Math.cos(time * 0.1 + i * 2.1) * 35, oy = Math.sin(time * 0.13 + i * 1.7) * 35;
      const gr = ctx.createRadialGradient(an.x + ox, an.y + oy, 0, an.x + ox, an.y + oy, R);
      gr.addColorStop(0, `rgba(${r},${g},${b},0.085)`); gr.addColorStop(0.6, `rgba(${r},${g},${b},0.03)`); gr.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = gr; ctx.fillRect(an.x + ox - R, an.y + oy - R, R * 2, R * 2);
    }
    // caption: 26 px above the cluster's topmost star (or the nebula top when the cluster is empty); the placer treats it as an obstacle
    let top = Infinity, cx = 0, cn = 0; for (const n of sessions.values()) if (n.repo === k && n.name !== SUN && n.vis > 0.05) { top = Math.min(top, n.y); cx += n.x; cn++; }
    const capX = cn ? cx / cn : an.x; let capY = (cn ? top - 26 : an.y - 185);
    ctx.fillStyle = `rgba(${r},${g},${b},0.55)`; ctx.font = CAPTION_FONT; ctx.textAlign = 'center'; if ('letterSpacing' in ctx) ctx.letterSpacing = '0.22em';
    const cw = ctx.measureText(k.toUpperCase()).width, box = () => ({ x: capX - cw / 2 - 4, y: capY - 20, w: cw + 8, h: 24 });
    const clash = b => Object.entries(captions).some(([o, c]) => o !== k && b.x < c.x + c.w && b.x + b.w > c.x && b.y < c.y + c.h && b.y + b.h > c.y);
    for (let i = 0; i < 4 && clash(box()); i++) capY -= 26; // two adjacent clusters never share a caption line
    captions[k] = box();
    for (const [x, y, a] of captionDraws(k, capX, capY)) { ctx.globalAlpha = cloudAlpha(k) * a; ctx.fillText(k.toUpperCase(), x, y); } ctx.globalAlpha = cloudAlpha(k); if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
  }
  ctx.restore();
}

// ---------- Nodes ----------------------------------------------------
function drawNodes(time, now) {
  ctx.save(); ctx.globalCompositeOperation = 'lighter';
  for (const n of sessions.values()) {
    // visibility: dead sessions fade out, quiet ones dim
    const idle = (now - n.lastActive) / 1000, quiet = n.death ? 1 : n.alive ? (idle < 15 ? 1 : Math.max(0.3, 1 - (idle - 15) / 25)) : 0;
    n.vis += (quiet - n.vis) * 0.04; if (n.vis < 0.02) continue;
    if (!stepLife(n, 1 / 60)) continue; // birth / death animation; false once the star is gone
    const [r, g, b] = REPOS[n.repo].rgb, zeus = n.name === SUN;
    const base = (zeus ? 16 : n.role === 'builder' ? 9 : 8) * STAR * n.scale * (1 + n.bulge * 0.5), tw = 1 + 0.12 * Math.sin(time * 3 + n.twinkle);
    const core = base * tw, halo = Math.max(1, core * (zeus ? 7 : 5) * (n === hoverTarget ? 1.4 : 1)); n.vis *= n.flicker; drawLife(n, core);
    if (n.death && (n.death.reason === 'exited' || n.death.reason === 'idle-timeout')) { // cooling star: white → ember red
      const k = Math.min(1, n.death.t / 3); ctx.fillStyle = `rgba(255,${Math.round(255 - 140 * k)},${Math.round(255 - 200 * k)},${0.95 * n.vis * (1 - n.death.t / 6)})`;
      ctx.beginPath(); ctx.arc(n.x, n.y, core, 0, 7); ctx.fill(); n.vis /= n.flicker; continue; }
    const gr = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, halo);
    gr.addColorStop(0, `rgba(${r},${g},${b},${0.55 * n.vis})`); gr.addColorStop(0.25, `rgba(${r},${g},${b},${0.18 * n.vis})`); gr.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(n.x, n.y, halo, 0, 7); ctx.fill();
    if (zeus) { // corona spikes
      ctx.strokeStyle = `rgba(255,255,255,${0.22 * n.vis})`; ctx.lineWidth = 1;
      for (let i = 0; i < 6; i++) { const a = time * 0.15 + i * Math.PI / 3, L = 60 + 10 * Math.sin(time * 2 + i);
        ctx.beginPath(); ctx.moveTo(n.x + Math.cos(a) * 14, n.y + Math.sin(a) * 14); ctx.lineTo(n.x + Math.cos(a) * L, n.y + Math.sin(a) * L); ctx.stroke(); }
    }
    if (zeus || !drawPlanet(n, base)) { ctx.fillStyle = `rgba(255,255,255,${0.95 * n.vis})`; ctx.beginPath(); ctx.arc(n.x, n.y, core, 0, 7); ctx.fill(); } n.vis /= n.flicker;
    // needs-input: expanding rings + rotating beacon sweep in alert red
    if (n.needsInput) {
      n.alertT += 1 / 60;
      for (let i = 0; i < 3; i++) { const p = ((n.alertT * 0.7 + i / 3) % 1), R = 14 + p * 70;
        ctx.strokeStyle = `rgba(255,92,106,${(1 - p) * 0.9})`; ctx.lineWidth = 2.5 * (1 - p) + 0.5; ctx.beginPath(); ctx.arc(n.x, n.y, R, 0, 7); ctx.stroke(); }
      const a = n.alertT * 3; const sg = ctx.createConicGradient ? ctx.createConicGradient(a, n.x, n.y) : null;
      if (sg) { sg.addColorStop(0, 'rgba(255,92,106,0.0)'); sg.addColorStop(0.15, 'rgba(255,120,130,0.55)'); sg.addColorStop(0.16, 'rgba(0,0,0,0)'); sg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = sg; ctx.beginPath(); ctx.arc(n.x, n.y, 90, 0, 7); ctx.fill(); }
      ctx.fillStyle = `rgba(255,92,106,${0.5 + 0.5 * Math.sin(n.alertT * 8)})`; ctx.beginPath(); ctx.arc(n.x, n.y, core + 3, 0, 7); ctx.fill();
    }
    // controlled surface: a cyan-white "lens" ring (reserved colour) with a per-kind glyph orbiting it, fading out over 2 s on release
    n.lens += ((n.surface ? 1 : 0) - n.lens) * (n.surface ? 0.12 : 1 / 120);
    if (n.lens > 0.02) { const L = n.lens * n.vis, R = core + 11, conflict = n.surface && surfaceConflicts.has(n.surface.name);
      ctx.strokeStyle = conflict ? `rgba(255,183,77,${0.95 * L})` : `rgba(200,244,255,${0.95 * L})`; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.arc(n.x, n.y, R, 0, 7); ctx.stroke();
      ctx.strokeStyle = `rgba(200,244,255,${0.3 * L})`; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(n.x, n.y, R + 3, 0, 7); ctx.stroke();
      const ga = time * 1.6 + n.twinkle, gx = n.x + Math.cos(ga) * (R + 3), gy = n.y + Math.sin(ga) * (R + 3);
      drawGlyph((n.surface || n.lastSurface || {}).kind, gx, gy, ga, L, time);
      if (n.chip) { const cr = n.chip.getBoundingClientRect(); // tether to the surface chip
        ctx.strokeStyle = `rgba(200,244,255,${0.55 * L})`; ctx.lineWidth = 1; ctx.setLineDash([3, 3]); const right = cr.left > n.x; ctx.beginPath(); ctx.moveTo(n.x + Math.cos(right ? -0.6 : -2.5) * R, n.y + Math.sin(-0.6) * R); ctx.lineTo(right ? cr.left : cr.right, cr.top + cr.height / 2); ctx.stroke(); ctx.setLineDash([]); }
    }
  }
  ctx.restore();
  placeLabels();
}

// ---------- Label placement -------------------------------------------
// Greedy placer, run every frame: star discs, panels and captions are obstacles; each label tries below, above, right,
// left, then the corners; a chip tries 8 directions × 3 radii. Hovered or surface-holding nodes get a backing plate.
const placedBoxes = [], captions = {};
const hit = b => placedBoxes.some(o => b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
const overlapArea = b => placedBoxes.reduce((t, o) => t + Math.max(0, Math.min(b.x + b.w, o.x + o.w) - Math.max(b.x, o.x)) * Math.max(0, Math.min(b.y + b.h, o.y + o.h) - Math.max(b.y, o.y)), 0);
function placeLabels() {
  placedBoxes.length = 0;
  for (const id of ['hud', 'fleet', 'dock', 'controls']) { const el = document.getElementById(id); if (!el) continue; const r = el.getBoundingClientRect(); if (r.width) placedBoxes.push({ x: r.left - 6, y: r.top - 6, w: r.width + 12, h: r.height + 12 }); } // panels are obstacles too
  for (const c of Object.values(captions)) placedBoxes.push(c); // nebula captions
  const vis = [...sessions.values()].filter(n => n.vis >= 0.05);
  for (const n of vis) { const r = (n.name === SUN ? 16 : n.role === 'builder' ? 9 : 8) * STAR + 10; placedBoxes.push({ x: n.x - r, y: n.y - r, w: r * 2, h: r * 2 }); }
  // important labels claim space first
  vis.sort((a, b) => (b.name === SUN) - (a.name === SUN) || (b === hoverTarget) - (a === hoverTarget) || !!b.surface - !!a.surface || !!b.needsInput - !!a.needsInput);
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  for (const n of vis) {
    if (n.labelA < 0.05) continue; const la = n.labelA * n.vis;
    const lines = [[n.needsInput ? `⚠ ${n.name} needs input` : n.name, n.needsInput ? `rgba(255,170,178,${la})` : `rgba(200,214,234,${0.8 * la})`, NAME_FONT]];
    if (n.surface && n.lens > 0.3) { const b = n.surface, K = kindOf(b.kind), d = b.detail || b.host || '', t = d.slice(0, 18) + (d.length > 18 ? '…' : '');
      lines.push([`${K.emoji} ${K.label} · ${b.name} · ${t}`, `rgba(200,244,255,${0.9 * n.lens * n.vis})`, LENS_FONT]); }
    let w = 0; for (const l of lines) { ctx.font = l[2]; w = Math.max(w, ctx.measureText(l[0]).width); } w += 12; const h = lines.length * 18 + 6;
    const r = (n.name === SUN ? 16 : n.role === 'builder' ? 9 : 8) * STAR + 8;
    const slots = [[n.x - w / 2, n.y + r + 4], [n.x - w / 2, n.y - r - 4 - h], [n.x + r + 6, n.y - h / 2], [n.x - r - 6 - w, n.y - h / 2],
      [n.x, n.y + r + 4], [n.x - w, n.y + r + 4], [n.x, n.y - r - 4 - h], [n.x - w, n.y - r - 4 - h]]; // then the diagonal corners
    let box = null, least = Infinity; for (const [x, y] of stickySlots(n, slots)) { const b = { x: Math.max(4, Math.min(W - w - 4, x)), y: Math.max(4, Math.min(H - h - 4, y)), w, h };
      const area = overlapArea(b); if (area === 0) { box = b; break; } if (area < least) { least = area; box = b; } }
    placedBoxes.push(box);
    if (n === hoverTarget || n.surface) { ctx.fillStyle = `rgba(4,6,13,${0.72 * n.vis})`; ctx.beginPath(); ctx.roundRect(box.x, box.y, w, h, 4); ctx.fill(); }
    for (const [x, y, a] of labelDraws(n, box)) { ctx.globalAlpha = a; lines.forEach((l, i) => { ctx.font = l[2]; ctx.fillStyle = l[1]; ctx.fillText(l[0], x + 6, y + 4 + i * 18); }); } ctx.globalAlpha = 1;
    if (n.chip) { const cw = n.chip.offsetWidth || 120, ch = n.chip.offsetHeight || 20; let best = null;
      let least = Infinity; // first free slot wins; otherwise the slot that overlaps the least
      outer: for (const rad of [95, 140, 190]) for (const a of [-0.6, -2.5, 0.6, 2.5, -1.57, 1.57, 0, 3.14]) { const px = n.x + Math.cos(a) * rad, py = n.y + Math.sin(a) * rad;
        const b = { x: Math.cos(a) >= -0.01 ? px : px - cw, y: py - ch / 2, w: cw, h: ch }; if (b.x < 4 || b.x + cw > W - 4 || b.y < 4) continue;
        const area = overlapArea(b); if (area === 0) { best = b; break outer; } if (area < least) { least = area; best = b; } }
      best = best || { x: n.x + 95, y: n.y - 38, w: cw, h: ch }; placedBoxes.push(best);
      n.chip.style.left = best.x + 'px'; n.chip.style.top = best.y + 'px'; n.chip.style.opacity = n.lens * n.vis; }
  }
  for (let i = tags.length - 1; i >= 0; i--) { const t = tags[i]; t.t += 1 / 60; if (t.t > 3) { tags.splice(i, 1); continue; } // "✕ killed" tags
    ctx.font = '600 13px ui-monospace, Menlo, monospace'; ctx.fillStyle = `rgba(255,120,130,${Math.min(1, 3 - t.t)})`; ctx.fillText(t.text, t.x - 30, t.y - 34 - t.t * 6); }
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
}

// ---------- Star birth and death ----------------------------------------
// session_seen {kind: interactive|subagent|remote, parent?} and session_gone {reason: exited|killed|idle-timeout|lost}.
const tags = [], umbilicals = [];
function startBirth(n) {
  n.death = null; n.flicker = 1; n.labelA = 0;
  const par = n.kind === 'subagent' && n.parent && sessions.get(n.parent);
  if (par) { n.x = par.x + rand(-8, 8); n.y = par.y + rand(-8, 8); n.vx = n.vy = 0; n.scale = 0.2; par.bulge = 1; n.birth = { type: 'eject', t: 0 };
    umbilicals.push({ a: par, b: n, t: 0, rgb: REPOS[n.repo].rgb }); dockNote('s', `<b>${n.name}</b> spawned by ${par.name}`); }
  else { const an = anchors[n.repo]; if (an) { n.x = an.x + rand(-70, 70); n.y = an.y + rand(-50, 50); } n.scale = 0.12; n.birth = { type: 'proto', t: 0 }; dockNote('b', `<b>${n.name}</b> born · ${n.repo}`); }
}
function startDeath(n, reason) {
  if (n.name === SUN || n.death) return; n.birth = null; n.death = { reason, t: 0 }; n.surface = null; if (n.chip) { n.chip.remove(); n.chip = null; }
  if (reason === 'killed') { const [r, g, b] = REPOS[n.repo].rgb, an = anchors[n.repo] || n; // one burst of sparks, drifting into the nebula
    for (let i = 0; i < 60 && sparks.length < MAX_SPARKS; i++) { const a = rand(0, 6.283), sp = rand(60, 220);
      sparks.push({ x: n.x, y: n.y, vx: Math.cos(a) * sp + (an.x - n.x) * 0.3, vy: Math.sin(a) * sp + (an.y - n.y) * 0.3, life: rand(0.8, 1.6), rgb: i % 3 ? [r, g, b] : [255, 255, 255], size: rand(1.5, 3) }); }
    tags.push({ x: n.x, y: n.y, text: '✕ killed', t: 0 }); dockNote('k', `<b>${n.name}</b> killed`); }
  else dockNote(reason === 'lost' ? 'l' : '', `<b>${n.name}</b> ${reason === 'lost' ? 'lost (socket vanished)' : reason === 'idle-timeout' ? 'idle, timed out' : 'exited'}`);
}
// Advances the animation clocks; returns false when the node should no longer be drawn (and removes it).
function stepLife(n, dt) {
  n.bulge *= 0.93;
  if (n.birth) { const b = n.birth; b.t += dt;
    if (b.type === 'proto') { n.scale = b.t < 1.5 ? 0.12 : Math.min(1, 0.12 + (b.t - 1.5) / 0.5 * 0.88); n.labelA = Math.max(0, Math.min(1, (b.t - 1.7) / 0.6)); if (b.t > 2.1) n.birth = null; }
    else { n.scale = Math.min(1, 0.2 + b.t / 1.2 * 0.8); n.labelA = Math.max(0, Math.min(1, (b.t - 0.5) / 0.6)); if (b.t > 1.3) n.birth = null; }
    return true; }
  if (n.death) { const d = n.death; d.t += dt;
    if (d.reason === 'killed') { n.scale = Math.max(0, 1 - d.t / 0.4); n.labelA = Math.max(0, 1 - d.t / 0.3); if (d.t > 1.5) return removeNode(n); }
    else if (d.reason === 'lost') { n.flicker = d.t < 1.2 ? (Math.random() < 0.5 ? 1 : 0.25) : 1; n.scale = d.t < 1.2 ? 1 : Math.max(0, 1 - (d.t - 1.2) / 0.3); n.labelA = Math.max(0, 1 - d.t / 1.2); if (d.t > 1.5) return removeNode(n); }
    else { n.scale = 1 - 0.7 * Math.min(1, d.t / 3); n.labelA = Math.max(0, 1 - d.t); if (d.t > 6) return removeNode(n); }
    return true; }
  n.scale += (1 - n.scale) * 0.1; n.labelA += (1 - n.labelA) * 0.1; return true;
}
function removeNode(n) { sessions.delete(n.name); if (n.chip) n.chip.remove(); return false; }
// The visual layers of a birth or death, drawn in the additive pass around the star.
function drawLife(n, core) {
  const [r, g, b] = REPOS[n.repo].rgb;
  if (n.birth && n.birth.type === 'proto') { const t = n.birth.t;
    if (t < 1.5) { const R = 6 + 44 * (1 - t / 1.5); ctx.fillStyle = `rgba(${r},${g},${b},${0.35 + 0.4 * t / 1.5})`; // the dust knot contracting
      for (let i = 0; i < 14; i++) { const a = i * 0.449 + t * 1.5, rr = R * (0.6 + 0.4 * Math.sin(i * 2.3 + t * 3)); ctx.beginPath(); ctx.arc(n.x + Math.cos(a) * rr, n.y + Math.sin(a) * rr, 1.6, 0, 7); ctx.fill(); } }
    else { const p = Math.min(1, (t - 1.5) / 0.6); // ignition: flash + one shock ring
      const fg = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, 20 + 90 * p); fg.addColorStop(0, `rgba(255,255,255,${0.9 * (1 - p)})`); fg.addColorStop(0.3, `rgba(${r},${g},${b},${0.5 * (1 - p)})`); fg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = fg; ctx.beginPath(); ctx.arc(n.x, n.y, 20 + 90 * p, 0, 7); ctx.fill();
      ctx.strokeStyle = `rgba(255,255,255,${0.9 * (1 - p)})`; ctx.lineWidth = 2.5 * (1 - p) + 0.5; ctx.beginPath(); ctx.arc(n.x, n.y, 10 + 120 * p, 0, 7); ctx.stroke(); } }
  if (n.death) { const d = n.death;
    if (d.reason === 'killed') { const p = Math.min(1, d.t / 0.45), q = Math.min(1, d.t / 1.1); // supernova: flash, then the shock ring
      const fg = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, 30 + 120 * p); fg.addColorStop(0, `rgba(255,255,255,${(1 - p)})`); fg.addColorStop(0.35, `rgba(${r},${g},${b},${0.55 * (1 - p)})`); fg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = fg; ctx.beginPath(); ctx.arc(n.x, n.y, 30 + 120 * p, 0, 7); ctx.fill();
      ctx.strokeStyle = `rgba(255,${g},${b},${0.9 * (1 - q)})`; ctx.lineWidth = 3 * (1 - q) + 0.5; ctx.beginPath(); ctx.arc(n.x, n.y, 15 + 150 * q, 0, 7); ctx.stroke(); }
    else if (d.reason !== 'lost') { const k = 1 - d.t / 6; // ember glow
      const eg = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, 26); eg.addColorStop(0, `rgba(255,110,50,${0.6 * k})`); eg.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = eg; ctx.beginPath(); ctx.arc(n.x, n.y, 26, 0, 7); ctx.fill(); } }
  for (let i = umbilicals.length - 1; i >= 0; i--) { const u = umbilicals[i]; if (u.b !== n) continue; u.t += 1 / 60; if (u.t > 2) { umbilicals.splice(i, 1); continue; } // umbilical arc parent → child
    const [ur, ug, ub] = u.rgb, mx = (u.a.x + u.b.x) / 2 - (u.b.y - u.a.y) * 0.3, my = (u.a.y + u.b.y) / 2 + (u.b.x - u.a.x) * 0.3;
    ctx.strokeStyle = `rgba(${ur},${ug},${ub},${0.8 * (1 - u.t / 2)})`; ctx.lineWidth = 2.5 * (1 - u.t / 2) + 0.5; ctx.beginPath(); ctx.moveTo(u.a.x, u.a.y); ctx.quadraticCurveTo(mx, my, u.b.x, u.b.y); ctx.stroke(); }
}
function dockNote(cls, html) { const d = document.createElement('div'); d.className = 'note ' + cls; d.innerHTML = html; $('dock').appendChild(d);
  setTimeout(() => { d.style.opacity = 0; setTimeout(() => d.remove(), 500); }, 6000); }
// Demo feed: subagents spawn every 15–25 s and exit after 20–40 s; a top-level session is born every ~45 s; one is killed every ~60 s; one is lost every ~90 s.
let spawnSeq = 4120; const NEWCOMERS = ['fix-3105', 'plan-3106', 'ff-3107', 'Nod', 'Hermes', 'build-3110', 'audit-3111'];
function seenEv(name, repo, kind, parent) { emit({ type: 'session_seen', from: name, repo, kind, parent, summary: parent ? `spawned by ${parent}` : 'session started', socket: `/tmp/cc-socks/${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}.sock`, tokens: 0 }); }
function goneEv(n, reason) { emit({ type: 'session_gone', from: n.name, repo: n.repo, reason, summary: reason, socket: n.socket }); }
function spawnSubagent(parentName) { const par = sessions.get(parentName); if (!par || !par.alive) return; const name = `build-${++spawnSeq}`; seenEv(name, par.repo, 'subagent', par.name);
  setTimeout(() => { const n = sessions.get(name); if (n && n.alive) goneEv(n, 'exited'); }, rand(20000, 40000)); return name; }
const topLevel = () => [...sessions.values()].filter(x => x.alive && !x.death && x.name !== SUN && x.kind !== 'subagent');
function scheduleSpawns() { setTimeout(() => { spawnSubagent(Math.random() < 0.5 ? SUN : pick(topLevel()).name); scheduleSpawns(); }, rand(15000, 25000)); }
function scheduleBirths() { setTimeout(() => { const name = NEWCOMERS.find(x => !sessions.has(x)) || `s-${Date.now() % 1000}`; seenEv(name, pick(Object.keys(REPOS)), 'interactive'); scheduleBirths(); }, 45000); }
function scheduleKills() { setTimeout(() => { const subs = [...sessions.values()].filter(x => x.alive && x.kind === 'subagent'), v = subs.length ? pick(subs) : pick(topLevel().filter(x => !CAST.some(c => c[0] === x.name))); if (v) goneEv(v, 'killed'); scheduleKills(); }, 60000); }
function scheduleLost() { setTimeout(() => { const v = pick(topLevel().filter(x => x.role === 'peer')); if (v) { goneEv(v, 'lost'); setTimeout(() => seenEv(v.name, v.repo, 'interactive'), rand(15000, 25000)); } scheduleLost(); }, 90000); }
// scripted opening so the first seconds show a spawn, a birth and a supernova together
if (DEMO) { // live
setTimeout(() => spawnSubagent(SUN), 3000);
setTimeout(() => seenEv('fix-3105', 'Quill', 'interactive'), 7500);
setTimeout(() => { const n = sessions.get('build-4121'); if (n && n.alive) goneEv(n, 'killed'); }, 8800);
scheduleSpawns(); scheduleBirths(); scheduleKills(); scheduleLost();
} // live

// ---------- Browser control ------------------------------------------
// {"type":"surface","session","state":"holding"|"released","surface":{kind,name,detail?,host?,id?}} (formerly "browser")
// A surface is anything a session drives from outside its own process: a browser tab, an iOS simulator, an Xcode build,
// an Android emulator, a desktop app. Only the shared Chrome (the owner's own profile) is single-occupancy: two holders is a conflict.
const KINDS = {
  'chrome-extension': { label: 'Chrome', emoji: '⌘', color: '#c8f4ff', glyph: 'chrome' }, playwright: { label: 'Playwright', emoji: '⌘', color: '#6bffb0', glyph: 'chrome' },
  devtools: { label: 'DevTools', emoji: '⌘', color: '#ffd166', glyph: 'chrome' }, 'ios-simulator': { label: 'Simulator', emoji: '📱', color: '#f9a8d4', glyph: 'phone' },
  'xcode-build': { label: 'Xcode build', emoji: '🔨', color: '#93c5fd', glyph: 'hammer' }, 'android-emulator': { label: 'Emulator', emoji: '🤖', color: '#86efac', glyph: 'phone-dot' },
  'desktop-app': { label: 'Desktop', emoji: '🖥', color: '#e9d5ff', glyph: 'window' } };
const kindOf = k => KINDS[k] || { label: k, emoji: '◇', color: '#fff', glyph: 'window' };
let SHARED_PROFILE = 'Sam'; const isSharedChrome = b => b && b.kind === 'chrome-extension' && b.name === SHARED_PROFILE;
const surfaceConflicts = new Set();
const hostOf = u => { try { return new URL(u).host; } catch { return u || ''; } };
// Orbiting glyph per kind. (gx, gy) is the glyph centre; ga the orbit angle; L the ring alpha.
function drawGlyph(kind, gx, gy, ga, L, time) {
  const g = kindOf(kind).glyph; ctx.save(); ctx.globalAlpha = L; ctx.lineWidth = 1.4; ctx.lineJoin = 'round';
  if (g === 'chrome') { ctx.lineWidth = 2.2; [['#ff6b6b', 0], ['#ffd166', 2.094], ['#6bffb0', 4.189]].forEach(([c, o]) => { ctx.strokeStyle = c; ctx.beginPath(); ctx.arc(gx, gy, 4.5, ga + o, ga + o + 1.9); ctx.stroke(); });
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(gx, gy, 1.6, 0, 7); ctx.fill(); }
  else if (g === 'phone' || g === 'phone-dot') { ctx.strokeStyle = '#fff'; ctx.beginPath(); ctx.roundRect(gx - 3.5, gy - 6, 7, 12, 1.6); ctx.stroke();
    if (g === 'phone') { ctx.fillStyle = '#fff'; ctx.fillRect(gx - 1.6, gy - 5.2, 3.2, 1.2); } // the notch
    else { ctx.fillStyle = '#4ade80'; ctx.beginPath(); ctx.arc(gx, gy + 3.5, 1.2, 0, 7); ctx.fill(); } } // the green dot
  else if (g === 'hammer') { ctx.strokeStyle = '#fff'; ctx.beginPath(); ctx.moveTo(gx - 4, gy + 5); ctx.lineTo(gx + 1.5, gy - 0.5); ctx.stroke(); // handle
    ctx.fillStyle = '#fff'; ctx.save(); ctx.translate(gx + 2.5, gy - 2); ctx.rotate(-0.785); ctx.fillRect(-3.5, -2, 7, 4); ctx.restore(); // head
    ctx.strokeStyle = '#93c5fd'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(gx, gy, 8, time * 3, time * 3 + 1.4); ctx.stroke(); } // progress tick
  else { ctx.strokeStyle = '#fff'; ctx.beginPath(); ctx.roundRect(gx - 6, gy - 4.5, 12, 9, 1.5); ctx.stroke(); // window
    [['#ff5f57', -4], ['#febc2e', -1.5], ['#28c840', 1]].forEach(([c, dx]) => { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(gx + dx, gy - 2.5, 0.9, 0, 7); ctx.fill(); }); } // traffic lights
  ctx.restore();
}
// Accepts the current shape and the previous "browser" shape {kind, profile, tabId, url, title}.
function normalizeSurface(ev) { if (ev.surface) return ev.surface; const b = ev.browser || {}; return { kind: b.kind, name: b.profile, detail: b.title, host: hostOf(b.url), id: b.tabId, url: b.url }; }
function applySurface(ev) {
  const n = sessions.get(ev.session); if (!n) return; const sf = normalizeSurface(ev), K = kindOf(sf.kind);
  if (ev.state === 'holding') { n.surface = { ...sf, since: n.surface && n.surface.kind === sf.kind ? n.surface.since : ev.ts }; n.lastSurface = n.surface; n.lastActive = ev.ts;
    if (!n.chip) { n.chip = document.createElement('div'); $('chips').appendChild(n.chip);
      n.chip.onmousemove = e => { const b = n.surface; if (!b) return; const tip = $('tip'), k = kindOf(b.kind);
        tip.innerHTML = `<b>${n.name}</b> <span class="m">${k.emoji} ${k.label} · ${b.name}${b.id ? ' · ' + b.id : ''}</span><div class="s">${b.detail || ''}</div><div class="m">${b.url || b.host || ''}</div><div class="m">held ${Math.round((Date.now() - b.since) / 1000)}s</div>`;
        tip.style.display = 'block'; tip.style.left = Math.min(e.clientX + 14, W - 320) + 'px'; tip.style.top = (e.clientY + 14) + 'px'; };
      n.chip.onmouseleave = () => { $('tip').style.display = 'none'; }; }
    n.chip.className = `chip k-${sf.kind}`; const d = [sf.name, sf.host, sf.detail].filter(Boolean).join(' · ');
    n.chip.innerHTML = `<span class="fav" style="color:${K.color};background:${K.color}"></span><span class="ki">${K.emoji}</span><span class="tx">${d}</span>`;
  } else { n.surface = null; if (n.chip) { const c = n.chip; n.chip = null; c.style.opacity = 0; setTimeout(() => c.remove(), 2000); } }
  // conflict detection: only the shared Chrome is single-occupancy
  const holders = [...sessions.values()].filter(x => isSharedChrome(x.surface));
  const had = surfaceConflicts.has(SHARED_PROFILE);
  if (holders.length > 1) { surfaceConflicts.add(SHARED_PROFILE); if (!had) dockWarn(holders); } else { surfaceConflicts.delete(SHARED_PROFILE); if (had) dockRemove('conflict:' + SHARED_PROFILE); }
  renderSurfaces();
}
function dockWarn(holders) {
  const first = holders.reduce((a, b) => a.surface.since <= b.surface.since ? a : b), others = holders.filter(h => h !== first);
  const d = document.createElement('div'); d.className = 'alert warn'; d.dataset.name = 'conflict:' + SHARED_PROFILE;
  d.innerHTML = `<b>Browser conflict</b> <span class="meta">· shared Chrome (${SHARED_PROFILE})</span><div class="q">${others.map(o => o.name).join(', ')} tried the shared Chrome while <b>${first.name}</b> holds it on ${first.surface.host || ''}</div><button>Dismiss</button>`;
  d.querySelector('button').onclick = () => dockRemove(d.dataset.name);
  $('dock').appendChild(d); $('dockTitle').style.display = 'block';
}
// Expanded by default at ≥900 px tall; collapses to a summary line whenever the HUD plus the Runners & Box dock would not fit
// above the controls, so the test-box tile stays above the fold. A click on the heading overrides either way.
let surfacesOpen = null, surfacesFit = true; const surfacesIsOpen = () => surfacesOpen ?? (innerHeight >= 900 && surfacesFit);
function renderSurfaces(pass = 0) {
  const rows = [...sessions.values()].filter(n => n.surface).sort((a, b) => a.surface.since - b.surface.since);
  const open = surfacesIsOpen() || !rows.length, shared = rows.filter(n => isSharedChrome(n.surface)).length;
  $('surfaces').classList.toggle('collapsed', !open); $('sSum').textContent = open ? (rows.length ? '▾' : '') : `${rows.length} surface${rows.length === 1 ? '' : 's'} · ${shared} shared ▸`;
  const el = $('sRows'); el.className = rows.length ? '' : 'none';
  el.innerHTML = rows.length ? rows.map(n => { const b = n.surface, K = kindOf(b.kind), shared = isSharedChrome(b);
    const full = `${K.label} ${b.name} · ${n.name} · ${[b.host, b.detail, b.id].filter(Boolean).join(' · ')}`;
    return `<div class="b${shared && surfaceConflicts.has(SHARED_PROFILE) ? ' conflict' : ''}" title="${full.replace(/"/g, '&quot;')}"><i style="background:${K.color};box-shadow:0 0 8px ${K.color}"></i><span>${K.emoji} ${b.name} <span class="m">· ${K.label}</span>${shared ? ' <span class="shared">SHARED</span>' : ''}</span><span class="who">${n.name} · ${Math.round((Date.now() - b.since) / 1000)}s</span><span class="host">${[b.host, b.detail, b.id].filter(Boolean).join(' · ')}</span></div>`; }).join('') : 'none in use';
  if (pass === 0) { placeFleet(); const fb = document.querySelector('#fleet .fb'), fits = !fb || fb.scrollHeight <= fb.clientHeight + 2; // does the whole dock fit above the controls?
    if (open && rows.length && !fits && surfacesOpen === null) { surfacesFit = false; return renderSurfaces(1); } if (!open && surfacesOpen === null && fits && fb && fb.clientHeight - fb.scrollHeight >= rows.length * 48 + 8) surfacesFit = true; } // re-expand only once the rows would fit too
}
setInterval(() => renderSurfaces(), 1000);
// the Runners & Box dock sits under the HUD, whose height changes with the Surfaces tile
function placeFleet() { const f = document.getElementById('fleet'), h = document.getElementById('hud'); if (f && h) { const top = h.getBoundingClientRect().bottom + 12; f.style.top = top + 'px'; f.style.maxHeight = (innerHeight - top - 76) + 'px'; } }
new ResizeObserver(placeFleet).observe(document.getElementById('hud')); placeFleet();
// Demo feed: Mike holds the shared Chrome on staging for ~20 s, BB/ALC a Playwright browser on localhost:3000, Paul tries the
// shared Chrome mid-way (conflict), and Teapot runs an ~8 s Xcode build then holds an iOS simulator for ~25 s. Repeats every 50 s.
function surfaceScenario() {
  const ev = (session, state, surface) => { const n = sessions.get(session); if (n && n.alive) emit({ type: 'surface', session, state, surface, from: session, repo: n.repo, summary: `${state} ${surface.kind} ${surface.name}`, socket: n.socket }); };
  const chrome = { kind: 'chrome-extension', name: SHARED_PROFILE, id: 'tab 1182', url: 'https://staging.orbit.example/dashboard/bookings', host: 'staging.orbit.example', detail: 'Bookings · Orbit staging' };
  const sim = { kind: 'ios-simulator', name: 'iPhone 17 Pro', host: 'iOS 26.1', detail: 'com.teapot.app', id: '3F2A9C1E-…' };
  setTimeout(() => ev('Teapot', 'holding', { kind: 'xcode-build', name: 'Teapot.xcodeproj', detail: 'scheme Teapot · Debug', host: 'iOS 26.1' }), 2000);
  setTimeout(() => ev('Mike', 'holding', chrome), 2500);
  setTimeout(() => ev('BB/ALC', 'holding', { kind: 'playwright', name: 'pw-lumen', id: 'page-1', url: 'http://localhost:3000/', host: 'localhost:3000', detail: 'lumen — dev' }), 4000);
  setTimeout(() => ev('Teapot', 'holding', sim), 10000); // build done → simulator (same session, new kind: the ring stays, the glyph changes)
  setTimeout(() => ev('Paul', 'holding', { ...chrome, id: 'tab 1190', url: 'https://staging.orbit.example/onboarding', detail: 'Onboarding · Orbit staging' }), 10000);
  setTimeout(() => ev('Paul', 'released', chrome), 17000);
  setTimeout(() => ev('Mike', 'released', chrome), 22500);
  setTimeout(() => ev('Teapot', 'released', sim), 35000);
  setTimeout(() => ev('BB/ALC', 'released', { kind: 'playwright', name: 'pw-lumen' }), 36000);
  setTimeout(surfaceScenario, 50000);
}
if (DEMO) { // live
surfaceScenario();
} // live

// ---------- Frame ----------------------------------------------------
let last = performance.now(), simClock = 0;
function frame(nowMs) {
  const dt = Math.min(0.05, (nowMs - last) / 1000); last = nowMs; simClock += dt;
  const now = Date.now();
  if (!window.__fg.freeze) { stepReplay(dt); stepLayout(dt); stepRays(dt); }

  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.drawImage(stars, 0, 0, W, H);
  drawNebulae(simClock);
  // bloom: rays drawn tiny, blurred, composited additively, then drawn sharp on top
  gctx.setTransform(1, 0, 0, 1, 0, 0); gctx.clearRect(0, 0, glow.width, glow.height); drawRays(gctx, GS);
  ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.filter = 'blur(10px)'; ctx.globalAlpha = 1;
  ctx.drawImage(glow, 0, 0, W, H); ctx.filter = 'blur(3px)'; ctx.globalAlpha = 0.8; ctx.drawImage(glow, 0, 0, W, H); ctx.restore();
  drawRays(ctx, 1);
  drawNodes(simClock, now);
  updateHud(now);
  requestAnimationFrame(frame);
}

// ---------- HUD, dock, tooltip, controls ------------------------------
const $ = id => document.getElementById(id);
function updateHud(now) {
  msgTimes = msgTimes.filter(t => now - t < 60000);
  $('hSessions').textContent = [...sessions.values()].filter(s => s.alive).length;
  $('hRate').textContent = msgTimes.length;
  $('hTokens').textContent = (tokensToday / 1e6).toFixed(2) + ' M';
}
function dockAdd(s) {
  const d = document.createElement('div'); d.className = 'alert'; d.dataset.name = s.name;
  d.innerHTML = `<b>${s.name}</b> <span class="meta">· ${s.repo} · ${s.role}</span><div class="q">${s.question}</div><button>Reply</button>`;
  d.querySelector('button').onclick = () => emit({ type: 'input_cleared', from: s.name, repo: s.repo, summary: 'answered by Sam', socket: s.socket });
  $('dock').appendChild(d); $('dockTitle').style.display = 'block';
}
function dockRemove(name) {
  const d = [...document.querySelectorAll('.alert')].find(x => x.dataset.name === name); if (!d) return;
  d.classList.add('leaving'); setTimeout(() => { d.remove(); if (!document.querySelector('.alert')) $('dockTitle').style.display = 'none'; }, 350);
}
function ping() { // soft two-note chime, built on demand so the page never autoplays
  try { audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    [[660, 0], [990, 0.18]].forEach(([f, d]) => { const o = audio.createOscillator(), g = audio.createGain(); o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, audio.currentTime + d); g.gain.exponentialRampToValueAtTime(0.08, audio.currentTime + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + d + 0.6); o.connect(g).connect(audio.destination); o.start(audio.currentTime + d); o.stop(audio.currentTime + d + 0.7); });
  } catch (e) { /* no audio available */ }
}
$('chimeBtn').onclick = () => { chime = !chime; $('chimeBtn').textContent = 'chime: ' + (chime ? 'on' : 'off'); $('chimeBtn').classList.toggle('on', chime); if (chime) ping(); };

// Replay: re-fires the message rays from the last 60 s at 8× (live events keep logging, not rendering).
$('replayBtn').onclick = () => { if (replay) return; const end = Date.now(); replay = { start: end - 60000, end, cursor: end - 60000, speed: 8 };
  rays.length = 0; $('replayBtn').classList.add('on'); };
function stepReplay(dt) {
  if (!replay) { $('scrub').value = 60; $('replayLabel').textContent = 'live'; return; }
  const next = replay.cursor + dt * 1000 * replay.speed;
  for (const ev of log) if (ev.type === 'message' && ev.ts > replay.cursor && ev.ts <= next) { const a = sessions.get(ev.from), b = sessions.get(ev.to); if (a && b) fireRay(a, b, ev); }
  replay.cursor = next; const pos = (replay.cursor - replay.start) / 1000;
  $('scrub').value = Math.min(60, pos); $('replayLabel').textContent = `replay −${Math.max(0, 60 - pos).toFixed(1)} s`;
  if (replay.cursor >= replay.end) { replay = null; $('replayBtn').classList.remove('on'); }
}
$('scrub').oninput = e => { // dragging the scrubber jumps the replay cursor
  const pos = +e.target.value; const end = replay ? replay.end : Date.now();
  replay = { start: end - 60000, end, cursor: end - 60000 + pos * 1000, speed: 8 }; rays.length = 0; $('replayBtn').classList.add('on');
};

// Hover: nearest node first, then nearest in-flight ray.
canvas.addEventListener('mousemove', e => {
  const mx = e.clientX, my = e.clientY; let best = null, bd = 22;
  for (const n of sessions.values()) { const d = Math.hypot(n.x - mx, n.y - my); if (d < bd && n.vis > 0.1) { bd = d; best = n; } }
  hoverTarget = best; const tip = $('tip');
  if (best) { const idle = Math.round((Date.now() - best.lastActive) / 1000);
    tip.innerHTML = `<b>${best.name}</b> <span class="m">${best.role}</span><div class="m">${best.repo} · ${best.socket}</div><div class="m">${(best.tokens / 1000).toFixed(0)}k tokens · active ${idle}s ago${best.alive ? '' : ' · gone'}</div>${best.surface ? `<div class="s" style="color:#c8f4ff">${kindOf(best.surface.kind).emoji} ${kindOf(best.surface.kind).label} · ${best.surface.name}${best.surface.id ? ' · ' + best.surface.id : ''}<br>${[best.surface.host, best.surface.detail].filter(Boolean).join(' · ')}</div>` : ''}${best.needsInput ? `<div class="s" style="color:#ffb3ba">⚠ ${best.question}</div>` : best.lastSummary ? `<div class="s">“${best.lastSummary}”</div>` : ''}`;
  } else {
    let br = null, brd = 12; // distance to the sampled arc
    for (const r of rays) for (let i = 0; i <= 20; i++) { const [x, y] = bez(r, i / 20); const d = Math.hypot(x - mx, y - my); if (d < brd) { brd = d; br = r; } }
    if (br) tip.innerHTML = `<b>${br.from} → ${br.to}</b> <span class="m">${br.tokens} tok</span><div class="s">“${br.summary}”</div>`;
    else { tip.style.display = 'none'; return; }
  }
  tip.style.display = 'block'; tip.style.left = Math.min(mx + 14, W - 320) + 'px'; tip.style.top = Math.min(my + 14, H - 120) + 'px';
});
canvas.addEventListener('mouseleave', () => { $('tip').style.display = 'none'; hoverTarget = null; });

// ---------- Boot -------------------------------------------------------
function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1); W = innerWidth; H = innerHeight;
  canvas.width = W * DPR; canvas.height = H * DPR; glow.width = Math.ceil(W * GS); glow.height = Math.ceil(H * GS);
  layoutAnchors(); buildStars();
}
addEventListener('resize', resize); resize();
$('legend').innerHTML = Object.entries(REPOS).map(([k, v]) => `<span><i style="color:${v.color};background:${v.color}"></i>${k}</span>`).join('');
if (DEMO) { // live
for (const [name, repo, role] of CAST) emit({ type: 'session_seen', from: name, repo, kind: 'interactive', summary: 'session started', socket: '', tokens: 0 });
sessions.get(SUN).birth = null; sessions.get(SUN).scale = 1; sessions.get(SUN).labelA = 1;
for (const s of sessions.values()) { const an = anchors[s.repo]; if (s.name !== SUN) { s.x = an.x + rand(-60, 60); s.y = an.y + rand(-60, 60); } }
scheduleMessage(); scheduleNeedsInput(); scheduleLifecycle();
setTimeout(() => { const s = sessions.get('Paul'); emit({ type: 'needs_input', from: 'Paul', repo: s.repo, summary: QUESTIONS[0], socket: s.socket });
  setTimeout(() => { if (s.needsInput) emit({ type: 'input_cleared', from: 'Paul', repo: s.repo, summary: 'answered', socket: s.socket }); }, 7000); }, 3500);
} // live
const alive = () => [...sessions.values()].filter(s => s.alive);

// ---------- Runners & Box (ported from ci-cd-monitor; demo-simulated) ---------------
// Real data arrives as `runner` and `box` events (docs/event-log.md). A push that starts a CI run draws a ray to its runner bar.
const RUNNERS = [['orb-1', 'Orbit'], ['orb-2', 'Orbit'], ['quill-1', 'Quill'], ['lumen-1', 'lumen'], ['smt-1', 'SMT']]
  .map(([name, repo]) => ({ name, repo, state: 'idle', job: '', etaMs: 0, totalMs: 0, from: '' }));
if (!DEMO) RUNNERS.length = 0; // live
const ciRuns = [];            // { id, repo, workflow, status: 'queued'|'in_progress', from }
let box = { lock: null, vitest: [], containers: [] }, ciSeq = 0;
const fmtMs = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${(s / 60) | 0}:${String(s % 60).padStart(2, '0')}`; };
const runnerEl = name => document.querySelector(`.runner[data-name="${name}"]`);

function applyFleetEvent(ev) {
  if (ev.type === 'runner') { const r = RUNNERS.find(r => r.name === ev.name); if (!r) return;
    Object.assign(r, { state: ev.state, job: ev.job || '', etaMs: ev.etaMs || 0, totalMs: ev.etaMs || 0, from: ev.from || '' });
    if (ev.state === 'busy' && ev.from && sessions.get(ev.from)) fleetRay(sessions.get(ev.from), r); }
  else if (ev.type === 'box') box = { lock: ev.lock, vitest: ev.vitest || [], containers: ev.containers || [] };
}
listeners.push(ev => { if (!replay) applyFleetEvent(ev); });

// Simulation: a builder pushes, its run queues, an idle runner of that repo picks it up, the ETA counts down.
function scheduleCi(first) { setTimeout(() => {
  const s = pick(alive().filter(x => x.name !== SUN && x.role === 'builder')); if (!s) return scheduleCi();
  const run = { id: ++ciSeq, repo: s.repo, workflow: pick(['ci / unit', 'ci / integration', 'ci / e2e', 'build / vercel']), status: 'queued', from: s.name };
  ciRuns.push(run);
  emit({ type: 'message', from: s.name, to: SUN, repo: s.repo, summary: `pushed dev → ${run.workflow} queued (#${run.id})`, socket: s.socket, tokens: 900 });
  setTimeout(() => { const r = RUNNERS.find(r => r.repo === run.repo && r.state === 'idle'); if (!r) { ciRuns.splice(ciRuns.indexOf(run), 1); return; }
    run.status = 'in_progress'; const eta = Math.round(rand(35000, 110000));
    emit({ type: 'runner', name: r.name, state: 'busy', job: `${run.workflow} #${run.id}`, repo: run.repo, etaMs: eta, from: run.from, summary: `${run.workflow} started`, socket: '' });
    setTimeout(() => { ciRuns.splice(ciRuns.indexOf(run), 1); emit({ type: 'runner', name: r.name, state: 'idle', job: '', repo: run.repo, etaMs: 0, summary: `${run.workflow} finished`, socket: '' }); }, eta);
  }, rand(1500, 4000));
  scheduleCi(); }, first ? rand(1500, 2500) : rand(7000, 13000)); }
let boxHolder = null, boxSince = 0;
function scheduleBox() { setInterval(() => {
  if (!boxHolder || Date.now() - boxSince > rand(20000, 40000)) { const s = pick(alive().filter(x => x.role === 'builder'));
    boxHolder = Math.random() < 0.25 ? null : s; boxSince = Date.now(); }
  const h = boxHolder, id = h ? h.name.replace(/\D/g, '') || h.name.slice(0, 4).toLowerCase() : '';
  emit({ type: 'box', from: 'watcher', repo: '', summary: h ? `box → ${h.name}` : 'box free', socket: '',
    lock: h ? { holder: h.name, takenAt: new Date(boxSince).toISOString() } : null,
    vitest: h ? [{ pid: 40000 + (+id || 7) * 3, etime: fmtMs(Date.now() - boxSince), worktree: `orb-${id}` }, ...(Math.random() < 0.5 ? [{ pid: 40001 + (+id || 7) * 3, etime: fmtMs((Date.now() - boxSince) * 0.6), worktree: `orb-${id}` }] : [])] : [],
    containers: h ? [`build${id}-push-pg`] : [] });
}, 3000); }

function renderFleet() {
  const fr = document.getElementById('fRunners'); if (!fr) return;
  fr.innerHTML = RUNNERS.map(r => { const p = r.totalMs ? 100 - r.etaMs / r.totalMs * 100 : 0;
    return `<div class="runner ${r.state}" data-name="${r.name}" style="--rc:${REPOS[r.repo].color};--p:${p.toFixed(0)}%"><span class="n">${r.name}</span><span class="j">${r.state === 'busy' ? r.job : 'idle · listening'}</span><span class="e">${r.state === 'busy' ? fmtMs(r.etaMs) : ''}</span></div>`; }).join('');
  const byRepo = {}; for (const run of ciRuns) { const b = byRepo[run.repo] = byRepo[run.repo] || { q: 0, r: 0 }; run.status === 'queued' ? b.q++ : b.r++; }
  document.getElementById('fCi').innerHTML = Object.keys(byRepo).length ? Object.entries(byRepo).map(([k, b]) => `<div class="ci"><span style="color:${REPOS[k].color}">${k}</span><span><span class="q">${b.q} queued</span> · <span class="r">${b.r} running</span></span></div>`).join('') : '<div class="ci"><span class="q">no runs queued</span></div>';
  const fb = document.getElementById('fBox'); fb.className = 'box' + (box.lock ? ' held' : '');
  fb.innerHTML = (box.lock ? `<div class="lock">lock <b>${box.lock.holder}</b><small>held ${fmtMs(Date.now() - new Date(box.lock.takenAt))}</small></div>` : `<div class="lock">lock <b>free</b></div>`)
    + (box.vitest.length ? box.vitest.map(v => `<div class="vt"><span>${v.pid}</span><span>${v.etime}</span><span>vitest · ${v.worktree}</span></div>`).join('') : '<div class="none">no vitest running</div>')
    + (box.containers.length ? box.containers.map(c => `<span class="ct">${c}</span>`).join('') : '');
}
setInterval(() => { for (const r of RUNNERS) if (r.state === 'busy') r.etaMs = Math.max(0, r.etaMs - 500); renderFleet(); }, 500);
if (!DEMO) renderFleet(); // live
if (DEMO) { // live
renderFleet(); scheduleCi(true); scheduleBox();
} // live
// A push ray ends on the runner's bar in the dock: a pseudo-node at the bar's screen centre.
function fleetRay(s, r) { const el = runnerEl(r.name); if (!el) return; const b = el.getBoundingClientRect();
  fireRay(s, { name: r.name, x: b.left + b.width / 2, y: b.top + b.height / 2, twinkle: 0, flash: 0 }, { repo: r.repo, tokens: 3000, summary: `push → ${r.job} on ${r.name}` }); }
window.__fg = { rays, sessions, log, freeze: false }; // debug handle for headless checks
requestAnimationFrame(frame);
// live:begin
// ---------- Live feed --------------------------------------------------
// The mockup's two inline onclick attributes cannot run under the page's CSP (script-src 'self'): same handlers, bound here.
document.querySelector('#surfaces h2').onclick = () => { surfacesOpen = !surfacesIsOpen(); renderSurfaces(); };
document.querySelector('#fleet .fh').onclick = e => e.currentTarget.parentNode.classList.toggle('collapsed');

// "collapse idle runners to one line per fleet". The mockup's list draws every runner; live, it is
// redrawn after each render: a fleet whose runners are all idle is one line, "orb 6 / 6 idle"; a busy runner keeps
// its own row (repo, branch, job, started at) and the rest are "N idle". A fleet with runners offline, or runs queued
// and none online, stays red. Busy rows keep data-name, so a push's ray still lands on its runner.
let fleetHealth = {}; // local repo → {fleet, online, expected, queued, noRunner}, from /api/state and fleet_health
const fleetOfRunner = name => String(name).replace(/-\d+$/, '');
const DOWN_STYLE = 'color:#ffb3ba;border-left-color:#ff5c6a;background:rgba(255,92,106,.12)';
function renderRunnersCollapsed() {
  const fr = document.getElementById('fRunners'); if (!fr) return;
  const fleets = new Map();
  for (const r of RUNNERS) { const f = fleetOfRunner(r.name); if (!fleets.has(f)) fleets.set(f, []); fleets.get(f).push(r); }
  for (const h of Object.values(fleetHealth)) if (h && h.fleet && !fleets.has(h.fleet)) fleets.set(h.fleet, []); // a fleet with no container up
  const at = iso => { const d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : ''; };
  fr.innerHTML = [...fleets].map(([f, rs]) => {
    const h = Object.values(fleetHealth).find(x => x && x.fleet === f), busy = rs.filter(r => r.state === 'busy'), idle = rs.length - busy.length;
    const expected = h ? h.expected : rs.length, online = h ? h.online : rs.length, red = !!h && (h.down ?? (h.noRunner || online < expected));
    const col = rs[0] && REPOS[rs[0].repo] ? REPOS[rs[0].repo].color : '#94a3b8';
    const rows = busy.map(r => { const p = r.totalMs ? 100 - r.etaMs / r.totalMs * 100 : 0;
      return `<div class="runner busy" data-name="${esc(r.name)}" style="--rc:${esc(REPOS[r.repo] ? REPOS[r.repo].color : col)};--p:${p.toFixed(0)}%"><span class="n">${esc(r.name)}</span><span class="j">${esc(r.repo)}${r.branch ? ` · ${esc(r.branch)}` : ''} · ${esc(r.job)}${r.attempt > 1 ? ` · attempt ${esc(r.attempt)}` : ''}${r.startedAt ? ` · since ${esc(at(r.startedAt))}, ${fmtMs(Date.now() - new Date(r.startedAt))} in` : ''}</span><span class="e" title="estimated time left">~${fmtMs(r.etaMs)} left</span></div>`; }).join('');
    const summary = red ? `${online} / ${expected} online${h.stale ? ` · ${h.stale} stale` : ''}${h.queued ? ` · ${h.queued} queued` : ''}${h.noRunner ? ' · no runner' : ''}`
      : busy.length ? `${idle} idle` : `${idle} / ${expected} idle`;
    return rows + `<div class="runner idle${red ? ' down' : ''}" data-fleet="${esc(f)}" style="--rc:${esc(col)}${red ? `;${DOWN_STYLE}` : ''}"><span class="n">${esc(f)}</span><span class="j">${esc(summary)}</span><span class="e"></span></div>`; }).join('');
}

// Connect: /events replays recent history (kept only for each session's last known repo), then `live`. At `live`, and
// every 10 s after, /api/state is the truth: its living sessions are placed quietly (no protostar, no dock note),
// anything else is removed quietly. Events after that drive the mockup's own handlers, animations included.
function connectLive() {
  const L = window.__fg.live = { connected: false, hydrated: false, events: 0, dropped: 0, skipped: 0, errors: 0, names: [] };
  const STALE_MS = 30000; // an event observed this late (a transcript backfill) is history: state, never a flash
  let repoNames = {}, buffering = true, es = null;
  const lastRepo = {}, seen = new Set();
  const friendly = r => r && r !== 'unknown' ? repoNames[r] || r : '';
  const dispatch = ev => { log.push(ev); listeners.forEach(f => f(ev)); }; // emit() without the demo's ts overwrite
  const drop = () => { L.dropped++; };
  const renderLegend = () => { $('legend').innerHTML = Object.entries(REPOS).map(([k, v]) => `<span><i style="color:${esc(v.color)};background:${esc(v.color)}"></i>${esc(k)}</span>`).join(''); };
  const showRepo = k => { ensureRepo(k); if (setRepoShown(k, true)) { layoutAnchors(); renderLegend(); } };
  const hideEmptyRepos = () => { let changed = false;
    for (const k of Object.keys(REPOS)) if (![...sessions.values()].some(n => n.repo === k && n.vis > 0.05)) { setRepoShown(k, false); changed = true; } // its cloud fades out where it is, then goes
    if (changed) { layoutAnchors(); renderLegend(); } };
  const setQuota = pct => { const v = document.querySelectorAll('#hud .quota .row span')[1], bar = document.querySelector('#hud .quota .bar i');
    v.textContent = pct == null ? 'n/a' : Math.round(pct) + '%'; bar.style.width = (pct == null ? 0 : Math.min(100, pct)) + '%'; };
  const setCi = (repo, q, r) => { if (!repo) return; ensureRepo(repo); for (let i = ciRuns.length; i--;) if (ciRuns[i].repo === repo) ciRuns.splice(i, 1);
    for (let i = 0; i < (q || 0); i++) ciRuns.push({ id: ++ciSeq, repo, workflow: '', status: 'queued', from: '' });
    for (let i = 0; i < (r || 0); i++) ciRuns.push({ id: ++ciSeq, repo, workflow: '', status: 'in_progress', from: '' }); };
  const upsertRunner = x => { const repo = friendly(x.repo) || x.name; ensureRepo(repo); let r = RUNNERS.find(r => r.name === x.name);
    if (!r) { r = { name: x.name, repo, state: 'idle', job: '', etaMs: 0, totalMs: 0, from: '' }; RUNNERS.push(r); RUNNERS.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })); }
    Object.assign(r, { repo, state: x.state || 'idle', job: x.job || '', branch: x.branch || '', attempt: x.attempt || 0, startedAt: x.startedAt || '', etaMs: x.etaMs || 0, totalMs: x.totalMs || x.etaMs || 0, from: x.from || '' }); return r; };
  // A session that existed before the page opened (or was seen late): placed in its cluster, fully lit.
  const settle = (x, repo) => { const c = CAST.find(c => c[0] === x.name) || [x.name, repo, x.kind === 'subagent' ? 'builder' : 'peer'];
    showRepo(c[1]); const n = makeNode(...c);
    Object.assign(n, { kind: x.kind || 'interactive', parent: x.parent || null, socket: x.socket || n.socket, tokens: x.tokens24h || 0, lastActive: x.lastActivity || Date.now(), lastSummary: x.lastSummary || '' });
    sessions.set(n.name, n);
    const par = n.kind === 'subagent' && n.parent && sessions.get(n.parent), an = par || anchors[n.repo];
    if (n.name !== SUN && an) { n.x = an.x + rand(-60, 60); n.y = an.y + rand(-60, 60); }
    return n; };

  // No key in this browser yet: say how to get one, once, instead of an empty sky that looks like a quiet fleet.
  let keyNoted = false;
  const needKey = () => { L.errors++; if (keyNoted) return; keyNoted = true; const d = document.createElement('div');
    d.setAttribute('role', 'alert'); d.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:50;padding:10px 14px;border-radius:8px;background:#2a1216;color:#ffd7dc;font:13px ui-monospace,Menlo,monospace;border:1px solid #ff6b81';
    d.textContent = 'FleetGalaxy needs its key: open the link it printed at start (…/#t=…) once in this browser, or ?demo=1 for the demo.'; document.body.append(d); };
  async function hydrate() {
    let raw; try { const r = await FG.fetch('/api/state', { cache: 'no-store' }); if (r.status === 401) return needKey(); raw = await r.json(); } catch { L.errors++; return; }
    L.names = (raw.sessions || []).filter(x => x.alive && x.name).map(x => x.name); // raw, for ground truth only
    const st = clean(raw); repoNames = st.repoNames || {};
    if (st.settings) { // the machine's orchestrator and shared Chrome profile (a renamed sun's old star is removed below)
      if (st.settings.orchestrator && st.settings.orchestrator !== SUN) { SUN = st.settings.orchestrator; CAST[0][0] = SUN; }
      SHARED_PROFILE = st.settings.sharedChromeProfile || null; }
    const live = (st.sessions || []).filter(x => x.alive && x.name).sort((a, b) => (a.kind === 'subagent') - (b.kind === 'subagent'));
    const want = new Set(live.map(x => x.name));
    for (const n of [...sessions.values()]) if (!want.has(n.name) && !n.death) { dockRemove(n.name); removeNode(n); }
    for (const name of [...parked.keys()]) if (!want.has(name)) parked.delete(name);
    for (const x of live) {
      const repo = friendly(x.repo) || friendly(lastRepo[x.name]) || (x.parent && sessions.get(x.parent) || {}).repo || '';
      if (!repo) { L.skipped++; continue; }
      const p = parked.get(x.name); if (p) { p.lastActive = Math.max(p.lastActive, x.lastActivity || 0); continue; } // over the cap: counted, not drawn
      const n = sessions.get(x.name) || settle(x, repo);
      if (n.repo !== repo && n.name !== SUN) { showRepo(repo); n.repo = repo; }
      n.lastActive = Math.max(n.lastActive, x.lastActivity || 0); if (x.tokens24h) n.tokens = x.tokens24h;
      if (x.needsInput && !n.needsInput) dispatch({ type: 'needs_input', from: n.name, repo: n.repo, summary: x.needsInput, socket: n.socket, ts: Date.now() });
      else if (!x.needsInput && n.needsInput) dispatch({ type: 'input_cleared', from: n.name, repo: n.repo, summary: 'cleared', socket: n.socket, ts: Date.now() });
    }
    const held = new Set((st.surfaces || []).map(s => `${s.session}|${s.kind}|${s.name}`));
    for (const n of sessions.values()) if (n.surface && !held.has(`${n.name}|${n.surface.kind}|${n.surface.name}`)) dispatch({ type: 'surface', session: n.name, state: 'released', surface: { kind: n.surface.kind, name: n.surface.name }, ts: Date.now() });
    for (const s of st.surfaces || []) if (sessions.get(s.session) && s.kind) dispatch({ type: 'surface', session: s.session, state: 'holding', surface: s, ts: s.since || Date.now() });
    liveCpu = st.cpu && Number.isFinite(st.cpu.busy) ? st.cpu : null;
    if (st.box) { liveBox = st.box; dispatch({ type: 'box', lock: st.box.lock || null, vitest: st.box.vitest || [], containers: st.box.containers || [], ts: Date.now() }); }
    for (const r of (st.fleet && st.fleet.runners) || []) if (r.name) upsertRunner(r);
    fleetHealth = (st.fleet && st.fleet.health) || {};
    // "on first load lots of planets appear and bounce around sporadically before settling." The
    // cap ran on its 1 s timer, so the first frames drew every subagent, parked ones included, and then took most of
    // them away. Cap here, in the same task as the settle, so the first frame already shows only what stays. (Empty
    // clouds are still hidden by the timer: a just-settled star has not faded in yet, so its cloud would read empty.)
    capSubagents();
    for (const [repo, c] of Object.entries((st.fleet && st.fleet.ci) || {})) setCi(friendly(repo), c.queued, c.running);
    tokensToday = st.tokens24h || 0; setQuota(st.usage && st.usage.weeklyPct != null ? st.usage.weeklyPct : null);
    if (!L.hydrated) L.at = Date.now(); L.hydrated = true;
  }

  function onEvent(ev) {
    L.events++;
    const p = ev.from && parked.get(ev.from); // a subagent over its repo's cap: kept current, drawn when it rotates in
    if (p) { if (ev.type === 'session_gone') parked.delete(ev.from); else if (!buffering) { p.lastActive = Date.now(); beltWrote(p); } return; }
    if (ev.type === 'session_seen' && ev.from && ev.repo) lastRepo[ev.from] = ev.repo;
    if (buffering) return; // at connect the state is the truth; replayed history is not redrawn
    const repo = friendly(ev.repo), s = ev.from ? sessions.get(ev.from) : null, fresh = Date.now() - (ev.ts || 0) < STALE_MS;
    switch (ev.type) {
      // a stale or resumed session is placed quietly (no protostar): an idle teammate written to again just reappears
      case 'session_seen': { const r = repo || (ev.parent && sessions.get(ev.parent) || {}).repo || (s && s.repo) || ''; if (!ev.from || !r) return drop();
        if (!s && (!fresh || ev.summary === 'resumed' || (ev.born && Date.now() - ev.born > STALE_MS))) { settle({ name: ev.from, kind: ev.kind, parent: ev.parent, socket: ev.socket, tokens24h: ev.tokens, lastActivity: ev.lastActivity || ev.ts }, r); return; }
        if (s && s.repo !== r && s.name !== SUN) s.repo = r; showRepo(s ? s.repo : r);
        return dispatch({ ...ev, repo: r, tokens: ev.tokens || 0 }); }
      case 'session_gone': case 'input_cleared': return s ? dispatch(ev) : drop();
      case 'needs_input': { if (!s) return drop();
        if (s.needsInput) { s.question = ev.summary; const d = [...document.querySelectorAll('.alert')].find(x => x.dataset.name === s.name); if (d) d.querySelector('.q').textContent = ev.summary; return; }
        return dispatch(ev); }
      case 'message': { const t = ev.to ? sessions.get(ev.to) : null; if (!s || !t || !fresh) return drop();
        const r = repo || s.repo; ensureRepo(r); return dispatch({ ...ev, repo: r, tokens: ev.tokens || 0 }); }
      case 'surface': case 'browser': { const sf = ev.surface || ev.browser; if (sf && sf.kind != null) sf.kind = String(sf.kind).replace(/[^\w-]/g, ''); // the kind becomes a class name: one token, no spaces
        return sessions.get(ev.session) && normalizeSurface(ev).kind ? dispatch(ev) : drop(); }
      case 'runner': { if (!ev.name) return drop(); const r = upsertRunner(ev);
        if (fresh && r.state === 'busy' && r.from && sessions.get(r.from)) fleetRay(sessions.get(r.from), r); return; }
      case 'box': liveBox = ev; return dispatch(ev);
      case 'ci': return setCi(repo, ev.queued, ev.running);
      case 'fleet_health': fleetHealth = ev.fleets || {}; return;
      default: return; // event types the mockup does not draw
    }
  }

  const open = () => {
    es = FG.events('/events?limit=4000');
    es.addEventListener('replay', () => { buffering = true; });
    es.addEventListener('live', async () => { L.connected = true; await hydrate(); buffering = false; L.streaming = true; }); // streaming: live events now draw (a test waits on it)
    es.onmessage = e => { let ev; try { ev = clean(JSON.parse(e.data)); } catch { L.errors++; return; }
      if (ev.seq !== undefined) { const key = `${ev.seq}:${ev.ts}:${ev.type}`; if (seen.has(key)) return; seen.add(key); if (seen.size > 20000) seen.clear(); } // a reconnect replays
      onEvent(ev); };
    es.onerror = () => { L.connected = false; L.streaming = false; buffering = true; // EventSource reconnects on its own; `live` rehydrates
      FG.fetch('/api/health', { cache: 'no-store' }).then(r => { if (r.status === 401) { es.close(); needKey(); } }, () => {}); }; // a refused key: stop, and say why
  };
  // A family (a session plus its subagents) is pushed apart by the hard-separation pass every frame and its parent's
  // 0.2 spring cannot catch it: with 7 subagents BB/ALC's stars crawled ~500 px off their cloud. After the mockup's
  // own layout step, each repo's families (the orchestrator's excepted: it is pinned) glide as rigid groups so their centroid
  // stays on the repo's anchor. A translation keeps the internal spacing the separation pass made.
  // Repos past the mockup's four diagonals no longer line up along the top (the top read as too symmetrical):
  // each takes an organic slot on a wider ellipse, at irregular angles that avoid the diagonals, with a per-repo
  // seeded jitter. Every anchor glides to a new target instead of jumping; a new cloud fades in from nothing.
  const SUN_Y = 0.45, goal = L.goal = {}, SEPARATION = 380;
  // A slot that lands within 380 px of an earlier cloud slides along the ellipse, alternating sides in 8°
  // steps, then on wider rings, to the nearest clear spot (or the most open one); deterministic per repo.
  // The left clamp (x ≥ 480) keeps clouds off the panels; at least 40 px below the Runners & Box panel's live bottom
  // edge (it grows with runner rows) nothing is there, so a cloud may sit further left (never under a panel).
  const panelsBottom = () => { const r = document.getElementById('fleet')?.getBoundingClientRect(); return r ? r.bottom : H; };
  // Likewise on the right, below the needs-input dock (it grows with alerts).
  const dockBottom = () => { const r = document.getElementById('dock')?.getBoundingClientRect(); return r && r.height ? r.bottom : 150; };
  const onEllipse = (a, f) => { const y = Math.max(150, Math.min(H - 150, H * SUN_Y + Math.sin(a) * H * 0.31 * f));
    const left = y >= panelsBottom() + 40 ? 160 : 480, right = y >= dockBottom() + 40 ? W - 200 : W - 480;
    return { x: Math.max(left, Math.min(right, W / 2 + Math.cos(a) * W * 0.3 * f)), y }; };
  const clearOf = (p, others) => { const gap = q => Math.min(Infinity, ...others.filter(Boolean).map(o => Math.hypot(q.x - o.x, q.y - o.y)));
    if (gap(p) >= SEPARATION) return p; let best = p, bestGap = gap(p);
    for (const grow of [1, 1.12, 1.24]) for (let i = grow === 1 ? 1 : 0; i <= 22; i++) { // outward too: the ellipse is tight between the lower diagonals
      const q = onEllipse(p.a + Math.ceil(i / 2) * (i % 2 ? 1 : -1) * 8 * Math.PI / 180, p.f * grow), g = gap(q);
      if (g >= SEPARATION) return q; if (g > bestGap) { best = q; bestGap = g; } }
    return best; };
  // the sun's spring pulls it to 45% down instead of the mockup's centre (the mockup step skips it otherwise)
  stepLayout = (step => dt => { const z = sessions.get(SUN), x0 = z && z.x, y0 = z && z.y; step(dt);
    if (z) { z.x = x0 + (W / 2 - x0) * 0.1; z.y = y0 + (H * SUN_Y - y0) * 0.1; } })(stepLayout);
  // The first seconds after a load are the page finding its shape (runner rows arrive, the panel grows, the clouds are
  // re-placed): those moves snap. After that every move glides.
  // The sun sits on the frame's visual centre (about 45% down), and the clouds are distributed around it by angle
  // so that no quadrant is empty and no cloud's caption comes within one caption-height of a frame edge.
  // Every cloud gets an equal share of the circle round it, starting upper-left (four clouds keep the mockup's
  // diagonals), each nudged a little per repo so the ring does not read as a clock face; the panel clamps and the
  // 380 px separation still apply. Only the cloud centres move; each cloud's own layout is unchanged.
  const evenAnchor = (k, i, n) => { const R = seeded(hash32(`${k}@anchor`)), a = -Math.PI * 3 / 4 + i * 2 * Math.PI / n + (R() - 0.5) * (Math.PI / n) * 0.3, f = 0.94 + R() * 0.1;
    return { ...onEllipse(a, f), a, f }; };
  layoutAnchors = (layout => () => { const settling = !L.at || Date.now() - L.at < 5000, prev = settling ? {} : { ...anchors }; layout(); const keys = Object.keys(REPOS);
    keys.forEach((k, i) => { anchors[k] = clearOf(evenAnchor(k, i, keys.length), keys.slice(0, i).map(j => anchors[j])); });
    for (const k of keys) { goal[k] = anchors[k]; if (prev[k]) anchors[k] = { ...prev[k] }; if (!(k in cloudFade)) cloudFade[k] = 0; } })(layoutAnchors);
  // The test-box tile, from what the watcher read: "held by build-3074 (Orbit) · 3:23" with the holder in its
  // star's colour, "held · holder unknown · 3:23" when nobody claimed it (never a guess), the queue, the vitest runs
  // of the holder's repo (Orbit when unknown) as rows, every other suite on one muted line by repo and worktree.
  // The box has two lanes, so the tile is two lanes, one under the other: "lane 1 held by
  // Pathfinder (Pathfinder) · 3:23" with what the lane is held for and what its holder is running under it, and
  // "lane 2 free" for a free one. A lane nobody ran anything in for 2 min says "holder idle", 10 min "stale lock?".
  // The queue is one queue, under both. An event from before the lanes (only `lock`) is one unnumbered lane.
  // At most five subagents per repo are drawn: the most recently active. The rest are parked (counted in the HUD,
  // kept current, never flashed) and the rest are motes on the cloud's belt. Rotation in and out is quiet.
  const SUB_CAP = 5, parked = new Map(), badge = {};
  // A finished teammate nobody stopped stays a live, idle member for ever. A subagent with no write
  // for 30 min is parked (a mote on its cloud's belt, never a bright star) and comes back bright on its next write.
  // Interactive sessions never park on silence. The HUD counts interactive sessions and busy subagents as sessions;
  // the idle ones get their own muted count.
  const DORMANT_MS = 30 * 60_000, dormant = n => n.kind === 'subagent' && Date.now() - n.lastActive > DORMANT_MS;
  const capSubagents = () => { const byRepo = {};
    for (const n of [...sessions.values(), ...parked.values()]) if (n.kind === 'subagent' && !n.death) (byRepo[n.repo] = byRepo[n.repo] || []).push(n);
    for (const k of Object.keys(badge)) if (!byRepo[k]) badge[k].n = 0;
    for (const [k, ns] of Object.entries(byRepo)) { ns.sort((a, b) => b.lastActive - a.lastActive || a.name.localeCompare(b.name)); let shown = 0;
      ns.forEach(n => { const show = !dormant(n) && shown < SUB_CAP; if (show) shown++; if (show && parked.has(n.name)) { parked.delete(n.name); const par = n.parent && sessions.get(n.parent), an = par || anchors[n.repo];
          if (an) { n.x = an.x + rand(-40, 40); n.y = an.y + rand(-40, 40); } sessions.set(n.name, n); }
        else if (!show && !parked.has(n.name)) { sessions.delete(n.name); parked.set(n.name, n); } });
      (badge[k] = badge[k] || { n: 0, a: 0 }).n = ns.length - shown; }
    L.parked = parked.size; };
  const idleRow = () => { let r = $('hIdleRow'); if (r) return r; const s = $('hSessions').parentNode; r = document.createElement('div'); r.className = 'row'; r.id = 'hIdleRow';
    r.style.opacity = '0.55'; const a = document.createElement('span'), b = document.createElement('span'); a.textContent = 'idle teammates'; r.append(a, b); s.after(r); return r; };
  updateHud = (hud => now => { hud(now); const all = [...sessions.values(), ...parked.values()].filter(s => s.alive), idle = all.filter(dormant).length;
    $('hSessions').textContent = all.length - idle; const row = idleRow(); row.hidden = !idle; row.lastChild.textContent = idle; })(updateHud);
  let liveBox = null, liveCpu = null; // the processor beside the lanes: CI runners and Docker builds are not in them
  const laneList = b => Array.isArray(b.lanes) && b.lanes.length ? b.lanes : [{ held: !!b.lock, ...(b.lock || {}), activity: b.activity || [], stale: b.stale }];
  const STALE = { warn: ['#ffb74d', 'holder idle'], bad: ['#ff5c6a', 'stale lock?'] };
  const renderBox = () => { const b = liveBox, fb = $('fBox'); if (!b || !fb) return;
    const rows = b.vitest || [], next = (b.next || []).map(esc).join(', '), claimed = new Set();
    const lanes = laneList(b).map(l => { const who = l.held && l.holder || null, n = who ? sessions.get(who) : null, repo = n ? n.repo : '';
      const own = repo && !claimed.has(repo); if (own) claimed.add(repo); // two holders in one repo: its suites are listed once
      return { l, who, repo, mine: own ? rows.filter(v => friendly(v.repo) === repo) : [] }; });
    const home = claimed.size ? '' : 'Orbit', homeRows = home ? rows.filter(v => friendly(v.repo) === home) : [], unid = rows.filter(v => !v.repo).length, other = {};
    for (const v of rows) if (v.repo && !claimed.has(friendly(v.repo)) && friendly(v.repo) !== home) { const k = `${friendly(v.repo)} (${v.worktree})`; other[k] = (other[k] || 0) + 1; }
    const also = Object.entries(other).map(([k, c]) => `${esc(k)} vitest${c > 1 ? ` ×${c}` : ''}`).concat(unid ? [`unidentified vitest${unid > 1 ? ` ×${unid}` : ''}`] : []);
    const anyHeld = lanes.some(x => x.l.held), anyNamed = lanes.some(x => x.who);
    fb.className = 'box' + (anyHeld ? ' held' : '');
    const wrap = 'style="white-space:normal"', vt = v => `<div class="vt"><span>${esc(v.pid)}</span><span>${esc(v.etime)}</span><span>vitest · ${esc(v.worktree)}</span></div>`; // the time must never be the part that is cut off
    const one = 'style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"';
    fb.innerHTML = lanes.map(({ l, who, repo, mine }, i) => { const tag = l.lane ? `lane ${esc(l.lane)} ` : '', sep = i ? ' style="margin-top:6px;padding-top:6px;border-top:1px solid var(--line)"' : '';
        if (!l.held) { // free; red when somebody is in line for it, and who let it go
          const wait = l.waitingSince ? ` <small style="color:#ff5c6a">· free for ${fmtMs(Date.now() - new Date(l.waitingSince))} while someone is in line</small>` : '';
          const rel = l.released ? `<div class="none">released by ${esc(l.released.holder)}, waiting for ${esc(SUN)}</div>` : '';
          return `<div class="lane free"${sep}><div class="lock" ${wrap}>${tag || 'lock '}<b style="color:${l.waitingSince ? '#ff5c6a' : '#34d399'}">free</b>${wait}</div>${rel}</div>`; }
        const col = repo && REPOS[repo] ? REPOS[repo].color : '#ffb74d', held = fmtMs(Date.now() - new Date(l.takenAt)), st = STALE[l.stale], stale = st ? ` · <span class="stale" style="color:${st[0]}">${st[1]}</span>` : '';
        // held for (since the take) and idle for (since its last process) are two different clocks
        // held but waiting on purpose (a deliberate hold once read as an idle lane): calm, never stale
        const est = l.estimateMin ? ` of ~${esc(l.estimateMin)} min` : '', idle = l.waitingOn ? ` · <span class="waiting" style="color:#9fe1ff">waiting on: ${esc(l.waitingOn)}</span>` : l.envPrep ? ' · env prep' : l.idleSince ? ` · idle ${fmtMs(Date.now() - new Date(l.idleSince))}${l.lastRun ? ` (last: ${esc(l.lastRun.tool)})` : ''}` : '';
        const shown = mine.length ? mine : homeRows, runs = who ? (l.activity || []).filter(a => a.tool !== 'vitest' || !shown.length).slice(0, 3) : []; // what the holder is running, one line each
        return `<div class="lane held"${sep}>` + (who ? `<div class="lock" ${wrap}>${tag}held by <b style="color:${esc(col)}">${esc(who)}</b>${repo ? ` <small>(${esc(repo)}) · ${held}${est}${idle}${stale}</small>` : ` <small>· ${held}${est}${idle}${stale}</small>`}</div>`
          : `<div class="lock" ${wrap}>${tag}held <small>· holder unknown · ${held}${stale}</small></div>`)
          + (l.purpose ? `<div class="none purpose" ${one}>for ${esc(l.purpose)}</div>` : '')
          + runs.map(a => `<div class="none run" ${one}>running: ${esc(a.tool)}${a.detail ? ` · ${esc(a.detail)}` : ''} · ${esc(a.etime)}</div>`).join('')
          + mine.map(vt).join('')
          + (who && !shown.length && !runs.length && !l.envPrep && !l.waitingOn && l.stale !== 'ok' ? `<div class="none">no holder process seen</div>` : '') // a named holder may hold it for something that is not vitest
          + '</div>'; }).join('')
      + (liveCpu ? `<div class="none cores">processor: <b>${esc(liveCpu.busy.toFixed(1))}</b> of ${esc(liveCpu.cores)} cores busy · ${esc(liveCpu.pct)}%</div>` : '')
      + (next ? `<div class="none">next ${next}</div>` : '')
      + (homeRows.length ? homeRows.map(vt).join('') : anyNamed ? '' : `<div class="none">no vitest running</div>`)
      + (also.length ? `<div class="none">also running:</div>${also.map(a => `<div class="none also" style="padding-left:1.2em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${a}</div>`).join('')}` : '') // one suite per line, never wrapped mid-item
      + (b.containers || []).map(c => `<span class="ct">${esc(c)}</span>`).join(''); };
  renderFleet = (render => () => { render(); renderRunnersCollapsed(); renderBox(); })(renderFleet);
  // a padlock on the holder's star, in amber, while it holds the box
  // "What does the +18 mean? Can we visualize that somehow in a really cool way without
  // text or only showing text on hover?" A cloud's hidden subagents (parked, or over the five drawn) are no longer a
  // number beside its name: each is a mote on a faint belt round the cloud. A parked mote is dim and slow, an idle one
  // brighter, a busy one bright and quick; a write flares it and pulls it in toward the planets. Hovering the belt or
  // the cloud's name says "18 more · 15 parked · 3 idle". No hidden subagents: no belt, the cloud as it was. A mote
  // or a speck of the belt that would sit under a panel is not drawn.
  const motes = new Map(); let beltAt = 0; const belts = {};
  // A parked subagent wrote: its mote flares now, not at the next frame. The write makes it the newest, so the cap's
  // next pass may give it a planet before a frame is drawn, and a flare left to drawBelts would never be recorded.
  function beltWrote(n) { const m = motes.get(n.name); if (m) { m.flare = 1; m.seen = n.lastActive; } (L.flared || (L.flared = [])).push(n.name); }
  const BELT_SPEED = { parked: 0.025, idle: 0.07, busy: 0.16 }, BELT_ALPHA = { parked: 0.28, idle: 0.6, busy: 0.9 };
  const underPanel = (x, y, pad = 6) => panelRects().some(r => x > r.x - pad && x < r.x + r.w + pad && y > r.y - pad && y < r.y + r.h + pad);
  const onText = (x, y) => Object.values(captions).some(c => x > c.x - 4 && x < c.x + c.w + 4 && y > c.y - 4 && y < c.y + c.h + 4); // a cloud's name stays clean
  const moteState = n => dormant(n) ? 'parked' : Date.now() - n.lastActive < BUSY_MS ? 'busy' : 'idle';
  const drawBelts = time => { const p = performance.now(), dt = beltAt ? Math.min(0.5, (p - beltAt) / 1000) : 0; beltAt = p;
    const hidden = {}; for (const n of parked.values()) if (!n.death && REPOS[n.repo]) (hidden[n.repo] = hidden[n.repo] || []).push(n);
    for (const k of Object.keys(belts)) if (!badge[k] || badge[k].a < 0.02) delete belts[k];
    for (const [k, b] of Object.entries(badge)) { b.a += ((b.n ? 1 : 0) - b.a) * LABEL_FADE * 2; const an = anchors[k], ns = hidden[k] || [];
      if (b.a < 0.02 || !an || !REPOS[k]) continue;
      let cx = 0, cy = 0, cn = 0; for (const n of sessions.values()) if (n.repo === k && n.name !== SUN && n.vis > 0.05) { cx += n.x; cy += n.y; cn++; }
      cx = cn ? cx / cn : an.x; cy = cn ? cy / cn : an.y; let ext = 0;
      for (const n of sessions.values()) if (n.repo === k && n.name !== SUN && n.vis > 0.05) ext = Math.max(ext, Math.hypot(n.x - cx, n.y - cy));
      const prev = belts[k], rxGoal = Math.min(CLOUD_R, Math.max(110, ext + 70)), rx = prev ? prev.rx + (rxGoal - prev.rx) * 0.05 : rxGoal, ry = rx * 0.4;
      const tilt = ((hash32(k) / 2 ** 32) - 0.5) * 0.7, ct = Math.cos(tilt), st = Math.sin(tilt), [r, g, bl] = REPOS[k].rgb, fade = b.a * cloudAlpha(k);
      const at = (th, s = 1) => { const ex = Math.cos(th) * rx * s, ey = Math.sin(th) * ry * s; return [cx + ex * ct - ey * st, cy + ex * st + ey * ct]; };
      const out = { cx, cy, rx, ry, tilt, n: b.n, parked: 0, idle: 0, busy: 0, dust: [], motes: [] }; belts[k] = out;
      ctx.save(); ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = `rgba(${r},${g},${bl},${(0.07 * fade).toFixed(3)})`; // the belt itself: a faint ellipse of dust
      for (let i = 0; i < 90; i++) { const [x, y] = at(i / 90 * Math.PI * 2 + time * 0.01); if (underPanel(x, y) || onText(x, y)) continue; out.dust.push([x, y]); ctx.fillRect(x - 0.7, y - 0.7, 1.4, 1.4); }
      for (const n of ns) { let m = motes.get(n.name); const state = moteState(n); out[state]++;
        if (!m) motes.set(n.name, m = { th: (hash32(n.name) / 2 ** 32) * Math.PI * 2, seen: n.lastActive, flare: 0 });
        if (n.lastActive > m.seen) { m.flare = 1; m.seen = n.lastActive; (L.flared || (L.flared = [])).push(n.name); } // it wrote: a flare, drifting inward
        m.flare *= Math.exp(-dt / 1.5); m.th += dt * BELT_SPEED[state] * (1 + 2 * m.flare); m.used = p;
        const [x, y] = at(m.th, 1 - 0.3 * m.flare), drawn = !underPanel(x, y) && !onText(x, y); out.motes.push({ name: n.name, state, x, y, drawn, flare: +m.flare.toFixed(3) });
        if (!drawn) continue;
        const a = Math.min(1, BELT_ALPHA[state] + 0.6 * m.flare) * fade, rad = 1.6 + 2.6 * m.flare;
        const gl = ctx.createRadialGradient(x, y, 0, x, y, rad * 4); gl.addColorStop(0, `rgba(${r},${g},${bl},${(a * 0.5).toFixed(3)})`); gl.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = gl; ctx.fillRect(x - rad * 4, y - rad * 4, rad * 8, rad * 8);
        ctx.fillStyle = `rgba(${Math.round(r + (255 - r) * 0.5)},${Math.round(g + (255 - g) * 0.5)},${Math.round(bl + (255 - bl) * 0.5)},${a.toFixed(3)})`;
        ctx.beginPath(); ctx.arc(x, y, rad, 0, 7); ctx.fill(); }
      ctx.restore(); }
    for (const [name, m] of motes) if (p - (m.used || 0) > 5000) motes.delete(name);
    L.belts = belts; };
  const beltAtPoint = (mx, my) => { for (const [k, b] of Object.entries(belts)) { if (!b.n) continue; const c = captions[k];
      if (c && mx >= c.x && mx <= c.x + c.w && my >= c.y && my <= c.y + c.h) return k;
      const dx = mx - b.cx, dy = my - b.cy, ct = Math.cos(-b.tilt), st = Math.sin(-b.tilt), ex = dx * ct - dy * st, ey = dx * st + dy * ct;
      if (Math.abs(Math.hypot(ex / b.rx, ey / b.ry) - 1) < 0.14) return k; }
    return null; };
  const beltTip = k => { const b = belts[k]; return `<b>${esc(k)}</b> <span class="m">${b.n} more</span><div class="m">${['parked', 'idle', 'busy'].filter(s => b[s]).map(s => `${b[s]} ${s}`).join(' · ')}</div>`; };
  L.beltTip = k => belts[k] ? beltTip(k).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : null;
  canvas.addEventListener('mousemove', e => { const tip = $('tip'); if (hoverTarget || tip.style.display === 'block') return; const k = beltAtPoint(e.clientX, e.clientY); if (!k) return; // a star or a ray wins
    tip.innerHTML = beltTip(k); tip.style.display = 'block'; tip.style.left = Math.min(e.clientX + 14, W - 320) + 'px'; tip.style.top = Math.min(e.clientY + 14, H - 120) + 'px'; });
  // "looks so boring and stale with the nebulas not talking to each other." A message between two
  // clouds lights a gas filament from one to the other, its hue running from the sender's to the receiver's; packets
  // drift along it, one per message and more while the line is busy. Each message adds to the line's glow and its
  // share decays with a 30 s half-life-ish clock (τ 30 s), so a line busy for minutes stays lit and a quiet one fades
  // to nothing: no traffic, no filament, the field as it was. The arc bows away from Zeus. No part of a filament or a
  // packet is drawn under a panel.
  const FIL_TAU = 30_000, FIL_KEEP = 5 * 60_000, FIL_GAIN = 0.4, filaments = {};
  const repoOf = name => { const n = sessions.get(name) || parked.get(name); return n && n.name !== SUN ? n.repo : null; };
  applyEvent = (apply => ev => { apply(ev);
    if (ev.type !== 'message') return; const a = repoOf(ev.from), b = repoOf(ev.to); if (!a || !b || a === b || !anchors[a] || !anchors[b]) return;
    const key = [a, b].sort().join('|'), f = filaments[key] || (filaments[key] = { a: key.split('|')[0], b: key.split('|')[1], msgs: [], packets: [] });
    f.msgs.push(ev.ts || Date.now()); f.packets.push({ u: 0, dir: a === f.a ? 1 : -1, speed: 1 / 2.6 }); })(applyEvent);
  const filPath = f => { const A = anchors[f.a], B = anchors[f.b]; if (!A || !B) return null; const mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2, sun = sessions.get(SUN);
    const dx = B.x - A.x, dy = B.y - A.y, d = Math.hypot(dx, dy) || 1; let nx = -dy / d, ny = dx / d;
    if (sun && (mx - sun.x) * nx + (my - sun.y) * ny < 0) { nx = -nx; ny = -ny; } // bow away from the sun
    const cx = mx + nx * d * 0.22, cy = my + ny * d * 0.22;
    return u => [(1 - u) ** 2 * A.x + 2 * (1 - u) * u * cx + u * u * B.x, (1 - u) ** 2 * A.y + 2 * (1 - u) * u * cy + u * u * B.y]; };
  let filAt = 0;
  const drawFilaments = () => { const p = performance.now(), dt = filAt ? Math.min(0.5, (p - filAt) / 1000) : 0, now = Date.now(); filAt = p; const out = {};
    for (const [key, f] of Object.entries(filaments)) { f.msgs = f.msgs.filter(t => now - t < FIL_KEEP);
      f.level = Math.min(1, f.msgs.reduce((t, ts) => t + FIL_GAIN * Math.exp(-Math.max(0, now - ts) / FIL_TAU), 0));
      if (f.level < 0.01 && !f.packets.length) { if (!f.msgs.length) delete filaments[key]; continue; }
      const path = filPath(f); if (!path || !REPOS[f.a] || !REPOS[f.b]) continue; const fade = f.level * Math.min(cloudAlpha(f.a), cloudAlpha(f.b));
      const ca = REPOS[f.a].rgb, cb = REPOS[f.b].rgb, mix = u => ca.map((c, i) => Math.round(c + (cb[i] - c) * u)).join(',');
      const o = out[key] = { a: f.a, b: f.b, level: +f.level.toFixed(3), points: [], packets: [] };
      ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.lineCap = 'round';
      const N = 48; for (let i = 0; i < N; i++) { const u0 = i / N, u1 = (i + 1) / N, [x0, y0] = path(u0), [x1, y1] = path(u1);
        if (underPanel(x0, y0, 10) || underPanel(x1, y1, 10)) continue; o.points.push([x0, y0]); const c = mix((u0 + u1) / 2);
        const wob = 1 + 0.25 * Math.sin(p / 900 + i * 0.6); // gas, not wire
        for (const [w, al] of [[16, 0.035], [7, 0.07], [1.6, 0.22]]) { ctx.strokeStyle = `rgba(${c},${(al * fade).toFixed(3)})`; ctx.lineWidth = w * wob; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); } }
      if (Math.random() < f.level * dt * 1.2 && f.packets.length < 24) f.packets.push({ u: 0, dir: Math.random() < 0.5 ? 1 : -1, speed: 1 / 4 }); // ambient while busy
      f.packets = f.packets.filter(k => (k.u += dt * k.speed) < 1);
      for (const k of f.packets) { const u = k.dir > 0 ? k.u : 1 - k.u, [x, y] = path(u), drawn = !underPanel(x, y); o.packets.push({ x, y, drawn }); if (!drawn) continue;
        const a = Math.sin(Math.PI * k.u) * Math.max(0.35, fade) , c = mix(u), g = ctx.createRadialGradient(x, y, 0, x, y, 9);
        g.addColorStop(0, `rgba(255,255,255,${(0.9 * a).toFixed(3)})`); g.addColorStop(0.3, `rgba(${c},${(0.5 * a).toFixed(3)})`); g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g; ctx.fillRect(x - 9, y - 9, 18, 18); }
      ctx.restore(); }
    L.filaments = out; };
  // "Maybe along the bottom we can visualize the active runners and the test box with a cool
  // animation showing the relationship, test progress, etc?" A harbour along the bottom edge, in the widest stretch
  // no panel covers. Each busy runner is a station lit in its repo's colour, a ring round it filling as its job runs
  // (elapsed against the median), and a beam rising from it to its repo's cloud with light climbing it. The test box
  // is a reactor: amber and pulsing while held, with a tether to its holder's planet; each running vitest is a spark
  // orbiting it; sessions waiting for it are dots in a row beside it, in their repo's colours. Hover says what each
  // is. No busy runner, box free, nothing running or waiting: nothing is drawn. Nothing is drawn under a panel.
  // Two lanes are two cores side by side: a held one amber, pulsing and tethered to its own holder (red when its
  // lock looks stale), a free one a still green outline. A vitest orbits the core whose holder's repo it runs in.
  // The queue is one row of dots, after the last core.
  const HARBOUR_Y = 38, harbour = { stations: [], reactor: null, reactors: [] };
  const freeBand = () => { const y0 = H - HARBOUR_Y - 30, y1 = H; const cuts = panelRects().filter(r => r.y < y1 && r.y + r.h > y0).map(r => [r.x - 24, r.x + r.w + 24]).sort((a, b) => a[0] - b[0]);
    let best = [0, 0], x = 24; for (const [a, b] of cuts) { if (a - x > best[1] - best[0]) best = [x, a]; x = Math.max(x, b); } if (W - 24 - x > best[1] - best[0]) best = [x, W - 24]; return best; };
  const drawHarbour = time => { const b = liveBox || {}, lanes = laneList(b), rows = b.vitest || [], next = b.next || [], busy = RUNNERS.filter(r => r.state === 'busy');
    const out = { stations: [], reactor: null }; harbour.stations = out.stations; L.harbour = out;
    harbour.reactor = null; harbour.reactors = []; // what the hover reads is this frame's, or nothing: never a core that is no longer drawn
    const boxOn = !!(lanes.some(l => l.held) || rows.length || next.length); if (!busy.length && !boxOn) return;
    const [x0, x1] = freeBand(), y = H - HARBOUR_Y; if (x1 - x0 < 120) return;
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    const seg = (pts, style, w) => { ctx.strokeStyle = style; ctx.lineWidth = w; let on = false; ctx.beginPath(); const kept = [];
      for (const [px, py] of pts) { if (underPanel(px, py, 8)) { on = false; continue; } kept.push([px, py]); on ? ctx.lineTo(px, py) : ctx.moveTo(px, py); on = true; } ctx.stroke(); return kept; };
    const glowDot = (x, y, rad, rgb, a) => { const g = ctx.createRadialGradient(x, y, 0, x, y, rad * 3); g.addColorStop(0, `rgba(${rgb},${a})`); g.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = g; ctx.fillRect(x - rad * 3, y - rad * 3, rad * 6, rad * 6); };
    // the reactor sits at the left of the harbour; the stations run to its right
    let sx = x0 + 20;
    if (boxOn) { const amber = '255,183,77', queue = [], last = x0 + 34 + (lanes.length - 1) * 34;
      const Rs = lanes.map((l, i) => { const held = !!l.held, holder = held && l.holder || null, n = holder && sessions.get(holder);
        return { lane: l.lane || 0, x: x0 + 34 + i * 34, y, held, holder, purpose: l.purpose || '', stale: l.stale || 'ok', repo: n ? n.repo : '', sparks: [], queue, tether: [] }; });
      out.reactors = Rs; out.reactor = Rs.find(R => R.held) || Rs[0]; harbour.reactors = Rs; harbour.reactor = out.reactor;
      const orbit = new Map(Rs.map(R => [R, []])); // each vitest orbits the core whose holder's repo it runs in
      rows.slice(0, 12).forEach(v => orbit.get(Rs.find(R => R.repo && R.repo === friendly(v.repo)) || out.reactor).push(v));
      Rs.forEach((R, k) => { const rx = R.x, pulse = R.held ? 0.75 + 0.25 * Math.sin(time * 2.2 + k * 1.7) : 0.4, rgb = !R.held ? '52,211,153' : R.stale === 'bad' ? '255,92,106' : amber;
        if (R.held) glowDot(rx, y, 14, rgb, (0.55 * pulse).toFixed(3)); ctx.strokeStyle = `rgba(${rgb},${(0.8 * pulse).toFixed(3)})`; ctx.lineWidth = R.held ? 2 : 1.2;
        ctx.beginPath(); for (let i = 0; i <= 6; i++) { const a = i / 6 * Math.PI * 2 + Math.PI / 6, px = rx + Math.cos(a) * 9, py = y + Math.sin(a) * 9; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); } ctx.stroke(); // a hexagonal core
        orbit.get(R).forEach((v, i, all) => { const a = time * 1.4 + i / all.length * Math.PI * 2, px = rx + Math.cos(a) * 17, py = y + Math.sin(a) * 7; R.sparks.push([px, py]); glowDot(px, py, 2.2, '255,236,190', 0.9); });
        const h = R.holder && sessions.get(R.holder);
        if (h && h.vis > 0.05) { const cx = (rx + h.x) / 2, cy = Math.min(y, h.y) - 60, pts = []; for (let i = 0; i <= 40; i++) { const u = i / 40; pts.push([(1 - u) ** 2 * rx + 2 * (1 - u) * u * cx + u * u * h.x, (1 - u) ** 2 * y + 2 * (1 - u) * u * cy + u * u * h.y]); }
          R.tether = seg(pts, `rgba(${rgb},${(0.22 * pulse).toFixed(3)})`, 1.4); } });
      next.slice(0, 8).forEach((name, i) => { const n = sessions.get(name), rgb = (REPOS[n && n.repo] || { rgb: [200, 214, 234] }).rgb.join(','), qx = last + 30 + i * 11; queue.push({ name, x: qx, y }); glowDot(qx, y, 2.6, rgb, 0.85); });
      sx = last + 40 + Math.min(8, next.length) * 11 + 16; }
    const step = Math.max(26, Math.min(56, (x1 - sx) / Math.max(1, busy.length)));
    busy.forEach((r, i) => { const x = sx + i * step + step / 2; if (x > x1) return; const rgbA = (REPOS[r.repo] || { rgb: [200, 214, 234] }).rgb, rgb = rgbA.join(',');
      const prog = r.totalMs ? Math.max(0, Math.min(1, 1 - r.etaMs / r.totalMs)) : 0, S = { name: r.name, repo: r.repo, job: r.job, x, y, progress: +prog.toFixed(3), beam: [] }; out.stations.push(S);
      glowDot(x, y, 7, rgb, 0.7); ctx.fillStyle = `rgba(${rgb},0.95)`; ctx.beginPath(); ctx.arc(x, y, 3.2, 0, 7); ctx.fill();
      ctx.strokeStyle = `rgba(${rgb},0.18)`; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.stroke();
      ctx.strokeStyle = `rgba(${rgb},0.9)`; ctx.beginPath(); ctx.arc(x, y, 8, -Math.PI / 2, -Math.PI / 2 + prog * Math.PI * 2); ctx.stroke(); // the job's progress
      const an = anchors[r.repo]; if (!an) return; const cx = x, cy = (y + an.y) / 2, pts = [];
      for (let k = 0; k <= 40; k++) { const u = k / 40; pts.push([(1 - u) ** 2 * x + 2 * (1 - u) * u * cx + u * u * an.x, (1 - u) ** 2 * (y - 10) + 2 * (1 - u) * u * cy + u * u * an.y]); }
      S.beam = seg(pts, `rgba(${rgb},0.07)`, 3);
      for (let k = 0; k < 3; k++) { const u = ((time * 0.25 + k / 3 + i * 0.13) % 1), j = Math.round(u * 40), [px, py] = pts[j]; if (!underPanel(px, py, 8)) glowDot(px, py, 2.4, rgb, (0.6 * Math.sin(Math.PI * u)).toFixed(3)); } }); // light climbing
    ctx.restore(); };
  canvas.addEventListener('mousemove', e => { const tip = $('tip'); if (hoverTarget || tip.style.display === 'block') return; const mx = e.clientX, my = e.clientY;
    const st = harbour.stations.find(s => Math.hypot(s.x - mx, s.y - my) < 14), R = (harbour.reactors || []).map(r => [Math.hypot(r.x - mx, r.y - my), r]).filter(([d]) => d < 24).sort((p, q) => p[0] - q[0]).map(([, r]) => r)[0] || null; // the nearest core
    if (st) tip.innerHTML = `<b>${esc(st.name)}</b> <span class="m">${esc(st.repo)}</span><div class="s">${esc(st.job)} · ${Math.round(st.progress * 100)}%</div>`;
    else if (R) tip.innerHTML = `<b>test box${R.lane ? ` · lane ${esc(R.lane)}` : ''}</b> <span class="m">${R.held ? `held by ${esc(R.holder || 'unknown')}` : 'free'}</span>${R.purpose ? `<div class="s">for ${esc(R.purpose)}</div>` : ''}<div class="m">${R.sparks.length} vitest${R.queue.length ? ` · next ${R.queue.map(q => esc(q.name)).join(', ')}` : ''}</div>`;
    else return;
    tip.style.display = 'block'; tip.style.left = Math.min(mx + 14, W - 320) + 'px'; tip.style.top = Math.min(my - 70, H - 120) + 'px'; });
  drawNodes = (draw => (time, now) => { drawFilaments(); drawBelts(time); drawHarbour(time); draw(time, now);
    const per = {}; for (const n of sessions.values()) if (n.kind === 'subagent' && n.vis > 0) per[n.repo] = (per[n.repo] || 0) + 1; // the most subagents any cloud has drawn since load
    L.frames = (L.frames || 0) + 1; L.peakSubs = L.peakSubs || {}; for (const [k, c] of Object.entries(per)) L.peakSubs[k] = Math.max(L.peakSubs[k] || 0, c);
    const locked = [...new Set(laneList(liveBox || {}).map(l => l.held && l.holder).filter(Boolean))].map(who => sessions.get(who)).filter(n => n && n.vis >= 0.05); // every lane holder, once
    L.locksOn = locked.map(n => n.name); L.lockOn = L.locksOn[0] || null;
    for (const n of locked) { const r = (n.name === SUN ? 16 : n.role === 'builder' ? 9 : 8) * STAR, x = n.x + r + 6, y = n.y - r - 14;
      ctx.save(); ctx.globalAlpha = 0.95; ctx.shadowColor = '#ffb74d'; ctx.shadowBlur = 10; ctx.strokeStyle = ctx.fillStyle = '#ffb74d'; ctx.lineWidth = 2.5; // lit even when the holder is idle
      ctx.beginPath(); ctx.arc(x + 8, y + 7, 5.5, Math.PI, 0); ctx.stroke(); ctx.beginPath(); ctx.roundRect(x, y + 7, 16, 12, 2); ctx.fill(); ctx.restore(); } })(drawNodes);
  stepLayout = (step => dt => {
    for (const k of Object.keys(anchors)) { const shown = Object.keys(REPOS).includes(k), g = goal[k];
      if (shown && g) { anchors[k].x += (g.x - anchors[k].x) * 0.03; anchors[k].y += (g.y - anchors[k].y) * 0.03; }
      cloudFade[k] = Math.max(0, Math.min(1, (cloudFade[k] ?? 0) + (shown ? CLOUD_FADE : -CLOUD_FADE)));
      if (!shown && cloudFade[k] === 0) { delete anchors[k]; delete captions[k]; delete capState[k]; delete goal[k]; delete cloudFade[k]; } }
    step(dt);
    const fam = new Map(); // repo → nodes
    for (const n of sessions.values()) { if (n.name === SUN || n.death) continue; const root = n.kind === 'subagent' && n.parent ? sessions.get(n.parent) : n;
      if (!root || root.name === SUN) continue; const k = root.repo; if (!anchors[k]) continue; (fam.get(k) || fam.set(k, []).get(k)).push(n); }
    for (const [k, ns] of fam) { const an = anchors[k], cx = ns.reduce((t, n) => t + n.x, 0) / ns.length, cy = ns.reduce((t, n) => t + n.y, 0) / ns.length;
      const dx = (an.x - cx) * 0.06, dy = (an.y - cy) * 0.06; for (const n of ns) { n.x += dx; n.y += dy; } } })(stepLayout);
  open();
  setInterval(() => { if (!buffering) hydrate(); }, 10000);
  let lastEdges = [0, 0]; // the panel and the dock grow (runner rows, alerts): re-place the clouds when an edge moves
  setInterval(() => { capSubagents(); hideEmptyRepos(); const e = [panelsBottom(), dockBottom()];
    if (e.some((v, i) => Math.abs(v - lastEdges[i]) > 10)) { lastEdges = e; layoutAnchors(); } }, 1000);
  renderLegend();
}
if (!DEMO) connectLive();
document.head.append(Object.assign(document.createElement('script'), { src: 'nav.js' })); // the view switch, shared with ci.html
// live:end
