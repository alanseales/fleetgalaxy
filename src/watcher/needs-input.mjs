// @ts-check
// When is a session blocked on the user?
//
// Primary signal (found on this machine, Claude Code 2.1.31x): the session registry file
// ~/.claude/sessions/<pid>.json carries `status`, one of "busy" | "shell" | "idle" | "waiting",
// plus an optional `waitingFor` string. "waiting" is written while a permission prompt or a
// question (AskUserQuestion, plan approval) is open. That is read in registry.mjs.
//
// Fallback heuristic (this file): the transcript's newest line is an assistant tool_use whose
// result has not arrived for > 20 s, on a tool that normally returns at once. Bash (which may
// run for minutes), Agent, Monitor and the background-task tools never qualify.

import { redactString } from '../redact.mjs';

export const STALL_MS = 20_000;

/** Tools that return in well under a second when nothing is blocking them. */
const FAST_TOOLS = new Set([
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'LS',
  'SendMessage',
  'ListAgents',
  'TaskStop',
  'TaskOutput',
  'TodoWrite',
  'AskUserQuestion',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'Skill',
  'ToolSearch',
]);

/** Tools whose pending state IS a question to the human, however long it has been. */
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

/**
 * @param {{tool: string, input?: any, ts?: number}|null|undefined} pending the newest tool_use without a result
 * @param {number} now
 * @returns {{tool: string, summary: string}|null}
 */
export function needsInputHeuristic(pending, now) {
  if (!pending?.tool) return null;
  const { tool, input } = pending;
  if (QUESTION_TOOLS.has(tool)) return { tool, summary: questionSummary(tool, input) };
  if (!FAST_TOOLS.has(tool)) return null;
  if (tool === 'Bash') return null; // never reached (not in FAST_TOOLS) but stated for the reader
  const age = now - (pending.ts ?? now);
  if (age < STALL_MS) return null;
  return { tool, summary: `Permission: ${tool}${toolTarget(input)} (no answer for ${Math.round(age / 1000)} s)` };
}

/** @param {any} input */
function toolTarget(input) {
  if (!input || typeof input !== 'object') return '';
  const p = input.file_path || input.path || input.pattern || input.to || input.skill;
  if (typeof p !== 'string') return '';
  const clean = redactString(p); // redact first, then shorten
  const short = clean.length > 60 ? `…${clean.slice(-59)}` : clean;
  return ` ${short}`;
}

/** @param {string} tool @param {any} input */
function questionSummary(tool, input) {
  if (tool === 'ExitPlanMode') return 'Approve the plan?';
  const q = input && Array.isArray(input.questions) && input.questions[0];
  const text =
    q && typeof q.question === 'string'
      ? q.question
      : typeof input?.question === 'string'
        ? input.question
        : 'Question';
  const clean = redactString(text); // redact first, then shorten
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
}

/**
 * Tracks pending tool calls per transcript so the heuristic can see the newest one.
 */
export class PendingTools {
  constructor() {
    /** @type {Map<string, {tool: string, input: any, ts: number}>} */
    this.byId = new Map();
    /** @type {{id: string, tool: string, input: any, ts: number}|null} */
    this.newest = null;
  }
  /** @param {{id?: string, tool?: string, input?: any, ts?: number}} o */
  use(o) {
    if (!o.id) return;
    const entry = { tool: o.tool || '', input: o.input, ts: o.ts ?? Date.now() };
    if (
      entry.tool === 'Bash' &&
      entry.input &&
      (entry.input.run_in_background === true || entry.input.run_in_background === 'true')
    )
      return;
    this.byId.set(o.id, entry);
    this.newest = { id: o.id, ...entry };
    if (this.byId.size > 200) this.byId.delete(this.byId.keys().next().value);
  }
  /** @param {string} id */
  result(id) {
    this.byId.delete(id);
    if (this.newest && this.newest.id === id) this.newest = null;
  }
  /** Any later line (a new user turn, an assistant text) clears the "newest pending" notion. */
  settle() {
    this.newest = null;
  }
  /** @param {number} now */
  blocked(now) {
    return needsInputHeuristic(this.newest, now);
  }
  /** The newest pending Bash call older than STALL_MS, for the process check (a prompt vs a long-running command). */
  /** @param {number} now */
  stalledBash(now) {
    const p = this.newest;
    if (p?.tool !== 'Bash' || typeof p.input?.command !== 'string') return null;
    if (now - p.ts < STALL_MS) return null;
    return { command: p.input.command, ts: p.ts, id: p.id };
  }
}

/** A distinctive 40-char slice of a command, after any leading `cd … &&`, to look for in the process table. */
/** @param {string} command */
export function commandSlice(command) {
  const first = command.split('\n').find((l) => l.trim()) || ''; // a heredoc body never reaches ps
  const body = first.replace(/^\s*\(?\s*cd\s+[^&;|]+(?:&&|;)\s*/, '').trim();
  return body.slice(0, 40);
}

/**
 * Is a Bash call still running, or is the terminal holding a prompt for it (a permission or a hook confirmation)?
 * No process whose command line contains the slice → it is a prompt.
 * @param {string} command @param {{command: string}[]} procRows
 */
export function commandIsRunning(command, procRows) {
  const slice = commandSlice(command);
  if (slice.length < 8) return true; // too short to be distinctive: assume running, never alarm on a guess
  return procRows.some((r) => r.command.includes(slice));
}
