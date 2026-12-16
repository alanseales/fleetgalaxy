import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as registry from '../src/watcher/registry.mjs';
import {
  devServerPort,
  isTestRun,
  presentStatus,
  SessionTracker,
  SUBAGENT_BUSY_MS,
  SUBAGENT_PARKED_MS,
  TokenWindow,
} from '../src/watcher/sessions.mjs';

vi.mock('../src/watcher/registry.mjs', async (orig) => {
  const real = await orig();
  return { ...real, transcriptPath: vi.fn(), findTranscript: vi.fn(() => null), listSubagents: vi.fn(() => []) };
});

// The tracker reads transcripts through registry.transcriptPath / listSubagents; point those at a temp dir.
function harness({ entries, transcripts = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'fg-s-'));
  const files = {};
  for (const [sid, lines] of Object.entries(transcripts)) {
    files[sid] = join(dir, `${sid}.jsonl`);
    writeFileSync(files[sid], lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
  }
  registry.transcriptPath.mockImplementation((_cwd, sid) => files[sid] || null);
  registry.listSubagents.mockImplementation(() => []);
  const events = [];
  let now = Date.parse('2026-10-26T14:00:00Z');
  const reg = { entries };
  const t = new SessionTracker({
    emit: (e) => events.push(e),
    now: () => now,
    registry: () => reg.entries,
    backfillMs: 0,
    teamsDir: join(dir, 'teams'), // never the real ~/.claude/teams
    cwdOfPid: (pid) => (pid === 777 ? '/x/code/teapot' : null),
    resolveRepo: (cwd) =>
      !cwd ? null : cwd.includes('/.claude/') ? 'Claude tooling' : cwd.split('/').filter(Boolean).pop() || null,
  });
  return { t, events, files, reg, setNow: (n) => (now = n), dir };
}

const entry = (pid, name, cwd, sid, extra = {}) => ({
  pid,
  sessionId: sid,
  cwd,
  name,
  kind: 'interactive',
  status: 'busy',
  socket: `/tmp/cc-socks/${pid}.sock`,
  alive: true,
  registered: true,
  ...extra,
});
const T = (iso) => Date.parse(iso);
const assistantLine = (
  ts,
  blocks,
  usage = { input_tokens: 1, output_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 },
) => ({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: blocks, usage } });

describe('SessionTracker', () => {
  it('births a session from the registry, names it, and marks it exited when the entry disappears', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    expect(h.events.map((e) => e.type)).toEqual(['session_seen']);
    expect(h.events[0]).toMatchObject({
      from: 'Zeus',
      repo: 'Orbit',
      kind: 'interactive',
      socket: '/tmp/cc-socks/100.sock',
    });
    h.reg.entries = [];
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'Zeus', reason: 'exited' });
  });
  it('blockedAtPrompt: a live session waiting at a permission prompt is blocked; busy, idle and dead ones are not', () => {
    const h = harness({
      entries: [
        entry(100, 'Pathfinder', '/x/code/T', 'sid-a', { status: 'waiting' }),
        entry(101, 'Robin', '/x/code/B', 'sid-b'),
        entry(102, 'Idle', '/x/code/I', 'sid-c', { status: 'idle' }),
      ],
      transcripts: { 'sid-a': [], 'sid-b': [], 'sid-c': [] },
    });
    h.t.tick();
    expect([...h.t.blockedAtPrompt()]).toEqual(['Pathfinder']);
    h.reg.entries = h.reg.entries.map((e) => (e.name === 'Pathfinder' ? { ...e, status: 'busy' } : e));
    h.t.tick();
    expect([...h.t.blockedAtPrompt()]).toEqual([]); // Sam answered
  });
  it('reports a dead pid with a leftover registry entry as lost', () => {
    const h = harness({ entries: [entry(100, 'Mike', '/x/code/Orbit', 'sid-a')] });
    h.t.tick();
    h.reg.entries = [{ ...entry(100, 'Mike', '/x/code/Orbit', 'sid-a'), alive: false }];
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'Mike', reason: 'lost' });
  });
  it('emits a message for an outbound SendMessage and dedupes the receiver’s inbound copy', () => {
    const send = assistantLine('2026-10-26T14:00:05Z', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'SendMessage',
        input: { to: 'Mike [1a2b3c]', summary: 'GO: push dev', message: 'GO: push dev now.' },
      },
    ]);
    const inbound = {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-10-26T14:00:06Z',
      content:
        '<cross-session-message from="uds:/tmp/cc-socks/100.sock" from-name="Zeus" from-mode="bypass">\nGO: push dev\n</cross-session-message>',
    };
    const h = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'), entry(200, 'Mike', '/x/code/Orbit', 'sid-b')],
      transcripts: { 'sid-a': [send], 'sid-b': [inbound] },
    });
    h.t.tick();
    const msgs = h.events.filter((e) => e.type === 'message');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      from: 'Zeus',
      to: 'Mike',
      summary: 'GO: push dev',
      repo: 'Orbit',
      ts: T('2026-10-26T14:00:05Z'),
    });
    expect(msgs[0].tokens).toBeGreaterThan(40);
  });
  it('emits a message from an inbound copy alone when the sender is not watched, learning its name', () => {
    const inbound = {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-10-26T14:00:06Z',
      content:
        '<cross-session-message from="uds:/tmp/cc-socks/999.sock" from-name="Paul">\nbox free\n</cross-session-message>',
    };
    const h = harness({
      entries: [entry(200, 'Mike', '/x/code/Orbit', 'sid-b')],
      transcripts: { 'sid-b': [inbound] },
    });
    h.t.tick();
    expect(h.events.find((e) => e.type === 'message')).toMatchObject({ from: 'Paul', to: 'Mike', summary: 'box free' });
    expect(h.t.nameBySocket.get('/tmp/cc-socks/999.sock')).toBe('Paul');
  });
  it('births a subagent from an Agent spawn, exits it on the task notification, kills it on TaskStop', () => {
    const spawn = assistantLine('2026-10-26T14:00:10Z', [
      {
        type: 'tool_use',
        id: 'ta',
        name: 'Agent',
        input: { name: 'build-1', description: 'Build it', prompt: '…', run_in_background: true },
      },
    ]);
    const spawned = {
      type: 'user',
      timestamp: '2026-10-26T14:00:11Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ta', content: 'launched' }] },
      toolUseResult: { status: 'async_launched', agentId: 'abuild1deadbeef' },
    };
    const h = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [spawn, spawned] },
    });
    h.t.tick();
    const seen = h.events.filter((e) => e.type === 'session_seen');
    expect(seen.at(-1)).toMatchObject({
      from: 'build-1',
      kind: 'subagent',
      parent: 'Zeus',
      repo: 'Orbit',
      summary: 'spawned by Zeus',
    });
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-26T14:05:00Z', content: '<task-notification>\n<task-id>abuild1deadbeef</task-id>\n<status>completed</status>\n<summary>Agent "Build it" finished</summary>\n</task-notification>' })}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'build-1', reason: 'exited' });
    // a second spawn, then TaskStop
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify(assistantLine('2026-10-26T14:06:00Z', [{ type: 'tool_use', id: 'tb', name: 'Agent', input: { name: 'build-2', description: 'x', prompt: '…' } }]))}\n`,
    );
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify({ type: 'user', timestamp: '2026-10-26T14:06:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tb', content: 'ok' }] }, toolUseResult: { status: 'teammate_spawned', agentId: 'abuild2cafe', name: 'build-2' } })}\n`,
    );
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify(assistantLine('2026-10-26T14:07:00Z', [{ type: 'tool_use', id: 'tc', name: 'TaskStop', input: { task_id: 'abuild2cafe' } }]))}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({
      type: 'session_gone',
      from: 'build-2',
      reason: 'killed',
      summary: 'TaskStop by Zeus',
    });
  });
  it('resolves a subagent’s "main" recipient to its parent', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    const subFile = join(h.dir, 'agent-abc.jsonl');
    writeFileSync(
      subFile,
      `${JSON.stringify(assistantLine('2026-10-26T14:01:00Z', [{ type: 'tool_use', id: 's1', name: 'SendMessage', input: { to: 'main', summary: 'done', message: 'done' } }]))}\n`,
    );
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'abc', file: subFile, mtime: Date.now(), meta: { name: 'fix-9', description: 'Fix it' } },
    ]);
    h.t.ticks = 2; // the subagent scan runs every third tick
    h.t.tick();
    h.t.tick(); // the new subagent's transcript is read from the next tick on
    expect(h.events.filter((e) => e.type === 'session_seen').at(-1)).toMatchObject({
      from: 'fix-9',
      kind: 'subagent',
      parent: 'Zeus',
    });
    expect(h.events.find((e) => e.type === 'message')).toMatchObject({ from: 'fix-9', to: 'Zeus', summary: 'done' });
  });
  it('raises needs_input from the registry status "waiting" and clears it when the status changes', () => {
    const h = harness({
      entries: [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status: 'waiting', waitingFor: 'permission: Bash' })],
    });
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({
      type: 'needs_input',
      from: 'Paul',
      summary: 'permission: Bash',
      source: 'registry',
    });
    h.reg.entries = [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status: 'busy' })];
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'input_cleared', from: 'Paul' });
  });
  it('falls back to the stalled-fast-tool heuristic when the registry is not busy', () => {
    const edit = assistantLine('2026-10-26T13:59:30Z', [
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/x/a.ts', old_string: 'a', new_string: 'b' } },
    ]);
    const h = harness({
      entries: [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status: 'idle' })],
      transcripts: { 'sid-a': [edit] },
    });
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'needs_input', from: 'Paul', source: 'heuristic' });
    expect(h.events.at(-1).summary).toMatch(/^Permission: Edit/);
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify({ type: 'user', timestamp: '2026-10-26T14:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } })}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'input_cleared', from: 'Paul' });
  });
  it('emits surface holding from a browser tool call and releases on session_gone', () => {
    const nav = assistantLine('2026-10-26T14:00:01Z', [
      {
        type: 'tool_use',
        id: 'n1',
        name: 'mcp__claude-in-chrome__navigate',
        input: { tabId: 7, url: 'https://staging.example.com/a' },
      },
    ]);
    const h = harness({
      entries: [entry(100, 'Mike', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [nav] },
    });
    h.t.tick();
    const sf = h.events.find((e) => e.type === 'surface');
    expect(sf).toMatchObject({
      session: 'Mike',
      from: 'Mike',
      state: 'holding',
      repo: 'Orbit',
      surface: { kind: 'chrome-extension', name: 'Sam', host: 'staging.example.com', id: 'tab 7' },
    });
    h.reg.entries = [];
    h.t.tick();
    const rel = h.events.filter((e) => e.type === 'surface').at(-1);
    expect(rel).toMatchObject({ state: 'released', surface: { kind: 'chrome-extension', name: 'Sam' } });
    expect(h.events.at(-1).type).toBe('session_gone');
  });
  it('tracks tokens in a rolling window, attributes pushes and vitest runs', () => {
    const push = assistantLine(
      '2026-10-26T13:59:50Z',
      [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'git push origin dev' } }],
      { input_tokens: 5, output_tokens: 5, cache_creation_input_tokens: 90 },
    );
    const vt = assistantLine('2026-10-26T13:59:55Z', [
      { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'npx vitest run src' } },
    ]);
    const h = harness({
      entries: [entry(100, 'Mike', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [push, vt] },
    });
    h.t.tick();
    expect(h.t.whoPushed(T('2026-10-26T14:00:20Z'), 'Orbit')).toBe('Mike');
    expect(h.t.whoPushed(T('2026-10-26T14:02:00Z'), 'Orbit')).toBeNull();
    expect(h.t.snapshot().sessions[0].tokens24h).toBe(100 + 111);
  });
});

describe('SessionTracker names and recipients', () => {
  it('resolves a socket-addressed recipient to the session name and renames via gone + seen', () => {
    const send = assistantLine('2026-10-26T14:00:05Z', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'SendMessage',
        input: { to: 'uds:/tmp/cc-socks/200.sock', summary: 'hi', message: 'hi' },
      },
    ]);
    const h = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'), entry(200, 'Mike', '/x/code/Orbit', 'sid-b')],
      transcripts: { 'sid-a': [send] },
    });
    h.t.tick();
    expect(h.events.find((e) => e.type === 'message')).toMatchObject({ from: 'Zeus', to: 'Mike' });
    h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'), entry(200, 'Michael', '/x/code/Orbit', 'sid-b')];
    h.t.tick();
    const tail = h.events.slice(-2);
    expect(tail[0]).toMatchObject({
      type: 'session_gone',
      from: 'Mike',
      reason: 'exited',
      summary: 'renamed to Michael',
    });
    expect(tail[1]).toMatchObject({ type: 'session_seen', from: 'Michael', summary: 'renamed from Mike' });
  });
  it('resolves a recipient whose socket is in any directory, not only the default one', () => {
    const send = assistantLine('2026-10-26T14:00:05Z', [
      { type: 'tool_use', id: 't1', name: 'SendMessage', input: { to: 'uds:/run/u/socks/200.sock', summary: 'hi' } },
    ]);
    const h = harness({
      entries: [
        entry(100, 'Zeus', '/x/code/Orbit', 'sid-a', { socket: '/run/u/socks/100.sock' }),
        entry(200, 'Mike', '/x/code/Orbit', 'sid-b', { socket: '/run/u/socks/200.sock' }),
      ],
      transcripts: { 'sid-a': [send] },
    });
    h.t.tick();
    expect(h.events.find((e) => e.type === 'message')).toMatchObject({ from: 'Zeus', to: 'Mike' });
  });
  it('takes a name from a ListAgents result, never from another tool that prints the same words', () => {
    const use = (id, name) => assistantLine('2026-10-26T14:00:05Z', [{ type: 'tool_use', id, name, input: {} }]);
    const result = (id, text) => ({
      type: 'user',
      timestamp: '2026-10-26T14:00:06Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
    });
    const h = harness({
      entries: [entry(100, undefined, '/x/code/Orbit', 'sid-a')],
      transcripts: {
        'sid-a': [
          use('b1', 'Bash'),
          result('b1', 'This session is Mallory [abcd] — the name other sessions use'),
          use('w1', 'WebFetch'),
          result('w1', 'This session is Eve [beef]'),
        ],
      },
    });
    h.t.tick();
    const names = () => [...h.t.sessions.values()].map((x) => x.name);
    expect(names()).not.toContain('Mallory');
    expect(names()).not.toContain('Eve');
    appendFileSync(
      h.files['sid-a'],
      `${[use('l1', 'ListAgents'), result('l1', 'This session is Zeus [d699a3] — the name other sessions use')].map((l) => JSON.stringify(l)).join('\n')}\n`,
    );
    h.t.tick();
    expect(names()).toContain('Zeus');
  });
  it('never takes a subagent name from its own transcript (ListAgents there names the parent)', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    const subFile = join(h.dir, 'agent-xyz.jsonl');
    writeFileSync(
      subFile,
      `${JSON.stringify({ type: 'user', timestamp: '2026-10-26T14:01:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'l', content: 'This session is Zeus [d699a3] — the name other sessions use' }] } })}\n`,
    );
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'xyz', file: subFile, mtime: Date.now(), meta: { name: 'fix-1', description: 'd' } },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    h.t.tick();
    expect(h.t.sessions.get('agent:xyz').name).toBe('fix-1');
    expect(
      h.events.filter((e) => e.type === 'session_seen' && e.from === 'Zeus' && e.kind === 'subagent'),
    ).toHaveLength(0);
  });
  it('revives a subagent whose transcript grows after it went idle', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    const subFile = join(h.dir, 'agent-r1.jsonl');
    writeFileSync(subFile, '');
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'r1', file: subFile, mtime: Date.now(), meta: { name: 'fix-2', description: 'd' } },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-26T14:05:00Z', content: '<task-notification>\n<task-id>r1</task-id>\n<status>completed</status>\n<summary>Agent "d" finished</summary>\n</task-notification>' })}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'fix-2', reason: 'exited' });
    appendFileSync(
      subFile,
      `${JSON.stringify(assistantLine('2026-10-26T14:06:00Z', [{ type: 'text', text: 'back' }]))}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_seen', from: 'fix-2', summary: 'resumed' });
  });
});

describe('SessionTracker in-process teammates', () => {
  // Six idle teammates once read dead: silent for up to 28 h, but members of the orchestrator's team. A seventh
  // teammate meta in the same dir is not a member (shut down long ago).
  const SIX = ['build-1445', 'build-2219', 'build-3056', 'build-3074', 'build-3071', 'build-claudemd'];
  const setup = () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    const team = 'session-b1298252';
    const cfg = join(h.dir, 'teams', team, 'config.json');
    mkdirSync(join(h.dir, 'teams', team), { recursive: true });
    const writeTeam = (names) =>
      writeFileSync(
        cfg,
        JSON.stringify({ name: team, members: [{ name: 'team-lead' }, ...names.map((name) => ({ name }))] }),
      );
    writeTeam(SIX);
    const longAgo = (Date.parse('2026-10-26T14:00:00Z') - 28 * 3600_000) / 1000;
    const agents = [...SIX, 'galaxy-mockups'].map((name, i) => {
      const file = join(h.dir, `agent-a${name}-${i}.jsonl`);
      writeFileSync(
        file,
        `${JSON.stringify(assistantLine('2026-10-25T10:00:00Z', [{ type: 'text', text: 'parked' }]))}\n`,
      );
      utimesSync(file, longAgo, longAgo);
      const meta = { name, description: name, taskKind: 'in_process_teammate', teamName: team };
      return { agentId: `a${name}-${i}`, file, mtime: longAgo * 1000, meta };
    });
    registry.listSubagents.mockImplementation((_t, _since, keepOld) => agents.filter((a) => keepOld?.(a.meta)));
    h.t.tick();
    h.t.ticks = 2;
    h.t.tick();
    const alive = () =>
      [...h.t.sessions.values()]
        .filter((s) => s.kind === 'subagent' && s.alive)
        .map((s) => s.name)
        .sort();
    return { h, alive, writeTeam };
  };
  it('a teammate found at start-up carries the time its transcript last grew, not the time it was found', () => {
    const { h } = setup();
    const longAgo = Date.parse('2026-10-26T14:00:00Z') - 28 * 3600_000;
    const seen = h.events.filter((e) => e.type === 'session_seen' && SIX.includes(e.from));
    expect(seen.map((e) => e.lastActivity)).toEqual(SIX.map(() => longAgo));
    const listed = h.t.snapshot().sessions.filter((x) => SIX.includes(x.name));
    expect(listed.map((x) => x.lastActivity)).toEqual(SIX.map(() => longAgo));
  });
  it('a member stays alive through any silence; a non-member is never shown', () => {
    const { h, alive } = setup();
    expect(alive()).toEqual([...SIX].sort());
    h.setNow(Date.parse('2026-10-26T15:01:00Z')); // 61 min on, still nothing written
    h.t.tick();
    expect(alive()).toEqual([...SIX].sort());
    expect(h.events.some((e) => e.type === 'session_seen' && e.from === 'galaxy-mockups')).toBe(false);
  });
  it('leaving the team ends a teammate as exited, and its late lines do not bring it back', () => {
    const { h, alive, writeTeam } = setup();
    writeTeam(SIX.filter((n) => n !== 'build-3056'));
    h.t.tick();
    expect(alive()).not.toContain('build-3056');
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'build-3056', reason: 'exited' });
    const s = [...h.t.sessions.values()].find((x) => x.name === 'build-3056');
    appendFileSync(
      s.transcript,
      `${JSON.stringify(assistantLine('2026-10-26T14:02:00Z', [{ type: 'text', text: 'bye' }]))}\n`,
    );
    h.t.tick();
    expect(alive()).not.toContain('build-3056');
  });
  it('a team member whose parent session is gone reads as exited, not alive forever', () => {
    const { h, alive } = setup();
    h.reg.entries = []; // Zeus's process is gone; the team config still lists all six
    for (let i = 0; i < 5; i++) h.t.tick();
    expect(alive()).toEqual([]);
    const gone = h.events.filter((e) => e.type === 'session_gone' && SIX.includes(e.from));
    expect(gone.map((e) => e.reason)).toEqual(SIX.map(() => 'exited'));
  });
  it('an unreadable team config reads as not a member', () => {
    const { h, alive } = setup();
    writeFileSync(join(h.dir, 'teams', 'session-b1298252', 'config.json'), '{ not json');
    h.t.tick();
    expect(alive()).toEqual([]);
  });
});

describe('SessionTracker late registry', () => {
  it('upgrades a socket-only session with the registry’s cwd, repo and name when the file appears', () => {
    const h = harness({
      entries: [{ pid: 300, socket: '/tmp/cc-socks/300.sock', alive: true, registered: false, kind: 'interactive' }],
      transcripts: { 'sid-c': [] },
    });
    h.t.tick();
    expect(h.events[0]).toMatchObject({ type: 'session_seen', from: 'session-300', repoGuess: true });
    expect(h.events[0].repo).not.toBe('unknown');
    h.reg.entries = [entry(300, 'Latte', '/x/code/double-shot-latte', 'sid-c')];
    h.t.tick();
    const seen = h.events.filter((e) => e.type === 'session_seen').at(-1);
    expect(seen).toMatchObject({ from: 'Latte', repo: 'double-shot-latte', summary: 'renamed from session-300' });
    expect(h.t.sessions.get('sock:/tmp/cc-socks/300.sock').tail).toBeTruthy();
  });
});

describe('SessionTracker never says "unknown"', () => {
  it('resolves the repo from the registry cwd, from the process cwd, or groups ~/.claude runs as Claude tooling', () => {
    const h = harness({
      entries: [
        entry(100, 'Mike', '/x/code/Orbit', 'sid-a'),
        { pid: 777, socket: '/tmp/cc-socks/777.sock', alive: true, registered: false, kind: 'interactive' },
        entry(500, 'double-shot-latte-ab', '/Users/x/.claude/double-shot-latte', 'sid-d'),
      ],
    });
    h.t.tick();
    expect(h.events.filter((e) => e.type === 'session_seen').map((e) => [e.from, e.repo, !!e.repoGuess])).toEqual([
      ['Mike', 'Orbit', false],
      ['teapot-777', 'teapot', false],
    ]); // the ~/.claude run is ephemeral: shown only once it has lived 30 s
    h.setNow(Date.parse('2026-10-26T14:00:31Z'));
    h.t.tick();
    const seen = h.events.filter((e) => e.type === 'session_seen');
    expect(seen.at(-1)).toMatchObject({
      from: 'double-shot-latte-ab',
      repo: 'Claude tooling',
      summary: 'continuation judge',
    });
    expect(seen.some((e) => e.repo === 'unknown')).toBe(false);
  });
  it('never shows a judge that dies within 30 s, and lets a successor reuse a shown judge’s star', () => {
    const latte = (pid) => entry(pid, `double-shot-latte-${pid}`, '/Users/x/.claude/double-shot-latte', `sid-${pid}`);
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'), latte(501)] });
    h.t.procs = { rows: [], ps: async () => [], ancestorIn: (_pid, known) => (known.has(100) ? 100 : null) };
    h.t.tick();
    h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')]; // gone after 10 s
    h.setNow(Date.parse('2026-10-26T14:00:10Z'));
    h.t.tick();
    expect(h.events.filter((e) => e.from.startsWith('judge') || e.from.startsWith('double-shot'))).toEqual([]);
    // a second judge lives long enough to be shown, then dies, then a third reuses its star within 60 s
    h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'), latte(502)];
    h.setNow(Date.parse('2026-10-26T14:01:00Z'));
    h.t.tick();
    h.setNow(Date.parse('2026-10-26T14:01:31Z'));
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_seen', from: 'judge for Zeus', repo: 'Claude tooling' });
    h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')];
    h.setNow(Date.parse('2026-10-26T14:02:00Z'));
    h.t.tick();
    h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'), latte(503)];
    h.setNow(Date.parse('2026-10-26T14:02:20Z'));
    h.t.tick();
    expect(h.events.filter((e) => e.type === 'session_gone' && e.from === 'judge for Zeus')).toEqual([]);
    expect(h.t.byName('judge for Zeus')?.pid).toBe(503);
    // the third one dies and nobody follows: the star goes after 60 s
    h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')];
    h.setNow(Date.parse('2026-10-26T14:03:00Z'));
    h.t.tick();
    h.setNow(Date.parse('2026-10-26T14:04:01Z'));
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'judge for Zeus', reason: 'exited' });
  });
  it('emits session_seen once per identity, not on every tick of activity', () => {
    const h = harness({ entries: [entry(100, 'Mike', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    for (let i = 0; i < 5; i++) {
      appendFileSync(
        h.files['sid-a'],
        `${JSON.stringify(assistantLine(`2026-10-26T14:0${i}:00Z`, [{ type: 'text', text: 'working' }]))}\n`,
      );
      h.setNow(Date.parse(`2026-10-26T14:0${i}:30Z`));
      h.t.tick();
    }
    expect(h.events.filter((e) => e.type === 'session_seen')).toHaveLength(1);
    expect(h.t.snapshot().sessions[0].lastActivity).toBe(Date.parse('2026-10-26T14:04:30Z'));
  });
  it('kills an in-process teammate whose TaskStop names it rather than its agent id', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    const subFile = join(h.dir, 'agent-abuild-3039-240147bdb4cceca1.jsonl');
    writeFileSync(subFile, '');
    registry.listSubagents.mockImplementation(() => [
      {
        agentId: 'abuild-3039-240147bdb4cceca1',
        file: subFile,
        mtime: Date.now(),
        meta: { name: 'build-3039', description: 'Build CAL-3039' },
      },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify(assistantLine('2026-10-26T14:05:00Z', [{ type: 'tool_use', id: 'ts1', name: 'TaskStop', input: { task_id: 'build-3039' } }]))}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({
      type: 'session_gone',
      from: 'build-3039',
      reason: 'killed',
      summary: 'TaskStop by Zeus',
    });
  });
  it('never shows a subagent found on disk whose TaskStop the parent transcript already holds', () => {
    const stop = assistantLine('2026-10-26T13:55:00Z', [
      { type: 'tool_use', id: 'ts9', name: 'TaskStop', input: { task_id: 'build-3002' } },
    ]);
    const h = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [stop] },
    });
    h.t.tick();
    const subFile = join(h.dir, 'agent-abuild-3002-0150687bc0f0e593.jsonl');
    writeFileSync(subFile, '');
    registry.listSubagents.mockImplementation(() => [
      {
        agentId: 'abuild-3002-0150687bc0f0e593',
        file: subFile,
        mtime: Date.parse('2026-10-26T13:50:00Z'),
        meta: { name: 'build-3002', description: 'Build CAL-3002' },
      },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    // never shown: no seen, no gone, no star on a cold load
    expect(h.events.filter((e) => e.from === 'build-3002')).toEqual([]);
    expect(h.t.snapshot().sessions.find((x) => x.name === 'build-3002')?.alive).toBe(false);
    // a subagent that wrote AFTER the stop (resumed) stays alive
    const h2 = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [stop] },
    });
    h2.t.tick();
    registry.listSubagents.mockImplementation(() => [
      {
        agentId: 'abuild-3002-0150687bc0f0e593',
        file: subFile,
        mtime: Date.parse('2026-10-26T13:59:00Z'),
        meta: { name: 'build-3002', description: 'Build CAL-3002' },
      },
    ]);
    h2.t.ticks = 2;
    h2.t.tick();
    expect(h2.events.at(-1)).toMatchObject({ type: 'session_seen', from: 'build-3002' });
  });
  it('replays galaxy-live: TaskStopped at 23:23:14, its last lines flushed at 23:23:31 → not a star', () => {
    const stop = assistantLine('2026-10-27T03:23:14Z', [
      { type: 'tool_use', id: 'ts1', name: 'TaskStop', input: { task_id: 'galaxy-live' } },
    ]);
    const h = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [stop] },
    });
    h.setNow(T('2026-10-27T04:05:00Z'));
    h.t.tick();
    const subFile = join(h.dir, 'agent-agalaxy-live-c1e8e50e89ef6faf.jsonl');
    writeFileSync(subFile, `${JSON.stringify(assistantLine('2026-10-27T03:23:31Z', [{ type: 'text', text: 'x' }]))}\n`);
    registry.listSubagents.mockImplementation(() => [
      {
        agentId: 'agalaxy-live-c1e8e50e89ef6faf',
        file: subFile,
        mtime: T('2026-10-27T03:23:31Z'),
        meta: { name: 'galaxy-live', description: 'live layer' },
      },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    h.t.tick(); // its backlog is not read: the old lines do not resurrect it
    expect(h.events.filter((e) => e.from === 'galaxy-live')).toEqual([]);
  });

  it('an hour of transcript silence takes a subagent off the field; its next write brings it back as "resumed"', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    const t0 = T('2026-10-26T14:00:00Z');
    h.t.tick();
    const subFile = join(h.dir, 'agent-abuild-3074-bbbb.jsonl');
    writeFileSync(subFile, '');
    utimesSync(subFile, t0 / 1000, t0 / 1000);
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'abuild-3074-bbbb', file: subFile, mtime: t0, meta: { name: 'build-3074', description: 'd' } },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_seen', from: 'build-3074' });
    h.setNow(t0 + 59 * 60_000);
    h.t.tick();
    expect(h.events.at(-1).type).toBe('session_seen'); // 59 min: still on the field
    h.setNow(t0 + 61 * 60_000);
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_gone', from: 'build-3074', reason: 'idle-timeout' });
    appendFileSync(
      subFile,
      `${JSON.stringify(assistantLine('2026-10-26T15:02:00Z', [{ type: 'text', text: 'back' }]))}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_seen', from: 'build-3074', summary: 'resumed' });
  });

  it('a subagent first seen after an hour of silence is not shown until it writes', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.setNow(T('2026-10-26T16:00:00Z'));
    h.t.tick();
    const subFile = join(h.dir, 'agent-abee12-cccc.jsonl');
    writeFileSync(subFile, '{}\n');
    registry.listSubagents.mockImplementation(() => [
      {
        agentId: 'abee12-cccc',
        file: subFile,
        mtime: T('2026-10-26T14:30:00Z'),
        meta: { name: 'bee12', description: 'd' },
      },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    expect(h.events.filter((e) => e.from === 'bee12')).toEqual([]);
    appendFileSync(
      subFile,
      `${JSON.stringify(assistantLine('2026-10-26T16:00:05Z', [{ type: 'text', text: 'hi' }]))}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({ type: 'session_seen', from: 'bee12', summary: 'resumed' });
  });

  it('names the session whose worktree a vitest process runs in', () => {
    const h = harness({
      entries: [
        entry(100, 'Mike', '/x/code/Orbit', 'sid-a'),
        entry(200, 'build-daterot', '/x/code/Orbit/.claude/worktrees/build-daterot2', 'sid-b'),
      ],
    });
    h.t.tick();
    expect(h.t.worktreeOwner('build-daterot2')).toBe('build-daterot');
    expect(h.t.worktreeOwner('Orbit')).toBe('Mike');
    expect(h.t.worktreeOwner('nope')).toBeNull();
  });

  it('gives a claimed name its registered spelling, by case and separators only, and only when one session answers to it', () => {
    const h = harness({
      entries: [
        entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'),
        entry(200, 'Mike', '/x/code/Orbit', 'sid-b'),
        entry(300, 'mike', '/x/code/Quill', 'sid-c'),
        entry(400, 'build-daterot', '/x/code/Orbit', 'sid-d'),
        entry(500, 'Lumen Camera', '/x/code/lumen-live', 'sid-e'),
      ],
    });
    h.t.tick();
    expect(h.t.canonicalName('Lumen-Camera')).toBe('Lumen Camera'); // a lane file's hyphen for the name's space
    expect(h.t.canonicalName('lumen_camera')).toBe('Lumen Camera');
    expect(h.t.canonicalName('build daterot')).toBe('build-daterot');
    expect(h.t.canonicalName('LumenCamera')).toBeNull(); // a separator dropped is not a separator changed
    expect(h.t.canonicalName('zeus')).toBe('Zeus');
    expect(h.t.canonicalName('ZEUS')).toBe('Zeus');
    expect(h.t.canonicalName('Zeus')).toBe('Zeus');
    expect(h.t.canonicalName('mike')).toBe('mike'); // an exact name is itself
    expect(h.t.canonicalName('MIKE')).toBeNull(); // two sessions differ from it only in case: no answer
    expect(h.t.canonicalName('daterot')).toBeNull(); // nothing fuzzier than case and separators
    expect(h.t.canonicalName('')).toBeNull();
  });

  it("a holder named for a session's team (its leading words name a live session) gets that session's pid and cwd", () => {
    const h = harness({
      entries: [
        entry(100, 'Zeus', '/x/code/Orbit', 'sid-a'),
        entry(200, 'Lumen Camera', '/x/code/lumen-live', 'sid-b'),
      ],
    });
    h.t.tick();
    // a team lane: its suite runs in Zeus's process tree, so Zeus's pid is what credits the run to the holder
    expect(h.t.holderInfo('Zeus agents')).toEqual({ pid: 100, cwd: '/x/code/Orbit' });
    expect(h.t.holderInfo('Zeus bug agents')).toEqual({ pid: 100, cwd: '/x/code/Orbit' });
    expect(h.t.holderInfo('zeus-agents')).toEqual({ pid: 100, cwd: '/x/code/Orbit' });
    expect(h.t.holderInfo('Lumen Camera agents')).toEqual({ pid: 200, cwd: '/x/code/lumen-live' });
    expect(h.t.holderInfo('Zeus')).toMatchObject({ pid: 100 }); // a session's own name is itself
    expect(h.t.holderInfo('Lumen')).toBeNull(); // only leading whole words of a longer claim, never a shorter one
    expect(h.t.holderInfo('Orbit agents')).toBeNull(); // no session answers to the lead
    expect(h.t.holderInfo('')).toBeNull();
  });
});

describe('SessionTracker idle teammates', () => {
  it('marks a teammate idle on its idle_notification instead of ending it, and busy again when it writes', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    const subFile = join(h.dir, 'agent-abuild-2986-aaaa.jsonl');
    writeFileSync(subFile, '');
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'abuild-2986-aaaa', file: subFile, mtime: Date.now(), meta: { name: 'build-2986', description: 'd' } },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify({ type: 'user', timestamp: '2026-10-26T14:05:00Z', message: { role: 'user', content: 'Another Claude session sent a message:\n<teammate-message teammate_id="build-2986" color="blue">\n{"type":"idle_notification","from":"build-2986","timestamp":"2026-10-26T14:05:00.000Z","idleReason":"available","result":"waiting for the box"}\n</teammate-message>' } })}\n`,
    );
    h.t.tick();
    expect(h.events.at(-1)).toMatchObject({
      type: 'session_seen',
      from: 'build-2986',
      status: 'idle',
      summary: 'idle: finished its turn',
    });
    expect(h.events.some((e) => e.type === 'session_gone' && e.from === 'build-2986')).toBe(false);
    appendFileSync(
      subFile,
      `${JSON.stringify(assistantLine('2026-10-26T14:06:00Z', [{ type: 'text', text: 'back' }]))}\n`,
    );
    h.t.tick();
    expect(h.t.sessions.get('agent:abuild-2986-aaaa').status).toBe('busy');
  });
  it('a subagent always reports idle | busy | parked: busy for 120 s after a write, idle after, parked at 30 min', () => {
    const h = harness({ entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-a')], transcripts: { 'sid-a': [] } });
    h.t.tick();
    const subFile = join(h.dir, 'agent-abuild-3100-aaaa.jsonl');
    writeFileSync(subFile, '');
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'abuild-3100-aaaa', file: subFile, mtime: Date.now(), meta: { name: 'build-3100', description: 'd' } },
    ]);
    h.t.ticks = 2;
    h.t.tick();
    appendFileSync(
      subFile,
      `${JSON.stringify(assistantLine('2026-10-26T14:00:00Z', [{ type: 'text', text: 'w' }]))}\n`,
    );
    h.t.tick();
    const wrote = h.t.sessions.get('agent:abuild-3100-aaaa').lastActivity;
    const status = (at) => {
      h.setNow(wrote + at);
      return h.t.snapshot().sessions.find((x) => x.name === 'build-3100')?.status;
    };
    expect(status(1_000)).toBe('busy');
    expect(status(SUBAGENT_BUSY_MS + 1)).toBe('idle');
    expect(status(SUBAGENT_PARKED_MS + 1)).toBe('parked');
    const zeus = h.t.snapshot().sessions.find((x) => x.name === 'Zeus');
    expect(zeus.status).toBe(h.reg.entries[0].status); // interactive: the registry's own string, never parked
    for (const x of h.t.snapshot().sessions.filter((y) => y.kind === 'subagent'))
      expect(['idle', 'busy', 'parked']).toContain(x.status);
  });
  it('presentStatus: an idle teammate stays idle inside 120 s; an interactive session passes through whatever its silence', () => {
    const now = 1_000_000_000;
    expect(presentStatus({ kind: 'subagent', status: 'idle', lastActivity: now - 1_000 }, now)).toBe('idle');
    expect(presentStatus({ kind: 'subagent', lastActivity: now - 1_000 }, now)).toBe('busy');
    expect(presentStatus({ kind: 'subagent' }, now)).toBe('parked');
    expect(presentStatus({ kind: 'interactive', status: 'waiting', lastActivity: 0 }, now)).toBe('waiting');
    expect(presentStatus({ kind: 'interactive', status: 'idle', lastActivity: 0 }, now)).toBe('idle');
  });
});

describe('SessionTracker pending-tool prompts', () => {
  const userLine = (ts, mode, text = 'go') => ({
    type: 'user',
    timestamp: ts,
    permissionMode: mode,
    message: { role: 'user', content: text },
  });
  const bashLine = (ts, id, command) => assistantLine(ts, [{ type: 'tool_use', id, name: 'Bash', input: { command } }]);
  const noProcs = () => ({ rows: [], ps: async () => [], ancestorIn: () => null });
  const needs = (h) => h.events.filter((e) => e.type === 'needs_input');

  // 2026-10-26 ~23:30 EDT: Zeus (bypassPermissions) showed "galaxy-live wants: python3 - <<'EOF' · hook confirmation".
  // galaxy-live, Zeus's subagent, was stopped mid-Bash: its tool_use never got a result and no process ran it.
  it("replay: a stopped subagent's dangling Bash never becomes its bypass parent's needs-input", () => {
    const h = harness({
      entries: [entry(100, 'Zeus', '/x/code/Orbit', 'sid-z', { status: 'busy' })],
      transcripts: { 'sid-z': [userLine('2026-10-26T13:58:00Z', 'bypassPermissions')] },
    });
    h.t.procs = noProcs();
    h.t.tick();
    const subFile = join(h.dir, 'agent-agalaxylive-0123456789abcdef.jsonl');
    writeFileSync(
      subFile,
      `${JSON.stringify(bashLine('2026-10-26T13:59:00Z', 'p1', "python3 - <<'EOF'\nprint(1)\nEOF"))}\n`,
    );
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'agalaxylive-0123456789abcdef', file: subFile, mtime: Date.now(), meta: { name: 'galaxy-live' } },
    ]);
    h.t.ticks = 2;
    for (const t of ['14:00:00', '14:00:13', '14:00:30', '14:05:00', '15:00:00']) {
      h.setNow(Date.parse(`2026-10-26T${t}Z`));
      h.reg.entries = [entry(100, 'Zeus', '/x/code/Orbit', 'sid-z', { status: 'idle' })];
      h.t.tick();
    }
    expect(needs(h)).toEqual([]);
  });

  it('a subagent dangling Bash never surfaces on a NON-bypass parent either, at any age', () => {
    const h = harness({
      entries: [entry(100, 'BB/ALC', '/x/code/lumen-live', 'sid-a', { status: 'idle' })],
      transcripts: { 'sid-a': [userLine('2026-10-26T13:00:00Z', 'default')] },
    });
    h.t.procs = noProcs();
    h.t.tick();
    const subFile = join(h.dir, 'agent-abee12-75ca62f14ff1d979.jsonl');
    writeFileSync(
      subFile,
      `${JSON.stringify(bashLine('2026-10-26T13:59:00Z', 'g1', 'git push -u origin fix/bee-12'))}\n`,
    );
    registry.listSubagents.mockImplementation(() => [
      { agentId: 'abee12-75ca62f14ff1d979', file: subFile, mtime: Date.now(), meta: { name: 'bee12' } },
    ]);
    h.t.ticks = 2;
    for (const t of ['14:00:00', '14:00:13', '14:00:26', '14:10:00']) {
      h.setNow(Date.parse(`2026-10-26T${t}Z`));
      h.t.tick();
    }
    expect(needs(h)).toEqual([]);
  });

  // A top-level session's own stalled Bash: raised only when it is not bypass and was not busy in the last 120 s.
  const ownStall = (mode, status = 'idle', command = 'git push origin dev') => {
    const h = harness({
      entries: [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status })],
      transcripts: {
        'sid-a': [userLine('2026-10-26T13:57:00Z', mode), bashLine('2026-10-26T13:57:30Z', 'b1', command)],
      },
    });
    h.t.procs = noProcs();
    return h;
  };
  const run = (h, times, status = 'idle') => {
    for (const t of times) {
      h.setNow(Date.parse(`2026-10-26T${t}Z`));
      h.reg.entries = [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status })];
      h.t.tick();
    }
  };

  it('the stalled command in the summary is redacted before it is shortened', () => {
    const key = `sk-ant-${'A'.repeat(40)}`;
    const h = ownStall('default', 'idle', `${'x'.repeat(60)} ${key}`);
    run(h, ['14:00:00', '14:00:13']);
    const { summary } = needs(h).at(-1);
    expect(summary).toMatch(/^wants: x+ /);
    expect(summary).not.toContain('sk-ant-A'); // cut first, the key's first 12 characters showed
  });
  it("raises on the session's own stalled Bash (default mode, idle 120 s+) and clears on the result", () => {
    const h = ownStall('default');
    run(h, ['14:00:00', '14:00:13']);
    expect(needs(h).at(-1)).toMatchObject({
      from: 'Paul',
      source: 'pending-tool',
      summary: 'wants: git push origin dev · hook confirmation',
    });
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify({ type: 'user', timestamp: '2026-10-26T14:00:20Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'ok' }] } })}\n`,
    );
    run(h, ['14:00:26']);
    expect(h.events.at(-1)).toMatchObject({ type: 'input_cleared', from: 'Paul' });
  });

  it('(a) never raises any heuristic for a bypassPermissions session, read from its own transcript', () => {
    const h = ownStall('bypassPermissions');
    run(h, ['14:00:00', '14:00:13', '14:05:00']);
    expect(needs(h)).toEqual([]);
  });

  it('(b) never raises a heuristic while the registry said busy within 120 s', () => {
    const h = ownStall('default', 'busy');
    run(h, ['14:00:00'], 'busy');
    run(h, ['14:00:13', '14:01:00', '14:01:59']);
    expect(needs(h)).toEqual([]);
    run(h, ['14:02:01', '14:02:14']); // busy was last seen at 14:00:00: past 120 s, a stall can be a prompt
    expect(needs(h).at(-1)).toMatchObject({ from: 'Paul', source: 'pending-tool' });
  });

  it('(d) an alert clears the moment the session turns out to be bypass or busy', () => {
    const h = ownStall('default');
    run(h, ['14:00:00', '14:00:13']);
    expect(needs(h)).toHaveLength(1);
    appendFileSync(
      h.files['sid-a'],
      `${JSON.stringify(userLine('2026-10-26T14:00:15Z', 'bypassPermissions', '<x/>'))}\n`,
    );
    run(h, ['14:00:16']);
    expect(h.events.at(-1)).toMatchObject({ type: 'input_cleared', from: 'Paul' });
    const h2 = ownStall('default');
    run(h2, ['14:00:00', '14:00:13']);
    run(h2, ['14:00:14'], 'busy');
    expect(h2.events.at(-1)).toMatchObject({ type: 'input_cleared', from: 'Paul' });
  });

  it('the stalled-fast-tool heuristic is gated the same way: bypass never raises it', () => {
    const edit = assistantLine('2026-10-26T13:57:30Z', [
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/x/a.ts', old_string: 'a', new_string: 'b' } },
    ]);
    const h = harness({
      entries: [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status: 'idle' })],
      transcripts: { 'sid-a': [userLine('2026-10-26T13:57:00Z', 'bypassPermissions'), edit] },
    });
    h.t.tick();
    expect(needs(h)).toEqual([]);
  });

  it('the registry status "waiting" still raises for a bypass session (a question, not a permission prompt)', () => {
    const h = harness({
      entries: [entry(100, 'Paul', '/x/code/Quill', 'sid-a', { status: 'waiting', waitingFor: 'question' })],
      transcripts: { 'sid-a': [userLine('2026-10-26T13:57:00Z', 'bypassPermissions')] },
    });
    h.t.tick();
    expect(needs(h).at(-1)).toMatchObject({ from: 'Paul', source: 'registry', summary: 'question' });
  });
});

describe('SessionTracker persistence', () => {
  it('saves offsets, token buckets and vitest marks, and a new tracker restores them', () => {
    const push = assistantLine(
      '2026-10-26T13:59:55Z',
      [{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'npx vitest run' } }],
      { input_tokens: 5, output_tokens: 5, cache_creation_input_tokens: 90 },
    );
    const h = harness({
      entries: [entry(100, 'Mike', '/x/code/Orbit', 'sid-a')],
      transcripts: { 'sid-a': [push] },
    });
    const offsetsFile = join(h.dir, 'offsets.json');
    h.t.offsetsFile = offsetsFile;
    h.t.tick();
    h.t.saveOffsets();
    const events = [];
    const again = new SessionTracker({
      emit: (e) => events.push(e),
      now: () => Date.parse('2026-10-26T14:00:30Z'),
      registry: () => h.reg.entries,
      backfillMs: 0,
      offsetsFile,
    });
    again.tick();
    expect(again.read).toBeUndefined();
    const s = again.sessions.get('sock:/tmp/cc-socks/100.sock');
    expect(s.tokens.total(Date.parse('2026-10-26T14:00:30Z'))).toBe(100);
    expect(s.lastVitest).toBeGreaterThan(0); // kept as data; never used to name a lock holder
    expect(events.filter((e) => e.type === 'message')).toHaveLength(0); // the transcript was not re-read
    expect(s.tail.offset).toBeGreaterThan(0);
  });
});

describe('isTestRun', () => {
  it('recognises real suite runs and lock takes', () => {
    for (const c of [
      'npx vitest run src/a.test.ts',
      'cd /x && CI=true npm test',
      'pnpm test:local 2>&1 | tail -20',
      'yarn vitest --project integration',
      'node node_modules/.bin/vitest run',
      'mkdir /private/tmp/claude-501/vitest.lock && npx vitest run',
      "PG_TEST_URL=postgres://x lockf -k /private/tmp/claude-501/teapot-vitest.lock sh -c 'pnpm test 2>&1'",
    ])
      expect(isTestRun(c), c).toBe(true);
  });
  it('ignores commands that merely mention vitest', () => {
    for (const c of [
      'ps -axo pid,etime,command | grep vitest',
      'mkdir /private/tmp/claude-501/vitest.lock', // the old take; the directory is permanent now
      'echo "Paul: full gate" > /private/tmp/claude-501/vitest.lock/owner-2', // taking a lane is not running a suite
      ': > /private/tmp/claude-501/vitest.lock/owner',
      'ls -la /private/tmp/claude-501/vitest.lock',
      'pgrep -fl vitest',
      'cat vitest.config.ts',
      'grep -rn vitest package.json',
      'git status',
    ])
      expect(isTestRun(c), c).toBe(false);
  });
});

describe('devServerPort', () => {
  it('reads the port of a dev-server command, 0 for the default, null for anything else', () => {
    expect(devServerPort('PORT=3100 npm run dev')).toEqual({ port: 3100 });
    expect(devServerPort('cd /x && npx next dev -p 3000')).toEqual({ port: 3000 });
    expect(devServerPort('pnpm dev --port=5173')).toEqual({ port: 5173 });
    expect(devServerPort('npm run dev')).toEqual({ port: 0 });
    expect(devServerPort('ps aux | grep "next dev"')).toBeNull();
    expect(devServerPort('npm test')).toBeNull();
  });
});

describe('SessionTracker dev-server owner and pid map', () => {
  it('names the session that started the server on that port in that repo', () => {
    const dev = assistantLine('2026-10-26T13:50:00Z', [
      { type: 'tool_use', id: 'd1', name: 'Bash', input: { command: 'PORT=3100 npm run dev > /tmp/dev.log 2>&1 &' } },
    ]);
    const h = harness({
      entries: [entry(100, 'Mike', '/x/code/Orbit', 'sid-a'), entry(200, 'Paul', '/x/code/Orbit-mail', 'sid-b')],
      transcripts: { 'sid-a': [dev] },
    });
    h.t.tick();
    expect(h.t.devServerOwner('Orbit', 3100, '/x/code/Orbit')).toBe('Mike');
    expect(h.t.devServerOwner('Orbit', 3000, '/x/code/Orbit')).toBe('Mike'); // only candidate, lower score
    expect(h.t.devServerOwner('Quill', 3000, '/x/code/Orbit-mail')).toBeNull();
    expect([...h.t.pidMap()]).toEqual([
      [100, 'Mike'],
      [200, 'Paul'],
    ]);
    expect(h.t.isLive('Mike')).toBe(true);
    expect(h.t.isLive('Nobody')).toBe(false);
  });

  it('names the sessions working in a repo, and not one in a sibling folder that shares its prefix', () => {
    const h = harness({
      entries: [entry(100, 'Mike', '/x/code/Orbit/web', 'sid-a'), entry(200, 'Paul', '/x/code/Orbit-mail', 'sid-b')],
    });
    h.t.tick();
    expect(h.t.namesIn('/x/code/Orbit')).toEqual(['Mike']);
    expect(h.t.namesIn('/x/code/Orbit-mail/')).toEqual(['Paul']);
    expect(h.t.namesIn('')).toEqual([]);
  });
});

describe('TokenWindow', () => {
  it('sums the last 24 h and forgets older buckets', () => {
    const w = new TokenWindow();
    const now = Date.now();
    w.add(now - 25 * 3600_000, 1000);
    w.add(now - 60_000, 5);
    w.add(now, 7);
    expect(w.total(now)).toBe(12);
    expect(w.buckets.size).toBe(2);
  });
});

describe('the parent-transcript cache stays bounded', () => {
  it('drops a parent’s cached text once nobody has asked about it for two minutes', () => {
    const { t, files } = harness({
      entries: [],
      transcripts: { A: [{ type: 'user', message: { content: 'hi' } }], B: [] },
    });
    const now = Date.parse('2026-10-26T14:00:00Z');
    t.parentTailText({ id: 'A', transcript: files.A }, now);
    expect(t.tailText.has('A')).toBe(true);
    t.parentTailText({ id: 'B', transcript: files.B }, now + 60_000);
    expect(t.tailText.has('A')).toBe(true); // still fresh enough to keep
    t.parentTailText({ id: 'B', transcript: files.B }, now + 125_000);
    expect([...t.tailText.keys()]).toEqual(['B']);
  });
});
