import { describe, expect, it } from 'vitest'

import { createGhCliRunner } from '../cli'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'

describe('createGhCliRunner timeout classification', () => {
  it('rejects with timedOut when the executable exceeds timeoutMs', async () => {
    const runner = createGhCliRunner({
      findExecutable: async () => null,
      shellEnv: async () => ({}),
      getSettings: async () => ({
        ...DEFAULT_GITHUB_SETTINGS,
        ghExecutablePath: process.execPath
      })
    })

    await expect(runner.runGh(['-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 100 })).rejects.toMatchObject({
      name: 'CliCommandError',
      timedOut: true,
      message: expect.stringContaining('timed out')
    })
  })
})
