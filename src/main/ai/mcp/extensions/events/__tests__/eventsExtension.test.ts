import http from 'node:http'

import {
  Client,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  StreamableHTTPClientTransport
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it } from 'vitest'

import { withMcpEventsHttpHeaders } from '../../mcpParamHeaders'
import {
  classifyDesktopEventSupport,
  EventsClientExtension,
  EventsServerExtension,
  InMemoryEventBus,
  ListEventsResultSchema,
  type McpEventStreamNotification,
  normalizeEventPollMs,
  PollEventsResultSchema,
  EventStreamActiveParamsSchema,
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
      preferredMode: null,
      supportedModes: []
    })
    expect(classifyDesktopEventSupport({ delivery: ['push', 'poll'] })).toEqual({
      supported: true,
      preferredMode: 'push',
      supportedModes: ['push', 'poll']
    })
    expect(classifyDesktopEventSupport({ delivery: ['poll'] })).toEqual({
      supported: true,
      preferredMode: 'poll',
      supportedModes: ['poll']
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

  it('normalizes absent cursors to null and avoids replaying buffered history on cursorless poll', () => {
    expect(PollEventsResultSchema.parse({ events: [], truncated: false, hasMore: false, nextPollMs: 1_000 })).toEqual({
      events: [],
      cursor: null,
      truncated: false,
      hasMore: false,
      nextPollMs: 1_000
    })
    expect(
      EventStreamActiveParamsSchema.parse({
        truncated: false,
        heartbeatMs: 5_000,
        _meta: { 'io.modelcontextprotocol/subscriptionId': 1 }
      }).cursor
    ).toBeNull()

    const bus = new InMemoryEventBus(10)
    bus.registerEvent({ name: 'repo.commit', delivery: ['poll'] })
    bus.emit('repo.commit', { sha: 'old' }, { eventId: 'old-1' })

    const fresh = bus.poll('repo.commit')
    expect(fresh.events).toEqual([])
    expect(fresh.cursor).toBe('1')
  })

  it('correlates concurrent events/stream activations strictly by request ID', async () => {
    const clientExt = new EventsClientExtension()
    const client = new Client(
      { name: 'corr-client', version: '1.0.0' },
      { extensions: [clientExt], versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const capturedOpenIds: Array<{ name: string; id: string | number }> = []
    const origServerSend = serverTransport.send.bind(serverTransport)

    serverTransport.onmessage = (msg) => {
      const req = msg as { id?: string | number; method?: string; params?: { name?: string } }
      if (req.method === 'server/discover') {
        void origServerSend({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            supportedVersions: ['2026-07-28'],
            capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } }
          }
        } as never)
        return
      }
      if (req.method === 'initialize') {
        void origServerSend({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2026-07-28',
            capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
            serverInfo: { name: 'mock', version: '1.0.0' }
          }
        } as never)
        return
      }
      if (req.method === 'events/stream' && req.id !== undefined && req.params?.name) {
        capturedOpenIds.push({ name: req.params.name, id: req.id })
        if (capturedOpenIds.length === 2) {
          // Activate in REVERSE request order to verify request-ID correlation.
          const [first, second] = capturedOpenIds
          for (const target of [second, first]) {
            void origServerSend({
              jsonrpc: '2.0',
              method: 'notifications/events/active',
              params: {
                cursor: `cur:${target.name}`,
                truncated: false,
                heartbeatMs: 10_000,
                _meta: { 'io.modelcontextprotocol/subscriptionId': target.id }
              }
            } as never)
          }
        }
      }
    }

    await client.connect(clientTransport)
    cleanups.push(async () => {
      clientExt.closeAll()
      await client.close()
    })

    const [s1, s2] = await Promise.all([
      clientExt.openStream({ name: 'alpha.event' }),
      clientExt.openStream({ name: 'beta.event' })
    ])
    expect(s1.cursor).toBe('cur:alpha.event')
    expect(s2.cursor).toBe('cur:beta.event')
    expect(s1.streamId).not.toBe(s2.streamId)
  })

  it('sends Mcp-Name and Mcp-Param-* HTTP headers on Streamable HTTP events/poll requests', async () => {
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []
    let rpcSeq = 0
    const httpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8')
        const parsed = bodyText ? (JSON.parse(bodyText) as { id?: unknown; method?: string }) : null
        receivedHeaders.push(req.headers)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (parsed?.method === 'server/discover') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                supportedVersions: ['2026-07-28'],
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } }
              }
            })
          )
          return
        }
        if (parsed?.method === 'initialize') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                protocolVersion: '2026-07-28',
                capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
                serverInfo: { name: 'http-events', version: '1.0.0' }
              }
            })
          )
          return
        }
        if (parsed?.method === 'events/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                resultType: 'complete',
                events: [
                  {
                    name: 'repo.issue',
                    delivery: ['poll'],
                    inputSchema: {
                      type: 'object',
                      properties: {
                        repo: { type: 'string', 'x-mcp-header': 'Repo' }
                      }
                    }
                  },
                  {
                    name: 'invalid.number_header',
                    delivery: ['poll'],
                    inputSchema: {
                      type: 'object',
                      properties: {
                        score: { type: 'number', 'x-mcp-header': 'Score' }
                      }
                    }
                  }
                ]
              }
            })
          )
          return
        }
        if (parsed?.method === 'events/poll') {
          rpcSeq++
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                resultType: 'complete',
                events: [],
                cursor: String(rpcSeq),
                truncated: false,
                hasMore: false,
                nextPollMs: 1_000
              }
            })
          )
          return
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, result: { resultType: 'complete' } }))
      })
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP port')
    const url = new URL(`http://127.0.0.1:${address.port}/mcp`)

    const clientExt = new EventsClientExtension()
    const client = new Client(
      { name: 'http-events-client', version: '1.0.0' },
      { extensions: [clientExt], versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )
    const transport = new StreamableHTTPClientTransport(url, { fetch: withMcpEventsHttpHeaders(fetch) })
    await client.connect(transport)
    cleanups.push(async () => {
      clientExt.closeAll()
      await client.close()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    })

    // #12: Calling pollEvents cold (before manual listEvents) populates descriptor cache and mirrors headers on first poll.
    await clientExt.pollEvents({ name: 'repo.issue', arguments: { repo: 'cherry-studio' } })
    const firstPollHeaders = receivedHeaders.at(-1)
    expect(firstPollHeaders?.['mcp-name']).toBe('repo.issue')
    expect(firstPollHeaders?.['mcp-param-repo']).toBe('cherry-studio')

    // #11: Invalid x-mcp-header event descriptors are excluded from listEvents results.
    const listed = await clientExt.listEvents()
    expect(listed.events.map((d) => d.name)).toEqual(['repo.issue'])
  })
})
