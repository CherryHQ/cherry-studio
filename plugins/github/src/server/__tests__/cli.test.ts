import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CliCommandError, createGhCliRunner } from '../cli'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn()
}))

const mockedExecFile = vi.mocked(execFile)
const mockedSpawn = vi.mocked(spawn)

describe('createGhCliRunner', () => {
  beforeEach(() => {
    mockedExecFile.mockReset()
    mockedSpawn.mockReset()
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

  it('keeps a truncated streaming stderr tail well-formed', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    mockedSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        const text = `${'x'.repeat(65_536)}😀${'y'.repeat(65_535)}`
        child.stderr.emit('data', Buffer.from(text))
        child.emit('close', 1, null)
      })
      return child as any
    })
    const runner = createGhCliRunner({
      findExecutable: vi.fn(async () => null),
      shellEnv: async () => ({}),
      getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, ghExecutablePath: process.execPath })
    })

    const error = await runner.runGhStreaming!(['api', 'user']).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(CliCommandError)
    if (!(error instanceof CliCommandError)) throw error
    expect(error.stderr.isWellFormed()).toBe(true)
    expect(error.stderr).toHaveLength(65_535)
    expect(error.message.isWellFormed()).toBe(true)
  })

  it('keeps a stderr tail well-formed when decoder flush triggers truncation', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    mockedSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        const text = `${'x'.repeat(65_536)}😀${'y'.repeat(65_534)}`
        child.stderr.emit('data', Buffer.concat([Buffer.from(text), Buffer.from([0xf0, 0x9f, 0x98])]))
        child.emit('close', 1, null)
      })
      return child as any
    })
    const runner = createGhCliRunner({
      findExecutable: vi.fn(async () => null),
      shellEnv: async () => ({}),
      getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, ghExecutablePath: process.execPath })
    })

    const error = await runner.runGhStreaming!(['api', 'user']).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(CliCommandError)
    if (!(error instanceof CliCommandError)) throw error
    expect(error.stderr.isWellFormed()).toBe(true)
    expect(error.stderr).toHaveLength(65_535)
    expect(error.stderr.endsWith('\uFFFD')).toBe(true)
    expect(error.message.isWellFormed()).toBe(true)
  })
})
