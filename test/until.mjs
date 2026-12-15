// @ts-check
/**
 * Wait for a condition, not for the clock: poll `cond` until it returns something truthy and return that. A fixed
 * sleep before an assertion passes on an idle machine and fails on a loaded one (a CI runner, or a box at load 140),
 * because the async write or the child process it waits for simply has not happened yet.
 * @template T
 * @param {() => T | Promise<T>} cond
 * @param {{ timeout?: number, step?: number, what?: string }} [opts]
 * @returns {Promise<NonNullable<Awaited<T>>>}
 */
export async function until(cond, { timeout = 10_000, step = 20, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await cond();
    if (v) return /** @type {NonNullable<Awaited<T>>} */ (v);
    if (Date.now() > end) throw new Error(`until: ${what} not met in ${timeout} ms`);
    await new Promise((r) => setTimeout(r, step));
  }
}

/** Lines in a text file, 0 while it does not exist yet. @param {string} file */
export async function lineCount(file) {
  const { readFileSync } = await import('node:fs');
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}
