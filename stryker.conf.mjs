// #24205 mutation-testing pilot: bounded to one pure function repaired under this
// issue. Runner compatibility/cost findings and surviving-mutant review are
// reported in the PR; this file is not wired into CI.
export default {
  mutate: ['src/renderer/utils/translate/scrollSync.ts'],
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: {
    configFile: 'vitest.stryker.config.mts'
  },
  coverageAnalysis: 'off',
  reporters: ['clear-text'],
  concurrency: 2,
  timeoutMS: 90000,
  tempDirName: '.stryker-tmp',
  ignorePatterns: ['.git', '.claude', '.agents', '.stryker-tmp', 'docs', 'out', 'build', 'dist', 'local']
}
