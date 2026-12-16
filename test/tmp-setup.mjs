// One scratch directory per test run, removed when the run ends: every tmpdir() in a test, and in each process a test
// starts, lands inside it, so a test that does not clean up after itself leaves nothing behind. Workers are started after
// this runs and inherit TMPDIR from it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup() {
  const before = process.env.TMPDIR;
  const dir = mkdtempSync(join(tmpdir(), 'fleetgalaxy-test-'));
  process.env.TMPDIR = dir;
  return () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  };
}
