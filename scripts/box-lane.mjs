// @ts-check
// Taking and releasing a test-box lane, for the proof scripts. The lock directory is permanent and belongs to the
// whole fleet: nothing here ever creates it, removes it, or touches a lane file that is not this script's own claim.
// A lane is taken by writing one line, `Name: purpose`, into a free lane file, and released by emptying that file.
// (Finding a free lane and writing to it are two steps, not one atomic take: the fleet's convention has no atomic
// take. The claim is read back, and a release only empties a file that still holds exactly this claim.)
import fs from 'node:fs';
import path from 'node:path';
import { freeLaneFile, LANE_READ_MAX, readLaneFile, VITEST_LOCK } from '../src/watcher/box.mjs';
import { ownedByMe, trustedDir } from '../src/watcher/registry.mjs';

export const PROOF_CLAIM = 'FleetGalaxy: proof';

/**
 * Rewrite one lane file through a single descriptor, never by path: opened without following a link (O_NOFOLLOW),
 * created only if absent (O_EXCL), then checked on the descriptor itself to be a plain file this account owns, in a
 * lock directory no other account can write. `expect(text)` judges what the file holds now; only then is it truncated
 * and `text` written. A link, someone else's file, or a claim that changed under us: false, nothing written.
 * @param {string} file @param {string} text @param {(now: string) => boolean} expect
 */
function rewriteLane(file, text, expect) {
  if (!trustedDir(path.dirname(file))) return false;
  const c = fs.constants;
  let fd;
  try {
    try {
      fd = fs.openSync(file, c.O_RDWR | c.O_NOFOLLOW);
    } catch (e) {
      if (/** @type {any} */ (e).code !== 'ENOENT') return false;
      fd = fs.openSync(file, c.O_RDWR | c.O_NOFOLLOW | c.O_CREAT | c.O_EXCL, 0o644);
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !ownedByMe(st)) return false;
    const buf = Buffer.alloc(LANE_READ_MAX);
    if (!expect(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, LANE_READ_MAX, 0)))) return false;
    fs.ftruncateSync(fd, 0);
    if (text) fs.writeSync(fd, text, 0);
    return true;
  } catch {
    return false; // no directory, or not ours to write: nothing taken
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Take the first free lane. Returns the lane file now holding `claim`, or null when every lane is held, the lock
 * directory is missing (it is never created here) or the claim did not stick.
 * @param {string} [claim] @param {string} [lockDir]
 * @returns {string|null}
 */
export function claimLane(claim = PROOF_CLAIM, lockDir = VITEST_LOCK) {
  if (!trustedDir(lockDir)) return null; // missing, or another account could have planted its files
  const file = freeLaneFile(lockDir);
  if (!file) return null;
  if (!rewriteLane(file, `${claim}\n`, (now) => !now.trim())) return null; // taken since freeLaneFile looked
  const now = readLaneFile(file);
  return now.held && now.text?.trim() === claim ? file : null;
}

/**
 * Release a lane taken with claimLane: empty the file, and only if it still holds exactly `claim`. A file somebody
 * else has since written is theirs and is left alone. The file and the directory stay. Returns whether it released.
 * @param {string|null} file @param {string} [claim]
 */
export function releaseLane(file, claim = PROOF_CLAIM) {
  if (!file) return false;
  return rewriteLane(file, '', (now) => now.trim() === claim);
}

/**
 * Wait until a lane can be taken, take it, and return its file. Logs while it waits.
 * @param {string} [claim] @param {string} [lockDir] @param {number} [everyMs]
 */
export async function waitForLane(claim = PROOF_CLAIM, lockDir = VITEST_LOCK, everyMs = 15_000) {
  for (;;) {
    const file = claimLane(claim, lockDir);
    if (file) {
      for (const sig of /** @type {const} */ (['SIGINT', 'SIGTERM']))
        process.once(sig, () => {
          releaseLane(file, claim); // an interrupted proof must not leave its lane held
          process.exit(130);
        });
      return file;
    }
    console.log(
      `no free test-box lane at ${lockDir} (every lane held, or no lock directory: never created here); waiting ${everyMs / 1000} s`,
    );
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Wait, without taking anything, until at least one lane is free. @param {string} [lockDir] @param {number} [everyMs] */
export async function waitForFreeLane(lockDir = VITEST_LOCK, everyMs = 15_000) {
  while (!freeLaneFile(lockDir)) {
    console.log(`every test-box lane held (${lockDir}); waiting ${everyMs / 1000} s`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
