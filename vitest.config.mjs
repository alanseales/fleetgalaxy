import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests read the example config only, never the machine's own config/*.json.
export default defineConfig({
  test: {
    env: { FLEETGALAXY_CONFIG: fileURLToPath(new URL('./config/examples', import.meta.url)) },
    globalSetup: ['./test/tmp-setup.mjs'], // every run's temp files go in one directory that is removed afterwards
    hookTimeout: 60_000, // a browser launch or close on a loaded CI runner can take past the 10 s default
  },
});
