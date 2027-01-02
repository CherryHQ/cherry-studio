import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { InMemoryTransport } from '@modelcontextprotocol/client'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { FileObservationService } from '@main/services/file/observation/FileObservationService'
import { TerminalService } from '@main/services/terminal/TerminalService'

import { ClientMcpConnection } from '../../connections/ClientMcpConnection'
import type { McpConnectionEvents } from '../../connections/McpConnection'
import { internalEventRegistry } from '../../events/internalEventRegistry'
import { createCherryEventsServer } from '../cherryInternalEvents'

declare module '@main/ai/mcp/events/internalEventRegistry' {
  interface CherryInternalEventRegistry {
    'test.dynamic': { message: string }
    'test.scoped': { channel: string; text: string }
  }
}

describe('cherry-events inverted SEP-3415 registry & provider integration', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  async function connectInternalServer() {
    const eventsChanged = vi.fn()
    const events: McpConnectionEvents = {
      toolsChanged: vi.fn(),
      promptsChanged: vi.fn(),
      resourcesChanged: vi.fn(),
      resourceUpdated: vi.fn(),
      taskUpdated: vi.fn(),
      eventsChanged,
      log: vi.fn()
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(() => createCherryEventsServer(), {
      transport: serverTransport,
      legacy: 'reject'
    })
    const connection = new ClientMcpConnection(
      { name: 'cherry-internal-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      events
    )
    await connection.connect(clientTransport)
    cleanups.push(async () => {
      await connection.close()
      await serverHandle.close()
    })
    return { connection, eventsChanged }
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.()
    }
    vi.restoreAllMocks()
  })

  it('supports dynamic push event registration, notifications/events/list_changed, and disposal', async () => {
    const { connection, eventsChanged } = await connectInternalServer()
    expect(await connection.listEvents()).toEqual([])

    const publisher = internalEventRegistry.registerEvent({
      name: 'test.dynamic',
      title: 'Dynamic Test Event',
      delivery: ['push', 'poll'],
      defaultPollIntervalMs: 1_000
    })
    cleanups.push(() => publisher.dispose())

    await vi.waitFor(() => expect(eventsChanged).toHaveBeenCalledTimes(1))
    expect((await connection.listEvents()).map((d) => d.name)).toEqual(['test.dynamic'])

    const stream = await connection.subscribeEvents({ name: 'test.dynamic', delivery: 'push' })
    publisher.emit({ message: 'hello' })
    expect((await stream[Symbol.asyncIterator]().next()).value.data).toEqual({ message: 'hello' })
    await stream.cancel()

    publisher.dispose()
    await vi.waitFor(() => expect(eventsChanged).toHaveBeenCalledTimes(2))
    expect(await connection.listEvents()).toEqual([])
  })

  it('validates arguments, activates on demand, isolates streams, and disposes demand-driven sources', async () => {
    const { connection } = await connectInternalServer()

    let activations = 0
    let disposals = 0
    const activeEmitters = new Map<string, (payload: { channel: string; text: string }) => void>()

    const sourceDisp = internalEventRegistry.registerEventSource(
      {
        name: 'test.scoped',
        delivery: ['push']
      },
      {
        validateArguments: (args) => {
          if (!args || typeof args.channel !== 'string' || !args.channel) {
            throw new Error('channel is required')
          }
        },
        activate: (args, emit) => {
          activations++
          const channel = args!.channel as string
          activeEmitters.set(channel, emit)
          return {
            dispose: () => {
              disposals++
              activeEmitters.delete(channel)
            }
          }
        }
      }
    )
    cleanups.push(() => sourceDisp.dispose())

    // Registering a demand-driven source must not activate until subscribed.
    expect(activations).toBe(0)

    // Invalid arguments must fail cleanly at stream open time.
    await expect(connection.subscribeEvents({ name: 'test.scoped', arguments: {} })).rejects.toThrow(
      /channel is required/
    )
    expect(activations).toBe(0)

    const streamA = await connection.subscribeEvents({ name: 'test.scoped', arguments: { channel: 'alpha' } })
    const streamB = await connection.subscribeEvents({ name: 'test.scoped', arguments: { channel: 'beta' } })
    expect(activations).toBe(2)

    activeEmitters.get('alpha')?.({ channel: 'alpha', text: 'for-a' })
    activeEmitters.get('beta')?.({ channel: 'beta', text: 'for-b' })
    expect((await streamA[Symbol.asyncIterator]().next()).value.data.text).toBe('for-a')
    expect((await streamB[Symbol.asyncIterator]().next()).value.data.text).toBe('for-b')
    await streamA.cancel()
    await streamB.cancel()
    sourceDisp.dispose()
    expect(disposals).toBe(2)
  })

  it('registers workspace.file_changed in FileObservationService on demand and cleans up on stop', async () => {
    BaseService.resetInstances()
    MockApplicationUtils.setService('WindowManager', { onWindowDestroyed: () => ({ dispose: () => {} }) })
    MockApplicationUtils.setService('PowerService', { onResume: () => ({ dispose: () => {} }) })

    const fileService = new FileObservationService()
    await fileService._doInit()
    cleanups.push(async () => {
      await fileService._doStop()
      MockApplicationUtils.resetServices()
    })

    const { connection } = await connectInternalServer()
    expect((await connection.listEvents()).map((d) => d.name)).toContain('workspace.file_changed')

    await expect(
      connection.subscribeEvents({ name: 'workspace.file_changed', arguments: { path: 'relative/path' } })
    ).rejects.toThrow()

    const watchDir = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-mcp-watch-')))
    cleanups.push(() => rm(watchDir, { recursive: true, force: true }))

    const acquire = vi.spyOn(fileService, 'acquire')
    const watch = await connection.subscribeEvents({ name: 'workspace.file_changed', arguments: { path: watchDir } })
    const result = acquire.mock.results[0]
    if (result?.type !== 'return') throw new Error('Expected the subscription to acquire a directory watcher')
    await result.value.ready

    const targetFile = path.join(watchDir, 'signal.txt')
    await writeFile(targetFile, 'hello-1')

    const event = await watch[Symbol.asyncIterator]().next()
    expect(event.value.data.path).toContain('signal.txt')
    await watch.cancel()
    await fileService._doStop()
    expect((await connection.listEvents()).map((d) => d.name)).not.toContain('workspace.file_changed')
  })

  it('registers terminal.exited and demand-driven terminal.output_matched in TerminalService', async () => {
    BaseService.resetInstances()
    MockApplicationUtils.setService('UtilityProcessManager', { register: vi.fn() })
    MockApplicationUtils.setService('AgentWorkspaceStorageService', {})

    const terminalService = new TerminalService()
    await terminalService._doInit()
    cleanups.push(async () => {
      await terminalService._doStop()
      MockApplicationUtils.resetServices()
    })

    const { connection } = await connectInternalServer()
    const names = (await connection.listEvents()).map((d) => d.name)
    expect(names).toContain('terminal.exited')
    expect(names).toContain('terminal.output_matched')

    await expect(connection.subscribeEvents({ name: 'terminal.output_matched', arguments: {} })).rejects.toThrow()
    await expect(
      connection.subscribeEvents({ name: 'terminal.output_matched', arguments: { pattern: '[' } })
    ).rejects.toThrow()

    const stream = await connection.subscribeEvents({
      name: 'terminal.output_matched',
      arguments: { pattern: '^ERROR:', resourceId: 'res-1' }
    })

    // Chunk split across line boundary on res-1, plus noise on res-2.
    terminalService.processTerminalOutputForMatchers('res-1', 'conv-1', Buffer.from('ERR'), 'stdout')
    terminalService.processTerminalOutputForMatchers(
      'res-1',
      'conv-1',
      Buffer.from('OR: disk full\nINFO: ok\n'),
      'stdout'
    )
    terminalService.processTerminalOutputForMatchers('res-2', 'conv-1', Buffer.from('ERROR: ignored\n'), 'stdout')

    const matched = await stream[Symbol.asyncIterator]().next()
    expect(matched.value.data).toEqual({
      resourceId: 'res-1',
      conversationId: 'conv-1',
      pattern: '^ERROR:',
      line: 'ERROR: disk full',
      source: 'stdout'
    })
    await stream.cancel()

    await terminalService._doStop()
    const afterStopNames = (await connection.listEvents()).map((d) => d.name)
    expect(afterStopNames).not.toContain('terminal.exited')
    expect(afterStopNames).not.toContain('terminal.output_matched')
  })

  it('decodes split UTF-8 sequences and isolates stdout/stderr buffers in terminal.output_matched', async () => {
    BaseService.resetInstances()
    MockApplicationUtils.setService('UtilityProcessManager', { register: vi.fn() })
    MockApplicationUtils.setService('AgentWorkspaceStorageService', {})

    const terminalService = new TerminalService()
    await terminalService._doInit()
    cleanups.push(async () => {
      await terminalService._doStop()
      MockApplicationUtils.resetServices()
    })

    const { connection } = await connectInternalServer()
    const stream = await connection.subscribeEvents({
      name: 'terminal.output_matched',
      arguments: { pattern: '^(?:错误:|ERROR:|WARN:)', resourceId: 'res-1' }
    })
    const iterator = stream[Symbol.asyncIterator]()

    // 1. Multi-byte UTF-8 character split immediately after a newline across chunk boundaries.
    const utf8Payload = Buffer.from('ok\n错误: 磁盘已满\n', 'utf8')
    // Split inside the 3-byte sequence of '错' right after 'ok\n' (byte 3..5) and inside '满'.
    const splitAfterNewline = 5
    const splitMidLine = utf8Payload.length - 3
    terminalService.processTerminalOutputForMatchers(
      'res-1',
      'conv-1',
      utf8Payload.subarray(0, splitAfterNewline),
      'stdout'
    )
    terminalService.processTerminalOutputForMatchers(
      'res-1',
      'conv-1',
      utf8Payload.subarray(splitAfterNewline, splitMidLine),
      'stdout'
    )
    terminalService.processTerminalOutputForMatchers('res-1', 'conv-1', utf8Payload.subarray(splitMidLine), 'stdout')

    // 2. Interleaved stdout partial line must not corrupt a stderr line matching ^ERROR:.
    terminalService.processTerminalOutputForMatchers('res-1', 'conv-1', Buffer.from('Downloading... '), 'stdout')
    terminalService.processTerminalOutputForMatchers(
      'res-1',
      'conv-1',
      Buffer.from('ERROR: connection refused\n'),
      'stderr'
    )
    terminalService.processTerminalOutputForMatchers('res-1', 'conv-1', Buffer.from('done\n'), 'stdout')

    // 3. Unterminated trailing lines on stdout and stderr preserve their original source on flush.
    terminalService.processTerminalOutputForMatchers('res-1', 'conv-1', Buffer.from('WARN: trailing stdout'), 'stdout')
    terminalService.processTerminalOutputForMatchers('res-1', 'conv-1', Buffer.from('ERROR: trailing stderr'), 'stderr')
    terminalService.flushTerminalOutputMatchers('res-1', 'conv-1')

    const events = [
      (await iterator.next()).value.data,
      (await iterator.next()).value.data,
      (await iterator.next()).value.data,
      (await iterator.next()).value.data
    ]
    expect(events).toEqual([
      {
        resourceId: 'res-1',
        conversationId: 'conv-1',
        pattern: '^(?:错误:|ERROR:|WARN:)',
        line: '错误: 磁盘已满',
        source: 'stdout'
      },
      {
        resourceId: 'res-1',
        conversationId: 'conv-1',
        pattern: '^(?:错误:|ERROR:|WARN:)',
        line: 'ERROR: connection refused',
        source: 'stderr'
      },
      {
        resourceId: 'res-1',
        conversationId: 'conv-1',
        pattern: '^(?:错误:|ERROR:|WARN:)',
        line: 'WARN: trailing stdout',
        source: 'stdout'
      },
      {
        resourceId: 'res-1',
        conversationId: 'conv-1',
        pattern: '^(?:错误:|ERROR:|WARN:)',
        line: 'ERROR: trailing stderr',
        source: 'stderr'
      }
    ])

    await stream.cancel()
  })
})
