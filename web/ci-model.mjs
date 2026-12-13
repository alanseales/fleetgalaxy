// B, the live local CI timeline: the pure part. Turns the watcher's event history and its current state into blocks
// on one time axis, so the page only draws. No DOM here; test/ci-model.test.mjs runs it under node.
//
// What may appear (Zeus, 2026-12-07): session names, lanes, repos, branches, shas and times. Never a purpose, a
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
 * past blocks in view (Zeus, 2026-12-07: "keep past bars for a lane that was later removed").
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
  const queue = (box?.queue?.length ? box.queue : (box?.next || []).map((/** @type {string} */ s) => ({ session: s })))
    .map((/** @type {any} */ q) => (typeof q === 'string' ? { session: q } : q))
    .filter((/** @type {any} */ q) => q?.session && !holders.has(q.session));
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
    const list = (out[j.fleet] ||= []);
    /** @type {number[]} */
    const rowEnds = [];
    for (const x of list) rowEnds[x.row] = Math.max(rowEnds[x.row] || 0, x.to);
    let row = rowEnds.findIndex((e) => e <= j.from);
    if (row < 0) row = rowEnds.length;
    const { fleet: _f, ...rest } = j;
    list.push({ ...rest, row });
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

/** Pure: "6 / 6 online · 5 stale" for a fleet's health. @param {any} h */
export const onlineLabel = (h) => `${h.online} / ${h.expected} online${h.stale ? ` · ${h.stale} stale` : ''}`;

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
    });
  }
  return [...lanes.values()];
}

/**
 * The four answer cards and the guard rails, in words.
 * @param {{box: any, health: Record<string, any>, cpu: any, relay: any, now: number, fmtTime: (t: number) => string, orchestrator?: string}} s
 */
export function answers({ box, health, cpu, relay, now, fmtTime, orchestrator = 'the orchestrator' }) {
  const ls = lanesOf(box);
  const dur = (/** @type {number} */ d) => {
    const m = Math.max(0, Math.round(d / 60_000));
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
  };
  const lanes = laneNumbers(box).map((n) => {
    const l = ls.find((x) => x.lane === n);
    if (!l?.held) {
      if (l?.waitingSince) return { lane: n, who: null, line: `free ${dur(now - ms(l.waitingSince))} while someone is in line`, bad: true };
      if (l?.released) return { lane: n, who: null, line: `released by ${l.released.holder}, waiting for ${orchestrator}`, bad: false };
      return { lane: n, who: null, line: 'free', bad: false };
    }
    const est = l.estimateMin ? ms(l.takenAt) + l.estimateMin * 60_000 : 0;
    const over = est && now > est;
    // held but waiting on purpose (Zeus's waiting_on): said calmly, never idle, never bad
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
        text: relay?.since ? `Watcher ${relay.on ? 'on' : 'off'} since ${fmtTime(ms(relay.since))}` : 'Watcher off',
        level: relay?.on ? 'ok' : 'bad',
      },
    ],
  };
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

export const DISK_STOP_GB = 30; // Zeus's line: under this, heavy runs stop and Zeus is told (owner, 2026-12-10)
export const DISK_WARN_GB = 50;
/**
 * The disk card's reading: GB free and total (one decimal under 10 GB), and a level for its colour.
 * @param {{ freeBytes?: number, totalBytes?: number } | null | undefined} d
 */
export function diskReading(d) {
  if (!d || !Number.isFinite(d.freeBytes) || !Number.isFinite(d.totalBytes) || !d.totalBytes) return null;
  const gb = (/** @type {number} */ b) => b / 2 ** 30; // df -g's unit, so the card and Zeus's df check read alike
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
