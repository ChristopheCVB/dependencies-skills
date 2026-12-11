import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: 'test/packed-setup.ts',
    testTimeout: 60_000,
  },
})
