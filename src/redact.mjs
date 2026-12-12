// @ts-check
// Every string the server hands out passes through here. The watcher already keeps raw shell
// commands and raw log text out of its events; this is the second line, applied at the HTTP edge
// to whatever is left: message summaries, session names, surface names, job names.

// Anchored at the start of a run (lookbehind) so a long token run is scanned once, not from every position.
const EMAIL = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

// Vendor-shaped credentials, matched on shape alone so a key never depends on its label.
const KEY_SHAPES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, // Anthropic, OpenAI secret keys
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe secret / publishable / restricted
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API key
  // JWT. Starts only where a token run starts (lookbehind, not \b): with \b, every "ey" inside a long 'ey-ey-ey…' run
  // with no dot was a fresh start that rescanned the rest of the run, which is quadratic.
  /(?<![A-Za-z0-9_-])ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:op|ops)_[A-Za-z0-9]{20,}/g, // 1Password service tokens
  /\bre_[A-Za-z0-9_]{16,}/g, // Resend
  /\bwhsec_[A-Za-z0-9]{16,}/g, // Stripe webhook secret
  /\bnpm_[A-Za-z0-9]{36}/g, // npm access tokens
  /\bglpat-[\w-]{20,}/g, // GitLab personal access tokens
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  // a PEM private key, through its END line, or to the end of the text when it was cut off
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b[a-f0-9]{40,}\b/gi, // long hex: sha-looking but also many tokens; a git sha is 40, we allow 7-39
];

// label = value, where the label says it is a secret. The label is bounded (no catastrophic
// backtracking), may itself be quoted (JSON: "api_key": "…"), and a quoted value runs to its
// matching close quote while a bare one runs to the next whitespace.
// The label is one linear run of word characters (no nested quantifier, so no catastrophic backtracking);
// whether it names a secret is decided in the callback, so a 41+ character label cannot slip past a cap.
// Labelled secrets are found from the secret WORD outwards: each occurrence of key/token/… is widened over at most 128
// label characters on either side, then a sticky check reads the separator and the value at that exact index. The work is
// linear in the input plus 256 per secret word, and a non-secret label can never consume past a real one.
const SECRET_WORD = /key|token|secret|password|passwd|pwd|credential|auth/gi;
const LABEL_CHAR = /[A-Za-z0-9_.-]/;
const VALUE_AT = /(["']?)(\s*[:=]\s*)(?:"([^"\n]{6,})"|'([^'\n]{6,})'|([^\s"']{6,}))/y;
const LABEL_MAX = 128;
/** @param {string} s */
function redactLabelled(s) {
  let out = '';
  let last = 0;
  SECRET_WORD.lastIndex = 0;
  let m;
  while ((m = SECRET_WORD.exec(s))) {
    if (m.index < last) continue; // inside a span already handled
    let a = m.index;
    let steps = 0;
    while (a > last && steps < LABEL_MAX && LABEL_CHAR.test(s[a - 1])) {
      a--;
      steps++;
    }
    if (a > 0 && LABEL_CHAR.test(s[a - 1])) continue; // the label did not start at a word boundary within the bound
    let b = m.index + m[0].length;
    steps = 0;
    while (b < s.length && steps < LABEL_MAX && LABEL_CHAR.test(s[b])) {
      b++;
      steps++;
    }
    VALUE_AT.lastIndex = b;
    const v = VALUE_AT.exec(s);
    if (!v) continue;
    const [, lq, sep, dq, sq] = v;
    out +=
      s.slice(last, b) +
      lq +
      sep +
      (dq !== undefined ? `"${REDACTED}"` : sq !== undefined ? `'${REDACTED}'` : REDACTED);
    last = b + v[0].length;
    SECRET_WORD.lastIndex = last;
  }
  return last ? out + s.slice(last) : s;
}

// Inputs longer than this are cut before the regexes run: nothing legitimate is that long, and
// a bounded input bounds the regex work.
const MAX_INPUT = 20_000;

// scheme://user:password@host — the password is the credential, however the URL is named.
const USERINFO_URL = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;

// Incoming-webhook URLs: the path is the bearer credential.
const WEBHOOK_URL =
  /https?:\/\/(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|hooks\.zapier\.com|[a-z0-9.-]*\.webhook\.office\.com)\/[^\s"'<>]+/gi;

const REDACTED = '[redacted]';

// A secret passed as a CLI flag (`--token <value>`, `--password=<value>`). The value runs to the next whitespace or its quote.
const CLI_FLAG = /(--(?:token|password|secret|api-key|apikey)[= ])("[^"\n]*"|'[^'\n]*'|[^\s"']+)/gi;

/** @param {string} s */
export function redactString(s) {
  if (typeof s !== 'string' || !s) return s;
  // Over the cap: redact a window of MAX_INPUT + 256 first (so a credential straddling the cap is seen whole), then cut
  // back to the last whitespace or delimiter before the cap, by a backward scan (linear, no regex on the run).
  const out = s;
  if (s.length > MAX_INPUT) {
    const window = redactWindow(s.slice(0, MAX_INPUT + 256));
    let cut = Math.min(MAX_INPUT, window.length);
    while (cut > 0 && !/[\s,;:|"'<>()[\]{}]/.test(window[cut - 1])) cut--;
    if (cut < MAX_INPUT - 512) cut = MAX_INPUT; // one giant token: keep the cap, the window already redacted its shapes
    return `${window.slice(0, cut)}${REDACTED}`;
  }
  return redactWindow(out);
}

/** @param {string} out */
function redactWindow(out) {
  out = out.replace(WEBHOOK_URL, REDACTED);
  out = out.replace(USERINFO_URL, (_m, scheme, user) => `${scheme}${user}:${REDACTED}@`);
  for (const re of KEY_SHAPES) out = out.replace(re, REDACTED);
  out = out.replace(CLI_FLAG, (_m, flag) => `${flag}${REDACTED}`);
  out = redactLabelled(out);
  out = out.replace(
    EMAIL,
    (_m, local, domain) => `${local[0]}${'*'.repeat(Math.max(2, Math.min(6, local.length - 1)))}@${domain}`,
  );
  return out;
}

/**
 * Deep-redacts a JSON-able value: strings in place, arrays and plain objects recursively.
 * Returns a new value; the input is never mutated.
 * @template T
 * @param {T} v
 * @returns {T}
 */
export function redact(v) {
  if (typeof v === 'string') return /** @type {any} */ (redactString(v));
  if (Array.isArray(v)) return /** @type {any} */ (v.map(redact));
  if (v && typeof v === 'object') {
    // fromEntries defines own properties, so a key named `__proto__` stays a key instead of re-parenting the object
    const o = Object.fromEntries(Object.entries(v).map(([k, val]) => [k, redact(val)]));
    return /** @type {any} */ (o);
  }
  return v;
}
