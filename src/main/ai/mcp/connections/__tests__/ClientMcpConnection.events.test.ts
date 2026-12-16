import { InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EventsServerExtension, InMemoryEventBus, type McpEventStreamNotification } from '../../extensions/events'
import { ClientMcpConnection } from '../ClientMcpConnection'
import type { McpConnectionEvents } from '../McpConnection'

function createEvents(): {
  events: McpConnectionEvents
  streamNotifications: McpEventStreamNotification[]
} {
  const streamNotifications: McpEventStreamNotification[] = []
  return {
    streamNotifications,
    events: {
      toolsChanged: vi.fn(),
      promptsChanged: vi.fn(),
      resourcesChanged: vi.fn(),
      resourceUpdated: vi.fn(),
      taskUpdated: vi.fn(),
      eventsChanged: vi.fn(),
      eventStreamNotification: (notification) => streamNotifications.push(notification),
      log: vi.fn()
    }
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
    bus.registerEvent({ name: 'alpha.changed', delivery: ['push', 'poll'], heartbeatMs: 40 })
    bus.registerEvent({ name: 'webhook.only', delivery: ['webhook'] })
    const serverExt = new EventsServerExtension(bus)
    const [upstream, peer] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(
      () => new McpServer({ name: 'events-srv', version: '1.0.0' }, { extensions: [serverExt] }),
      { transport: peer, legacy: 'reject' }
    )

    const { events, streamNotifications } = createEvents()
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
    const listed = await connection.listEvents()
    expect(listed.map((item) => item.name)).toEqual(['alpha.changed', 'webhook.only'])

    const listedWithoutSignal = await connection.listEvents({
      timeoutMs: 5_000
    } as unknown as Parameters<ClientMcpConnection['listEvents']>[0])
    expect(listedWithoutSignal.map((item) => item.name)).toEqual(['alpha.changed', 'webhook.only'])

    bus.emit('alpha.changed', { file: 'a.ts' }, { eventId: 'ev-1' })
    const polled = await connection.pollEvents({ name: 'alpha.changed', cursor: '0' })
    expect(polled.events.map((e) => e.eventId)).toEqual(['ev-1'])

    await connection.openEventStream({ name: 'alpha.changed', cursor: polled.cursor })
    bus.emit('alpha.changed', { file: 'b.ts' }, { eventId: 'ev-2' })

    await vi.waitFor(() =>
      expect(streamNotifications.some((n) => n.kind === 'event' && n.event.eventId === 'ev-2')).toBe(true)
    )
    expect(streamNotifications.some((n) => n.kind === 'active')).toBe(true)
  })
})
