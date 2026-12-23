import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Bundles the calendar worker and the untrusted state store once, so tests do not start a
    // TypeScript loader per worker or child process.
    globalSetup: ['test/helpers/ical-worker-bundle.ts', 'test/helpers/untrusted-state-bundle.ts'],
    setupFiles: ['test/helpers/ical-worker-setup.ts'],
  },
});
