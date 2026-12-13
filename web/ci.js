// The CI timeline: the box's lanes, queue, pushes, runners and processor over time, drawn from the watcher.
// Every name reaches the page as text (textContent, setAttribute on title), never as markup: no innerHTML anywhere.
import {
  AFTER_MS,
  answers,
  barDetail,
  BEFORE_MS,
  boxHistory,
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
 * reserves at least the width it is drawn at (MIN_BAR of the axis), so no label ever runs under another.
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
const MIN_BAR = 0.012; // a bar's CSS minimum width (6px) as a share of the narrowest track (the chart's 820px less the labels)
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
  return Math.max(NARROW_PX, c.clientWidth - lbl);
}

function render() {
  const st = S.state;
  if (!st) return;
  const now = Date.now();
  const start = now - BEFORE_MS;
  const end = now + AFTER_MS;
  const P = (/** @type {number} */ t) => pct(t, start, end);
  const W = (/** @type {number} */ a, /** @type {number} */ b) => Math.max(0, P(b) - P(a));
  const minSpan = (end - start) * MIN_BAR;
  bars = new Map();
  const repoOf = (/** @type {string} */ name) => (st.sessions || []).find((/** @type {any} */ s) => s.name === name)?.repo;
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
      // when the number of lanes changed (Zeus, 2026-12-07): a line down the test box, "2 → 3 lanes" on the axis
      ...(withChanges ? changes.map((c) => h('div', { class: 'lanes-changed', style: { '--a': `${P(c.at)}%` } })) : []),
      h('div', { class: 'now', style: { '--a': `${P(now)}%` } }),
    );
  /**
   * One section's card: a coloured edge and tint, an icon, its title and a line on what it is, then its lanes.
   * @param {string} kind @param {string} icon @param {string} title @param {string} what @param {any} stat @param {any[]} lanes
   */
  const card = (kind, icon, title, what, stat, lanes) =>
    h(
      'section',
      { class: `sec ${kind}`, 'aria-label': title },
      h(
        'header',
        { class: 'sechead', ...(kind === 'test' ? { 'data-cores': '' } : {}) },
        h('span', { class: 'ico', 'aria-hidden': 'true' }, icon),
        h('h3', {}, title),
        h('p', {}, what),
        stat ? h('span', { class: 'stat' }, stat) : null,
      ),
      h('div', { class: 'secbody' }, grid(kind === 'test'), ...lanes),
    );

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
  // the processor beside the lanes (Zeus, 2026-12-07): runner CI and Docker builds load the machine but are not lanes
  const live = tracks.filter((t) => !t.removed).length;
  rows.push(
    card(
      'test',
      '🧪',
      'Test box',
      `${live} lane${live === 1 ? '' : 's'} on this machine that sessions book to run test suites`,
      cpuNow ? `${cpuNow.busy.toFixed(1)} / ${cpuNow.cores} cores · ${cpuNow.pct}%` : null,
      testLanes,
    ),
  );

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
    rows.push(
      card(
        'locks',
        '🔒',
        'Shared locks',
        'one-holder resources: environments and the shared browser',
        null,
        locks.map((k) => {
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
      ),
    );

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
  const minJob = (end - start) * (JOB_MIN_PX / NARROW_PX);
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
  rows.push(card('ci', '⚙️', 'Local CI runners', "GitHub Actions jobs on this machine's runners · thin line = one job", null, fleetLanes));

  // pushes: one lane per session → dock · branch; each push a thin rail ending in its outcome, ● docked or ✕ turned
  // back; one still going is a dashed rail with what it is at written above it
  const pl = pushLanes(st.pushes, S.push, now).filter((x) => x.pushes.some((p) => p.to >= start));
  if (pl.length) {
    const pad = (end - start) * (MARK_PX / NARROW_PX); // a marker overhangs its rail's end
    const minRail = (end - start) * (24 / NARROW_PX); // and a rail is at least a 24px target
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
    rows.push(card('push', '🚀', 'Pushes', "each session's ship → dock run · ● docked  ✕ turned back  ┄ still going", null, pushLanesDrawn));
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
      grid(false),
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
  // the chart is rebuilt every second: a focused bar is found again by its key, so Tab and Enter keep working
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

/** The bar drawn now for a key; compared as data, never built into a selector. @param {string} key */
const barEl = (key) => /** @type {HTMLElement | undefined} */ ([...chartEl().querySelectorAll('.blk[data-k]')].find((b) => /** @type {HTMLElement} */ (b).dataset.k === key));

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
await refreshCpu();
await refreshDisk();
render();
connect();
setInterval(() => refreshState().then(render), 10_000);
setInterval(() => refreshCpu().then(render), 10_000);
setInterval(() => refreshDisk().then(render), 30_000);
setInterval(render, 1_000); // the NOW line and the clocks move
