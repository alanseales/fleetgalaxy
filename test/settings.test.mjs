import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONFIG_DIR,
  configFile,
  DEFAULTS,
  EXAMPLES_DIR,
  mergeSettings,
  pageSettings,
  SETTINGS,
} from '../src/settings.mjs';

describe('settings', () => {
  it('the test run reads the examples only, never this machine’s config/*.json', () => {
    expect(CONFIG_DIR).toBe(EXAMPLES_DIR);
    expect(configFile('settings.json')).toBe(path.join(EXAMPLES_DIR, 'settings.json'));
    expect(SETTINGS.orchestrator).toBe('Zeus');
    expect(SETTINGS.runnerFleets.map((f) => f.fleet)).toEqual(['orb', 'quill', 'shop', 'ledger', 'starview']);
  });
  it('every config file the watcher reads has an example', () => {
    for (const f of ['settings.json', 'envs.json', 'repos.json'])
      expect(existsSync(path.join(EXAMPLES_DIR, f)), f).toBe(true);
  });
  it('a file missing from the config directory falls back to its example', () => {
    expect(configFile('no-such-file.json')).toBe(path.join(EXAMPLES_DIR, 'no-such-file.json'));
  });
  it('merges over the defaults, drops unknown keys and expands ~/', () => {
    const s = mergeSettings({ orchestrator: 'Atlas', boxLockDir: '~/locks/box', _comment: 'x', other: 1 });
    expect(s.orchestrator).toBe('Atlas');
    expect(s.boxLockDir).toBe(path.join(os.homedir(), 'locks/box'));
    expect(s).not.toHaveProperty('other');
    expect(s).not.toHaveProperty('_comment');
    expect(s.runnerFleets).toEqual([]);
    expect(mergeSettings({})).toEqual(DEFAULTS);
    expect(mergeSettings(null)).toEqual(DEFAULTS);
  });
  it('an unknown time zone falls back to the default instead of breaking every clock', () => {
    expect(mergeSettings({ timeZone: 'Mars/Olympus' }).timeZone).toBe(DEFAULTS.timeZone);
    expect(mergeSettings({ timeZone: 42 }).timeZone).toBe(DEFAULTS.timeZone);
    expect(mergeSettings({ timeZone: 'Europe/Paris' }).timeZone).toBe('Europe/Paris');
  });
  it('a price that is not a positive number, or an unknown currency, is dropped', () => {
    expect(mergeSettings({ powerRate: 0.25, powerCurrency: 'EUR' })).toMatchObject({
      powerRate: 0.25,
      powerCurrency: 'EUR',
    });
    for (const powerRate of [0, -1, '0.25', null, Number.NaN])
      expect(mergeSettings({ powerRate }).powerRate).toBeNull();
    for (const powerCurrency of ['dollars', 7, null])
      expect(mergeSettings({ powerCurrency }).powerCurrency).toBe('USD');
  });
  it('the hosted price defaults to 2-core Linux and can be off; the first day must be a real date', () => {
    expect(mergeSettings({})).toMatchObject({ hostedRate: 0.006, ciSince: null });
    expect(mergeSettings({ hostedRate: null }).hostedRate).toBeNull();
    expect(mergeSettings({ hostedRate: '0.01' }).hostedRate).toBeNull();
    expect(mergeSettings({ ciSince: '2026-09-21' }).ciSince).toBe('2026-09-21');
    for (const ciSince of ['2026-02-30', '2026-9-1', 'soon', 5]) expect(mergeSettings({ ciSince }).ciSince).toBeNull();
  });
  it('the pages get the orchestrator, the shared profile, the clock and the two prices, nothing else', () => {
    expect(Object.keys(pageSettings()).sort()).toEqual([
      'hostedRate',
      'orchestrator',
      'powerCurrency',
      'powerRate',
      'sharedChromeProfile',
      'timeZone',
    ]);
  });
});
