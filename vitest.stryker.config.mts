// Minimal vitest config for the #24205 mutation pilot (see stryker.conf.mjs):
// one pure-function test file, no workspace project graph.
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: 'stryker-pilot',
    include: ['src/renderer/utils/translate/__tests__/scrollSync.test.ts'],
    environment: 'jsdom'
  }
})
