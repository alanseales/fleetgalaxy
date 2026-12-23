// B, the live local CI timeline: the pure part. Turns the watcher's event history and its current state into blocks
// on one time axis, so the page only draws. No DOM here; test/ci-model.test.mjs runs it under node.
//
// What may appear: session names, lanes, repos, branches, shas and times. Never a purpose, a
// holder's note, a path or a command, so nothing below reads `what`, `holderNote`, `detail` or `dir`.

export const BEFORE_MS = 3 * 3600_000; // the axis: three hours back …
export const AFTER_MS = 3600_000; // … and one ahead, for the planned blocks
export const DEFAULT_EST_MIN = 20; // a queued session with no estimate is drawn this long, marked "~?"

/** @param {any} ev box event or box snapshot → its lanes, however many, oldest shape (one lock) included */
export function lanesOf(ev) {
  if (Array.isArray(ev?.lanes) && ev.lanes.length) return ev.lanes;
  return [ev?.lock ? { lane: 1, held: true, holder: ev.lock.holder, takenAt: ev.lock.takenAt } : { lane: 1, held: false }];
}

const ms = (/** @type {any} */ t) => (typeof t === 'number' ? t : t ? Date.parse(t) || 0 : 0);

/**
 * What one lane is doing, as a signature that changes exactly when its block should.
 * @param {any} l
 */
export function laneState(l) {
  if (!l) return { sig: 'free', kind: 'free' };
  if (l.held) {
    // events from before the 2026-12-07 parse fix named the holder "HELD by X": read them as X
    const who = String(l.holder || 'holder unknown').replace(/^HELD by\s+/i, '');
    return { sig: `held|${who}|${l.takenAt || ''}`, kind: 'held', who, from: ms(l.takenAt), estimateMin: l.estimateMin };
  }
  if (l.waitingSince) return { sig: `wait|${l.waitingSince}`, kind: 'free-wait', from: ms(l.waitingSince) };
  if (l.released)
    return {
      sig: `rel|${l.released.holder}|${l.released.at}`,
      kind: 'released',
      who: l.released.holder,
      from: ms(l.released.at),
    };
  return { sig: 'free', kind: 'free' };
}

/** The lane numbers a box event or snapshot has, in order. @param {any} ev */
export const laneNumbers = (ev) => lanesOf(ev).map((/** @type {any} */ l, /** @type {number} */ i) => l?.lane ?? i + 1);

/**
 * Every lane that has a track on the timeline: the lanes that exist now, then any lane since removed that still has
 * past blocks in view ("keep past bars for a lane that was later removed").
 * @param {Record<number, any[]>} hist @param {any} current
 * @returns {{lane: number, removed: boolean}[]}
 */
export function laneTracks(hist, current) {
  const now = laneNumbers(current);
  const gone = Object.keys(hist)
    .map(Number)
    .filter((n) => !now.includes(n) && hist[n].length)
    .sort((a, b) => a - b);
  return [...now.map((lane) => ({ lane, removed: false })), ...gone.map((lane) => ({ lane, removed: true }))];
}

/**
 * When the number of lanes changed, from the box events (oldest first) and the current box: a mark on the timeline.
 * @param {any[]} boxEvents @param {any} current @param {number} now
 * @returns {{at: number, from: number, to: number}[]}
 */
export function laneCountChanges(boxEvents, current, now) {
  const out = [];
  let prev = 0;
  for (const [ev, ts] of [...boxEvents.map((e) => [e, ms(e.ts) || now]), ...(current ? [[current, now]] : [])]) {
    const n = lanesOf(ev).length;
    if (prev && n !== prev) out.push({ at: ev.laneCountChanged ? ms(ev.laneCountChanged.at) || ts : ts, from: prev, to: n });
    prev = n;
  }
  return out;
}

/**
 * Past blocks for every test-box lane, from the box events (oldest first) and the current box. A lane that stops
 * appearing (the count shrank) closes its open block at that moment.
 * @param {any[]} boxEvents @param {any} current @param {number} now
 * @returns {Record<number, {kind: string, who?: string, from: number, to: number, open: boolean, estimateMin?: number}[]>}
 */
export function boxHistory(boxEvents, current, now) {
  /** @type {Record<number, any[]>} */
  const out = Object.create(null);
  /** @type {Record<number, any>} */
  const open = Object.create(null);
  const step = (/** @type {any} */ ev, /** @type {number} */ ts) => {
    const ls = lanesOf(ev);
    for (const n of new Set([...laneNumbers(ev), ...Object.keys(open).map(Number)])) {
      out[n] ||= [];
      const st = laneState(ls.find((/** @type {any} */ l) => (l?.lane ?? 1) === n));
      const cur = open[n];
      if (cur && cur.sig === st.sig) continue;
      if (cur) {
        cur.to = ts;
        cur.open = false;
        out[n].push(cur);
        open[n] = null;
      }
      if (st.kind !== 'free') open[n] = { ...st, from: st.from || ts, to: ts, open: true };
    }
  };
  for (const ev of boxEvents) step(ev, ms(ev.ts) || now);
  if (current) step(current, now);
  for (const n of Object.keys(open).map(Number))
    if (open[n]) {
      open[n].to = now;
      out[n].push(open[n]);
    }
  for (const n of Object.keys(out).map(Number)) for (const b of out[n]) delete b.sig;
  return out;
}

/**
 * Who is in line for the box, in order: the queue, or the older `next` list of names. Only the session and its estimate.
 * @param {any} box @returns {{session: string, estimateMin?: number, estimate_min?: number}[]}
 */
export function queueOf(box) {
  return (box?.queue?.length ? box.queue : (box?.next || []).map((/** @type {string} */ s) => ({ session: s })))
    .map((/** @type {any} */ q) => (typeof q === 'string' ? { session: q } : q))
    .filter((/** @type {any} */ q) => q?.session);
}

/**
 * Who was in line during [from, to], and for how long of it, from the box events (oldest first) and the current box:
 * what a "free · in line" block was waiting on. The state in force at `from` counts, so a queue that formed earlier is
 * still seen.
 * @param {any[]} boxEvents @param {any} current @param {number} from @param {number} to @param {number} now
 * @returns {{who: string, ms: number}[]} in order of first seen
 */
export function inLineDuring(boxEvents, current, from, to, now) {
  const snaps = [...boxEvents.map((e) => [e, ms(e.ts) || now]), ...(current ? [[current, now]] : [])];
  /** @type {Map<string, number>} */
  const out = new Map();
  for (let i = 0; i < snaps.length; i++) {
    const a = Math.max(snaps[i][1], from);
    const b = Math.min(i + 1 < snaps.length ? snaps[i + 1][1] : to, to);
    if (b <= a) continue;
    for (const q of queueOf(snaps[i][0])) out.set(q.session, (out.get(q.session) || 0) + (b - a));
  }
  return [...out].map(([who, t]) => ({ who, ms: t }));
}

/**
 * Interval packing: each item takes the first row whose last item has ended by its start, so items that overlap in
 * time sit on separate rows and never paint over each other's labels, and items that do not overlap share row 0.
 * `minSpan` is the shortest an item is drawn (a bar has a minimum width), so a short bar still reserves its room.
 * @param {{from: number, to: number}[]} items @param {number} [minSpan]
 * @returns {number[]} each item's row, in input order
 */
export function packRows(items, minSpan = 0) {
  const order = items.map((_, i) => i).sort((a, b) => items[a].from - items[b].from || a - b);
  /** @type {number[]} */
  const ends = [];
  /** @type {number[]} */
  const rows = new Array(items.length);
  for (const i of order) {
    const { from, to } = items[i];
    let r = ends.findIndex((e) => e <= from);
    if (r < 0) r = ends.length;
    rows[i] = r;
    ends[r] = Math.max(to, from + minSpan);
  }
  return rows;
}

/**
 * Planned blocks from the estimates: each held lane until takenAt + estimate, then the queue in order, each session
 * into whichever lane frees first.
 * @param {any} box current box snapshot @param {number} now
 * @returns {Record<number, {who: string, from: number, to: number, guess: boolean}[]>}
 */
export function plan(box, now) {
  const ls = lanesOf(box);
  const nums = laneNumbers(box);
  /** @type {Record<number, any[]>} */
  const out = Object.fromEntries(nums.map((n) => [n, []]));
  /** @type {Record<number, number>} */
  const freeAt = Object.fromEntries(nums.map((n) => [n, now]));
  const holders = new Set();
  for (const n of nums) {
    const l = ls.find((x) => x.lane === n);
    if (!l?.held) continue;
    holders.add(l.holder);
    const end = l.estimateMin ? ms(l.takenAt) + l.estimateMin * 60_000 : 0;
    if (end > now) {
      out[n].push({ who: l.holder || 'holder unknown', from: now, to: end, guess: false });
      freeAt[n] = end;
    } else if (!l.estimateMin) {
      freeAt[n] = now + DEFAULT_EST_MIN * 60_000; // held with no estimate: assume a while yet
    }
  }
  const queue = queueOf(box).filter((q) => !holders.has(q.session));
  for (const q of queue) {
    const n = nums.reduce((a, b) => (freeAt[b] < freeAt[a] ? b : a)); // whichever lane frees first
    const est = q.estimateMin || q.estimate_min;
    const to = freeAt[n] + (est || DEFAULT_EST_MIN) * 60_000;
    out[n].push({ who: q.session, from: freeAt[n], to, guess: !est });
    freeAt[n] = to;
  }
  return out;
}

export const fleetOfRunner = (/** @type {string} */ name) => String(name || '').replace(/-\d+$/, '');

/**
 * Jobs per fleet, from runner events and the current runners; overlapping jobs get separate rows.
 * @param {any[]} runnerEvents @param {any[]} runners @param {number} now
 * @returns {Record<string, {runner: string, job: string, branch?: string, from: number, to: number, open: boolean, row: number}[]>}
 */
export function fleetJobs(runnerEvents, runners, now) {
  /** @type {Map<string, any>} runner name → its job in progress */
  const open = new Map();
  /** @type {any[]} */
  const done = [];
  const see = (/** @type {any} */ r, /** @type {number} */ ts) => {
    const cur = open.get(r.name);
    const busy = r.state === 'busy';
    const start = ms(r.startedAt) || ts;
    if (cur && (!busy || cur.from !== start)) {
      cur.to = ts;
      cur.open = false;
      done.push(cur);
      open.delete(r.name);
    }
    if (busy && !open.has(r.name))
      open.set(r.name, {
        fleet: r.fleet || fleetOfRunner(r.name),
        runner: r.name,
        job: r.job || '',
        branch: r.branch || undefined,
        from: start,
        to: now,
        open: true,
      });
  };
  for (const ev of runnerEvents) if (ev?.name) see(ev, ms(ev.ts) || now);
  for (const r of runners || []) if (r?.name) see(r, now);
  for (const j of open.values()) done.push({ ...j, to: now });
  /** @type {Record<string, any[]>} */
  const out = Object.create(null);
  for (const j of done.sort((a, b) => a.from - b.from)) {
    const { fleet: f, ...rest } = j;
    (out[f] ||= []).push(rest);
  }
  for (const list of Object.values(out)) {
    const rows = packRows(list);
    list.forEach((j, i) => {
      j.row = rows[i];
    });
  }
  return out;
}

/** How long a fleet must read offline before the board calls it down: longer than a slot's re-register between jobs. */
export const RUNNER_GAP_MS = 90_000;

/**
 * Pure: is this fleet health red? The server says so in `down`. Health events written before it did counted every
 * registration GitHub listed, dead ones included, as expected, so for those the running containers stand in when there
 * were any. @param {any} h
 */
export const isDown = (h) =>
  !!h && (h.down ?? (h.noRunner || h.online < (h.stale === undefined && h.docker > 0 ? h.docker : h.expected)));

/**
 * Pure: "6 / 6 online · 5 stale" for a fleet's health. An on-demand fleet's missing slots are restarting or parked, not
 * lost, so while it is not down they read "4 / 6 online · 2 between jobs". @param {any} h
 */
export function onlineLabel(h) {
  const between = h.onDemand && !isDown(h) ? Math.max(0, h.expected - h.online) : 0;
  return `${h.online} / ${h.expected} online${between ? ` · ${between} between jobs` : ''}${h.stale ? ` · ${h.stale} stale` : ''}`;
}

/**
 * Red spells per repo: runners offline, or runs queued and none online. From fleet_health events and the current health.
 * @param {any[]} healthEvents @param {Record<string, any>} current @param {number} now
 * @returns {Record<string, {from: number, to: number, open: boolean, noRunner: boolean}[]>}
 */
export function fleetDown(healthEvents, current, now) {
  /** @type {Record<string, any[]>} */
  const out = Object.create(null);
  /** @type {Record<string, any>} */
  const open = Object.create(null);
  const see = (/** @type {Record<string, any>} */ fleets, /** @type {number} */ ts) => {
    const repos = new Set([...Object.keys(fleets || {}), ...Object.keys(open)]);
    for (const repo of repos) {
      const h = fleets?.[repo];
      if (isDown(h) && !open[repo]) open[repo] = { from: ts, to: now, open: true, noRunner: !!h.noRunner };
      else if (isDown(h)) open[repo].noRunner ||= !!h.noRunner;
      else if (open[repo]) {
        (out[repo] ||= []).push({ ...open[repo], to: ts, open: false });
        delete open[repo];
      }
    }
  };
  for (const ev of healthEvents) see(ev.fleets, ms(ev.ts) || now);
  if (current) see(current, now);
  for (const [repo, b] of Object.entries(open)) (out[repo] ||= []).push({ ...b, to: now });
  // An ephemeral runner re-registers after every job, so a slot reads offline for ~20 s between jobs. Those gaps are
  // not an outage: an offline spell counts once it has lasted RUNNER_GAP_MS. Runs queued with none online always count.
  for (const repo of Object.keys(out)) {
    out[repo] = out[repo].filter((b) => b.noRunner || b.to - b.from >= RUNNER_GAP_MS);
    if (!out[repo].length) delete out[repo];
  }
  return out;
}

/**
 * Pushes per session → dock · branch, oldest first: ended ones from the snapshot and the end events, flying ones open.
 * @param {any} snapshot {flying, done} @param {any[]} pushEvents @param {number} now
 */
export function pushLanes(snapshot, pushEvents, now) {
  /** @type {Map<string, any>} */
  const byKey = new Map();
  const key = (/** @type {any} */ p) => `${p.pushPid}|${p.startedAt}`;
  for (const ev of pushEvents) {
    const k = key(ev);
    const prev = byKey.get(k) || {};
    byKey.set(k, { ...prev, ...ev, steps: ev.steps || prev.steps || [] });
  }
  // the snapshot and the events can each be the fresher one: keep whichever saw more gate steps
  const merge = (/** @type {any} */ p) => {
    const prev = byKey.get(key(p)) || {};
    const steps = (p.steps || []).length >= (prev.steps || []).length ? p.steps || [] : prev.steps;
    byKey.set(key(p), { ...prev, ...p, steps });
  };
  for (const p of snapshot?.done || []) merge(p);
  for (const p of snapshot?.flying || []) if (!byKey.get(key(p))?.outcome) merge(p);
  /** @type {Map<string, any>} */
  const lanes = new Map();
  for (const p of [...byKey.values()].sort((a, b) => a.startedAt - b.startedAt)) {
    const who = p.session || 'unknown session';
    const lk = `${who}|${p.dock || '?'}|${p.branch || '?'}`;
    if (!lanes.has(lk)) lanes.set(lk, { who, dock: p.dock || '?', branch: p.branch || '?', pushes: [] });
    lanes.get(lk).pushes.push({
      from: p.startedAt,
      to: p.endedAt || now,
      open: !p.outcome,
      outcome: p.outcome || null,
      approach: p.approach || 1,
      sha: p.sha || '',
      at: p.at || (p.steps || []).at(-1) || null, // what ran last; older events carry only steps
      steps: p.steps || [],
    });
  }
  return [...lanes.values()];
}

/**
 * The four answer cards and the guard rails, in words.
 * @param {{box: any, health: Record<string, any>, cpu: any, relay: any, now: number, fmtTime: (t: number) => string, orchestrator?: string, timeZone?: string}} s
 */
export function answers({ box, health, cpu, relay, now, fmtTime, orchestrator = 'the orchestrator', timeZone }) {
  const ls = lanesOf(box);
  const dur = fmtDuration;
  const lanes = laneNumbers(box).map((n) => {
    const l = ls.find((x) => x.lane === n);
    if (!l?.held) {
      if (l?.waitingSince) return { lane: n, who: null, line: `free ${dur(now - ms(l.waitingSince))} while someone is in line`, bad: true };
      if (l?.released) return { lane: n, who: null, line: `released by ${l.released.holder}, waiting for ${orchestrator}`, bad: false };
      return { lane: n, who: null, line: 'free', bad: false };
    }
    const est = l.estimateMin ? ms(l.takenAt) + l.estimateMin * 60_000 : 0;
    const over = est && now > est;
    // held but waiting on purpose (the orchestrator's waiting_on): said calmly, never idle, never bad
    const idle = l.waitingOn ? ` · waiting on: ${l.waitingOn}` : l.idleSince ? ` · idle ${dur(now - ms(l.idleSince))}` : '';
    const done = est ? (over ? ` · ${dur(now - est)} over estimate` : ` · done ~${fmtTime(est)}`) : '';
    return {
      lane: n,
      who: l.holder || 'holder unknown',
      line: `held ${dur(now - ms(l.takenAt))}${idle}${done}`,
      bad: (!l.waitingOn && l.stale === 'bad') || !!over,
      warn: !l.waitingOn && l.stale === 'warn',
      calm: !!l.waitingOn,
    };
  });
  const p = plan(box, now);
  const next = Object.values(p).flat().filter((b) => b.from >= now && !ls.some((l) => l.held && l.holder === b.who));
  next.sort((a, b) => a.from - b.from);
  const red = Object.entries(health || {}).filter(([, h]) => isDown(h));
  const overrun = lanes.some((l) => l.who && /over estimate/.test(l.line));
  return {
    lanes,
    next: next.map((b) => ({ who: b.who, at: b.from, guess: b.guess })),
    cpu: cpu
      ? { busy: cpu.busy, cores: cpu.cores, pct: cpu.pct, load: cpu.load || [] }
      : null,
    ci: red.length
      ? {
          bad: true,
          line: `${red.length} repo${red.length > 1 ? 's' : ''} ${red.some(([, h]) => h.noRunner) ? 'queued, no runner' : 'with runners offline'}`,
          detail: red.map(([repo, h]) => `${repo} ${onlineLabel(h)}${h.queued ? ` · ${h.queued} queued` : ''}`).join(' · '),
        }
      : {
          bad: false,
          line: 'all fleets online',
          detail: Object.values(health || {})
            .map((h) => `${h.fleet} ${onlineLabel(h)}`)
            .join(' · '),
        },
    guards: [
      { text: box?.devFrozen ? 'Dev frozen' : 'Dev not frozen', level: box?.devFrozen ? 'warn' : 'ok' },
      { text: overrun ? 'Estimate overrun' : 'No estimate overrun', level: overrun ? 'bad' : 'ok' },
      {
        text: relay?.since ? `Watcher ${relay.on ? 'on' : 'off'} since ${sinceText(ms(relay.since), now, fmtTime, timeZone)}` : 'Watcher off',
        level: relay?.on ? 'ok' : 'bad',
        ...(relay?.on ? {} : { watcherPrompt: watcherPrompt(relay?.script) }),
      },
    ],
  };
}

/**
 * Pure: the prompt that makes a Claude Code session the watcher: it runs this install's relay under the Monitor tool,
 * which keeps the board's "Watcher on" beat going and prints each alert for the session to act on, plus a 10-minute cron
 * that runs `relay.sh --check` and restarts the Monitor when a restart was missed (the board then comes back by itself).
 * @param {string | undefined} script the relay's absolute path, from /api/state
 */
export function watcherPrompt(script) {
  const sh = `sh '${String(script || 'scripts/relay.sh').replaceAll("'", "'\\''")}'`;
  return [
    'Be the FleetGalaxy watcher for the rest of this session.',
    '',
    `Use the Monitor tool to run \`${sh}\` and keep it running. It prints one line for each new FleetGalaxy alert: ` +
      'a test-box lane held but idle, a lane past its estimate, a lane left free while sessions wait, or CI runs ' +
      'queued with no runner online. Act on each one, or tell me when it needs my decision.',
    '',
    'When the Monitor stops (it times out), start it again straight away: a restart within two minutes keeps the ' +
      'board reading "Watcher on". Do not stop it unless I ask.',
    '',
    `Also use CronCreate to schedule this recurring prompt every 10 minutes (cron \`4-59/10 * * * *\`): "FleetGalaxy ` +
      `watcher check: run \`${sh} --check\`. If it prints off, start the Monitor on \`${sh}\` again. If it prints on, ` +
      'do nothing and say nothing." That brings the watcher back on its own when a restart was missed, for instance ' +
      'because the timeout landed while this session was out of usage. Recurring jobs end after 30 days: recreate it ' +
      'when it tells you it is running for the last time.',
  ].join('\n');
}

/** "12 min", "1 h 5 min": a span in whole minutes. @param {number} d milliseconds */
export function fmtDuration(d) {
  const m = Math.max(0, Math.round(d / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

/**
 * Everything the page knows about one bar, for its detail panel: a full title and label/value rows, nothing truncated.
 * The bar's own fields only, plus what the caller looked up (a session's repo, who was in line), so it stays inside
 * what may appear (see the top of this file).
 * @param {any} b a bar: {kind, from, to, open, ...} as the page drew it
 * @param {{fmtTime: (t: number) => string, now: number, orchestrator?: string}} ctx
 * @returns {{title: string, rows: [string, string][]}}
 */
export function barDetail(b, { fmtTime, now, orchestrator = 'the orchestrator' }) {
  /** @type {[string, string | null | undefined | false][]} */
  const r = [];
  const span = (/** @type {string} */ a = 'Started', /** @type {string} */ z = 'Ended') => {
    r.push([a, fmtTime(b.from)]);
    r.push([z, b.open ? `still going (now ${fmtTime(now)})` : fmtTime(b.to)]);
    r.push(['Duration', `${fmtDuration((b.open ? now : b.to) - b.from)}${b.open ? ' so far' : ''}`]);
  };
  let title = '';
  if (b.kind === 'held') {
    title = `${b.who} · held test box lane ${b.lane}`;
    r.push(['Session', b.who], ['Repo', b.repo], ['Lane', String(b.lane)]);
    span('Took the lane', 'Gave it back');
    if (b.estimateMin) {
      const est = b.from + b.estimateMin * 60_000;
      r.push(['Estimate', `${b.estimateMin} min, done ~${fmtTime(est)}`]);
      const end = b.open ? now : b.to;
      if (end > est) r.push(['Over estimate by', fmtDuration(end - est)]);
    } else r.push(['Estimate', 'none given']);
  } else if (b.kind === 'free-wait') {
    title = `Lane ${b.lane} · free while someone was in line`;
    r.push(['Lane', String(b.lane)]);
    span('Lane went free', 'Taken again');
    const w = b.waiting || [];
    r.push(['Waiting', w.length ? w.map((/** @type {any} */ x) => `${x.who} (${fmtDuration(x.ms)} of it)`).join(', ') : 'not recorded']);
  } else if (b.kind === 'released') {
    title = `Lane ${b.lane} · released by ${b.who}`;
    r.push(['Released by', b.who], ['Lane', String(b.lane)]);
    span('Released', `Taken up by ${orchestrator}`);
  } else if (b.kind === 'plan') {
    title = `${b.who} · planned on lane ${b.lane}`;
    r.push(['Session', b.who], ['Repo', b.repo], ['Lane', String(b.lane)]);
    r.push(['Expected start', `~${fmtTime(b.from)}`], ['Expected end', `~${fmtTime(b.to)}`]);
    r.push(['Estimate', b.guess ? `none given: drawn ${fmtDuration(b.to - b.from)}` : fmtDuration(b.to - b.from)]);
  } else if (b.kind === 'lock') {
    title = `${b.label} · ${b.who ? `held by ${b.who}` : 'frozen'}`;
    r.push(['Lock', b.label], ['Held by', b.who], ['Frozen', b.frozen ? 'yes' : null]);
    span('Since', 'Until');
  } else if (b.kind === 'job') {
    title = `${b.repo} · ${b.job || 'job'} on ${b.runner}`;
    r.push(['Repo', b.repo], ['Runner', b.runner], ['Job', b.job || 'not named'], ['Branch', b.branch]);
    span();
  } else if (b.kind === 'down') {
    title = `${b.repo} · ${b.noRunner ? 'queued with no runner online' : 'runners offline'}`;
    r.push(['Repo', b.repo], ['What', b.noRunner ? 'runs queued with no runner online' : 'runners offline']);
    span();
  } else if (b.kind === 'push') {
    const outcome = b.open ? 'in flight' : b.outcome === 'unknown' ? 'ended, outcome unknown' : b.outcome || 'ended';
    title = `${b.who} → ${b.dock} · approach ${b.approach} · ${outcome}`;
    r.push(['Session', b.who], ['Dock', b.dock], ['Branch', b.branch], ['Sha', b.sha || 'not known']);
    r.push(['Approach', String(b.approach)], ['Outcome', outcome]);
    r.push([b.open ? 'At step' : b.outcome === 'turned back' ? 'Turned back at' : 'Last step', b.at]);
    r.push(['Steps run', b.steps?.length ? b.steps.join(' → ') : null]);
    span();
  }
  return { title, rows: /** @type {[string, string][]} */ (r.filter(([, v]) => v != null && v !== false && v !== '')) };
}

/** Where on the axis a time falls, in percent, clamped. @param {number} t @param {number} start @param {number} end */
export const pct = (t, start, end) => Math.max(0, Math.min(100, ((t - start) / (end - start)) * 100));

/** A stable colour per session name, so a holder is the same colour in every lane. @param {string} name */
export function ownerColour(name) {
  let h = 0;
  for (const c of String(name || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 75% 62%)`;
}

/**
 * The processor line as SVG path pieces: one piece per unbroken run of samples, so a stretch with no samples (the
 * watcher was stopped) is a gap, never a straight line drawn across it.
 * @param {{ts: number, busy: number}[]} rows @param {number} start @param {number} end @param {number} cores
 * @returns {[number, number][][]} x 0–240, y 0–100 (0 at the top)
 */
export function cpuRuns(rows, start, end, cores, gapMs = 60_000) {
  /** @type {[number, number][][]} */
  const out = [];
  let prev = -Infinity;
  for (const r of rows) {
    if (r.ts < start || r.ts > end) continue;
    if (r.ts - prev > gapMs || !out.length) out.push([]);
    out.at(-1).push([(pct(r.ts, start, end) / 100) * 240, 100 - Math.min(100, (r.busy / (cores || 1)) * 100)]);
    prev = r.ts;
  }
  return out;
}

export const DISK_STOP_GB = 30; // The orchestrator's line: under this, heavy runs stop and the orchestrator is told
export const DISK_WARN_GB = 50;
/**
 * The disk card's reading: GB free and total (one decimal under 10 GB), and a level for its colour.
 * @param {{ freeBytes?: number, totalBytes?: number } | null | undefined} d
 */
export function diskReading(d) {
  if (!d || !Number.isFinite(d.freeBytes) || !Number.isFinite(d.totalBytes) || !d.totalBytes) return null;
  const gb = (/** @type {number} */ b) => b / 2 ** 30; // df -g's unit, so the card and the orchestrator's df check read alike
  const free = gb(/** @type {number} */ (d.freeBytes));
  const total = gb(/** @type {number} */ (d.totalBytes));
  const fmt = (/** @type {number} */ g) => (g < 10 ? g.toFixed(1) : String(Math.floor(g)));
  return {
    free: fmt(free),
    total: fmt(total),
    share: free / total,
    level: free < DISK_STOP_GB ? 'bad' : free < DISK_WARN_GB ? 'warn' : 'ok',
  };
}

/**
 * Which bar a pointer press meant, where thin bars' 24px hit areas overlap (job lines 6px apart, a rail's marker): the
 * bar whose drawn box is nearest the point, the later one (painted on top) on a tie. -1 when none is within `reach`.
 * @param {{left: number, right: number, top: number, bottom: number}[]} rects @param {number} x @param {number} y
 * @param {number} [reach] how far outside its drawn box a bar still counts, in px
 */
export function nearestRect(rects, x, y, reach = 12) {
  let best = -1;
  let bestD = Infinity;
  rects.forEach((r, i) => {
    const dx = Math.max(r.left - x, 0, x - r.right);
    const dy = Math.max(r.top - y, 0, y - r.bottom);
    const d = Math.hypot(dx, dy);
    if (d <= reach && d <= bestD) {
      best = i;
      bestD = d;
    }
  });
  return best;
}

/** Roughly how wide a line of the chart's 11px monospace text draws, in px (an advance of 0.6em, rounded up). */
export const textPx = (/** @type {string} */ s) => [...String(s)].length * 6.8;

/**
 * The words on a runner outage on its fleet's gauge, "queued, no runner · 4 h 0 min", or null where the red segment is
 * too short to hold them (the detail panel still has them).
 * @param {{from: number, to: number, noRunner: boolean}} spell @param {number} spanPx the segment's drawn width
 */
export function outageLabel(spell, spanPx) {
  const text = `${spell.noRunner ? 'queued, no runner' : 'runners offline'} · ${fmtDuration(spell.to - spell.from)}`;
  return textPx(text) + 8 <= spanPx ? text : null;
}

/**
 * A runner fleet's status chip beside "N / N online": down now, was down at some point in view, or ok.
 * @param {any} h the fleet's health now @param {any[]} spells its outages in view
 * @returns {{text: string, level: 'ok' | 'bad'}}
 */
export function fleetChip(h, spells) {
  if (isDown(h)) return { text: '● down', level: 'bad' };
  if (spells.length) return { text: '● was down', level: 'bad' };
  return { text: '● ok', level: 'ok' };
}

/**
 * Marks along the top of the axis (NOW, "2 → 3 lanes") that would draw over one another: the first keeps its words,
 * and a later one that would touch a kept one is drawn without them (its title still has them). Items are centred on x.
 * @param {{x: number, w: number}[]} items in priority order, px @param {number} [gap]
 * @returns {boolean[]} whether each keeps its label
 */
export function keepLabels(items, gap = 6) {
  /** @type {[number, number][]} */
  const kept = [];
  return items.map(({ x, w }) => {
    const a = x - w / 2;
    const b = x + w / 2;
    if (kept.some(([l, r]) => a < r + gap && b > l - gap)) return false;
    kept.push([a, b]);
    return true;
  });
}

// ---- the cards: their order, collapse state and one-line summaries ----

/** The chart's cards, in their default order. */
export const CARD_IDS = ['cpu', 'power', 'test', 'locks', 'ci', 'push'];

/** A card added after people had saved an order: where it goes in theirs, just after this one. */
const AFTER = { power: 'cpu' };

/**
 * The cards' saved order and collapse state, from localStorage's text. Anything unreadable is the default; a saved
 * order keeps its known ids in its own order, drops unknown and repeated ones, and puts any card it lacks at the end
 * (or beside the card it belongs with, AFTER).
 * @param {string | null | undefined} raw @param {string[]} [ids]
 * @returns {{order: string[], collapsed: string[]}}
 */
export function readCardPrefs(raw, ids = CARD_IDS) {
  let j = null;
  try {
    j = raw ? JSON.parse(raw) : null;
  } catch {
    j = null;
  }
  const list = (/** @type {any} */ v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  const saved = list(j?.order).filter((x, i, a) => ids.includes(x) && a.indexOf(x) === i);
  const order = [...saved];
  for (const x of ids.filter((id) => !saved.includes(id))) {
    const at = order.indexOf(AFTER[x]);
    order.splice(at < 0 ? order.length : at + 1, 0, x);
  }
  return {
    order,
    collapsed: list(j?.collapsed).filter((x, i, a) => ids.includes(x) && a.indexOf(x) === i),
  };
}

/**
 * The order after moving one card a step up (-1) or down (+1) past the next card that is shown: cards not drawn now
 * (no locks held, no pushes in view) keep their places. Unchanged at either end.
 * @param {string[]} order @param {string} id @param {-1 | 1} step @param {string[]} [shown]
 */
export function moveCard(order, id, step, shown = order) {
  const vis = order.filter((x) => shown.includes(x));
  const at = vis.indexOf(id);
  const past = vis[at + step];
  if (at < 0 || past === undefined) return order;
  const rest = order.filter((x) => x !== id);
  const i = rest.indexOf(past) + (step > 0 ? 1 : 0);
  return [...rest.slice(0, i), id, ...rest.slice(i)];
}

/**
 * The order after dropping a card in front of another (or at the end, `before` null).
 * @param {string[]} order @param {string} id @param {string | null} before
 */
export function dropCard(order, id, before) {
  if (before === id) return order;
  const rest = order.filter((x) => x !== id);
  const i = before === null ? rest.length : rest.indexOf(before);
  return i < 0 ? order : [...rest.slice(0, i), id, ...rest.slice(i)];
}

const joinDot = (/** @type {string[]} */ parts) => parts.filter(Boolean).join(' · ');

/** The test box, collapsed: "2 held · 1 free · 1 in line". @param {{held: number, free: number, inLine: number}} c */
export function testSummary({ held, free, inLine }) {
  return joinDot([held ? `${held} held` : '', free ? `${free} free` : '', inLine ? `${inLine} in line` : '']) || 'no lanes';
}

/** The runner fleets, collapsed: "4 fleets · all online", "4 fleets · 1 down". @param {{down: boolean}[]} fleets */
export function ciSummary(fleets) {
  if (!fleets.length) return 'no runners';
  const n = fleets.length;
  const d = fleets.filter((f) => f.down).length;
  return `${n} fleet${n === 1 ? '' : 's'} · ${d ? `${d} down` : 'all online'}`;
}

/**
 * The pushes, collapsed: "1 open · 4 docked · 1 turned back · last 3 h". Only the axis's hours are loaded, so the
 * count says which hours it covers rather than "today".
 * @param {{open: number, docked: number, refused: number, unknown?: number, hours: number}} c
 */
export function pushSummary({ open, docked, refused, unknown = 0, hours }) {
  const said = joinDot([open ? `${open} open` : '', docked ? `${docked} docked` : '', refused ? `${refused} turned back` : '', unknown ? `${unknown} unknown` : '']);
  return `${said || 'none'} · last ${hours} h`;
}

/** The shared locks, collapsed: "Quill prod frozen · Orbit staging: Mike". @param {{label: string, who: string | null, frozen?: boolean}[]} locks */
export function lockSummary(locks) {
  if (!locks.length) return 'nothing held';
  const words = locks.map((k) => (k.who ? `${k.label}: ${k.who}` : `${k.label} frozen`));
  return words.length > 2 ? `${joinDot(words.slice(0, 2))} · +${words.length - 2} more` : joinDot(words);
}

/** The processor, collapsed: "63% busy". @param {{pct: number} | null | undefined} cpu */
export function cpuSummary(cpu) {
  return cpu ? `${cpu.pct}% busy` : 'no reading yet';
}

/** Money, with enough digits to say something when it is under ten cents. @param {number} n @param {string} currency */
export function money(n, currency) {
  const digits = n > 0 && n < 0.1 ? { minimumFractionDigits: 3, maximumFractionDigits: 3 } : {};
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, ...digits }).format(n);
}

/** "Sep 21" for "2026-09-21", with the year when it is not this one. @param {string} day @param {number} now */
export function dayText(day, now) {
  const year = day.slice(0, 4) === String(new Date(now).getUTCFullYear()) ? undefined : 'numeric';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year }).format(Date.parse(day));
}

/**
 * The Money card: what the electricity has cost, and what GitHub's runners would have charged for the jobs ours did.
 * Each line says since when it counts, because the two need not have started together. `amount` null: nothing to say
 * yet, and the note says why.
 * @typedef {{amount: string | null, note: string, title: string}} MoneyLine
 * @param {{power: any, ciMinutes: any, settings: any, now: number}} s
 * @returns {{power: MoneyLine, saved: MoneyLine}}
 */
export function moneyCard({ power, ciMinutes: ci, settings, now }) {
  const { powerRate, powerCurrency = 'USD', hostedRate } = settings || {};
  const total = power?.total;
  /** @type {MoneyLine} */
  let spent = { amount: null, note: 'power: no reading yet', title: 'No power reading yet' };
  if (power?.status === 'unsupported') {
    const none = 'power: not reported here';
    spent = { amount: null, note: none, title: 'This machine does not report its power' };
  } else if (total?.since) {
    const kwh = `${total.kwh.toFixed(total.kwh < 10 ? 2 : 1)} kWh`;
    spent = {
      amount: powerRate ? money(total.kwh * powerRate, powerCurrency) : kwh,
      note: `power since ${dayText(total.since, now)}`,
      title: `${kwh} over ${total.hours.toFixed(1)} h measured, the whole computer and not only CI${powerRate ? `, at ${money(powerRate, powerCurrency)} a kWh` : '. Set powerRate in config/settings.json to see money'}`,
    };
  }
  /** @type {MoneyLine} */
  let saved = { amount: null, note: 'saved: no runners', title: 'No local runners are set up, or gh is not signed in' };
  if (settings && hostedRate === undefined)
    saved = { amount: null, note: 'saved: restart the server', title: 'The server is older than this page: restart FleetGalaxy' };
  else if (!hostedRate) saved = { amount: null, note: 'saved: set hostedRate', title: 'Set hostedRate in config/settings.json' };
  else if (ci && (ci.jobs || ci.complete)) {
    const since = dayText(ci.since, now);
    saved = {
      amount: money(ci.minutes * hostedRate, 'USD'),
      note: ci.complete ? `saved since ${since}` : 'saved, still counting',
      title: `${ci.jobs.toLocaleString('en-US')} jobs, ${ci.minutes.toLocaleString('en-US')} billed minutes on local runners since ${since}, at $${hostedRate} a minute on GitHub's, before any minutes your plan includes and before power${ci.complete ? '' : '. Older days are still being read from GitHub, so the total will grow'}`,
    };
  } else if (ci && settings) saved = { amount: null, note: 'saved: counting…', title: 'Reading past runs from GitHub' };
  return { power: spent, saved };
}

const MONTH_HOURS = 730; // 365 days / 12
/**
 * The power card's words. Without a price (settings: powerRate) every amount is in kWh alone. Hours say how much of
 * the time was measured: a gap is missing, not free.
 * @typedef {{kwh: number, hours: number}} Energy
 * @param {{status: string, watts: number | null, today: Energy, month: Energy, last24: Energy, split: {idleWatts: number, perCore: number} | null} | null | undefined} p
 * @param {number | null | undefined} rate @param {string} [currency]
 * @returns {{now: string, perHour: string | null, summary: string, facts: [string, string][]}}
 */
export function powerCard(p, rate, currency = 'USD') {
  if (!p || p.status === 'unsupported') {
    const none = 'this machine does not report its power';
    return { now: '–', perHour: null, summary: none, facts: [['Power', none]] };
  }
  const cost = (/** @type {number} */ kwh) => (rate ? money(kwh * rate, currency) : null);
  const kwh = (/** @type {number} */ k) => `${k.toFixed(k < 10 ? 2 : 1)} kWh`;
  const amount = (/** @type {number} */ k) => joinDot([kwh(k), cost(k) || '']);
  const measured = (/** @type {Energy} */ e) => `${amount(e.kwh)} (${e.hours < 1 ? `${Math.round(e.hours * 60)} min` : `${e.hours.toFixed(1)} h`} measured)`;
  const now = p.watts == null ? '–' : `${Math.round(p.watts)} W`;
  /** @type {[string, string][]} */
  const facts = [];
  const { last24, split } = p;
  if (last24.hours > 0) {
    const avg = last24.kwh / last24.hours; // kW
    facts.push(['Last 24 h', measured(last24)], ['This month', measured(p.month)]);
    if (last24.hours >= 1) facts.push(['A month at this pace, always on', amount(avg * MONTH_HOURS)]); // minutes are no pace
    if (split) {
      const idle = Math.min(last24.kwh, (split.idleWatts * last24.hours) / 1000);
      facts.push(
        ['Just being on, last 24 h', `~${amount(idle)} (~${Math.round(split.idleWatts)} W)`],
        ['Processing, last 24 h', `~${amount(last24.kwh - idle)} (~${split.perCore.toFixed(1)} W a busy core)`],
      );
    } else facts.push(['Just being on vs processing', 'still learning: needs an hour or more of light and heavy load']);
  }
  if (!rate) facts.push(['Cost', 'set powerRate in config/settings.json']);
  return {
    now,
    perHour: p.watts == null || !rate ? null : `${money((p.watts / 1000) * rate, currency)}/hr`,
    summary: p.watts == null && !last24.hours ? 'no reading yet' : `${now} now · ${cost(p.today.kwh) || kwh(p.today.kwh)} today`,
    facts,
  };
}

/** The top of the power graph: the next 50 W above the highest reading, at least 100. @param {{watts: number}[]} rows */
export const wattsTop = (rows) => rows.reduce((top, r) => Math.max(top, Math.ceil(r.watts / 50) * 50), 100);

/**
 * A time with its zone, "2:06 PM PST": the browser's own zone unless one is given.
 * @param {number} t @param {string} [timeZone]
 */
export const timeText = (t, timeZone) =>
  new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short' });

/** The zone's short name at that moment: "PST", "GMT+9". @param {number} t @param {string} [timeZone] */
export const zoneText = (t, timeZone) => timeText(t, timeZone).split(' ').at(-1) || '';

/**
 * From one time to another, the zone named once at the end, or at both when the clocks changed in between.
 * @param {number} a @param {number} b @param {{open?: boolean, sep?: string, timeZone?: string}} [o] open: b is now
 */
export function spanText(a, b, { open = false, sep = '–', timeZone } = {}) {
  const from = timeText(a, timeZone);
  if (open) return `${from}${sep}now`;
  const zone = ` ${zoneText(a, timeZone)}`;
  return `${zone === ` ${zoneText(b, timeZone)}` ? from.slice(0, -zone.length) : from}${sep}${timeText(b, timeZone)}`;
}

/** "2026-12-11" for a moment, in a time zone (the browser's when none): the calendar day it falls on. @param {number} t @param {string} [timeZone] */
export function dayOf(t, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
}

/**
 * When something started, for a chip that may have been on for days: the time if it is today, else the date too,
 * "Dec 11, 10:15 PM".
 * @param {number} t @param {number} now @param {(t: number) => string} fmtTime @param {string} [timeZone]
 */
export function sinceText(t, now, fmtTime, timeZone) {
  if (dayOf(t, timeZone) === dayOf(now, timeZone)) return fmtTime(t);
  return `${new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(t)}, ${fmtTime(t)}`;
}
