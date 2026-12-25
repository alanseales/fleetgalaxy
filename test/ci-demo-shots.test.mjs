import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromium } from './browser.mjs';

// The README's CI timeline pictures: the script that draws them still works against the page as it is now (it exits 1
// on a page error, or when a reading the page shows is missing from its invented data), and the README shows them.

const root = new URL('..', import.meta.url).pathname;

describe('the README pictures of the CI timeline', () => {
  it.skipIf(!chromium)(
    'are drawn from invented data, with no running server',
    () => {
      const out = mkdtempSync(join(tmpdir(), 'fg-shots-'));
      try {
        execFileSync(process.execPath, [join(root, 'scripts/ci-demo-shots.mjs'), out], { stdio: 'pipe' });
        expect(readdirSync(out).sort()).toEqual(['ci-overview.png', 'ci-pushes.png']);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it('every picture the README shows is in the repo', () => {
    const shown = [...readFileSync(join(root, 'README.md'), 'utf8').matchAll(/docs\/screenshots\/[\w-]+\.png/g)]
      .map((m) => m[0])
      .filter((f) => !f.endsWith('/live.png')); // what `npm run screenshot` writes, not a picture shown
    const tracked = execFileSync('git', ['ls-files', 'docs/screenshots'], { cwd: root, encoding: 'utf8' }).split('\n');
    expect(shown.length).toBeGreaterThanOrEqual(3);
    expect(shown.filter((f) => !tracked.includes(f))).toEqual([]);
  });
});
