import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { billedMinutes, CiMinutes } from '../src/watcher/ci-minutes.mjs';

const job = (over = {}) => ({
  name: 'unit',
  runner_id: 7,
  runner_group_name: 'Default',
  conclusion: 'success',
  started_at: '2026-12-10T10:00:00Z',
  completed_at: '2026-12-10T10:01:01Z',
  ...over,
});

describe('CI minutes: what GitHub would have billed', () => {
  it('rounds each local job up to a minute; hosted, skipped, never-run, backwards and repeated jobs do not count', () => {
    expect(
      billedMinutes([
        job(), // 61 s
        job(), // listed again by a partial re-run
        job({ name: 'lint', completed_at: '2026-12-10T10:00:05Z', conclusion: 'failure' }),
        job({ name: 'hosted', runner_group_name: 'GitHub Actions' }),
        job({ name: 'skipped', conclusion: 'skipped' }),
        job({ name: 'never ran', runner_id: 0, conclusion: 'cancelled' }),
        job({ name: 'backwards', completed_at: '2026-12-10T09:59:00Z' }),
      ]),
    ).toEqual({ jobs: 2, minutes: 3 });
  });

  /** A GitHub with one 2-minute run a day per repo; `runs` can be changed by a test. */
  const make = (over = {}) => {
    const runs = {};
    for (let d = 1; d <= 20; d++) {
      const day = `2026-12-${String(d).padStart(2, '0')}`;
      runs[day] = [{ id: 100 + d, run_attempt: 1, repository: { private: true } }];
    }
    const asked = [];
    const state = { left: 5000, jobs: [job()] };
    const file = over.file || join(mkdtempSync(join(tmpdir(), 'fg-min-')), 'ci-minutes.json');
    const m = new CiMinutes({
      gh: async (url) => {
        asked.push(url);
        const day = url.match(/created=([\d-]+)/)?.[1];
        return day ? { workflow_runs: runs[day] || [] } : { jobs: state.jobs };
      },
      repos: ['acme/orbit'],
      file,
      since: '2026-12-10',
      rateRemaining: () => state.left,
      now: () => Date.parse('2026-12-20T12:00:00Z'),
      ...over,
    });
    return { m, runs, asked, state, file };
  };

  it('counts back to the first day, reads no run twice, and keeps the total across a restart', async () => {
    const { m, asked, file } = make();
    expect(m.snapshot()).toMatchObject({ jobs: 0, complete: false });
    await m.poll();
    expect(m.snapshot()).toEqual({ jobs: 11, minutes: 22, since: '2026-12-10', complete: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    asked.length = 0;
    await m.poll();
    expect(asked.map((u) => u.match(/created=([\d-]+)/)?.[1])).toEqual(['2026-12-18', '2026-12-19', '2026-12-20']);
    const again = make({ file });
    expect(again.m.snapshot().minutes).toBe(22);
    await again.m.poll();
    expect(again.asked.some((u) => u.includes('/jobs'))).toBe(false);
    expect(again.m.snapshot().minutes).toBe(22);
  });

  it('a new attempt replaces the old figure; days missed while off are read; a public repo is free', async () => {
    const { m, runs, state, file } = make();
    await m.poll();
    runs['2026-12-20'][0].run_attempt = 2;
    state.jobs = [job(), job({ started_at: '2026-12-10T11:00:00Z', completed_at: '2026-12-10T11:03:00Z' })];
    await m.poll();
    expect(m.snapshot()).toMatchObject({ jobs: 12, minutes: 25 });
    const later = make({ file, now: () => Date.parse('2026-12-30T12:00:00Z') });
    later.runs['2026-12-22'] = [{ id: 900, run_attempt: 1, repository: { private: true } }];
    later.runs['2026-12-23'] = [{ id: 901, run_attempt: 1, repository: { private: false } }];
    later.runs['2026-12-20'][0].run_attempt = 2;
    expect(later.m.snapshot().complete).toBe(false);
    await later.m.poll();
    expect(later.m.snapshot()).toMatchObject({ jobs: 13, minutes: 27, complete: true });
  });

  it("stops at GitHub's floor and carries on where it was; an error leaves the day for next time", async () => {
    const { m, state, asked } = make();
    state.left = 2499;
    await m.poll();
    expect(asked).toEqual([]);
    state.left = null;
    const gh = m.gh;
    m.gh = async (url) => {
      if (url.includes('2026-12-14')) throw new Error('GitHub 502');
      return gh(url);
    };
    await m.poll();
    expect(m.read['acme/orbit'].from).toBe('2026-12-15');
    expect(m.snapshot().complete).toBe(false);
    m.gh = gh;
    await m.poll();
    expect(m.snapshot()).toMatchObject({ jobs: 11, complete: true });
  });

  it('more runs than one poll may ask for: said to be short until the rest are read', async () => {
    const { m, runs } = make({ since: '2026-12-20' });
    runs['2026-12-20'] = Array.from({ length: 99 }, (_, i) => ({ id: 500 + i, run_attempt: 1 }));
    await m.poll();
    expect(m.snapshot().complete).toBe(false);
    await m.poll();
    expect(m.snapshot()).toMatchObject({ jobs: 99, complete: true });
  });

  it('without a first day it counts from the day it first ran, and remembers that day', async () => {
    const { m, file } = make({ since: null });
    await m.poll();
    expect(m.snapshot()).toMatchObject({ since: '2026-12-20', jobs: 1, complete: true });
    expect(JSON.parse(readFileSync(file, 'utf8')).start).toBe('2026-12-20');
    expect(make({ file, since: null, now: () => Date.parse('2026-12-28T00:00:00Z') }).m.since).toBe('2026-12-20');
  });
});
