import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
const spawnPtyMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', () => ({ spawn: spawnMock }))
vi.mock('node-pty', () => ({ spawn: spawnPtyMock }))

import { terminalResourceId } from '../../contracts'
import { ManagedProcess } from '../ManagedProcess'

describe('ManagedProcess environment sanitization', () => {
  beforeEach(() => {
    spawnMock.mockReset()
    spawnPtyMock.mockReset()
  })

  it('strips embedded NUL bytes before spawning pipe scopes', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough()
    })
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.emit('error', new Error('stop-after-capture')))
      return child
    })

    const proc = new ManagedProcess({
      id: terminalResourceId.parse(randomUUID()),
      helperFile: '/mock/terminal-scope',
      launch: {
        kind: 'pipe',
        shell: 'bash',
        file: '/bin/bash',
        args: ['-c', 'echo ok'],
        cwd: process.cwd(),
        env: { Path: 'C:\\Windows\0;C:\\Tools', 'BAD\0KEY': 'drop', FOO: 'bar\0baz' },
        stdin: ''
      },
      onOutput: vi.fn(),
      onExit: vi.fn(),
      onClosed: vi.fn(),
      onFault: vi.fn()
    })

    await expect(proc.start()).rejects.toThrow('stop-after-capture')
    expect(spawnMock).toHaveBeenCalledWith(
      '/mock/terminal-scope',
      expect.any(Array),
      expect.objectContaining({
        env: { Path: 'C:\\Windows;C:\\Tools', FOO: 'barbaz' }
      })
    )
  })

  it('strips embedded NUL bytes before spawning PTY scopes', async () => {
    spawnPtyMock.mockImplementation(() => {
      throw new Error('posix_spawnp failed.')
    })

    const proc = new ManagedProcess({
      id: terminalResourceId.parse(randomUUID()),
      helperFile: '/mock/terminal-scope',
      launch: {
        kind: 'pty',
        shell: 'bash',
        file: '/bin/bash',
        args: ['-l'],
        cwd: process.cwd(),
        env: { Path: 'C:\\Windows\0', 'BAD\0KEY': 'drop', FOO: 'ok\0' },
        cols: 80,
        rows: 24
      },
      onOutput: vi.fn(),
      onExit: vi.fn(),
      onClosed: vi.fn(),
      onFault: vi.fn()
    })

    await expect(proc.start()).rejects.toThrow('posix_spawnp failed.')
    expect(spawnPtyMock).toHaveBeenCalledWith(
      '/mock/terminal-scope',
      expect.any(Array),
      expect.objectContaining({
        env: { Path: 'C:\\Windows', FOO: 'ok' }
      })
    )
  })
})
