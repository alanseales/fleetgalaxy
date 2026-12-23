// @ts-check
// Everything that belongs to one machine and one fleet, read once at start from the config directory:
// $FLEETGALAXY_CONFIG, else config/ in this checkout. Each file there is optional; a missing one falls back to
// config/examples/, which documents every key. The real files are gitignored, so a checkout carries only examples.
// The test run points FLEETGALAXY_CONFIG at config/examples (vitest.config.mjs), so no machine's own settings leak in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const EXAMPLES_DIR = path.join(HERE, '..', 'config', 'examples');
export const CONFIG_DIR = process.env.FLEETGALAXY_CONFIG
  ? path.resolve(process.env.FLEETGALAXY_CONFIG)
  : path.join(HERE, '..', 'config');

/** The config file to read: the machine's own when it exists, else the example. */
export function configFile(name) {
  const own = path.join(CONFIG_DIR, name);
  return fs.existsSync(own) ? own : path.join(EXAMPLES_DIR, name);
}

const home = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/**
 * A repo fleet registers at one repo and serves it; an org pool registers at the organisation and serves `serves`.
 * @typedef {{fleet: string, repo: string, label: string, local: string, slots?: number, onDemand?: boolean}} RepoFleetDef
 * @typedef {{fleet: string, org: string, slots?: number, onDemand?: boolean, serves: {repo: string, label: string, local: string}[]}} PoolDef
 * @typedef {RepoFleetDef | PoolDef} FleetDef
 * @typedef {{
 *   orchestrator: string,
 *   sharedChromeProfile: string | null,
 *   timeZone: string,
 *   powerRate: number | null,
 *   powerCurrency: string,
 *   hostedRate: number | null,
 *   ciSince: string | null,
 *   boxLockDir: string | null,
 *   socksDir: string,
 *   runnerHistorySeed: string | null,
 *   runnerContainerLabel: string,
 *   runnerContainerName: string,
 *   runnerName: string,
 *   runnerFleets: FleetDef[],
 * }} Settings
 */

/** @type {Settings} */
export const DEFAULTS = {
  orchestrator: 'orchestrator',
  sharedChromeProfile: null,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  powerRate: null,
  powerCurrency: 'USD',
  hostedRate: 0.006,
  ciSince: null,
  boxLockDir: null,
  socksDir: '/tmp/cc-socks',
  runnerHistorySeed: null,
  runnerContainerLabel: 'fleetgalaxy.fleet',
  runnerContainerName: '*{slot}',
  runnerName: '{fleet}-{slot}*',
  runnerFleets: [],
};

/** @param {unknown} z */
const validZone = (z) => {
  if (typeof z !== 'string' || !z) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return true;
  } catch {
    return false;
  }
};

/** @param {unknown} c */
const validCurrency = (c) => {
  if (typeof c !== 'string') return false;
  try {
    new Intl.NumberFormat('en-US', { style: 'currency', currency: c });
    return true;
  } catch {
    return false;
  }
};

/** "2026-09-21", a day that exists. @param {unknown} d */
const validDay = (d) =>
  typeof d === 'string' && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;

/** Pure: defaults overlaid with a parsed settings object; unknown keys and `_comment` are dropped. */
export function mergeSettings(raw) {
  /** @type {any} */
  const out = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (raw && raw[k] !== undefined) out[k] = raw[k];
  if (!validZone(out.timeZone)) out.timeZone = DEFAULTS.timeZone; // a typo'd zone would make every clock (server alerts, both pages) throw
  for (const k of ['powerRate', 'hostedRate']) if (!(Number.isFinite(out[k]) && out[k] > 0)) out[k] = null; // no price: no money shown
  if (!validDay(out.ciSince)) out.ciSince = null;
  if (!validCurrency(out.powerCurrency)) out.powerCurrency = DEFAULTS.powerCurrency;
  out.boxLockDir = home(out.boxLockDir);
  out.socksDir = home(out.socksDir);
  out.runnerHistorySeed = home(out.runnerHistorySeed);
  return /** @type {Settings} */ (out);
}

function load() {
  try {
    return mergeSettings(JSON.parse(fs.readFileSync(configFile('settings.json'), 'utf8')));
  } catch {
    return mergeSettings({});
  }
}

export const SETTINGS = load();

/** The part of the settings the pages need: who the orchestrator is, the shared browser profile, the clock, the prices of a kWh and of a GitHub runner's minute. */
export const pageSettings = () => ({
  orchestrator: SETTINGS.orchestrator,
  sharedChromeProfile: SETTINGS.sharedChromeProfile,
  timeZone: SETTINGS.timeZone,
  powerRate: SETTINGS.powerRate,
  powerCurrency: SETTINGS.powerCurrency,
  hostedRate: SETTINGS.hostedRate,
});
