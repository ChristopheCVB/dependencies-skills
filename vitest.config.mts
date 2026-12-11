import { defineConfig } from 'vitest/config'
import { fixtureTimeout, isWindowsPackedCI } from './tests/fixtures/fixture-timeout.js'

export default defineConfig({
  test: {
    // Each file can launch several package manager and Git subprocesses.
    maxWorkers: isWindowsPackedCI ? 2 : undefined,
    projects: [
      {
        test: {
          name: 'source',
          include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'e2e',
          // Run the shared CLI contract against the packed executable too.
          include: ['tests/e2e/**/*.e2e.ts', 'tests/integration/cli.test.ts'],
          globalSetup: 'tests/fixtures/packed-setup.ts',
          testTimeout: fixtureTimeout(60_000),
        },
      },
    ],
  },
})
