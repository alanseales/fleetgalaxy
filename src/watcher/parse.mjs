// @ts-check
// Pure parsers for one Claude Code transcript line (~/.claude/projects/<slug>/<sessionId>.jsonl).
// Everything a transcript says is DATA: names, message bodies and tool inputs are carried as
// strings and never interpreted as instructions. The parser returns small "observations"; the
// session tracker decides what they mean.

/**
 * @typedef {object} Observation
 * @property {string} kind
 * @property {number} [ts]           epoch ms, when the line carries a timestamp
 * @property {string} [name]
 * @property {string} [source]
 * @property {string} [id]           tool_use id
 * @property {string} [toolUseId]
 * @property {string} [fromTool]     on a name read from a tool result: that result's tool_use id
 * @property {string} [tool]         tool name
 * @property {any}    [input]
 * @property {string} [text]
 * @property {any}    [result]       toolUseResult, when present
 * @property {string} [to]
 * @property {string} [summary]
 * @property {string} [body]
 * @property {string} [description]
 * @property {boolean} [background]
 * @property {string} [agentId]
 * @property {string} [status]
 * @property {string} [taskId]
 * @property {string} [fromSocket]
 * @property {string} [fromName]
 * @property {string} [fromAgentId]
 * @property {string} [teammateId]
 * @property {string} [idleReason]
 * @property {number} [input_tokens]
 * @property {number} [output_tokens]
 * @property {number} [cache_creation]
 * @property {number} [cache_read]
 * @property {string} [model]
 * @property {string} [cwd]
 * @property {string} [sessionId]
 * @property {string} [uuid]
 * @property {string} [mode]         permissionMode carried on a user line (default, plan, acceptEdits, bypassPermissions)
 */

import { redactString } from '../redact.mjs';

const MAX_TEXT = 4000;

/** @param {any} content @returns {string} */
/** Each text block of a message's content on its own (a string is one block), as the harness delivered them. */
export function textBlocks(/** @type {unknown} */ content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .map((b) => (typeof b === 'string' ? b : b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean);
}

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** @param {string|undefined} iso */
function tsOf(iso) {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

/** First non-empty line, trimmed to n chars. @param {string} s @param {number} [n] */
export function oneLine(s, n = 160) {
  const line = (s || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('<'));
  // redact the whole line BEFORE truncating, so a key cut at the edge cannot survive as a fragment
  const t = redactString((line || (s || '').trim()).replace(/\s+/g, ' '));
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

const MAX_NAME = 80;
/**
 * A session name read from a transcript, made safe to show: control and format characters (newlines, bidi overrides,
 * zero-width joiners) dropped, whitespace collapsed, capped at 80. Empty after that means no name.
 * @param {unknown} name @returns {string|undefined}
 */
export function cleanName(name) {
  if (typeof name !== 'string') return undefined;
  const t = name
    .slice(0, 4 * MAX_NAME) // bound the work before the regexes
    .replace(/\p{Cf}/gu, '') // bidi overrides, zero-width characters
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ') // newlines, tabs and other controls
    .replace(/\s+/g, ' ')
    .trim();
  const capped = Array.from(t).slice(0, MAX_NAME).join('').trim(); // by code point, so a surrogate pair is never split
  return capped || undefined;
}

/** "worker [3fa9c1]" → "worker" */
export function cleanRecipient(to) {
  // capped first: the trailing-whitespace regex is quadratic on a long whitespace run
  return (
    cleanName(
      String(to || '')
        .slice(0, 200)
        .replace(/\s*\[[0-9a-f]{4,}\]\s*$/i, ''),
    ) || ''
  );
}

// One scan for the start of any inbound tag; each kind's attributes are read at that index (sticky).
const INBOUND_OPEN_RE = /<(cross-session-message|agent-message|teammate-message|task-notification)[\s>]/g;
const XSESSION_AT = /<cross-session-message\s+([^>]*)>/y;
const AGENTMSG_AT = /<agent-message\s+from="([^"]+)"[^>]*>/y;
const TEAMMATE_AT = /<teammate-message\s+teammate_id="([^"]+)"[^>]*>/y;
const TASKNOTE_AT = /<task-notification>\s*<task-id>([^<]+)<\/task-id>/y;
// Anchored at the start of the text after "This session is ", inside a window of SELFNAME_WINDOW chars.
const SELFNAME_AT = /^([^\n[\]]+?) \[[0-9a-f]{4,}\]/;
const SELFNAME_LEAD = 'This session is ';
const SELFNAME_WINDOW = 200;
const SELFNAME_TRIES = 20;

/** The first "This session is X [ref]" in text, looked for at no more than 20 places in 200-char windows (linear). */
function selfNameIn(/** @type {string} */ text) {
  let at = 0;
  for (let i = 0; i < SELFNAME_TRIES; i++) {
    const k = text.indexOf(SELFNAME_LEAD, at);
    if (k < 0) return undefined;
    const from = k + SELFNAME_LEAD.length;
    const m = text.slice(from, from + SELFNAME_WINDOW).match(SELFNAME_AT);
    if (m) return cleanName(m[1]);
    at = from;
  }
  return undefined;
}

/** @param {string} attrs */
function attrsOf(attrs) {
  /** @type {Record<string,string>} */
  const out = {};
  for (const m of attrs.matchAll(/([a-z-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

const MAX_INBOUND = 64_000;

/**
 * What a tool result may say about the fleet. Its text can be anything a tool read (a web page, a file, command
 * output), so tags inside it are not trusted: only a result that *is* a ListAgents answer counts, and it starts with
 * "This session is X [ref]". It carries `fromTool` (the tool_use id) so the session can check that the tool really
 * was ListAgents: a Bash `echo` of the same words must not rename anyone. Task and teammate notices arrive as user
 * text, never as tool results, so a result shaped like one is just data.
 * @param {string} text @param {number|undefined} ts @param {string} [fromTool] @returns {Observation[]}
 */
export function parseToolResultText(text, ts, fromTool) {
  const t = (text || '').trimStart();
  if (!t.startsWith('This session is ')) return [];
  return parseInboundText(t, ts)
    .filter((o) => o.kind === 'self_name')
    .map((o) => ({ ...o, fromTool }));
}

/** Inbound-message tags inside a block of text (user turn, queue-operation content). */
/** @param {string} text @param {number|undefined} ts @returns {Observation[]} */
export function parseInboundText(text, ts) {
  /** @type {Observation[]} */
  const out = [];
  const full = text || '';
  if (text && text.length > MAX_INBOUND) text = text.slice(0, MAX_INBOUND); // keeps the tag scan linear-ish on a huge turn
  if (
    !text ||
    (text[0] !== '<' &&
      !text.includes('<cross-session-message') &&
      !text.includes('<teammate-message') &&
      !text.includes('<agent-message') &&
      !text.includes('<task-notification'))
  ) {
    const sn = text && selfNameIn(text);
    if (sn) out.push({ kind: 'self_name', name: sn, ts });
    return out;
  }
  // Outermost tags only. A message body is written by another session, so whatever it contains (a quoted tag, a
  // "This session is X" line) is data: each tag's whole span, open tag to close tag, is skipped before anything else
  // is looked for, and only the text outside every span is searched for the self-name line.
  let outside = '';
  let cursor = 0;
  INBOUND_OPEN_RE.lastIndex = 0;
  let o;
  while ((o = INBOUND_OPEN_RE.exec(text))) {
    const at = o.index;
    const kind = o[1];
    const close = `</${kind}>`;
    const re =
      kind === 'cross-session-message'
        ? XSESSION_AT
        : kind === 'agent-message'
          ? AGENTMSG_AT
          : kind === 'teammate-message'
            ? TEAMMATE_AT
            : TASKNOTE_AT;
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) continue; // not a well-formed open tag: plain text, searched with the rest
    const bodyStart = at + m[0].length;
    // Every tag runs to the LAST close tag of its kind in the whole text, found before any truncation. Its body is
    // someone else's words (a peer's message; a subagent's summary and result inside a task notice), so a close tag
    // and a fresh open tag written in it (`…</agent-message><task-notification>…`) stay inside the span: the real close
    // is written after the body, by the harness. A close past the cut means the span runs to the end of what is read.
    // (Two tags of one kind in one turn read as one, the first: the price of never trusting a body.)
    const last = full.lastIndexOf(close);
    const closeAt = last >= bodyStart && last < text.length ? last : -1;
    // unclosed: the tag runs to the end of the text, so nothing after its open tag is read as fleet events
    const spanEnd = closeAt < 0 ? text.length : closeAt + close.length;
    const body = text.slice(bodyStart, closeAt < 0 ? Math.min(text.length, bodyStart + MAX_TEXT) : closeAt);
    out.push(.../** @type {Observation[]} */ (inboundOf(kind, m, body, ts)));
    outside += `${text.slice(cursor, at)}\n`;
    // A span that holds an open tag of another kind is ambiguous: its last close may belong to a later message, whose
    // body chose it. Keep this tag's observation and read the rest of the text as data: no more tags, no self-name.
    if (otherOpenIn(body, kind)) {
      cursor = text.length;
      break;
    }
    cursor = spanEnd;
    INBOUND_OPEN_RE.lastIndex = spanEnd;
  }
  outside += text.slice(cursor);
  const sn = selfNameIn(outside);
  if (sn) out.push({ kind: 'self_name', name: sn, ts });
  return out;
}

/** Does `body` open an inbound tag of a kind other than `kind`? */
function otherOpenIn(/** @type {string} */ body, /** @type {string} */ kind) {
  const re = new RegExp(INBOUND_OPEN_RE.source, 'g');
  let o;
  while ((o = re.exec(body))) if (o[1] !== kind) return true;
  return false;
}

/**
 * The observation for one outermost inbound tag.
 * @param {string} kind @param {RegExpExecArray} m the open tag @param {string} body @param {number|undefined} ts
 * @returns {Observation[]}
 */
function inboundOf(kind, m, body, ts) {
  if (kind === 'cross-session-message') {
    const a = attrsOf(m[1]);
    return [
      {
        kind: 'inbound',
        ts,
        fromSocket: (a.from || '').replace(/^uds:/, '') || undefined,
        fromName: cleanName(a['from-name']),
        text: oneLine(body),
        body: body.slice(0, MAX_TEXT),
      },
    ];
  }
  if (kind === 'agent-message')
    return [{ kind: 'inbound', ts, fromAgentId: m[1], text: oneLine(body), body: body.slice(0, MAX_TEXT) }];
  if (kind === 'teammate-message') {
    let parsed = null;
    try {
      parsed = JSON.parse(body.trim());
    } catch {
      /* free text */
    }
    if (parsed && parsed.type === 'idle_notification') {
      return [
        {
          kind: 'teammate_idle',
          ts: tsOf(parsed.timestamp) ?? ts,
          name: cleanName(parsed.from) || cleanName(m[1]),
          idleReason: parsed.idleReason,
          text: oneLine(parsed.result || ''),
        },
      ];
    }
    return [{ kind: 'inbound', ts, teammateId: cleanName(m[1]), text: oneLine(body), body: body.slice(0, MAX_TEXT) }];
  }
  const status = body.match(/<status>([^<]*)<\/status>/)?.[1];
  const summary = body.match(/<summary>([^<]*)<\/summary>/)?.[1] || '';
  const agentName = summary.match(/^Agent "([^"]+)"/)?.[1];
  return [
    { kind: 'task_done', ts, taskId: m[1].trim(), status, name: cleanName(agentName), summary: oneLine(summary) },
  ];
}

/**
 * @param {any} d one parsed JSON line
 * @returns {Observation[]}
 */
export function parseLine(d) {
  if (!d || typeof d !== 'object') return [];
  /** @type {Observation[]} */
  const out = [];
  const t = d.type;
  const ts = tsOf(d.timestamp);

  if (t === 'agent-name' || t === 'custom-title') {
    const name = cleanName(t === 'agent-name' ? d.agentName : d.customTitle);
    return name ? [{ kind: 'name', name, source: t }] : [];
  }
  if (t === 'queue-operation') {
    if (d.operation === 'enqueue' && typeof d.content === 'string') return parseInboundText(d.content, ts);
    return [];
  }
  if (t !== 'assistant' && t !== 'user') return [];

  const msg = d.message || {};
  const content = msg.content;
  const meta = { cwd: d.cwd, sessionId: d.sessionId, uuid: d.uuid };
  if (typeof d.gitBranch === 'string' && d.gitBranch) out.push({ kind: 'branch', name: d.gitBranch, ts });
  if (t === 'user' && typeof d.permissionMode === 'string' && d.permissionMode)
    out.push({ kind: 'mode', mode: d.permissionMode, ts });

  if (t === 'assistant') {
    const u = msg.usage;
    if (u && typeof u === 'object') {
      out.push({
        kind: 'usage',
        ts,
        input_tokens: u.input_tokens | 0,
        output_tokens: u.output_tokens | 0,
        cache_creation: u.cache_creation_input_tokens | 0,
        cache_read: u.cache_read_input_tokens | 0,
        model: msg.model,
        ...meta,
      });
    }
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_use') continue;
        const input = b.input && typeof b.input === 'object' ? b.input : {};
        out.push({ kind: 'tool_use', ts, id: b.id, tool: b.name, input, ...meta });
        if (b.name === 'SendMessage') {
          const body = typeof input.message === 'string' ? input.message : JSON.stringify(input.message ?? '');
          out.push({
            kind: 'send',
            ts,
            toolUseId: b.id,
            to: cleanRecipient(input.to),
            summary: oneLine(typeof input.summary === 'string' && input.summary ? input.summary : body),
            body: body.slice(0, MAX_TEXT),
            ...meta,
          });
        } else if (b.name === 'Agent') {
          out.push({
            kind: 'spawn',
            ts,
            toolUseId: b.id,
            name: cleanName(input.name),
            description: typeof input.description === 'string' ? input.description : '',
            background: input.run_in_background === true || input.run_in_background === 'true',
            ...meta,
          });
        } else if (b.name === 'TaskStop') {
          out.push({ kind: 'task_stop', ts, toolUseId: b.id, taskId: String(input.task_id || ''), ...meta });
        }
      }
    }
    return out;
  }

  // user turn: tool results, inbound messages, the human's prompt
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!b) continue;
      if (b.type === 'tool_result') {
        const text = textOf(b.content).slice(0, MAX_TEXT);
        const result = d.toolUseResult;
        out.push({ kind: 'tool_result', ts, toolUseId: b.tool_use_id, text, result, ...meta });
        if (result && typeof result === 'object' && !Array.isArray(result) && typeof result.agentId === 'string') {
          out.push({
            kind: 'spawned',
            ts,
            toolUseId: b.tool_use_id,
            agentId: result.agentId,
            name: cleanName(result.name),
            status: result.status,
            ...meta,
          });
        }
        out.push(...parseToolResultText(text, ts, b.tool_use_id));
      } else if (b.type === 'text' && typeof b.text === 'string') {
        out.push(...parseInboundText(b.text, ts));
      }
    }
  } else if (typeof content === 'string') {
    out.push(...parseInboundText(content, ts));
    if (!content.startsWith('<') && !out.length) out.push({ kind: 'prompt', ts, text: oneLine(content), ...meta });
  }
  return out;
}

/** Repo = last path segment of the session's cwd. */
export function repoOf(cwd) {
  if (!cwd) return 'unknown';
  const parts = String(cwd).split('/').filter(Boolean);
  // worktrees: /x/Orbit/.claude/worktrees/build-1445 → Orbit
  const wt = parts.indexOf('.claude');
  if (wt > 0 && parts[wt + 1] === 'worktrees') return parts[wt - 1];
  return parts[parts.length - 1] || 'unknown';
}

/** ~/.claude/projects slug of a cwd: every non-alphanumeric character becomes '-'. */
export function slugOf(cwd) {
  return String(cwd).replace(/[^A-Za-z0-9]/g, '-');
}
