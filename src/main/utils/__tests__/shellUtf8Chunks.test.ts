import type * as ChildProcessModule from 'child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn()
}))

vi.mock('@main/core/platform', () => ({
  isWin: false,
  isMac: true,
  isLinux: false
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  return {
    ...actual,
    spawn: spawnMock
  }
})

import { findCommandInShellEnv } from '../commandResolver'
import { getRawShellEnv } from '../shellEnv'

function mockSpawnChunks({
  exitCode,
  stdoutChunks = [],
  stderrChunks = []
}: {
  exitCode: number
  stdoutChunks?: Buffer[]
  stderrChunks?: Buffer[]
}): void {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn()

  spawnMock.mockImplementationOnce(() => {
    queueMicrotask(() => {
      for (const chunk of stdoutChunks) child.stdout.write(chunk)
      child.stdout.end()
      for (const chunk of stderrChunks) child.stderr.write(chunk)
      child.stderr.end()
      queueMicrotask(() => child.emit('close', exitCode))
    })
    return child
  })
}

describe('UTF-8 chunk boundaries in Unix shell subprocesses', () => {
  beforeEach(() => {
    spawnMock.mockReset()
  })

  it('preserves UTF-8 error text in getRawShellEnv across stderr chunks', async () => {
    const bytes = Buffer.from('配置文件错误\n')
    const splitAt = bytes.indexOf(0xe9) + 1
    mockSpawnChunks({
      exitCode: 1,
      stderrChunks: [bytes.subarray(0, splitAt), bytes.subarray(splitAt)]
    })

    await expect(getRawShellEnv(new AbortController().signal)).rejects.toThrow('配置文件错误')
  })

  it('preserves UTF-8 env values in getRawShellEnv across stdout chunks', async () => {
    const bytes = Buffer.from('HOME=/Users/张三\nPATH=/usr/bin\n')
    const splitAt = bytes.indexOf(0xe5) + 1
    mockSpawnChunks({
      exitCode: 0,
      stdoutChunks: [bytes.subarray(0, splitAt), bytes.subarray(splitAt)]
    })

    const env = await getRawShellEnv()
    expect(env.HOME).toBe('/Users/张三')
  })

  it('preserves UTF-8 executable paths in findCommandInShellEnv across stdout chunks', async () => {
    const expectedPath = '/Users/张三/.local/bin/node'
    const bytes = Buffer.from(`${expectedPath}\n`)
    const splitAt = bytes.indexOf(0xe5) + 1
    mockSpawnChunks({
      exitCode: 0,
      stdoutChunks: [bytes.subarray(0, splitAt), bytes.subarray(splitAt)]
    })

    await expect(findCommandInShellEnv('node', { PATH: '/Users/张三/.local/bin' })).resolves.toBe(expectedPath)
  })
})
