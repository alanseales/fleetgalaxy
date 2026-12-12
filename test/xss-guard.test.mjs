import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stripLive } from '../scripts/parity.mjs';

// The renderers are the approved mockup's, byte for byte (test/parity.test.mjs), and interpolate into innerHTML
// unescaped. Safety therefore lives at the one door watcher data comes through: the live layer's clean().
const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');

describe('web/app.js neutralises every watcher string before a renderer sees it', () => {
  it('parses SSE data only through clean()', () => {
    const parses = [...src.matchAll(/JSON\.parse\(/g)].map((m) => src.slice(m.index - 6, m.index));
    expect(parses).toEqual(['clean(']);
    // and no other way in: one EventSource payload read, one response body read
    // (img.data is the planet texture's pixel buffer, made locally)
    expect([...src.matchAll(/\b\w+\.data\b/g)].map((m) => m[0])).toEqual(['img.data', 'e.data']);
    expect([...src.matchAll(/\.(json|text|arrayBuffer|blob)\(\)/g)]).toHaveLength(1);
  });
  it('reads /api/state once, keeps the raw copy only for names, and renders from clean(raw)', () => {
    // every request goes through web/key.js (the access key); the only other one reads a status, never a body
    expect([...src.matchAll(/(?<!FG\.)fetch\(/g)]).toHaveLength(0);
    expect([...src.matchAll(/FG\.fetch\('([^']*)'/g)].map((m) => m[1])).toEqual(['/api/state', '/api/health']);
    expect(src).toMatch(/const r = await FG\.fetch\('\/api\/state'[^;]*;[^;]*;\s*raw = await r\.json\(\);/);
    expect(src).toMatch(/FG\.fetch\('\/api\/health'[^)]*\)\.then\(r => \{ if \(r\.status === 401\)/);
    expect(src).toMatch(/const st = clean\(raw\);/);
    expect([...src.matchAll(/\braw\./g)].map((m) => src.slice(m.index, m.index + 13))).toEqual(['raw.sessions ']); // names only
  });
  it('the network reads live only in the marked live layer', () => {
    expect(src).toMatch(/FG\.events\('\/events/);
    expect(src).not.toMatch(/new EventSource\(/);
    expect(stripLive(src)).not.toMatch(/EventSource|FG\.|fetch\(|\bclean\(/);
  });
  it('clean() neutralises markup, entities and script URLs, deeply, keys included', () => {
    const def = src.match(/^const LOOK = (.*);$/m)?.[1];
    const body = src.match(/^const clean = ([\s\S]*?);\n/m)?.[1];
    expect(def && body).toBeTruthy();
    const unkey = src.match(/^const unkey = (.*);$/m)?.[1];
    expect(unkey).toBeTruthy();
    const clean = new Function(`const LOOK = ${def}; const unkey = ${unkey}; const clean = ${body}; return clean;`)();
    const out = clean({
      '<k>': ['<img src=x onerror="x()">', "it's & javascript:alert(1)", { u: 'DATA: x', n: 3 }],
      b: null,
    });
    const flat = JSON.stringify(out);
    expect(flat).not.toMatch(/[<>'&]|javascript:|data:/i);
    expect(out['‹k›'][0]).toBe('‹img src=x onerror=″x()″›');
    expect(out['‹k›'][1]).toBe('it′s ＆ javascript∶alert(1)');
    expect(out['‹k›'][2]).toEqual({ u: 'DATA∶ x', n: 3 });
    expect(out.b).toBeNull();
    // names equal to built-in object keys come out as plain keys: a lookup by them reads nothing inherited
    const keys = clean({ __proto__: 'x', repos: ['constructor', 'toString', '__proto__', 'Orbit'] });
    for (const r of keys.repos.slice(0, 3)) expect(/** @type {any} */ ({})[r]).toBeUndefined();
    expect(keys.repos[3]).toBe('Orbit');
    expect(clean(JSON.parse('{"__proto__": {"polluted": 1}}')).polluted).toBeUndefined();
    expect(/** @type {any} */ ({}).polluted).toBeUndefined();
  });
  it('the adapter escapes its own HTML templates', () => {
    const html =
      src.match(/\$\('legend'\)\.innerHTML = Object\.entries\(REPOS\)\.map\(\(\[k, v\]\) => `(.*)`\)\.join/g) || [];
    const adapter = html.find((t) => t.includes('esc('));
    expect(adapter).toMatch(/\$\{esc\(v\.color\)\}.*\$\{esc\(v\.color\)\}.*\$\{esc\(k\)\}/);
  });
  it('has no inline event handlers or inline scripts in the page (strict CSP)', () => {
    const page = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    expect(page).not.toMatch(/\son[a-z]+="/i);
    expect(page).not.toMatch(/<script>/);
    expect(page).toMatch(/<script src="app\.js"><\/script>/);
  });
  it('esc() escapes the five HTML metacharacters', () => {
    const def = src.match(/const esc = (.*);\n/)?.[1];
    const esc = new Function(`return ${def}`)();
    expect(esc(`<img src=x onerror="alert(1)">&'`)).toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;');
    expect(esc(undefined)).toBe('');
  });
});
