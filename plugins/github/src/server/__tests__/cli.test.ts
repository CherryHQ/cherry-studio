import { execFile } from 'node:child_process'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createGhCliRunner } from '../cli'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'

vi.mock('node:child_process', () => ({
  execFile: vi.fn()
}))

const mockedExecFile = vi.mocked(execFile)

describe('createGhCliRunner', () => {
  beforeEach(() => {
    mockedExecFile.mockReset()
  })

  it('returns null from findGh when configured ghExecutablePath does not exist', async () => {
    const runner = createGhCliRunner({
      findExecutable: vi.fn(async () => '/usr/bin/gh'),
      shellEnv: async () => ({}),
      getSettings: async () => ({
        ...DEFAULT_GITHUB_SETTINGS,
        ghExecutablePath: '/nonexistent/path/to/gh'
      })
    })

    expect(await runner.findGh()).toBeNull()
  })

  it('binds GH_HOST explicitly for github.com and enterprise hosts, and clears inherited GH_HOST when unset', async () => {
    const seenEnvs: Array<Record<string, string | undefined>> = []
    mockedExecFile.mockImplementation((_file, _args, options: any, cb: any) => {
      seenEnvs.push(options.env)
      cb(null, 'ok', '')
      return {} as any
    })

    const runner = createGhCliRunner({
      findExecutable: vi.fn(async () => '/opt/homebrew/bin/gh'),
      shellEnv: async () => ({ GH_HOST: 'ghe.internal.example', PATH: '/usr/bin' })
    })

    await runner.runGh(['--version'], { host: 'github.com' })
    expect(seenEnvs[0].GH_HOST).toBe('github.com')

    await runner.runGh(['--version'], { host: 'ghe.custom.example' })
    expect(seenEnvs[1].GH_HOST).toBe('ghe.custom.example')

    await runner.runGh(['--version'])
    expect(seenEnvs[2].GH_HOST).toBeUndefined()
  })

  it('classifies SIGTERM-terminated execFile timeouts without the Node 26 timedOut flag', async () => {
    mockedExecFile.mockImplementation((_file, _args, _options: any, cb: any) => {
      cb(Object.assign(new Error('Command failed'), { code: null, signal: 'SIGTERM', killed: true }), '', '')
      return {} as any
    })

    const runner = createGhCliRunner({
      findExecutable: vi.fn(async () => null),
      shellEnv: async () => ({}),
      getSettings: async () => ({
        ...DEFAULT_GITHUB_SETTINGS,
        ghExecutablePath: process.execPath
      })
    })

    await expect(runner.runGh(['api', 'user'])).rejects.toMatchObject({
      name: 'CliCommandError',
      timedOut: true,
      message: expect.stringContaining('timed out')
    })
  })
})
