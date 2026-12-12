#!/usr/bin/env node
// @ts-check
// Starts the watcher and the loopback server, prints the URL.
//   PORT=4777 node bin/fleetgalaxy.mjs      (or: npm start)
import { createServer } from '../src/server.mjs';
import { DATA_DIR, loadToken } from '../src/token.mjs';
import { Watcher } from '../src/watcher/index.mjs';

const port = Number(process.env.PORT || 4777);
const log = (m) => console.error(`[fleetgalaxy] ${m}`);

const watcher = new Watcher({ dataDir: DATA_DIR, log });
const token = loadToken(DATA_DIR);
const http = createServer(watcher, { port, token });
try {
  const url = await http.listen();
  console.log(`FleetGalaxy ${url}#t=${token}   (demo: ${url}?demo=1)`);
} catch (e) {
  log(`cannot listen on 127.0.0.1:${port}: ${/** @type {any} */ (e).message}`);
  process.exit(1);
}
await watcher.start();
const st = watcher.state();
log(
  `${st.sessions.filter((s) => s.alive).length} live sessions, ${st.fleet.runners.length} runners, ${st.events} events in the ring`,
);

const shutdown = () => {
  watcher.stop();
  http.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref(); // never linger on a client that will not hang up
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
