import { relative } from 'node:path'

import { beforeEach, expect } from 'vitest'

import linuxSharpTests from './linuxSharpTests.json'

// sharp's bundled glib clashes with the one Electron loads on Linux, and decoding an image kills the
// worker. Delete this file and its list once https://github.com/CherryHQ/cherry-studio/issues/20485 is fixed.
if (process.platform === 'linux' && process.versions.electron) {
  const tests: Record<string, string[]> = linuxSharpTests.tests
  const skipped = tests[relative(process.cwd(), expect.getState().testPath ?? '')]
  if (skipped) {
    beforeEach(({ skip }) => skip(skipped.includes(expect.getState().currentTestName ?? ''), 'sharp on Linux: #20485'))
  }
}
