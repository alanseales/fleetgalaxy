import { describe, expect, it } from 'vitest';
import {
  commandIsRunning,
  commandSlice,
  needsInputHeuristic,
  PendingTools,
  STALL_MS,
} from '../src/watcher/needs-input.mjs';

describe('needsInputHeuristic', () => {
  const t0 = 1_000_000;
  it('flags a fast tool with no result for more than 20 s', () => {
    expect(
      needsInputHeuristic({ tool: 'Edit', input: { file_path: '/repo/src/a.ts' }, ts: t0 }, t0 + STALL_MS + 1),
    ).toEqual({
      tool: 'Edit',
      summary: 'Permission: Edit /repo/src/a.ts (no answer for 20 s)',
    });
  });
  it('does not flag before 20 s', () => {
    expect(needsInputHeuristic({ tool: 'Edit', input: {}, ts: t0 }, t0 + STALL_MS - 1)).toBeNull();
  });
  it('never flags Bash, Agent, Monitor or a browser tool, however long they run', () => {
    for (const tool of ['Bash', 'Agent', 'Monitor', 'WebFetch', 'mcp__claude-in-chrome__computer']) {
      expect(needsInputHeuristic({ tool, input: {}, ts: t0 }, t0 + 10 * STALL_MS)).toBeNull();
    }
  });
  it('a long question is redacted before it is shortened', () => {
    const question = `${'x'.repeat(145)} sk-ant-${'A'.repeat(40)}`;
    const r = needsInputHeuristic({ tool: 'AskUserQuestion', input: { questions: [{ question }] }, ts: t0 }, t0);
    expect(r.summary).toMatch(/^x+ /);
    expect(r.summary).not.toContain('sk-ant-A'); // cut first, the key's first characters showed
  });
  it('flags a pending question tool at once, with the question text', () => {
    expect(
      needsInputHeuristic(
        { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which Stripe mode?' }] }, ts: t0 },
        t0,
      ),
    ).toEqual({ tool: 'AskUserQuestion', summary: 'Which Stripe mode?' });
    expect(needsInputHeuristic({ tool: 'ExitPlanMode', input: {}, ts: t0 }, t0)).toEqual({
      tool: 'ExitPlanMode',
      summary: 'Approve the plan?',
    });
  });
  it('returns null with nothing pending', () => {
    expect(needsInputHeuristic(null, t0)).toBeNull();
  });
});

describe('PendingTools', () => {
  it('tracks the newest unanswered call and clears it on its result or any later line', () => {
    const p = new PendingTools();
    p.use({ id: 'a', tool: 'Read', input: { file_path: '/x' }, ts: 1 });
    expect(p.blocked(1 + STALL_MS + 1)).toMatchObject({ tool: 'Read' });
    p.result('a');
    expect(p.blocked(1 + STALL_MS + 1)).toBeNull();
    p.use({ id: 'b', tool: 'Write', input: {}, ts: 1 });
    p.settle();
    expect(p.blocked(1 + STALL_MS + 1)).toBeNull();
  });
  it('ignores a background Bash entirely', () => {
    const p = new PendingTools();
    p.use({ id: 'c', tool: 'Bash', input: { command: 'sleep 999', run_in_background: true }, ts: 1 });
    expect(p.newest).toBeNull();
  });
});

describe('pending Bash vs a live process', () => {
  it('takes the slice after a leading cd and finds it in the process table', () => {
    expect(commandSlice('cd /Users/x/code/lumen-app && git push -u origin fix/bee-12 2>&1 | tail -3')).toBe(
      'git push -u origin fix/bee-12 2>&1 | tai',
    );
    const rows = [{ command: '/bin/zsh -c git push -u origin fix/bee-12 2>&1 | tail -3' }];
    expect(commandIsRunning('cd /x && git push -u origin fix/bee-12 2>&1 | tail -3', rows)).toBe(true);
    expect(commandIsRunning('cd /x && git push -u origin fix/bee-12 2>&1 | tail -3', [])).toBe(false);
    expect(commandIsRunning('ls', [])).toBe(true); // too short to judge: never an alarm
    // a heredoc: only the first line can appear in ps
    expect(commandSlice("python3 - <<'EOF'\nimport os\nprint(1)\nEOF")).toBe("python3 - <<'EOF'");
    expect(
      commandIsRunning("python3 - <<'EOF'\nimport os\nEOF", [{ command: "/bin/zsh -c eval 'python3 - <<'EOF'" }]),
    ).toBe(true);
  });
  it('PendingTools reports a stalled Bash call but not a fresh one or a background one', () => {
    const p = new PendingTools();
    p.use({ id: 'b', tool: 'Bash', input: { command: 'git push origin dev' }, ts: 1000 });
    expect(p.stalledBash(1000 + STALL_MS - 1)).toBeNull();
    expect(p.stalledBash(1000 + STALL_MS + 1)).toMatchObject({ command: 'git push origin dev', id: 'b' });
    p.result('b');
    expect(p.stalledBash(1000 + STALL_MS + 1)).toBeNull();
  });
});
