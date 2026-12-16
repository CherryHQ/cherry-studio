import { Client, InMemoryTransport, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it } from 'vitest'

import {
  classifyDesktopEventSupport,
  EventsClientExtension,
  EventsServerExtension,
  InMemoryEventBus,
  ListEventsResultSchema,
  type McpEventStreamNotification,
  normalizeEventPollMs,
  validateEventHeaders
} from '../index'

describe('MCP Events SEP-3415 extension (2026-07-28)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups
        .pop()?.()
        .catch(() => undefined)
    }
  })

  it('validates x-mcp-* header rules and enforces 1,000 ms poll floor and webhook classification', () => {
    expect(validateEventHeaders({ 'x-mcp-filter': 'open', 'x-mcp-limit': 5, 'x-mcp-flag': true })).toEqual({
      'x-mcp-filter': 'open',
      'x-mcp-limit': 5,
      'x-mcp-flag': true
    })
    expect(() => validateEventHeaders({ authorization: 'secret' })).toThrow(/x-mcp-/)
    expect(() => validateEventHeaders({ 'x-mcp bad': 'value' })).toThrow(/RFC 9110/)
    expect(() => validateEventHeaders({ 'x-mcp-bad': 'line1\nline2' })).toThrow(/control characters/)
    expect(() => validateEventHeaders({ 'x-mcp-obj': { nested: true } })).toThrow(/primitive|boolean/)

    expect(normalizeEventPollMs(50)).toBe(1_000)
    expect(normalizeEventPollMs(3_500)).toBe(3_500)

    expect(classifyDesktopEventSupport({ delivery: ['webhook'] })).toMatchObject({
      supported: false,
      preferredMode: null
    })
    expect(classifyDesktopEventSupport({ delivery: ['push', 'poll'] })).toEqual({
      supported: true,
      preferredMode: 'push'
    })
    expect(classifyDesktopEventSupport({ delivery: ['poll'] })).toEqual({
      supported: true,
      preferredMode: 'poll'
    })
  })

  it('supports events/list, events/poll with hasMore/truncated, and events/stream notifications', async () => {
    const bus = new InMemoryEventBus(2)
    bus.registerEvent({
      name: 'repo.issue_opened',
      description: 'New issue created',
      delivery: ['push', 'poll'],
      defaultPollIntervalMs: 250,
      heartbeatMs: 30
    })

    const serverExt = new EventsServerExtension(bus)
    const server = new McpServer({ name: 'events-server', version: '1.0.0' }, { extensions: [serverExt] })

    const seenNotifications: McpEventStreamNotification[] = []
    const clientExt = new EventsClientExtension((notif) => seenNotifications.push(notif))
    const client = new Client(
      { name: 'events-client', version: '1.0.0' },
      { extensions: [clientExt], versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(() => server, { transport: serverTransport, legacy: 'reject' })
    await client.connect(clientTransport)
    cleanups.push(async () => {
      clientExt.closeAll()
      serverExt.close()
      await client.close()
      await serverHandle.close()
    })

    expect(clientExt.supported).toBe(true)
    const listed = await clientExt.listEvents()
    expect(listed.events).toHaveLength(1)
    expect(listed.events[0].name).toBe('repo.issue_opened')

    // Emit 3 events into capacity-2 ring buffer -> cursor "0" sees truncated: true on poll!
    bus.emit('repo.issue_opened', { n: 1 }, { eventId: 'e1' })
    bus.emit('repo.issue_opened', { n: 2 }, { eventId: 'e2' })
    bus.emit('repo.issue_opened', { n: 3 }, { eventId: 'e3' })

    const page1 = await clientExt.pollEvents({
      name: 'repo.issue_opened',
      cursor: '0',
      maxEvents: 1,
      headers: { 'x-mcp-repo': 'cherry' }
    })
    expect(page1.truncated).toBe(true)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextPollMs).toBe(1_000)
    expect(page1.events.map((e) => e.eventId)).toEqual(['e2'])

    const page2 = await clientExt.pollEvents({
      name: 'repo.issue_opened',
      cursor: page1.cursor,
      maxEvents: 5
    })
    expect(page2.hasMore).toBe(false)
    expect(page2.events.map((e) => e.eventId)).toEqual(['e3'])

    // Open push stream from page2.cursor and emit live event + wait for heartbeat.
    const stream = await clientExt.openStream({
      name: 'repo.issue_opened',
      cursor: page2.cursor
    })
    expect(stream.streamId).toBeTruthy()
    bus.emit('repo.issue_opened', { n: 4 }, { eventId: 'e4' })

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(seenNotifications.some((n) => n.kind === 'active')).toBe(true)
    expect(seenNotifications.some((n) => n.kind === 'event' && n.event.eventId === 'e4')).toBe(true)
    expect(seenNotifications.some((n) => n.kind === 'heartbeat')).toBe(true)

    serverExt.close()
    await stream.done
    expect(seenNotifications.some((n) => n.kind === 'terminated')).toBe(true)
  })

  it('rejects events requests from clients that omit io.modelcontextprotocol/events capability with -32021', async () => {
    const bus = new InMemoryEventBus()
    bus.registerEvent({ name: 'test.evt', delivery: ['poll'] })
    const serverExt = new EventsServerExtension(bus)
    const server = new McpServer({ name: 'events-server', version: '1.0.0' }, { extensions: [serverExt] })
    const client = new Client(
      { name: 'no-events-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(() => server, { transport: serverTransport, legacy: 'reject' })
    await client.connect(clientTransport)
    cleanups.push(async () => {
      serverExt.close()
      await client.close()
      await serverHandle.close()
    })

    await expect(client.request({ method: 'events/list', params: {} }, ListEventsResultSchema)).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === ProtocolErrorCode.MissingRequiredClientCapability
    )
  })
})
