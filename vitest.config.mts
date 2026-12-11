import { defineConfig } from 'vitest/config'
import { fixtureTimeout, isWindowsPackedCI } from './test/fixture-timeout.js'

export default defineConfig({
  test: {
    globalSetup: 'test/packed-setup.ts',
    testTimeout: fixtureTimeout(60_000),
    // Each file can launch several package manager and Git subprocesses.
    maxWorkers: isWindowsPackedCI ? 2 : undefined,
  },
})
