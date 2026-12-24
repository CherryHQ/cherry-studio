import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

import {
  clearShellCommandProgramCache,
  getCachedShellCommandProgram,
  hasCachedShellCommandProgram,
  preheatShellCommandPrograms,
  seedShellCommandProgramCache
} from '../shellCommandProgram'

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn()
  }
}))

describe('shellCommandProgram renderer cache & IPC preheat', () => {
  afterEach(() => {
    clearShellCommandProgramCache()
    vi.clearAllMocks()
  })

  it('coalesces concurrent misses into a single batched IPC call and serves subsequent reads synchronously', async () => {
    const requestMock = vi
      .mocked(ipcApi.request)
      .mockResolvedValueOnce([{ program: 'git', detail: 'status' }, { program: 'git', detail: 'diff' }, null] as never)

    expect(getCachedShellCommandProgram('git status')).toBeUndefined()
    expect(hasCachedShellCommandProgram('git status')).toBe(false)

    const changed = await preheatShellCommandPrograms([
      { command: 'git status' },
      { command: 'cd /repo && git diff' },
      { command: 'pnpm lint && git status' },
      { command: 'git status' }
    ])

    expect(changed).toBe(true)
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock).toHaveBeenCalledWith('tool_result.classify_shell_commands', {
      commands: [
        { command: 'git status', dialect: 'bash' },
        { command: 'cd /repo && git diff', dialect: 'bash' },
        { command: 'pnpm lint && git status', dialect: 'bash' }
      ]
    })

    expect(getCachedShellCommandProgram('git status')).toEqual({ program: 'git', detail: 'status' })
    expect(getCachedShellCommandProgram('cd /repo && git diff')).toEqual({ program: 'git', detail: 'diff' })
    expect(getCachedShellCommandProgram('pnpm lint && git status')).toBeUndefined()
    expect(hasCachedShellCommandProgram('pnpm lint && git status')).toBe(true)

    // Already-cached commands issue no further IPC requests.
    const second = await preheatShellCommandPrograms([{ command: 'git status' }])
    expect(second).toBe(false)
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('separates bash and powershell dialects in the cache', () => {
    seedShellCommandProgramCache([
      { command: 'git status', dialect: 'bash', result: { program: 'git', detail: 'status' } },
      { command: 'git status', dialect: 'powershell', result: { program: 'git', detail: 'ps-status' } }
    ])

    expect(getCachedShellCommandProgram('git status', 'bash')).toEqual({ program: 'git', detail: 'status' })
    expect(getCachedShellCommandProgram('git status', 'powershell')).toEqual({ program: 'git', detail: 'ps-status' })
  })
})
