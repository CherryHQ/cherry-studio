import { InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EventsServerExtension, InMemoryEventBus } from '../../extensions/events'
import { ClientMcpConnection } from '../ClientMcpConnection'
import type { McpConnectionEvents } from '../McpConnection'

function createEvents(): McpConnectionEvents {
  return {
    toolsChanged: vi.fn(),
    promptsChanged: vi.fn(),
    resourcesChanged: vi.fn(),
    resourceUpdated: vi.fn(),
    taskUpdated: vi.fn(),
    eventsChanged: vi.fn(),
    log: vi.fn()
  }
}

describe('ClientMcpConnection MCP Events integration', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups
        .pop()?.()
        .catch(() => undefined)
    }
  })

  it('connects to 2026-07-28 Events server, discovers descriptors, polls, and receives push notifications', async () => {
    const bus = new InMemoryEventBus()
    bus.registerEvent({ name: 'alpha.changed', delivery: ['push', 'poll'] })
    const serverExt = new EventsServerExtension(bus)
    const [upstream, peer] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(
      () => new McpServer({ name: 'events-srv', version: '1.0.0' }, { extensions: [serverExt] }),
      { transport: peer, legacy: 'reject' }
    )

    const events = createEvents()
    const connection = new ClientMcpConnection(
      { name: 'cherry-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      events
    )
    await connection.connect(upstream)
    cleanups.push(async () => {
      serverExt.close()
      await connection.close()
      await serverHandle.close()
    })

    expect(connection.supportsEvents).toBe(true)
    const controller = new AbortController()
    const stalled = vi.spyOn(connection['eventsExtension'], 'list').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return { events: [] }
    })
    const pending = connection.listEvents({ signal: controller.signal, timeoutMs: 1000 })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(connection.listEvents({ signal: AbortSignal.timeout(1000), timeoutMs: 10 })).rejects.toMatchObject({
      name: 'TimeoutError'
    })
    stalled.mockRestore()
    const listed = await connection.listEvents()
    expect(listed.map((item) => item.name)).toEqual(['alpha.changed'])

    const listedWithoutSignal = await connection.listEvents({
      timeoutMs: 5_000
    } as unknown as Parameters<ClientMcpConnection['listEvents']>[0])
    expect(listedWithoutSignal.map((item) => item.name)).toEqual(['alpha.changed'])

    bus.emit('alpha.changed', { file: 'a.ts' }, { eventId: 'ev-1' })
    const poll = await connection.subscribeEvents({ name: 'alpha.changed', delivery: 'poll', cursor: '0' })
    const first = await poll[Symbol.asyncIterator]().next()
    expect(first.value.eventId).toBe('ev-1')
    await poll.cancel()
    const push = await connection.subscribeEvents({
      name: 'alpha.changed',
      delivery: 'push',
      cursor: first.value.cursor
    })
    bus.emit('alpha.changed', { file: 'b.ts' }, { eventId: 'ev-2' })
    expect((await push[Symbol.asyncIterator]().next()).value.eventId).toBe('ev-2')
    await push.cancel()
  })
})
