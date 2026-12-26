import { describe, expect, it } from 'vitest'

import { CliCommandError, createGhCliRunner } from '../cli'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'

const LARGE_INPUT = 'x'.repeat(1024 * 1024)

function createRunner() {
  return createGhCliRunner({
    findExecutable: async () => process.execPath,
    shellEnv: async () => ({}),
    getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, ghExecutablePath: process.execPath })
  })
}

describe('gh CLI stdin error handling', () => {
  it('reports the exit status when a buffered command exits before reading stdin', async () => {
    const runner = createRunner()

    await expect(runner.runGh(['-e', 'process.exit(1)'], { input: LARGE_INPUT })).rejects.toBeInstanceOf(
      CliCommandError
    )
  })

  it('reports the exit status when a streaming command exits before reading stdin', async () => {
    const runner = createRunner()

    await expect(runner.runGhStreaming!(['-e', 'process.exit(1)'], { input: LARGE_INPUT })).rejects.toBeInstanceOf(
      CliCommandError
    )
  })
})
