import { existsSync } from 'node:fs';

/**
 * Playwright's Chromium, or null when the package or its browser is not installed (`npx playwright install
 * chromium`), so the end-to-end tests skip instead of failing in beforeAll.
 * @type {import('playwright').BrowserType | null}
 */
export const chromium = await import('playwright').then(
  (m) => (existsSync(m.chromium.executablePath()) ? m.chromium : null),
  () => null,
);
