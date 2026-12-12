// @ts-check
// Proof A: the live page is the approved mockup (mockups/approved/deep-field-ad7d63c.html) plus a marked live layer.
// Strip every `// live:begin` … `// live:end` block and every line ending in `// live` from web/app.js and the rest
// must equal the mockup's inline script byte for byte, apart from the SIZE_EDITS, FADE_EDITS and PLANET_EDITS below. web/index.html must equal the mockup page with the inline
// script replaced by <script src="key.js"> + <script src="app.js">, its inline <style> by a link to web/index.css (which
// must hold that style sheet verbatim) and its two inline onclick attributes removed (the CSP forbids all three).
//   node scripts/parity.mjs   → exit 1 with the first differing line on any drift
import fs from 'node:fs';

export const APPROVED = new URL('../mockups/approved/deep-field-ad7d63c.html', import.meta.url);
const APP = new URL('../web/app.js', import.meta.url);
const INDEX = new URL('../web/index.html', import.meta.url);
const STYLE = new URL('../web/index.css', import.meta.url);

// The only edits to mockup lines, each applied exactly once. Sam, 2026-10-26 23:32 EDT: "All of the planets and
// names can be larger. There's lots of space." Star radii (and the label placer's star obstacles) scale by STAR;
// star-name, surface-lens and nebula-caption fonts come from constants. All four are defined in the live layer.
export const SIZE_EDITS = [
  [
    "const base = (zeus ? 16 : n.role === 'builder' ? 9 : 8) * n.scale",
    "const base = (zeus ? 16 : n.role === 'builder' ? 9 : 8) * STAR * n.scale",
  ],
  [
    "const r = (n.name === 'Zeus' ? 16 : n.role === 'builder' ? 9 : 8) + 10;",
    "const r = (n.name === 'Zeus' ? 16 : n.role === 'builder' ? 9 : 8) * STAR + 10;",
  ],
  [
    "const r = (n.name === 'Zeus' ? 16 : n.role === 'builder' ? 9 : 8) + 8;",
    "const r = (n.name === 'Zeus' ? 16 : n.role === 'builder' ? 9 : 8) * STAR + 8;",
  ],
  ["'600 15px ui-monospace, Menlo, monospace'", 'NAME_FONT'],
  ["'14px ui-monospace, Menlo, monospace']", 'LENS_FONT]'],
  ["ctx.font = '700 17px ui-monospace, Menlo, monospace'", 'ctx.font = CAPTION_FONT'],
];

// Sam, 2026-10-26 23:43 EDT: "when planets move and go and move, the text should not jump in out. Everything should
// fade, cosmically." Clouds draw at their fade alpha; captions and star labels keep their last slot until a clearly
// better one opens, then cross-fade to it. The helpers (cloudAlpha, captionDraws, stickySlots, labelDraws) are live.
export const FADE_EDITS = [
  [
    '  for (const [k, an] of Object.entries(anchors)) {',
    '  for (const [k, an] of Object.entries(anchors)) { ctx.globalAlpha = cloudAlpha(k);',
  ],
  [
    "    ctx.fillText(k.toUpperCase(), capX, capY); if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';",
    "    for (const [x, y, a] of captionDraws(k, capX, capY)) { ctx.globalAlpha = cloudAlpha(k) * a; ctx.fillText(k.toUpperCase(), x, y); } ctx.globalAlpha = cloudAlpha(k); if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';",
  ],
  [
    '    let box = null, least = Infinity; for (const [x, y] of slots) {',
    '    let box = null, least = Infinity; for (const [x, y] of stickySlots(n, slots)) {',
  ],
  [
    '    lines.forEach((l, i) => { ctx.font = l[2]; ctx.fillStyle = l[1]; ctx.fillText(l[0], box.x + 6, box.y + 4 + i * 18); });',
    '    for (const [x, y, a] of labelDraws(n, box)) { ctx.globalAlpha = a; lines.forEach((l, i) => { ctx.font = l[2]; ctx.fillStyle = l[1]; ctx.fillText(l[0], x + 6, y + 4 + i * 18); }); } ctx.globalAlpha = 1;',
  ],
];

// Sam, 2026-10-26: "Make the spheres actually look like planets. Randomize them … They can rotate slowly too." and
// "If you can do an equally amazing job designing in code, go for it". Every star but Zeus draws as its seeded,
// procedural planet (drawPlanet, live layer); the mockup's white core stays as the fallback until its sheet is ready.
export const PLANET_EDITS = [
  [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: these are app.js source lines, template literals and all
    '    ctx.fillStyle = `rgba(255,255,255,${0.95 * n.vis})`; ctx.beginPath(); ctx.arc(n.x, n.y, core, 0, 7); ctx.fill(); n.vis /= n.flicker;',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: as above
    '    if (zeus || !drawPlanet(n, base)) { ctx.fillStyle = `rgba(255,255,255,${0.95 * n.vis})`; ctx.beginPath(); ctx.arc(n.x, n.y, core, 0, 7); ctx.fill(); } n.vis /= n.flicker;',
  ],
];

// Settings (config/settings.json, read by the server): the orchestrator's name and the shared Chrome profile are the
// machine's, not the mockup's. The mockup's demo values stay the defaults; the live layer replaces them from /api/state.
// So the profile becomes reassignable, and every quoted 'Zeus' (the sun) becomes SUN, a live-layer variable.
export const SETTINGS_EDITS = [
  ["const SHARED_PROFILE = 'Sam', isSharedChrome =", "let SHARED_PROFILE = 'Sam'; const isSharedChrome ="],
];
/** Every quoted 'Zeus' in the mockup script, after the line edits: the sun's name, now SUN. */
export const SUN_LITERALS = 27;

/** @param {string} script */
export function applySizeEdits(script) {
  let out = script;
  for (const [from, to] of [...SIZE_EDITS, ...FADE_EDITS, ...PLANET_EDITS, ...SETTINGS_EDITS]) {
    const n = out.split(from).length - 1;
    if (n !== 1) throw new Error(`size edit matches ${n} times: ${from}`);
    out = out.replace(from, () => to);
  }
  const suns = out.split("'Zeus'").length - 1;
  if (suns !== SUN_LITERALS) throw new Error(`the mockup has ${suns} quoted 'Zeus', not ${SUN_LITERALS}`);
  return out.replaceAll("'Zeus'", 'SUN');
}

/** @param {string} js */
export function stripLive(js) {
  const out = [];
  let inBlock = false;
  for (const line of js.split('\n')) {
    if (line === '// live:begin') {
      if (inBlock) throw new Error('nested live:begin');
      inBlock = true;
    } else if (line === '// live:end') {
      if (!inBlock) throw new Error('live:end without live:begin');
      inBlock = false;
    } else if (!inBlock && !line.endsWith(' // live')) out.push(line);
  }
  if (inBlock) throw new Error('unclosed live:begin');
  return out.join('\n');
}

/** @param {string} html */
export function mockupScript(html) {
  const m = html.match(/<script>\n([\s\S]*?)\n<\/script>/);
  if (!m) throw new Error('approved mockup has no inline script');
  return m[1];
}

/** @param {string} html the mockup's inline style sheet, which web/index.css holds verbatim (the CSP forbids <style>) */
export function mockupStyle(html) {
  const m = html.match(/<style>\n([\s\S]*?)\n<\/style>/);
  if (!m) throw new Error('approved mockup has no inline style');
  return `${m[1]}\n`;
}

/** @param {string} html */
export function expectedIndex(html) {
  return html
    .replace(/<style>\n[\s\S]*?\n<\/style>/, '<link rel="stylesheet" href="index.css">')
    .replace(/<script>\n[\s\S]*?\n<\/script>/, '<script src="key.js"></script>\n<script src="app.js"></script>')
    .replace(/ onclick="[^"]*"/g, '');
}

/** @param {string} a @param {string} b @returns {string|null} the first differing line, or null when equal */
export function firstDiff(a, b) {
  if (a === b) return null;
  const x = a.split('\n');
  const y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if (x[i] !== y[i]) return `line ${i + 1}:\n  approved: ${x[i] ?? '<eof>'}\n  live:     ${y[i] ?? '<eof>'}`;
  return 'trailing newline differs';
}

export function check() {
  const approved = fs.readFileSync(APPROVED, 'utf8');
  return {
    script: firstDiff(
      applySizeEdits(mockupScript(approved)),
      stripLive(fs.readFileSync(APP, 'utf8').replace(/\n$/, '')),
    ),
    index: firstDiff(expectedIndex(approved), fs.readFileSync(INDEX, 'utf8')),
    style: firstDiff(mockupStyle(approved), fs.readFileSync(STYLE, 'utf8')),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = check();
  for (const [k, d] of Object.entries(r)) console.log(d ? `${k}: DRIFT ${d}` : `${k}: identical to ad7d63c`);
  process.exit(r.script || r.index || r.style ? 1 : 0);
}
