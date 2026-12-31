import { spawn } from 'node:child_process'
import http from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import { buildStdioHttpMcpShimConfig } from '../stdioHttpMcpShim'

describe('stdioHttpMcpShim', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    while (servers.length) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('opens a GET SSE stream after initialize, forwards tools/list_changed, and sends DELETE on stdin EOF', async () => {
    let deletedSessionId: string | undefined
    let sseRes: http.ServerResponse | undefined
    let resolveSseOpen!: () => void
    const sseOpen = new Promise<void>((resolve) => {
      resolveSseOpen = resolve
    })
    let resolveDeleted!: () => void
    const deleted = new Promise<void>((resolve) => {
      resolveDeleted = resolve
    })

    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          const parsed = JSON.parse(raw)
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-123'
          })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: true } } }
            })
          )
        })
        return
      }
      if (req.method === 'GET') {
        expect(req.headers['mcp-session-id']).toBe('sess-123')
        expect(req.headers.authorization).toBe('Bearer tok-abc')
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        sseRes = res
        resolveSseOpen()
        return
      }
      if (req.method === 'DELETE') {
        deletedSessionId = String(req.headers['mcp-session-id'])
        res.writeHead(204).end()
        resolveDeleted()
        return
      }
      res.writeHead(405).end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const config = buildStdioHttpMcpShimConfig(`http://127.0.0.1:${addr.port}/mcp`, 'tok-abc')

    const env = Object.fromEntries(config.env.map(({ name, value }) => [name, value]))
    const child = spawn(config.command, config.args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const lines: string[] = []
    let stdoutBuf = ''
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      const parts = stdoutBuf.split('\n')
      stdoutBuf = parts.pop() ?? ''
      for (const line of parts) {
        if (line.trim()) lines.push(line.trim())
      }
    })

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cli', version: '1.0' } }
      }) + '\n'
    )

    await sseOpen
    sseRes!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')

    const waitForNotification = async () => {
      for (let i = 0; i < 40; i++) {
        if (lines.some((line) => line.includes('notifications/tools/list_changed'))) return
        await new Promise((r) => setTimeout(r, 25))
      }
      throw new Error(`Did not receive tools/list_changed; got: ${lines.join(' | ')}`)
    }
    await waitForNotification()

    child.stdin.end()
    await Promise.race([
      deleted,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DELETE not received')), 2000))
    ])
    sseRes?.end()

    const exitCode = await new Promise<number | null>((resolve) => child.once('exit', resolve))
    expect(deletedSessionId).toBe('sess-123')
    expect(exitCode).toBe(0)
  })

  it('forwards notifications/cancelled to the stateful gateway and suppresses the cancelled response', async () => {
    const forwarded: Array<Record<string, unknown>> = []
    let sseRes: http.ServerResponse | undefined
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          const parsed = JSON.parse(raw)
          forwarded.push(parsed)
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-cancel' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-03-26' } }))
            return
          }
          if (parsed.method === 'notifications/cancelled') {
            res.writeHead(202).end()
            return
          }
          if (parsed.id === 3) {
            // Keep open briefly so cancellation arrives while in flight.
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { content: [] } }))
              }
            }, 300)
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [] } }))
        })
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        sseRes = res
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      res.writeHead(405).end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const config = buildStdioHttpMcpShimConfig(`http://127.0.0.1:${addr.port}/mcp`, 'tok-abc')
    const env = Object.fromEntries(config.env.map(({ name, value }) => [name, value]))
    const child = spawn(config.command, config.args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const received: Array<Record<string, unknown>> = []
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const parts = buf.split('\n')
      buf = parts.pop() ?? ''
      for (const line of parts) {
        if (line.trim()) received.push(JSON.parse(line.trim()))
      }
    })

    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n'
    )
    for (let i = 0; i < 40 && !received.some((m) => m.id === 1); i++) await new Promise((r) => setTimeout(r, 20))
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slow' } }) + '\n')
    for (let i = 0; i < 40 && !forwarded.some((m) => m.id === 3); i++) await new Promise((r) => setTimeout(r, 20))
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3, reason: 'stop' } }) +
        '\n'
    )
    for (let i = 0; i < 40 && !forwarded.some((m) => m.method === 'notifications/cancelled'); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) + '\n')
    for (let i = 0; i < 40 && !received.some((m) => m.id === 4); i++) await new Promise((r) => setTimeout(r, 20))

    expect(
      forwarded.some(
        (m) => m.method === 'notifications/cancelled' && (m.params as { requestId?: number })?.requestId === 3
      )
    ).toBe(true)
    expect(received.some((m) => m.id === 3)).toBe(false)
    expect(received.some((m) => m.id === 4)).toBe(true)

    child.stdin.end()
    sseRes?.end()
    await new Promise<number | null>((resolve) => child.once('exit', resolve))
  })
})
