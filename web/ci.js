// The CI timeline: the box's lanes, queue, pushes, runners and processor over time, drawn from the watcher.
// Every name reaches the page as text (textContent, setAttribute on title), never as markup: no innerHTML anywhere.
import {
  AFTER_MS,
  answers,
  barDetail,
  BEFORE_MS,
  boxHistory,
  CARD_IDS,
  ciSummary,
  cpuSummary,
  dropCard,
  lockSummary,
  moveCard,
  pushSummary,
  readCardPrefs,
  testSummary,
  cpuRuns,
  diskReading,
  fleetChip,
  fleetDown,
  isDown,
  keepLabels,
  nearestRect,
  outageLabel,
  textPx,
  onlineLabel,
  fleetJobs,
  fleetOfRunner,
  inLineDuring,
  laneCountChanges,
  laneTracks,
  ownerColour,
  packRows,
  pct,
  plan,
  moneyCard,
  powerCard,
  pushLanes,
  wattsTop,
} from './ci-model.mjs';

const FG = /** @type {any} */ (window).FG; // web/key.js: fetch and EventSource with the access key
// `?widget`: the desktop widget's strip (widget/main.swift). The chart fits the strip's width instead of scrolling sideways.
const WIDGET = new URLSearchParams(location.search).has('widget');
document.documentElement.classList.toggle('widget', WIDGET);
const NEED_KEY = 'needs its key: open the link FleetGalaxy printed at start (…/#t=…) once in this browser';

// The clock and the orchestrator's name come from config/settings.json, through /api/state; until it answers, the
// browser's own zone and a plain description.
let TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
let ORCH = 'the orchestrator';
const zoneName = (/** @type {number} */ t) =>
  new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'short' }).formatToParts(t).find((p) => p.type === 'timeZoneName')?.value || '';
const fmtTime = (/** @type {number} */ t) =>
  new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ });
const fmtHour = (/** @type {number} */ t) =>
  new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', timeZone: TZ }).replace(':00', '');

/** One element. Text children become text nodes; `style` takes custom properties; `title` and `class` are attributes. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'style') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, String(val));
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const who = (/** @type {string} */ name) => h('span', { class: 'who', style: { '--oc': ownerColour(name) } }, name);

/**
 * A filled line over the time axis, for the processor and power cards.
 * @param {string} label what it shows, for a screen reader @param {[number, number][][]} runs from cpuRuns
 * @param {string} rgb its colour, "r,g,b" @param {number} [mark] a dashed line across it, 0 (top) to 100
 */
function graph(label, runs, rgb, mark) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 240 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const line = (attrs) => {
    const el = document.createElementNS(NS, attrs.d ? 'path' : 'line');
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    el.setAttribute('vector-effect', 'non-scaling-stroke');
    return el;
  };
  if (mark !== undefined) svg.append(line({ x1: 0, x2: 240, y1: mark, y2: mark, stroke: 'rgba(255,183,77,.55)', 'stroke-dasharray': '3 3' }));
  for (const pts of runs) {
    if (pts.length < 2) continue;
    const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(1)}`).join(' ');
    svg.append(line({ d: `${d} L${pts.at(-1)[0].toFixed(2)} 100 L${pts[0][0].toFixed(2)} 100 Z`, fill: `rgba(${rgb},.18)`, stroke: 'none' }));
    svg.append(line({ d, fill: 'none', stroke: `rgb(${rgb})`, 'stroke-width': 2 }));
  }
  return svg;
}

const S = {
  state: /** @type {any} */ (null),
  box: /** @type {any[]} */ ([]),
  runner: /** @type {any[]} */ ([]),
  health: /** @type {any[]} */ ([]),
  push: /** @type {any[]} */ ([]),
  cpu: /** @type {any[]} */ ([]),
  power: /** @type {any[]} */ ([]),
  disk: /** @type {ReturnType<typeof diskReading>} */ (null),
  live: false,
};
window.__ci = Object.assign(S, { growSmoothly }); // for the e2e test

// The cards' order and which are collapsed, kept in this browser. Storage may be off: then they
// last as long as the page.
const PREFS_KEY = 'fleetgalaxy.ci.cards';
const prefs = readCardPrefs((() => {
  try {
    return localStorage.getItem(PREFS_KEY);
  } catch {
    return null;
  }
})(), CARD_IDS);
function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage off: the order holds until the page reloads */
  }
}
/** @type {{kind: string, pointerId: number, y0: number, card: HTMLElement, before: string | null | undefined} | null} */
let drag = null;
let quietUntil = 0; // the redraw holds off until a moved card has glided into place

async function refreshState() {
  try {
    const r = await FG.fetch('/api/state', { cache: 'no-store' });
    if (r.status === 401) {
      setConn(NEED_KEY, true);
      return;
    }
    S.state = await r.json();
    if (S.state.settings?.timeZone) TZ = S.state.settings.timeZone;
    if (S.state.settings?.orchestrator) ORCH = S.state.settings.orchestrator;
  } catch {
    setConn('state unavailable', true);
  }
}
/** The samples behind a graph: the new ones since the last fetch, kept as far back as the axis goes. @param {'cpu' | 'power'} kind */
async function refreshSamples(kind) {
  const kept = S[kind];
  const since = kept.at(-1)?.ts || Date.now() - BEFORE_MS;
  try {
    const rows = await (await FG.fetch(`/api/${kind}?since=${since}`, { cache: 'no-store' })).json();
    if (Array.isArray(rows)) kept.push(...rows.filter((r) => r.ts > since));
  } catch {
    /* the plot keeps what it has */
  }
  const cut = Date.now() - BEFORE_MS;
  while (kept.length && kept[0].ts < cut) kept.shift();
}
async function refreshDisk() {
  try {
    S.disk = diskReading(await (await FG.fetch('/api/disk', { cache: 'no-store' })).json());
  } catch {
    S.disk = null;
  }
}
function setConn(text, bad = false) {
  const c = document.getElementById('conn');
  c.textContent = text;
  c.className = bad ? 'bad' : '';
}

function connect() {
  const es = FG.events(`/events?since=${Date.now() - BEFORE_MS}&limit=20000`);
  es.onmessage = (m) => {
    let ev;
    try {
      ev = JSON.parse(m.data);
    } catch {
      return;
    }
    const list = { box: S.box, runner: S.runner, fleet_health: S.health, push: S.push }[ev.type];
    if (list) list.push(ev);
    const now = ['box', 'push', 'fleet_health', 'needs_input', 'input_cleared'].includes(ev.type);
    if (S.live && now) refreshState().then(render);
  };
  es.addEventListener('live', () => {
    S.live = true;
    setConn('live');
    render();
  });
  // in the desktop widget a lost server is the app's to find again: it checks whose process holds the port before the
  // page, and the key with it, goes back there
  const app = (WIDGET && /** @type {any} */ (window).webkit?.messageHandlers?.offline) || null;
  es.onerror = () => {
    if (app) es.close();
    if (app && S.live) return app.postMessage(null);
    setConn('reconnecting…', true);
    // a refused key is not a blip: stop retrying and say how to fix it
    FG.fetch('/api/health', { cache: 'no-store' }).then(
      (/** @type {Response} */ r) => {
        if (r.status !== 401) return app?.postMessage(null);
        es.close();
        setConn(NEED_KEY, true);
      },
      () => app?.postMessage(null),
    );
  };
}

function lane(label, sub, bad, track) {
  return h('div', { class: 'lane' }, h('div', { class: `l${bad ? ' bad' : ''}` }, label, sub ? h('small', {}, sub) : null), track);
}
/** Every bar drawn by the last render, by its stable key (`data-k`): what its detail panel shows. */
let bars = /** @type {Map<string, any>} */ (new Map());
/**
 * One bar: a real button, so a click, Enter or Space opens its detail panel. `bar` is the item (kind, from, to, …) and
 * its stable key, so the panel and the focus survive the redraw every second.
 */
function blk(cls, a, w, text, title, oc, extra, bar) {
  bars.set(bar.key, bar);
  return h(
    'button',
    {
      type: 'button',
      class: `blk ${cls}`,
      title,
      'aria-label': title,
      'aria-haspopup': 'dialog',
      'data-k': bar.key,
      style: { '--a': `${a}%`, '--w': `${w}%`, ...(oc ? { '--oc': oc } : {}), ...(extra || {}) },
    },
    text,
  );
}
/**
 * A track whose bars never paint over each other: bars that overlap in time go to sub-rows (packRows), and a bar
 * reserves at least the width it is drawn at (BAR_MIN_PX), so no label ever runs under another.
 * @param {{from: number, to: number, args: any[]}[]} items blk's arguments, less the row @param {number} minSpan
 */
function stackTrack(items, minSpan) {
  const rows = packRows(items, minSpan);
  const n = rows.reduce((m, r) => Math.max(m, r + 1), 1);
  return h(
    'div',
    { class: 'track stack', style: { 'block-size': `${n * 24 + 2}px` } },
    ...items.map((it, i) => {
      const [cls, a, w, text, title, oc, extra, bar] = it.args;
      return blk(cls, a, w, text, title, oc, { ...(extra || {}), '--row': rows[i] }, bar);
    }),
  );
}
const BAR_MIN_PX = 7.5; // what a bar reserves at least: its CSS minimum width (6px) and a little air
const NARROW_PX = 630; // the narrowest a track draws: the chart's 820px less its 190px labels
const JOB_MIN_PX = 6; // a job line draws at least 3px wide; packed as 6 so two never touch
const JOB_TOP = 8; // the first job row's top, px, and the pitch between rows (a 4px line, a 2px gap): ci.css agrees
const JOB_PITCH = 6;
const RAIL_PITCH = 36; // a push row: the words above a going rail, then the 24px rail and its 18px marker
const MARK_PX = 14; // how far a rail's marker reaches past its end, with a little air
/** A track's width as drawn now, in px: how much room a bar has for words. */
function trackPx() {
  const c = chartEl();
  const lbl = Number.parseFloat(getComputedStyle(c).getPropertyValue('--lbl')) || 190;
  return Math.max(WIDGET ? 100 : NARROW_PX, c.clientWidth - lbl);
}
/** The width that packing works to: the narrowest a track can be, so a resize never re-packs; in the widget, its width now. */
const packPx = () => (WIDGET ? trackPx() : NARROW_PX);

function render() {
  const st = S.state;
  if (!st) return;
  const now = Date.now();
  const start = now - BEFORE_MS;
  const end = now + AFTER_MS;
  const P = (/** @type {number} */ t) => pct(t, start, end);
  const W = (/** @type {number} */ a, /** @type {number} */ b) => Math.max(0, P(b) - P(a));
  const minSpan = (end - start) * (BAR_MIN_PX / packPx());
  bars = new Map();
  const repoOf = (/** @type {string} */ name) => (st.sessions || []).find((/** @type {any} */ s) => s.name === name)?.repo;
  renderWaiting(st.sessions || [], now);
  // In line but stuck at a prompt only the user can answer: cannot take a lane until they do (the watcher's free-wait rule).
  const stuck = new Set((st.sessions || []).filter((s) => s.alive && (s.status === 'waiting' || s.needsInput)).map((s) => s.name));
  const box = st.box || {};
  const health = st.fleet?.health || {};
  const cpuNow = S.cpu.at(-1) || st.cpu;

  document.getElementById('clock').textContent =
    `${new Date(now).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', timeZone: TZ })} · ${fmtTime(now)} ${zoneName(now)} · showing ${fmtTime(start)} to ${fmtTime(end)}`;

  const ans = answers({ box, health, cpu: cpuNow, relay: st.relay, now, fmtTime, orchestrator: ORCH, timeZone: TZ });
  document.getElementById('guards').replaceChildren(
    ...ans.guards.map((g) =>
      g.watcherPrompt
        ? h(
            'button',
            { type: 'button', class: `g ${g.level} act`, 'aria-haspopup': 'dialog', title: 'Copy the prompt that makes a session the watcher', 'data-prompt': g.watcherPrompt },
            g.text,
          )
        : h('span', { class: `g${g.level === 'ok' ? '' : ` ${g.level}`}` }, g.text),
    ),
  );

  // the answer cards
  const cash = moneyCard({ power: st.power, ciMinutes: st.ciMinutes, settings: st.settings, now });
  const moneyLine = (/** @type {import('./ci-model.mjs').MoneyLine} */ l) =>
    h('div', { class: `v ln${l.amount ? '' : ' dim'}`, title: l.title }, l.amount ? h('b', {}, l.amount) : null, h('span', { class: 's' }, l.amount ? ` ${l.note}` : l.note));
  const moneyEl = h('div', { class: 'panel', 'data-card': 'money' }, h('h2', {}, 'Money'), moneyLine(cash.power), moneyLine(cash.saved));
  const boxCard = h(
    'div',
    { class: `panel${ans.lanes.some((l) => l.bad) ? ' bad' : ''}`, 'data-card': 'box' },
    h('h2', {}, 'Test box'),
    ...ans.lanes.map((l) =>
      h(
        'div',
        {
          class: `v ln lane${l.lane}${l.warn ? ' warn' : ''}${l.calm ? ' calm' : ''}`,
          title: `Lane ${l.lane} ${l.who ? `${l.who} ${l.line}` : l.line}`,
        },
        `Lane ${l.lane} `,
        l.who ? who(l.who) : null,
        h('span', { class: 's' }, l.who ? ` ${l.line}` : l.line),
      ),
    ),
  );
  const nextCard = h(
    'div',
    { class: 'panel', 'data-card': 'next' },
    h('h2', {}, 'Next up'),
    ans.next.length
      ? h('div', { class: 'v' }, who(ans.next[0].who), stuck.has(ans.next[0].who) ? h('span', { class: 'stuck' }, ' blocked at a prompt') : null)
      : h('div', { class: 'v dim' }, 'nobody in line'),
    ans.next.length
      ? h(
          'div',
          { class: 's', title: ans.next.map((n) => n.who).join(', ') },
          `~${fmtTime(ans.next[0].at)}${ans.next[0].guess ? ' (no estimate)' : ''}${ans.next.length > 1 ? ` · then ${ans.next.slice(1).map((n) => (stuck.has(n.who) ? `${n.who} (blocked)` : n.who)).join(', ')}` : ''}`,
        )
      : null,
  );
  const c = ans.cpu;
  const cpuCard = h(
    'div',
    { class: 'panel', 'data-card': 'cpu' },
    h('h2', {}, 'Processor'),
    c ? h('div', { class: 'v' }, h('b', {}, c.busy.toFixed(1)), ` of ${c.cores} cores · `, h('b', {}, `${c.pct}%`)) : h('div', { class: 'v dim' }, 'no sample yet'),
    c?.load?.length ? h('div', { class: 's' }, `load avg ${c.load.map((x) => x.toFixed(1)).join(' / ')}`) : null,
  );
  const ciCard = h(
    'div',
    { class: `panel${ans.ci.bad ? ' bad' : ''}`, 'data-card': 'ci' },
    h('h2', {}, 'CI'),
    h('div', { class: 'v', title: ans.ci.line }, ans.ci.line),
    h('div', { class: 's', title: ans.ci.detail }, ans.ci.detail),
  );
  const d = S.disk;
  const bar = /** @type {HTMLProgressElement} */ (h('progress', { max: '1', 'aria-label': 'share of the disk free' }));
  bar.value = d ? d.share : 0;
  const diskCard = h(
    'div',
    { class: `panel${d && d.level !== 'ok' ? ` ${d.level}` : ''}${d ? '' : ' bad'}`, 'data-card': 'disk' },
    h('h2', {}, 'Disk'),
    d ? h('div', { class: 'v' }, h('b', {}, `${d.free} GB`), ' free') : h('div', { class: 'v' }, 'unavailable'),
    bar,
    h('div', { class: 's', title: `under 30 GB free, heavy runs stop and ${ORCH} is told` }, d ? `of ${d.total} GB · stop under 30` : 'no reading'),
  );
  const answer = /** @type {HTMLElement} */ (document.getElementById('answer'));
  answer.style.setProperty('--rows', String(Math.max(2, ans.lanes.length)));
  answer.replaceChildren(moneyEl, boxCard, nextCard, cpuCard, ciCard, diskCard);

  // push in flight
  const flying = st.pushes?.flying || [];
  // always shown, so the timeline below never jumps when a push lands; the rows ease in and out
  const fly = /** @type {HTMLElement} */ (document.getElementById('flyRows'));
  growSmoothly(fly, () =>
    fly.replaceChildren(
      ...(flying.length
        ? flying.map((p) =>
            h(
              'span',
              { class: 'head' },
              who(p.session || 'unknown session'),
              ' → ',
              h('b', {}, p.dock || '?'),
              ` · ${p.branch || '?'} · approach ${p.approach || 1}${p.steps?.length ? ` · at ${p.steps.at(-1)}` : ''} · ${Math.round((now - p.startedAt) / 60_000)} min`,
            ),
          )
        : [h('span', { class: 'head dim' }, 'none in flight')]),
    ),
  );

  // the chart: an axis, then one card per section (test box, shared locks, runner fleets, pushes), then the processor
  const rows = [];
  const hours = [];
  for (let t = Math.ceil(start / 3600_000) * 3600_000; t < end; t += 3600_000) hours.push(t);
  const tpx = trackPx();
  const changes = laneCountChanges(S.box, box, now).filter((c) => c.at >= start);
  // NOW and the lane-count marks share a line above the hours: a mark that would touch another is drawn without words
  const marks = [
    { at: now, text: `NOW ${fmtTime(now)}`, cls: 'nowlbl', title: null },
    ...changes.map((c) => ({ at: c.at, text: `${c.from} → ${c.to} lanes`, cls: 'chglbl', title: `${c.from} → ${c.to} lanes at ${fmtTime(c.at)}` })),
  ];
  const keep = keepLabels(marks.map((m) => ({ x: (P(m.at) / 100) * tpx, w: textPx(m.text) })));
  rows.push(
    h(
      'div',
      { class: 'axis', 'aria-hidden': 'true' },
      h('span'),
      h(
        'div',
        { class: 'hours' },
        ...hours.map((t) => h('span', { class: 'hr', style: { '--a': `${P(t)}%` } }, fmtHour(t))),
        ...marks.map((m, i) => h('span', { class: m.cls, title: m.title, style: { '--a': `${P(m.at)}%` } }, keep[i] ? m.text : '')),
      ),
    ),
  );
  /** The hour lines, the past shading and the NOW line behind one card's lanes; the lane-count lines in the test box's. */
  const grid = (/** @type {boolean} */ withChanges) =>
    h(
      'div',
      { class: 'overlay', 'aria-hidden': 'true' },
      h('div', { class: 'past', style: { '--a': `${P(now)}%` } }),
      ...hours.map((t) => h('div', { class: 'hr', style: { '--a': `${P(t)}%` } })),
      // when the number of lanes changed: a line down the test box, "2 → 3 lanes" on the axis
      ...(withChanges ? changes.map((c) => h('div', { class: 'lanes-changed', style: { '--a': `${P(c.at)}%` } })) : []),
      h('div', { class: 'now', style: { '--a': `${P(now)}%` } }),
    );
  /**
   * One section's card: a coloured edge and tint, a drag handle, a disclosure button with its icon and title, a line
   * on what it is (its one-line state instead while collapsed), and up / down buttons. Built once all are known, in
   * the saved order, so the first and last can say they cannot go further.
   * @type {Map<string, {icon: string, title: string, what: string, stat: any, summary: string, body: any[]}>}
   */
  const defs = new Map();
  /** @param {string} kind @param {number} i @param {number} n */
  const card = (kind, i, n) => {
    const { icon, title, what, stat, summary, body } = /** @type {any} */ (defs.get(kind));
    const closed = prefs.collapsed.includes(kind);
    return h(
      'section',
      { class: `sec ${kind}${closed ? ' closed' : ''}`, 'data-card': kind, 'aria-labelledby': `sec-${kind}` },
      h(
        'header',
        { class: 'sechead' },
        h(
          'button',
          { type: 'button', class: 'grip', 'data-k': `card|${kind}|grip`, 'aria-label': `Reorder ${title}: drag, or press the up and down arrow keys`, title: 'Drag to move, or press ↑ ↓' },
          '⠿',
        ),
        h(
          'h3',
          { id: `sec-${kind}` },
          h(
            'button',
            { type: 'button', class: 'disc', 'data-k': `card|${kind}|disc`, 'aria-expanded': String(!closed), 'aria-controls': `body-${kind}` },
            h('span', { class: 'ico', 'aria-hidden': 'true' }, icon),
            h('span', { class: 'ttl' }, title),
          ),
        ),
        closed ? h('span', { class: 'sum' }, summary) : h('p', {}, what),
        !closed && stat ? h('span', { class: 'stat' }, stat) : null,
        h(
          'span',
          { class: 'moves' },
          h('button', { type: 'button', class: 'mv', 'data-k': `card|${kind}|up`, 'data-step': '-1', 'aria-label': `Move ${title} up`, 'aria-disabled': i === 0 ? 'true' : null }, '↑'),
          h('button', { type: 'button', class: 'mv', 'data-k': `card|${kind}|down`, 'data-step': '1', 'aria-label': `Move ${title} down`, 'aria-disabled': i === n - 1 ? 'true' : null }, '↓'),
        ),
      ),
      h('div', { class: 'secbody', id: `body-${kind}`, hidden: closed ? '' : null }, grid(kind === 'test'), ...body),
    );
  };

  // test box: every lane, past and planned, as chunky blocks in the holder's colour
  const testLanes = [];
  const hist = boxHistory(S.box, box, now);
  const planned = plan(box, now);
  const inLine = (box.queue?.length ? box.queue : box.next || []).length;
  // one track per lane, however many there are now, plus any lane since removed that still has past bars in view
  const tracks = laneTracks(hist, box);
  for (const { lane: n, removed } of tracks) {
    const l = removed ? null : (box.lanes || []).find((x) => x.lane === n);
    const sub = removed
      ? 'removed'
      : l?.held
      ? l.filesDisagreeSince
        ? 'held? the lock files disagree'
        : l.waitingOn
        ? `held · waiting on: ${l.waitingOn}`
        : `held · ${inLine} in line`
      : l?.waitingSince
        ? 'free while someone is in line'
        : l?.released
          ? `released, waiting for ${ORCH}`
          : 'free';
    /** @type {{from: number, to: number, args: any[]}[]} */
    const items = [];
    for (const b of hist[n] || []) {
      if (b.to < start) continue;
      const from = Math.max(b.from, start);
      const bar = { ...b, lane: n, key: `box|${n}|${b.kind}|${b.from}` };
      const until = b.open ? 'now' : fmtTime(b.to);
      if (b.kind === 'held') {
        const est = b.estimateMin ? b.from + b.estimateMin * 60_000 : 0;
        const title = `${b.who} ${fmtTime(b.from)}–${until}${est ? ` · estimate ~${fmtTime(est)}` : ''}`;
        items.push({ from, to: b.to, args: [b.open ? 'open' : '', P(from), W(from, b.to), b.who, title, ownerColour(b.who), null, { ...bar, repo: repoOf(b.who) }] });
      } else if (b.kind === 'free-wait') {
        const title = `free ${fmtTime(b.from)}–${until} while someone was in line`;
        items.push({ from, to: b.to, args: ['wait', P(from), W(from, b.to), 'free · in line', title, null, null, bar] });
      } else if (b.kind === 'released') {
        items.push({ from, to: b.to, args: ['rel', P(from), W(from, b.to), 'released', `released by ${b.who} ${fmtTime(b.from)}, waiting for ${ORCH}`, null, null, bar] });
      }
    }
    (planned[n] || []).forEach((b, i) => {
      const title = `${b.who} ~${fmtTime(b.from)}–${fmtTime(b.to)}${b.guess ? ' (no estimate)' : ''}`;
      const bar = { ...b, kind: 'plan', lane: n, open: false, repo: repoOf(b.who), key: `plan|${n}|${i}|${b.who}` };
      items.push({ from: b.from, to: Math.min(b.to, end), args: ['plan', P(b.from), W(b.from, Math.min(b.to, end)), b.who, title, ownerColour(b.who), null, bar] });
    });
    const track = items.length ? stackTrack(items, minSpan) : h('div', { class: 'track' }, h('span', { class: 'free' }, 'free'));
    testLanes.push(lane(`Lane ${n}`, sub, !!l?.waitingSince || l?.stale === 'bad' || !!l?.filesDisagreeSince, track));
  }
  const live = tracks.filter((t) => !t.removed);
  const heldNow = live.filter((t) => (box.lanes || []).some((x) => x.lane === t.lane && x.held)).length;
  defs.set('test', {
    icon: '🧪',
    title: 'Test box',
    what: `${live.length} lane${live.length === 1 ? '' : 's'} on this machine that sessions book to run test suites`,
    stat: null,
    summary: testSummary({ held: heldNow, free: live.length - heldNow, inLine }),
    body: testLanes,
  });

  // shared locks: env lanes held or frozen, and held browser surfaces, as small grey pills
  const locks = [];
  for (const e of st.envs?.lanes || [])
  {
    const holder = typeof e.lock === 'string' ? e.lock : e.lock?.holder; // a name, or an older {holder, since}
    if (holder || e.frozen)
      locks.push({ label: `${e.app} ${e.env}`, who: holder || null, since: Date.parse(e.lock?.since || '') || now, frozen: e.frozen });
  }
  for (const s of st.surfaces || [])
    if (s.session) locks.push({ label: `Shared browser · ${s.name || s.kind}`, who: s.session, since: s.since || now, frozen: false });
  if (locks.length)
    defs.set('locks', {
      icon: '🔒',
      title: 'Shared locks',
      what: 'one-holder resources: environments and the shared browser',
      stat: null,
      summary: lockSummary(locks),
      body: locks.map((k) => {
        const from = Math.max(k.since, start);
        const text = k.who || 'frozen';
        const bar = { kind: 'lock', label: k.label, who: k.who, frozen: k.frozen, from: k.since, to: now, open: true, key: `lock|${k.label}` };
        return lane(
          k.label,
          k.who || (k.frozen ? 'frozen' : ''),
          false,
          h('div', { class: 'track' }, blk('lock', P(from), W(from, now), h('span', { class: 'pill' }, text), `${text} since ${fmtTime(k.since)}`, null, { '--tw': `${Math.ceil(textPx(text) + 16)}px` }, bar)),
        );
      }),
    });

  // runner fleets, one lane per repo: each job a thin line, packed into rows; under them the fleet's capacity gauge,
  // red where it was offline or had runs queued with none online
  const fleetLanes = [];
  const jobs = fleetJobs(S.runner, st.fleet?.runners || [], now);
  const down = fleetDown(S.health, health, now);
  const fleets = new Map(Object.entries(health).map(([repo, hh]) => [hh.fleet, { repo, h: hh }]));
  for (const r of st.fleet?.runners || []) {
    const f = r.fleet || fleetOfRunner(r.name);
    if (!fleets.has(f)) fleets.set(f, { repo: r.repo || f, h: null });
  }
  const minJob = (end - start) * (JOB_MIN_PX / packPx());
  for (const [f, { repo, h: hh }] of fleets) {
    const spells = (down[repo] || []).filter((d) => d.to >= start);
    const chip = fleetChip(hh, spells);
    const sub = [
      hh ? `${f} · ${onlineLabel(hh)}${hh.queued ? ` · ${hh.queued} queued` : ''} ` : `${f} `,
      h('span', { class: `chip ${chip.level}` }, chip.text),
    ];
    const kids = [h('div', { class: 'gauge', 'aria-hidden': 'true' })];
    let tagged = false;
    for (const d of spells) {
      const from = Math.max(d.from, start);
      const words = outageLabel(d, (W(from, d.to) / 100) * tpx);
      tagged ||= !!words;
      const what = d.noRunner ? 'queued with no runner online' : 'runners offline';
      kids.push(
        blk(
          `down hit${words ? ' tagged' : ''}`,
          P(from),
          W(from, d.to),
          words ? h('span', { class: 'otag' }, words) : '',
          `${what} ${fmtTime(d.from)}–${d.open ? 'now' : fmtTime(d.to)}`,
          null,
          null,
          { ...d, kind: 'down', repo, key: `down|${repo}|${d.from}` },
        ),
      );
    }
    // drawn from the axis's start at the earliest; the bar keeps its real start, for its key and its detail panel
    const js = (jobs[f] || []).filter((j) => j.to >= start);
    const jr = packRows(js.map((j) => ({ from: Math.max(j.from, start), to: j.to })), minJob);
    const used = jr.reduce((m, r) => Math.max(m, r + 1), 0);
    js.forEach((j, i) =>
      kids.push(
        blk(
          `job hit${j.open ? ' open' : ''}`,
          P(Math.max(j.from, start)),
          W(Math.max(j.from, start), j.to),
          '',
          `${j.runner} · ${j.job}${j.branch ? ` · ${j.branch}` : ''} · ${fmtTime(j.from)}–${j.open ? 'now' : fmtTime(j.to)}`,
          null,
          { '--row': jr[i] },
          { ...j, kind: 'job', repo, key: `job|${j.runner}|${j.from}` },
        ),
      ),
    );
    if (kids.length === 1) kids.push(h('span', { class: 'free' }, 'idle · no runs in view'));
    // job rows from the top, then a strip for the outage words if any, then the gauge along the bottom
    const ht = Math.max(30, JOB_TOP + used * JOB_PITCH + (tagged ? 18 : 4) + 12);
    fleetLanes.push(lane(repo, sub, isDown(hh), h('div', { class: 'track fleet', style: { 'block-size': `${ht}px` } }, ...kids)));
  }
  defs.set('ci', {
    icon: '⚙️',
    title: 'Local CI runners',
    what: "GitHub Actions jobs on this machine's runners · thin line = one job",
    stat: null,
    summary: ciSummary([...fleets.values()].map((x) => ({ down: (down[x.repo] || []).some((d) => d.open) }))),
    body: fleetLanes,
  });

  // pushes: one lane per session → dock · branch; each push a thin rail ending in its outcome, ● docked or ✕ turned
  // back; one still going is a dashed rail with what it is at written above it
  const pl = pushLanes(st.pushes, S.push, now).filter((x) => x.pushes.some((p) => p.to >= start));
  if (pl.length) {
    const pad = (end - start) * (MARK_PX / packPx()); // a marker overhangs its rail's end
    const minRail = (end - start) * (24 / packPx()); // and a rail is at least a 24px target
    const pushLanesDrawn = pl.map((x) => {
      const ps = x.pushes.filter((p) => p.to >= start);
      // a push that overlaps another (a still-flying approach beside its turned-back one) gets a row of its own
      const pr = packRows(ps.map((p) => ({ from: Math.max(p.from, start), to: p.to + pad })), minRail);
      const used = pr.reduce((m, r) => Math.max(m, r + 1), 1);
      const kidsP = ps.map((p, i) => {
        const a = P(Math.max(p.from, start));
        const w = W(Math.max(p.from, start), p.to);
        const outcome = p.open ? 'going' : p.outcome === 'docked' ? 'docked' : 'refused';
        const title = `approach ${p.approach} · ${p.sha || '?'} · ${fmtTime(p.from)}–${p.open ? 'now' : fmtTime(p.to)}${p.outcome ? ` · ${p.outcome}` : ''}${p.at ? ` at ${p.at}` : ''}`;
        const bar = { ...p, kind: 'push', who: x.who, dock: x.dock, branch: x.branch, key: `push|${x.who}|${x.dock}|${x.branch}|${p.from}|${p.approach}` };
        const inner = p.open
          ? h('span', { class: 'rtag' }, `approach ${p.approach}${p.at ? ` · ${p.at}` : ''}`)
          : h('span', { class: 'mark', 'aria-hidden': 'true' }, outcome === 'docked' ? '●' : '✕');
        // the words above a going rail may run past its end, up to the chart's edge
        return blk(`rail hit ${outcome}`, a, w, inner, title, null, { '--row': pr[i], '--room': `${((100 - a) / Math.max(w, 0.01)) * 100}%` }, bar);
      });
      return lane(x.who, `→ ${x.dock} · ${x.branch}`, false, h('div', { class: 'track rails', style: { 'block-size': `${used * RAIL_PITCH + 4}px` } }, ...kidsP));
    });
    const seen = pl.flatMap((x) => x.pushes.filter((p) => p.to >= start));
    defs.set('push', {
      icon: '🚀',
      title: 'Pushes',
      what: "each session's ship → dock run · ● docked  ✕ turned back  ┄ still going",
      stat: null,
      summary: pushSummary({
        open: seen.filter((p) => p.open).length,
        docked: seen.filter((p) => !p.open && p.outcome === 'docked').length,
        refused: seen.filter((p) => !p.open && p.outcome !== 'docked').length,
        hours: Math.round(BEFORE_MS / 3600_000),
      }),
      body: pushLanesDrawn,
    });
  }

  // the processor, its own card: runner CI and Docker builds load the machine but are not lanes
  const cores = cpuNow?.cores || 12;
  const ceiling = 12;
  const yCeil = 100 - (ceiling / cores) * 100;
  const svg = graph(
    `Cores busy over the last three hours; now ${cpuNow ? cpuNow.busy.toFixed(1) : '?'} of ${cores}`,
    cpuRuns(S.cpu, start, end, cores),
    '56,189,248',
    yCeil,
  );
  const cpuPlot = h(
      'div',
      { class: 'cpuplot' },
      h(
        'div',
        { class: 'l' },
        h('b', {}, cpuNow ? cpuNow.busy.toFixed(1) : '–'),
        ' cores',
        h('br'),
        h('span', { class: 'p' }, cpuNow ? `${cpuNow.pct}%` : '–'),
        ` of ${cores}`,
        h('br'),
        h('small', { class: 'dim' }, `${ceiling} = one suite's ceiling`),
      ),
      h(
        'div',
        { class: 'plot' },
        svg,
        h('span', { class: 'ylab left', style: { 'inset-block-start': '0%' } }, `${cores} · 100%`),
        h('span', { class: 'ylab left', style: { 'inset-block-start': `${yCeil}%`, color: '#ffb74d' } }, `${ceiling} · ${Math.round((ceiling / cores) * 100)}%`),
        h('span', { class: 'ylab left', style: { 'inset-block-start': '100%' } }, '0'),
      ),
    );
  defs.set('cpu', {
    icon: '🖥️',
    title: 'Processor',
    what: 'cores busy on this machine: test suites, runner jobs and builds all share them',
    stat: cpuNow ? `${cpuNow.busy.toFixed(1)} of ${cores} cores busy (${cpuNow.pct}%)` : null,
    summary: cpuSummary(cpuNow),
    body: [cpuPlot],
  });

  // what the machine draws and costs, on the same axis; a server older than this page sends none
  if (st.power) {
    const p = powerCard(st.power, st.settings?.powerRate, st.settings?.powerCurrency);
    const top = wattsTop(S.power);
    const runs = cpuRuns(S.power.map((r) => ({ ts: r.ts, busy: r.watts })), start, end, top);
    defs.set('power', {
      icon: '⚡',
      title: 'Power',
      what: 'what this machine draws, measured, and what that costs; screens and other gear are not in it',
      stat: p.summary,
      summary: p.summary,
      body: [
        st.power.status === 'unsupported'
          ? null
          : h(
              'div',
              { class: 'cpuplot' },
              h('div', { class: 'l' }, h('b', {}, p.now), p.perHour ? [h('br'), h('span', { class: 'p' }, p.perHour)] : null),
              h(
                'div',
                { class: 'plot' },
                graph(`Watts drawn over the last three hours; now ${p.now}`, runs, '250,204,21'),
                h('span', { class: 'ylab left', style: { 'inset-block-start': '0%' } }, `${top} W`),
                h('span', { class: 'ylab left', style: { 'inset-block-start': '100%' } }, '0'),
              ),
            ),
        h('dl', { class: 'facts' }, p.facts.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v)))),
      ],
    });
  }
  const shown = prefs.order.filter((k) => defs.has(k));
  rows.push(...shown.map((k, i) => card(k, i, shown.length)));
  if (drag || performance.now() < quietUntil) return; // a card is being dragged, or is still gliding to its new place
  // the chart is rebuilt every second: a focused bar or button is found again by its key, so Tab and Enter keep working
  const active = /** @type {HTMLElement | null} */ (document.activeElement);
  const focusKey = active && chartEl().contains(active) ? active.dataset.k : undefined;
  growSmoothly(chartEl(), () => chartEl().replaceChildren(...rows));
  if (focusKey) barEl(focusKey)?.focus({ preventScroll: true });
}

// Sessions waiting at a prompt, as the galaxy's dock shows them: a red card per session, a chime if Sam turned it
// on, the count in the tab title. Only the name, repo and how long: never the question, which can carry paths.
const waiting = /** @type {Map<string, {el: HTMLElement, since: number}>} */ (new Map());
window.__ci.waiting = waiting; // for the e2e test
const BASE_TITLE = document.title;
let chime = false;
/** @type {AudioContext | null} */
let audio = null;
function ping() { // the galaxy's soft two-note chime, built on demand so the page never autoplays
  try {
    audio = audio || new AudioContext();
    const a = audio;
    for (const [f, d] of [[660, 0], [990, 0.18]]) {
      const o = a.createOscillator(), g = a.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, a.currentTime + d);
      g.gain.exponentialRampToValueAtTime(0.08, a.currentTime + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + d + 0.6);
      o.connect(g).connect(a.destination);
      o.start(a.currentTime + d);
      o.stop(a.currentTime + d + 0.7);
    }
  } catch {
    /* no audio available */
  }
}
const ago = (/** @type {number} */ ms) => (ms < 60_000 ? 'just now' : `${Math.round(ms / 60_000)} min`);
function renderWaiting(/** @type {any[]} */ sessions, /** @type {number} */ now) {
  const want = new Map(sessions.filter((s) => s.alive && s.needsInput).map((s) => [s.name, s]));
  let arrived = false;
  for (const [name, s] of want) {
    let w = waiting.get(name);
    if (!w) {
      const el = h('div', { class: 'waitCard', 'data-name': name }, h('span', { class: 'bell', 'aria-hidden': 'true' }, '🔔'),
        h('b', {}, name), ' needs you', h('span', { class: 'meta' }));
      w = { el, since: now };
      waiting.set(name, w);
      document.getElementById('dock')?.append(el);
      arrived = true;
    }
    const meta = /** @type {HTMLElement} */ (w.el.querySelector('.meta'));
    meta.textContent = `${s.repo || 'no repo'} · waiting ${ago(now - w.since)}`;
  }
  for (const [name, w] of waiting) {
    if (want.has(name)) continue;
    waiting.delete(name);
    w.el.classList.add('leaving');
    if (calm.matches) w.el.remove();
    else setTimeout(() => w.el.remove(), 350);
  }
  const n = waiting.size;
  /** @type {HTMLElement} */ (document.getElementById('dockTitle')).hidden = !n;
  document.title = n ? `(${n}) waiting · ${BASE_TITLE}` : BASE_TITLE;
  if (arrived && chime) ping();
}
const chimeBtn = /** @type {HTMLButtonElement} */ (document.getElementById('chimeBtn'));
chimeBtn.onclick = () => {
  chime = !chime;
  chimeBtn.textContent = `chime: ${chime ? 'on' : 'off'}`;
  chimeBtn.setAttribute('aria-pressed', String(chime));
  if (chime) ping();
};

const chartEl = () => /** @type {HTMLElement} */ (document.getElementById('chart'));
const calm = matchMedia('(prefers-reduced-motion: reduce)');
/**
 * Redraw an element; when its height changes (a lane, fleet or push row comes or goes), ease from the old height to
 * the new one instead of jumping. A redraw mid-ease starts from wherever the ease had got to.
 * @param {HTMLElement} el @param {() => void} redraw
 */
function growSmoothly(el, redraw) {
  const from = el.getBoundingClientRect().height;
  for (const a of el.getAnimations()) a.cancel();
  redraw();
  const to = el.getBoundingClientRect().height;
  if (calm.matches || !from || Math.abs(to - from) < 1) return;
  el.style.overflowY = 'clip'; // clip, not hidden: no scroll container, so the sticky labels keep sticking
  const ease = el.animate([{ blockSize: `${from}px` }, { blockSize: `${to}px` }], { duration: 320, easing: 'cubic-bezier(.2,.7,.3,1)' });
  const done = () => {
    if (!el.getAnimations().length) el.style.overflowY = '';
  };
  ease.onfinish = done;
  ease.oncancel = done;
}

/** The bar or card button drawn now for a key; compared as data, never built into a selector. @param {string} key */
const barEl = (key) => /** @type {HTMLElement | undefined} */ ([...chartEl().querySelectorAll('[data-k]')].find((b) => /** @type {HTMLElement} */ (b).dataset.k === key));

// The detail panel: everything known about one bar, untruncated. A modal <dialog closedby="any">: Esc, a click outside
// or Close shuts it. Placed under the bar it came from (above it when there is no room), kept on screen.
const detail = /** @type {HTMLDialogElement} */ (document.getElementById('detail'));
let detailKey = '';
function openDetail(/** @type {HTMLElement} */ btn) {
  let bar = bars.get(btn.dataset.k || '');
  if (!bar) return;
  // who was in line: worked out on opening, not for every bar on every redraw
  if (bar.kind === 'free-wait') bar = { ...bar, waiting: inLineDuring(S.box, S.state?.box, bar.from, bar.open ? Date.now() : bar.to, Date.now()) };
  const d = barDetail(bar, { fmtTime, now: Date.now(), orchestrator: ORCH });
  /** @type {HTMLElement} */ (document.getElementById('detailH')).textContent = d.title;
  /** @type {HTMLElement} */ (document.getElementById('detailRows')).replaceChildren(...d.rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
  detailKey = bar.key;
  const r = btn.getBoundingClientRect();
  detail.showModal();
  const w = detail.offsetWidth;
  const ht = detail.offsetHeight;
  let y = r.bottom + 6;
  if (y + ht > innerHeight - 8) y = Math.max(8, r.top - ht - 6);
  detail.style.setProperty('--x', `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`);
  detail.style.setProperty('--y', `${y}px`);
}
chartEl().addEventListener('click', (e) => {
  let btn = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest?.('.blk[data-k]'));
  if (!btn) return;
  // a pointer press where thin bars' 24px hit areas overlap opens the bar drawn nearest it; Enter or Space (detail 0,
  // no pointer position) opens the focused one
  const track = btn.closest('.track');
  if (e.detail && track) {
    const near = /** @type {HTMLElement[]} */ ([...track.querySelectorAll('.blk[data-k]')]);
    const i = nearestRect(near.map((b) => b.getBoundingClientRect()), e.clientX, e.clientY);
    if (i >= 0) btn = near[i];
  }
  openDetail(btn);
});
// The card headers: collapse and expand, move up and down, and drag by the handle.
const cardsOf = () => /** @type {HTMLElement[]} */ ([...chartEl().querySelectorAll(':scope > section.sec')]);
const titleOf = (/** @type {string} */ kind) => chartEl().querySelector(`#sec-${kind} .ttl`)?.textContent || kind;
let sayTimer = 0;
/** Said politely, a little late: a move refocuses its button, and that announcement would swallow this one. */
function say(/** @type {string} */ text) {
  const el = /** @type {HTMLElement} */ (document.getElementById('cardsSay'));
  el.textContent = '';
  clearTimeout(sayTimer);
  sayTimer = window.setTimeout(() => {
    el.textContent = text;
  }, 500);
}
/**
 * Put the cards in a new order: saved, redrawn, and every card that moved glides from where it was (FLIP).
 * @param {string[]} order @param {string} kind the card that was moved @param {DOMRect} [from] where it was let go
 */
function reorder(order, kind, from) {
  const was = new Map(cardsOf().map((c) => [c.dataset.card, c.getBoundingClientRect()]));
  if (from) was.set(kind, from);
  const changed = order.join() !== prefs.order.join();
  prefs.order = order;
  savePrefs();
  quietUntil = 0;
  render();
  const moved = cardsOf().find((c) => c.dataset.card === kind);
  moved?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (!calm.matches) {
    quietUntil = performance.now() + 300;
    for (const c of cardsOf()) {
      const a = was.get(c.dataset.card);
      const dy = a ? a.top - c.getBoundingClientRect().top : 0;
      if (Math.abs(dy) >= 1) c.animate([{ translate: `0 ${dy}px` }, { translate: '0 0' }], { duration: 260, easing: 'cubic-bezier(.2,.7,.3,1)' });
    }
  }
  if (changed) {
    const shown = cardsOf().map((c) => c.dataset.card);
    say(`${titleOf(kind)} moved to place ${shown.indexOf(kind) + 1} of ${shown.length}`);
  }
}
/** One step up (-1) or down (+1), past the next card shown. @param {string} kind @param {-1 | 1} by */
function step(kind, by) {
  const shown = cardsOf().map((c) => /** @type {string} */ (c.dataset.card));
  const order = moveCard(prefs.order, kind, by, shown);
  if (order !== prefs.order) reorder(order, kind);
}
chartEl().addEventListener('click', (e) => {
  const t = /** @type {Element} */ (e.target);
  const kind = /** @type {HTMLElement | null} */ (t.closest?.('section.sec'))?.dataset.card;
  if (!kind) return;
  if (t.closest('.disc')) {
    prefs.collapsed = prefs.collapsed.includes(kind) ? prefs.collapsed.filter((k) => k !== kind) : [...prefs.collapsed, kind];
    savePrefs();
    quietUntil = 0;
    render();
  }
  const mv = /** @type {HTMLElement | null} */ (t.closest('.mv'));
  if (mv && mv.getAttribute('aria-disabled') !== 'true') step(kind, mv.dataset.step === '1' ? 1 : -1);
});
chartEl().addEventListener('keydown', (e) => {
  const grip = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest?.('.grip'));
  const kind = /** @type {HTMLElement | null} */ (grip?.closest('section.sec'))?.dataset.card;
  if (!kind) return;
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  e.preventDefault();
  step(kind, e.key === 'ArrowUp' ? -1 : 1);
});
// dragging by the handle: the card lifts and follows the pointer, a line marks where it will land, it moves on release
chartEl().addEventListener('pointerdown', (e) => {
  const grip = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest?.('.grip'));
  const card = /** @type {HTMLElement | null} */ (grip?.closest('section.sec'));
  if (!grip || !card || e.button !== 0 || drag) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  drag = { kind: /** @type {string} */ (card.dataset.card), pointerId: e.pointerId, y0: e.clientY, card, before: undefined };
  document.documentElement.classList.add('card-dragging');
  card.classList.add('lifted');
});
document.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  drag.card.style.translate = `0 ${e.clientY - drag.y0}px`;
  // where it lands: in front of the first other card whose middle is below the pointer, else at the end
  const others = cardsOf().filter((c) => c !== drag?.card);
  const next = others.find((c) => {
    const r = c.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2;
  });
  drag.before = next ? /** @type {string} */ (next.dataset.card) : null;
  const cards = cardsOf();
  const own = cards[cards.indexOf(drag.card) + 1];
  const chart = chartEl();
  if ((next || null) === (own || null)) {
    delete chart.dataset.drop; // its own place: no marker
    return;
  }
  const prev = next ? others[others.indexOf(next) - 1] : others.at(-1);
  const a = prev?.getBoundingClientRect();
  const b = next?.getBoundingClientRect();
  const y = a && b ? (a.bottom + b.top) / 2 : b ? b.top - 7 : /** @type {DOMRect} */ (a).bottom + 7;
  const r = /** @type {DOMRect} */ (a || b);
  chart.dataset.drop = '';
  chart.style.setProperty('--drop-x', `${r.left}px`);
  chart.style.setProperty('--drop-y', `${y}px`);
  chart.style.setProperty('--drop-w', `${r.width}px`);
});
/** Let go (commit) or cancel (Escape, a lost pointer): either way the card comes down where it belongs. @param {boolean} commit */
function endDrag(commit) {
  const d = drag;
  if (!d) return;
  drag = null;
  const at = d.card.getBoundingClientRect();
  d.card.style.translate = '';
  d.card.classList.remove('lifted');
  document.documentElement.classList.remove('card-dragging');
  delete chartEl().dataset.drop;
  if (commit && d.before !== undefined) reorder(dropCard(prefs.order, d.kind, d.before), d.kind, at);
  else {
    if (!commit) say(`Move of ${titleOf(d.kind)} cancelled`);
    reorder(prefs.order, d.kind, at);
  }
  barEl(`card|${d.kind}|grip`)?.focus({ preventScroll: true });
}
document.addEventListener('pointerup', (e) => {
  if (drag && e.pointerId === drag.pointerId) endDrag(true);
});
document.addEventListener('pointercancel', (e) => {
  if (drag && e.pointerId === drag.pointerId) endDrag(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drag) endDrag(false);
});
chartEl().addEventListener('lostpointercapture', () => {
  if (drag && !drag.card.isConnected) endDrag(false);
});

// the bar that opened it was likely redrawn while it was open: give focus back to the one drawn now
detail.addEventListener('close', () => barEl(detailKey)?.focus({ preventScroll: true }));
// light dismiss where `closedby` is missing (Safari): a press and release both outside the panel
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (/** @type {PointerEvent} */ e) => {
    const r = detail.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  detail.addEventListener('pointerdown', (e) => {
    pressedOutside = outside(e);
  });
  detail.addEventListener('pointerup', (e) => {
    if (pressedOutside && outside(e)) detail.close();
  });
}

await refreshState();
await Promise.all([refreshSamples('cpu'), refreshSamples('power')]);
await refreshDisk();
render();
connect();
setInterval(() => refreshState().then(render), 10_000);
setInterval(() => Promise.all([refreshSamples('cpu'), refreshSamples('power')]).then(render), 10_000);
setInterval(() => refreshDisk().then(render), 30_000);
setInterval(render, 1_000); // the NOW line and the clocks move

// "Watcher off": a click opens the prompt that makes one of the user's sessions the watcher, with a Copy button.
const watcherDlg = /** @type {HTMLDialogElement} */ (document.getElementById('watcher'));
document.getElementById('guards')?.addEventListener('click', (e) => {
  const b = /** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest?.('button[data-prompt]'));
  if (!b) return;
  /** @type {HTMLElement} */ (document.getElementById('watcherPrompt')).textContent = b.dataset.prompt || '';
  /** @type {HTMLElement} */ (document.getElementById('watcherCopied')).textContent = '';
  watcherDlg.showModal();
});
document.getElementById('watcherCopy')?.addEventListener('click', async () => {
  const out = /** @type {HTMLElement} */ (document.getElementById('watcherCopied'));
  try {
    await navigator.clipboard.writeText(document.getElementById('watcherPrompt')?.textContent || '');
    out.textContent = 'Copied. Paste it into the session that should watch.';
  } catch {
    out.textContent = 'Could not copy: select the text and copy it.';
  }
});
