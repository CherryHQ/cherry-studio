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
import type { McpEventStreamNotification } from '../../extensions/events'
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
    const notifications: McpEventStreamNotification[] = []
    const eventsChanged = vi.fn()
    const events: McpConnectionEvents = {
      toolsChanged: vi.fn(),
      promptsChanged: vi.fn(),
      resourcesChanged: vi.fn(),
      resourceUpdated: vi.fn(),
      taskUpdated: vi.fn(),
      eventsChanged,
      eventStreamNotification: (n) => notifications.push(n),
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
    return { connection, notifications, eventsChanged }
  }

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.()
    }
    vi.restoreAllMocks()
  })

  it('supports dynamic push event registration, notifications/events/list_changed, and disposal', async () => {
    const { connection, notifications, eventsChanged } = await connectInternalServer()
    expect(await connection.listEvents()).toEqual([])

    const publisher = internalEventRegistry.registerEvent({
      name: 'test.dynamic',
      title: 'Dynamic Test Event',
      delivery: ['push', 'poll'],
      defaultPollIntervalMs: 1_000,
      heartbeatMs: 30_000
    })
    cleanups.push(() => publisher.dispose())

    await vi.waitFor(() => expect(eventsChanged).toHaveBeenCalledTimes(1))
    expect((await connection.listEvents()).map((d) => d.name)).toEqual(['test.dynamic'])

    await connection.openEventStream({ name: 'test.dynamic' })
    publisher.emit({ message: 'hello' })

    await vi.waitFor(() =>
      expect(notifications.some((n) => n.kind === 'event' && n.event.name === 'test.dynamic')).toBe(true)
    )
    // Cursorless poll starts at the current high-watermark without replaying buffered history.
    const cursorless = await connection.pollEvents({ name: 'test.dynamic' })
    expect(cursorless.events).toEqual([])
    const polled = await connection.pollEvents({ name: 'test.dynamic', cursor: '0' })
    expect(polled.events.at(-1)?.data).toEqual({ message: 'hello' })

    publisher.dispose()
    await vi.waitFor(() => expect(eventsChanged).toHaveBeenCalledTimes(2))
    expect(await connection.listEvents()).toEqual([])
  })

  it('validates arguments, activates on demand, isolates streams, and disposes demand-driven sources', async () => {
    const { connection, notifications } = await connectInternalServer()

    let activations = 0
    let disposals = 0
    const activeEmitters = new Map<string, (payload: { channel: string; text: string }) => void>()

    const sourceDisp = internalEventRegistry.registerEventSource(
      {
        name: 'test.scoped',
        delivery: ['push'],
        heartbeatMs: 30_000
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
    await expect(connection.openEventStream({ name: 'test.scoped', arguments: {} })).rejects.toThrow(
      /channel is required/
    )
    expect(activations).toBe(0)

    const streamA = await connection.openEventStream({ name: 'test.scoped', arguments: { channel: 'alpha' } })
    const streamB = await connection.openEventStream({ name: 'test.scoped', arguments: { channel: 'beta' } })
    expect(activations).toBe(2)

    activeEmitters.get('alpha')?.({ channel: 'alpha', text: 'for-a' })
    await vi.waitFor(() =>
      expect(notifications.some((n) => n.kind === 'event' && n.streamId === streamA.streamId)).toBe(true)
    )
    expect(notifications.some((n) => n.kind === 'event' && n.streamId === streamB.streamId)).toBe(false)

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

    const { connection, notifications } = await connectInternalServer()
    expect((await connection.listEvents()).map((d) => d.name)).toContain('workspace.file_changed')

    await expect(
      connection.openEventStream({ name: 'workspace.file_changed', arguments: { path: 'relative/path' } })
    ).rejects.toThrow()

    const watchDir = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-mcp-watch-')))
    cleanups.push(() => rm(watchDir, { recursive: true, force: true }))

    await connection.openEventStream({ name: 'workspace.file_changed', arguments: { path: watchDir } })

    // Give watcherWorker time to boot before writing once so awaitWriteFinish is not starved.
    await new Promise((resolve) => setTimeout(resolve, 400))
    const targetFile = path.join(watchDir, 'signal.txt')
    await writeFile(targetFile, 'hello-1')

    await vi.waitFor(
      () => {
        const hit = notifications.some(
          (n) =>
            n.kind === 'event' &&
            n.event.name === 'workspace.file_changed' &&
            String((n.event.data as { path?: string } | undefined)?.path ?? '').includes('signal.txt')
        )
        expect(hit).toBe(true)
      },
      { timeout: 6_000 }
    )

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

    const { connection, notifications } = await connectInternalServer()
    const names = (await connection.listEvents()).map((d) => d.name)
    expect(names).toContain('terminal.exited')
    expect(names).toContain('terminal.output_matched')

    await expect(connection.openEventStream({ name: 'terminal.output_matched', arguments: {} })).rejects.toThrow()
    await expect(
      connection.openEventStream({ name: 'terminal.output_matched', arguments: { pattern: '[' } })
    ).rejects.toThrow()

    const stream = await connection.openEventStream({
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

    await vi.waitFor(() =>
      expect(notifications.some((n) => n.kind === 'event' && n.streamId === stream.streamId)).toBe(true)
    )
    const matchedEvents = notifications.filter((n) => n.kind === 'event' && n.streamId === stream.streamId)
    expect(matchedEvents).toHaveLength(1)
    if (matchedEvents[0]?.kind === 'event') {
      expect(matchedEvents[0].event.data).toEqual({
        resourceId: 'res-1',
        conversationId: 'conv-1',
        pattern: '^ERROR:',
        line: 'ERROR: disk full',
        source: 'stdout'
      })
    }

    await terminalService._doStop()
    const afterStopNames = (await connection.listEvents()).map((d) => d.name)
    expect(afterStopNames).not.toContain('terminal.exited')
    expect(afterStopNames).not.toContain('terminal.output_matched')
  })
})
