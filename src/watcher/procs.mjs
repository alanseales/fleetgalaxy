// @ts-check
// One process table and one container list for every collector: `ps` and `docker ps` run at most
// once per 10 s each, whoever asks. Nothing here keeps a command line beyond the parsed rows.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SETTINGS } from '../settings.mjs';

const run = promisify(execFile);
export const PROCS_MIN_INTERVAL_MS = 10_000;

/** Pure: `ps -x -U <uid> -o pid,ppid,etime,command` text → rows. */
export function parsePs(text) {
  /** @type {{pid: number, ppid: number, etime: string, command: string}[]} */
  const rows = [];
  for (const line of text.split('\n').slice(1)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3], command: m[4] });
  }
  return rows;
}

/** `ps` arguments for this user's processes, with or without a terminal. */
export const psArgs = (uid = process.getuid?.() ?? 0) => ['-x', '-U', String(uid), '-o', 'pid,ppid,etime,command'];

export class Procs {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.lastPs = 0;
    this.lastDocker = 0;
    /** @type {{pid: number, ppid: number, etime: string, command: string}[]} */
    this.rows = [];
    /** @type {Map<number, number>} */
    this.parents = new Map();
    /** @type {{id: string, name: string, fleet: string}[]} */
    this.containers = [];
    this.dockerOk = true;
  }

  /** The process table, refreshed when older than 10 s. */
  async ps() {
    const now = this.now();
    if (now - this.lastPs >= PROCS_MIN_INTERVAL_MS) {
      this.lastPs = now;
      try {
        // this user's processes only: another account can put any command line in its own argv (a fake
        // `git -C <dir> push`, a path that keeps a lane looking busy), and nothing here is about other users
        const { stdout } = await run('ps', psArgs(), {
          timeout: 5000,
          maxBuffer: 16e6,
        });
        this.rows = parsePs(stdout);
        this.parents = new Map(this.rows.map((r) => [r.pid, r.ppid]));
      } catch {
        /* keep the last table */
      }
    }
    return this.rows;
  }

  /** Running containers (id, name, the runner fleet label), refreshed when older than 10 s. */
  async docker() {
    const now = this.now();
    if (now - this.lastDocker >= PROCS_MIN_INTERVAL_MS) {
      this.lastDocker = now;
      try {
        const { stdout } = await run(
          'docker',
          ['ps', '--format', `{{.ID}}\t{{.Names}}\t{{.Label "${SETTINGS.runnerContainerLabel}"}}`],
          {
            timeout: 5000,
          },
        );
        this.containers = stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [id, name, fleet] = l.split('\t');
            return { id, name, fleet: fleet || '' };
          });
        this.dockerOk = true;
      } catch {
        this.dockerOk = false;
        this.containers = [];
      }
    }
    return this.containers;
  }

  /** Walks ppid links from `pid` until one is in `known`; returns that pid or null. */
  ancestorIn(pid, known) {
    for (let p = pid, i = 0; p && p !== 1 && i < 40; p = this.parents.get(p) ?? 0, i++) if (known.has(p)) return p;
    return null;
  }
}
