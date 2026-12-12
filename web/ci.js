// The CI timeline: the box's lanes, queue, pushes, runners and processor over time, drawn from the watcher.
// Every name reaches the page as text (textContent, setAttribute on title), never as markup: no innerHTML anywhere.
import {
  AFTER_MS,
  answers,
  BEFORE_MS,
  boxHistory,
  cpuRuns,
  diskReading,
  fleetDown,
  fleetJobs,
  fleetOfRunner,
  laneCountChanges,
  laneTracks,
  ownerColour,
  pct,
  plan,
  pushLanes,
} from './ci-model.mjs';

const FG = /** @type {any} */ (window).FG; // web/key.js: fetch and EventSource with the access key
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

const S = {
  state: /** @type {any} */ (null),
  box: /** @type {any[]} */ ([]),
  runner: /** @type {any[]} */ ([]),
  health: /** @type {any[]} */ ([]),
  push: /** @type {any[]} */ ([]),
  cpu: /** @type {any[]} */ ([]),
  disk: /** @type {ReturnType<typeof diskReading>} */ (null),
  live: false,
};
window.__ci = Object.assign(S, { growSmoothly }); // for the e2e test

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
async function refreshCpu() {
  const since = S.cpu.at(-1)?.ts || Date.now() - BEFORE_MS;
  try {
    const rows = await (await FG.fetch(`/api/cpu?since=${since}`, { cache: 'no-store' })).json();
    if (Array.isArray(rows)) S.cpu.push(...rows.filter((r) => r.ts > since));
  } catch {
    /* the plot keeps what it has */
  }
  const cut = Date.now() - BEFORE_MS;
  while (S.cpu.length && S.cpu[0].ts < cut) S.cpu.shift();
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
  es.onerror = () => {
    setConn('reconnecting…', true);
    // a refused key is not a blip: stop retrying and say how to fix it
    FG.fetch('/api/health', { cache: 'no-store' }).then(
      (/** @type {Response} */ r) => {
        if (r.status !== 401) return;
        es.close();
        setConn(NEED_KEY, true);
      },
      () => {},
    );
  };
}

function lane(label, sub, bad, track) {
  return h('div', { class: 'lane' }, h('div', { class: `l${bad ? ' bad' : ''}` }, label, sub ? h('small', {}, sub) : null), track);
}
function blk(cls, a, w, text, title, oc, extra = {}) {
  return h('div', { class: `blk ${cls}`, title, style: { '--a': `${a}%`, '--w': `${w}%`, ...(oc ? { '--oc': oc } : {}), ...extra } }, text);
}

function render() {
  const st = S.state;
  if (!st) return;
  const now = Date.now();
  const start = now - BEFORE_MS;
  const end = now + AFTER_MS;
  const P = (/** @type {number} */ t) => pct(t, start, end);
  const W = (/** @type {number} */ a, /** @type {number} */ b) => Math.max(0, P(b) - P(a));
  renderWaiting(st.sessions || [], now);
  // In line but stuck at a prompt only the user can answer: cannot take a lane until he does (the watcher's free-wait rule).
  const stuck = new Set((st.sessions || []).filter((s) => s.alive && (s.status === 'waiting' || s.needsInput)).map((s) => s.name));
  const box = st.box || {};
  const health = st.fleet?.health || {};
  const cpuNow = S.cpu.at(-1) || st.cpu;

  document.getElementById('clock').textContent =
    `${new Date(now).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', timeZone: TZ })} · ${fmtTime(now)} ${zoneName(now)} · showing ${fmtTime(start)} to ${fmtTime(end)}`;

  const ans = answers({ box, health, cpu: cpuNow, relay: st.relay, now, fmtTime, orchestrator: ORCH });
  document.getElementById('guards').replaceChildren(
    ...ans.guards.map((g) => h('span', { class: `g${g.level === 'ok' ? '' : ` ${g.level}`}` }, g.text)),
  );

  // the answer cards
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
  answer.replaceChildren(boxCard, nextCard, cpuCard, ciCard, diskCard);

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

  // the chart
  const rows = [];
  const hours = [];
  for (let t = Math.ceil(start / 3600_000) * 3600_000; t < end; t += 3600_000) hours.push(t);
  rows.push(
    h(
      'div',
      { class: 'overlay', 'aria-hidden': 'true' },
      h('div', { class: 'past', style: { '--a': `${P(now)}%` } }),
      ...hours.map((t) => h('div', { class: 'hr', style: { '--a': `${P(t)}%` } })),
      // when the number of lanes changed (Zeus, 2026-12-07): a mark across the chart, "2 → 3 lanes"
      ...laneCountChanges(S.box, box, now)
        .filter((c) => c.at >= start)
        .map((c) =>
          h('div', {
            class: 'lanes-changed',
            'data-label': `${c.from} → ${c.to} lanes`,
            title: `${c.from} → ${c.to} lanes at ${fmtTime(c.at)}`,
            style: { '--a': `${P(c.at)}%` },
          }),
        ),
      h('div', { class: 'now', 'data-label': `NOW ${fmtTime(now)}`, style: { '--a': `${P(now)}%` } }),
    ),
    h(
      'div',
      { class: 'axis', 'aria-hidden': 'true' },
      h('span'),
      h('div', { class: 'hours' }, ...hours.map((t) => h('span', { style: { '--a': `${P(t)}%` } }, fmtHour(t)))),
    ),
  );

  // test box: both lanes, past and planned
  // the processor beside the lanes (Zeus, 2026-12-07): runner CI and Docker builds load the machine but are not lanes
  rows.push(
    h(
      'div',
      { class: 'group', 'data-cores': '' },
      'Test box',
      cpuNow ? h('span', { class: 'dim', style: { 'text-transform': 'none', 'letter-spacing': '0' } }, ` · processor ${cpuNow.busy.toFixed(1)} of ${cpuNow.cores} cores busy (${cpuNow.pct}%)`) : null,
    ),
  );
  const hist = boxHistory(S.box, box, now);
  const planned = plan(box, now);
  const inLine = (box.queue?.length ? box.queue : box.next || []).length;
  // one track per lane, however many there are now, plus any lane since removed that still has past bars in view
  for (const { lane: n, removed } of laneTracks(hist, box)) {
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
    const kids = [];
    for (const b of hist[n] || []) {
      if (b.to < start) continue;
      const from = Math.max(b.from, start);
      if (b.kind === 'held') {
        const est = b.estimateMin ? b.from + b.estimateMin * 60_000 : 0;
        kids.push(
          blk(
            b.open ? 'open' : '',
            P(from),
            W(from, b.to),
            b.who,
            `${b.who} ${fmtTime(b.from)}–${b.open ? 'now' : fmtTime(b.to)}${est ? ` · estimate ~${fmtTime(est)}` : ''}`,
            ownerColour(b.who),
          ),
        );
      } else if (b.kind === 'free-wait') {
        kids.push(blk('wait', P(from), W(from, b.to), 'free · in line', `free ${fmtTime(b.from)}–${b.open ? 'now' : fmtTime(b.to)} while someone was in line`));
      } else if (b.kind === 'released') {
        kids.push(blk('rel', P(from), W(from, b.to), 'released', `released by ${b.who} ${fmtTime(b.from)}, waiting for ${ORCH}`));
      }
    }
    for (const b of planned[n] || [])
      kids.push(
        blk('plan', P(b.from), W(b.from, Math.min(b.to, end)), b.who, `${b.who} ~${fmtTime(b.from)}–${fmtTime(b.to)}${b.guess ? ' (no estimate)' : ''}`, ownerColour(b.who)),
      );
    if (!kids.length) kids.push(h('span', { class: 'free' }, 'free'));
    rows.push(lane(`Lane ${n}`, sub, !!l?.waitingSince || l?.stale === 'bad' || !!l?.filesDisagreeSince, h('div', { class: 'track' }, ...kids)));
  }

  // shared locks: env lanes held or frozen, and held browser surfaces
  const locks = [];
  for (const e of st.envs?.lanes || [])
  {
    const holder = typeof e.lock === 'string' ? e.lock : e.lock?.holder; // a name, or an older {holder, since}
    if (holder || e.frozen)
      locks.push({ label: `${e.app} ${e.env}`, who: holder || null, since: Date.parse(e.lock?.since || '') || now, frozen: e.frozen });
  }
  for (const s of st.surfaces || [])
    if (s.session) locks.push({ label: `Shared browser · ${s.name || s.kind}`, who: s.session, since: s.since || now, frozen: false });
  if (locks.length) {
    rows.push(h('div', { class: 'group' }, 'Shared locks'));
    for (const k of locks) {
      const from = Math.max(k.since, start);
      rows.push(
        lane(
          k.label,
          k.who || (k.frozen ? 'frozen' : ''),
          false,
          h('div', { class: 'track' }, blk('open', P(from), W(from, now), k.who || 'frozen', `${k.who || 'frozen'} since ${fmtTime(k.since)}`, k.who ? ownerColour(k.who) : '#94a3b8')),
        ),
      );
    }
  }

  // runner fleets, one lane per repo: each job a thin bar on its own row; red while offline or queued with none online
  rows.push(h('div', { class: 'group' }, 'Local CI runner fleets'));
  const jobs = fleetJobs(S.runner, st.fleet?.runners || [], now);
  const down = fleetDown(S.health, health, now);
  const fleets = new Map(Object.entries(health).map(([repo, hh]) => [hh.fleet, { repo, h: hh }]));
  for (const r of st.fleet?.runners || []) {
    const f = r.fleet || fleetOfRunner(r.name);
    if (!fleets.has(f)) fleets.set(f, { repo: r.repo || f, h: null });
  }
  for (const [f, { repo, h: hh }] of fleets) {
    const red = !!hh && (hh.noRunner || hh.online < hh.expected);
    const sub = hh
      ? `${f} · ${hh.online} / ${hh.expected} online${hh.busy ? ` · ${hh.busy} busy` : ''}${hh.queued ? ` · ${hh.queued} queued` : ''}`
      : f;
    const kids = [];
    for (const d of down[repo] || []) {
      if (d.to < start) continue;
      const from = Math.max(d.from, start);
      kids.push(blk('down', P(from), W(from, d.to), d.noRunner ? 'queued, no runner' : 'runners offline', `${d.noRunner ? 'queued with no runner online' : 'runners offline'} ${fmtTime(d.from)}–${d.open ? 'now' : fmtTime(d.to)}`));
    }
    const js = (jobs[f] || []).filter((j) => j.to >= start);
    const rowsUsed = js.reduce((m, j) => Math.max(m, j.row + 1), 0);
    for (const j of js) {
      const from = Math.max(j.from, start);
      kids.push(
        blk(
          `job${j.open ? ' open' : ''}`,
          P(from),
          W(from, j.to),
          '',
          `${j.runner} · ${j.job}${j.branch ? ` · ${j.branch}` : ''} · ${fmtTime(j.from)}–${j.open ? 'now' : fmtTime(j.to)}`,
          ownerColour(repo),
          { '--row': j.row },
        ),
      );
    }
    if (!kids.length) kids.push(h('span', { class: 'free' }, 'idle · no runs in view'));
    const track = h('div', { class: 'track', style: { 'block-size': `${Math.max(26, rowsUsed * 12 + 4)}px` } }, ...kids);
    rows.push(lane(repo, sub, red, track));
  }

  // pushes: one lane per session → dock · branch; turned-back approaches in red
  const pl = pushLanes(st.pushes, S.push, now).filter((x) => x.pushes.some((p) => p.to >= start));
  if (pl.length) {
    rows.push(h('div', { class: 'group' }, 'Pushes · ship to dock'));
    for (const x of pl) {
      const kids = x.pushes
        .filter((p) => p.to >= start)
        .map((p) => {
          const from = Math.max(p.from, start);
          const cls = p.open ? 'open' : p.outcome === 'docked' ? 'docked' : 'refused';
          const text = p.open ? `approach ${p.approach}${p.at ? ` · ${p.at}` : ''}` : p.outcome === 'docked' ? `docked ${p.sha}` : `✕${p.at ? ` ${p.at}` : ''}`;
          return blk(
            cls,
            P(from),
            W(from, p.to),
            text,
            `approach ${p.approach} · ${p.sha || '?'} · ${fmtTime(p.from)}–${p.open ? 'now' : fmtTime(p.to)}${p.outcome ? ` · ${p.outcome}` : ''}${p.at ? ` at ${p.at}` : ''}`,
            p.open ? ownerColour(x.who) : null,
          );
        });
      rows.push(lane(x.who, `→ ${x.dock} · ${x.branch}`, false, h('div', { class: 'track' }, ...kids)));
    }
  }

  // processor, on the same axis
  rows.push(h('div', { class: 'group' }, 'Processor'));
  const cores = cpuNow?.cores || 12;
  const ceiling = 12;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 240 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-label', `Cores busy over the last three hours; now ${cpuNow ? cpuNow.busy.toFixed(1) : '?'} of ${cores}`);
  const line = (attrs) => {
    const el = document.createElementNS(NS, attrs.d ? 'path' : 'line');
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    el.setAttribute('vector-effect', 'non-scaling-stroke');
    return el;
  };
  const yCeil = 100 - (ceiling / cores) * 100;
  svg.append(line({ x1: 0, x2: 240, y1: yCeil, y2: yCeil, stroke: 'rgba(255,183,77,.55)', 'stroke-dasharray': '3 3' }));
  for (const pts of cpuRuns(S.cpu, start, end, cores)) {
    if (pts.length < 2) continue;
    const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(1)}`).join(' ');
    svg.append(line({ d: `${d} L${pts.at(-1)[0].toFixed(2)} 100 L${pts[0][0].toFixed(2)} 100 Z`, fill: 'rgba(56,189,248,.18)', stroke: 'none' }));
    svg.append(line({ d, fill: 'none', stroke: '#38bdf8', 'stroke-width': 2 }));
  }
  rows.push(
    h(
      'div',
      { class: 'cpu' },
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
    ),
  );
  growSmoothly(/** @type {HTMLElement} */ (document.getElementById('chart')), () => chartEl().replaceChildren(...rows));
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

await refreshState();
await refreshCpu();
await refreshDisk();
render();
connect();
setInterval(() => refreshState().then(render), 10_000);
setInterval(() => refreshCpu().then(render), 10_000);
setInterval(() => refreshDisk().then(render), 30_000);
setInterval(render, 1_000); // the NOW line and the clocks move
