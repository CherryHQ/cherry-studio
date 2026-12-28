import type * as ChildProcess from 'child_process'
import { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { LoggerService } from '@logger'
import type * as CommandResolver from '@main/utils/commandResolver'
import type { McpServer } from '@shared/data/types/mcpServer'

const state = vi.hoisted(() => ({
  children: [] as Array<
    EventEmitter & {
      stdout: EventEmitter
      stderr: EventEmitter
      kill: ReturnType<typeof vi.fn>
      args: string[]
    }
  >,
  findCommandInShellEnvMock: vi.fn()
}))

vi.mock('@main/core/platform', () => ({
  isWin: false,
  isMac: true,
  isLinux: false,
  isDev: false,
  isPortable: false
}))

vi.mock('@application', () => ({
  application: {
    getPath: (key: string) => `/mock/${key}`
  }
}))

vi.mock('@main/ai/mcp/McpPackageService', () => ({
  mcpPackageService: {
    getResolvedMcpConfig: vi.fn(() => null)
  }
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  return {
    ...actual,
    spawn: (_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
        args
      })
      state.children.push(child)
      return child
    }
  }
})

vi.mock('@main/utils/commandResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof CommandResolver>()
  return {
    ...actual,
    findCommandInShellEnv: (...args: unknown[]) => state.findCommandInShellEnvMock(...args)
  }
})

function createLogger(): LoggerService {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  } as unknown as LoggerService
}

function createServer(id: string, command = '/usr/local/bin/my-mcp'): McpServer {
  return {
    id,
    name: `Server ${id}`,
    type: 'stdio',
    command,
    args: ['--serve'],
    isActive: true
  }
}

function completeShell(index: number, output: string, code = 0): void {
  const child = state.children[index]
  if (output) {
    child.stdout.emit('data', Buffer.from(output))
  }
  child.emit('close', code)
}

describe('resolveStdioLaunch cold shell capture semantics', () => {
  beforeEach(() => {
    vi.resetModules()
    state.children = []
    state.findCommandInShellEnvMock.mockReset().mockResolvedValue('/usr/local/bin/my-mcp')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shares the primed cold login-shell capture across concurrent signalled connections while letting one cancel its own wait', async () => {
    const { getShellEnv } = await import('@main/utils/shellEnv')
    const { resolveStdioLaunch } = await import('../mcpStdioLaunch')

    // Prime the shared startup capture (like BinaryManager does at startup without awaiting it).
    const startupPrime = getShellEnv()
    await vi.waitFor(() => expect(state.children).toHaveLength(1))

    const cancelled = new AbortController()
    const active = new AbortController()
    const abortError = new Error('Connection A cancelled')

    const first = resolveStdioLaunch({
      server: createServer('a'),
      args: ['--a'],
      logger: createLogger(),
      signal: cancelled.signal
    })
    const second = resolveStdioLaunch({
      server: createServer('b'),
      args: ['--b'],
      logger: createLogger(),
      signal: active.signal
    })

    // Must reuse the single shared startup capture instead of spawning separate login shells.
    await Promise.resolve()
    expect(state.children).toHaveLength(1)

    cancelled.abort(abortError)
    await expect(first).rejects.toBe(abortError)
    expect(state.children[0].kill).not.toHaveBeenCalled()

    completeShell(0, 'PATH=/opt/tools/bin:/usr/bin\nHOME=/home/test\n', 0)

    await expect(startupPrime).resolves.toMatchObject({ HOME: '/home/test' })
    const resolved = await second
    expect(resolved.launch).toMatchObject({
      command: '/usr/local/bin/my-mcp',
      args: ['--b'],
      resolution: 'system'
    })
    expect(resolved.loginShellEnv.HOME).toBe('/home/test')
    expect(state.children).toHaveLength(1)
  })

  it('falls back to process.env when an unaborted cold login-shell capture fails', async () => {
    const { resolveStdioLaunch } = await import('../mcpStdioLaunch')
    const controller = new AbortController()

    const pending = resolveStdioLaunch({
      server: createServer('fallback', '/usr/local/bin/my-mcp'),
      args: ['--stdio'],
      logger: createLogger(),
      signal: controller.signal
    })

    await vi.waitFor(() => expect(state.children).toHaveLength(1))
    completeShell(0, '', 1)

    const resolved = await pending
    expect(resolved.launch).toMatchObject({
      command: '/usr/local/bin/my-mcp',
      args: ['--stdio'],
      resolution: 'system'
    })
    expect(resolved.loginShellEnv).toBeDefined()
  })

  it('still forwards signal to command resolution after the shared shell env resolves', async () => {
    const { resolveStdioLaunch } = await import('../mcpStdioLaunch')
    const controller = new AbortController()
    const abortError = new Error('Cancelled during command resolution')

    let seenSignal: AbortSignal | undefined
    state.findCommandInShellEnvMock.mockImplementation(
      async (_command: string, _env: Record<string, string>, signal?: AbortSignal) => {
        seenSignal = signal
        controller.abort(abortError)
        signal?.throwIfAborted()
        return '/usr/local/bin/custom-tool'
      }
    )

    const pending = resolveStdioLaunch({
      server: createServer('cmd-abort', 'custom-tool'),
      args: ['--run'],
      logger: createLogger(),
      signal: controller.signal
    })

    await vi.waitFor(() => expect(state.children).toHaveLength(1))
    completeShell(0, 'PATH=/usr/local/bin:/usr/bin\n', 0)

    await expect(pending).rejects.toBe(abortError)
    expect(seenSignal).toBe(controller.signal)
  })
})
