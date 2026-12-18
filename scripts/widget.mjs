#!/usr/bin/env node
// @ts-check
// Builds the CI timeline's desktop widget (widget/*.swift) and opens it. macOS 13+, with Xcode's command line tools.
//   npm run widget                        build, install to ~/Applications and open (PORT=… for another port)
//   npm run widget -- --uninstall         quit it and remove the app
//   npm run widget -- --apps <dir>        install somewhere else
//   npm run widget -- --data-dir <dir>    the data/ directory of the server it shows, when not this checkout's
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DATA_DIR } from '../src/token.mjs';

export const APP = 'FleetGalaxy CI.app';
export const EXE = 'FleetGalaxyCI';
const SRC = path.resolve(new URL('../widget', import.meta.url).pathname);
export const SOURCES = ['main.swift', 'Placement.swift', 'Grip.swift', 'Listener.swift'].map((f) => path.join(SRC, f));

const xml = (/** @type {string} */ s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The app's Info.plist: which server to show, and where its key is (the path only, never the key). */
export function infoPlist(/** @type {{port: number, tokenFile: string}} */ { port, tokenFile }) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`not a port: ${port}`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>fleetgalaxy.ci-widget</string>
<key>CFBundleName</key><string>FleetGalaxy CI</string>
<key>CFBundleExecutable</key><string>${EXE}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSUIElement</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>FGPort</key><integer>${port}</integer>
<key>FGTokenFile</key><string>${xml(tokenFile)}</string>
</dict></plist>
`;
}

/** Builds the app bundle inside `dir` and returns its path. */
export function build(/** @type {string} */ dir, /** @type {{port: number, tokenFile: string}} */ info) {
  const app = path.join(dir, APP);
  const bin = path.join(app, 'Contents', 'MacOS');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), infoPlist(info));
  execFileSync('swiftc', ['-O', '-o', path.join(bin, EXE), ...SOURCES], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--sign', '-', app], { stdio: 'pipe' }); // ad hoc: it only runs on this Mac
  return app;
}

/** Stops this user's running widget, and waits until it has gone. */
function quit() {
  const mine = ['-x', '-U', String(process.getuid?.()), EXE];
  if (spawnSync('pkill', mine).status !== 0) return;
  for (let i = 0; i < 50 && spawnSync('pgrep', mine).status === 0; i++) spawnSync('sleep', ['0.1']);
}

function main() {
  const { values } = parseArgs({
    options: { uninstall: { type: 'boolean' }, apps: { type: 'string' }, 'data-dir': { type: 'string' } },
  });
  if (process.platform !== 'darwin') throw new Error('the widget is a macOS app');
  const apps = path.resolve(values.apps || path.join(os.homedir(), 'Applications'));
  const target = path.join(apps, APP);
  if (values.uninstall) {
    quit();
    fs.rmSync(target, { recursive: true, force: true });
    return console.log(`removed ${target}`);
  }
  if (spawnSync('xcrun', ['--find', 'swiftc']).status !== 0)
    throw new Error("needs Apple's command line tools: run `xcode-select --install`, then try again");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-widget-'));
  try {
    const tokenFile = path.join(path.resolve(values['data-dir'] || DATA_DIR), 'token');
    const built = build(tmp, { port: Number(process.env.PORT || 4777), tokenFile });
    quit(); // only once the new one is built, so a failed build leaves the old one running
    fs.mkdirSync(apps, { recursive: true });
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(built, target, { recursive: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  execFileSync('open', [target]);
  console.log(`installed and opened ${target}\nDrag its inner edge to resize it; the rest is in its menu-bar icon.`);
}

if (import.meta.main) {
  try {
    main();
  } catch (e) {
    console.error(`widget: ${/** @type {any} */ (e).message}`);
    process.exit(1);
  }
}
