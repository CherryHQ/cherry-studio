import http from 'node:http'

import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { classifyDesktopEventSupport, EventsClientExtension, EventsServerExtension, InMemoryEventBus } from '../index'
import { normalizeEventPollMs } from '../schemas'

describe('MCP Events SEP-3415 extension (2026-07-28)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups
        .pop()?.()
        .catch(() => undefined)
    }
  })

  it('enforces 1,000 ms poll floor and webhook classification', () => {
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

  it('starts a fresh poll at the current cursor and reports truncated replay', () => {
    const bus = new InMemoryEventBus(1)
    bus.registerEvent({ name: 'repo.commit', delivery: ['poll'] })
    bus.emit('repo.commit', { sha: 'old' })
    bus.emit('repo.commit', { sha: 'new' })
    expect(bus.poll('repo.commit').events).toEqual([])
    expect(bus.poll('repo.commit', { cursor: '0' })).toMatchObject({
      truncated: true,
      events: [{ data: { sha: 'new' } }]
    })
  })

  it('preserves synchronous emissions and cleans up concurrent sources independently', async () => {
    const bus = new InMemoryEventBus()
    const disposed = vi.fn()
    for (const name of ['alpha', 'beta', 'broken']) {
      bus.registerSource(
        { name, delivery: ['push'] },
        {
          activate: (_args, emit) => {
            emit({ name })
            if (name === 'broken') throw new Error('activation failed')
            return { dispose: () => disposed(name) }
          }
        }
      )
    }
    const extension = new EventsServerExtension(bus)
    const [local, remote] = InMemoryTransport.createLinkedPair()
    const server = serveStdio(() => new McpServer({ name: 'test', version: '1' }, { extensions: [extension] }), {
      transport: remote,
      legacy: 'reject'
    })
    const events = new EventsClientExtension()
    const client = new Client(
      { name: 'client', version: '1' },
      { extensions: [events], versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )
    cleanups.push(async () => {
      await client.close()
      await server.close()
      extension.close()
    })
    await client.connect(local)
    await expect(events.subscribe({ name: 'broken' })).rejects.toThrow(/activation failed/)
    const [a, b] = await Promise.all(['alpha', 'beta'].map((name) => events.subscribe({ name })))
    expect((await a[Symbol.asyncIterator]().next()).value.data.name).toBe('alpha')
    await a.cancel()
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledWith('alpha'))
    expect(disposed).not.toHaveBeenCalledWith('beta')
    expect((await b[Symbol.asyncIterator]().next()).value.data.name).toBe('beta')
    await b.cancel()
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledWith('beta'))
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
                    payloadSchema: { type: 'object' },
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
                    payloadSchema: { type: 'object' },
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
    const transport = new StreamableHTTPClientTransport(url, { fetch: fetch })
    await client.connect(transport)
    cleanups.push(async () => {
      await client.close()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    })

    // #12: Calling pollEvents cold (before manual listEvents) populates descriptor cache and mirrors headers on first poll.
    const sub = await clientExt.subscribe({
      delivery: 'poll',
      name: 'repo.issue',
      arguments: { repo: 'cherry-studio' }
    })
    await vi.waitFor(() => expect(rpcSeq).toBeGreaterThan(0))
    await sub.cancel()
    const firstPollHeaders = receivedHeaders.at(-1)
    expect(firstPollHeaders?.['mcp-name']).toBe('repo.issue')
    expect(firstPollHeaders?.['mcp-param-repo']).toBe('cherry-studio')

    // #11: Invalid x-mcp-header event descriptors are excluded from listEvents results.
    const listed = await clientExt.list()
    expect(listed.events.map((d) => d.name)).toEqual(['repo.issue'])
  })
})
