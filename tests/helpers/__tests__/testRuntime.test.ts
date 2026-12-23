import { execFileSync } from 'node:child_process'

import { expect, it } from 'vitest'

it('runs product tests on the Node bundled with Electron', () => {
  expect(process.versions.electron).toBeDefined()
})

// Electron opens as an app, with error dialogs, when a test starts it without ELECTRON_RUN_AS_NODE.
it('starts the system Node through process.execPath even with an empty environment', () => {
  const runtime = execFileSync(process.execPath, ['-p', 'process.versions.electron'], { env: {}, encoding: 'utf8' })
  expect(runtime.trim()).toBe('undefined')
})
