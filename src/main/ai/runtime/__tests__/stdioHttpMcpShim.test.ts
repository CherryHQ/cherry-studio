import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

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

  it('sends Last-Event-ID and emits a self-healing tools/list_changed notification after SSE reconnect', async () => {
    let sseCount = 0
    let reconnectLastEventId: string | undefined
    let secondSseRes: http.ServerResponse | undefined
    let resolveSecondSse!: () => void
    const secondSseOpen = new Promise<void>((resolve) => {
      resolveSecondSse = resolve
    })

    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          const parsed = JSON.parse(raw)
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-reconnect' })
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
        sseCount += 1
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        if (sseCount === 1) {
          res.write('id: evt-42\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n')
          setTimeout(() => res.end(), 30)
          return
        }
        reconnectLastEventId =
          typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined
        secondSseRes = res
        resolveSecondSse()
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

    const lines: string[] = []
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const parts = buf.split('\n')
      buf = parts.pop() ?? ''
      for (const line of parts) {
        if (line.trim()) lines.push(line.trim())
      }
    })

    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n'
    )

    await Promise.race([
      secondSseOpen,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE reconnect not received')), 3000))
    ])
    for (let i = 0; i < 40 && !lines.some((line) => line.includes('notifications/tools/list_changed')); i++) {
      await new Promise((r) => setTimeout(r, 25))
    }

    expect(reconnectLastEventId).toBe('evt-42')
    expect(lines.some((line) => line.includes('notifications/tools/list_changed'))).toBe(true)

    child.stdin.end()
    secondSseRes?.end()
    await new Promise<number | null>((resolve) => child.once('exit', resolve))
  })

  it('ignores POST SSE id frames for GET Last-Event-ID and supports script-file mode with cleared proxy env', async () => {
    let sseCount = 0
    let reconnectLastEventId: string | undefined
    let secondSseRes: http.ServerResponse | undefined
    let resolveSecondSse!: () => void
    const secondSseOpen = new Promise<void>((resolve) => {
      resolveSecondSse = resolve
    })

    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
        })
        req.on('end', () => {
          const parsed = JSON.parse(raw)
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-id-iso' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-03-26' } }))
            return
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(`id: post-999\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [] } })}\n\n`)
        })
        return
      }
      if (req.method === 'GET') {
        sseCount += 1
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        if (sseCount === 1) {
          res.write('id: get-7\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n')
          setTimeout(() => res.end(), 80)
          return
        }
        reconnectLastEventId =
          typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined
        secondSseRes = res
        resolveSecondSse()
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-shim-test-'))
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      expect(key).toBe('feature.mcp.stdio_shim.temp')
      return filename ? path.join(tmpDir, filename) : tmpDir
    })
    try {
      const config = buildStdioHttpMcpShimConfig(`http://127.0.0.1:${addr.port}/mcp`, undefined, {
        useScriptFile: true
      })
      expect(config.args).toHaveLength(1)
      expect(config.args[0]).toMatch(/stdio-http-mcp-shim-.*\.cjs$/)
      expect(config.env.some(({ name }) => name === 'CHERRY_MCP_TOKEN')).toBe(false)
      expect(config.env).toContainEqual({ name: 'NODE_USE_ENV_PROXY', value: '0' })
      expect(config.env).toContainEqual({ name: 'ALL_PROXY', value: '' })
      expect(config.env).toContainEqual({ name: 'NO_PROXY', value: '127.0.0.1,localhost,::1' })
      const defaultConfig = buildStdioHttpMcpShimConfig(`http://127.0.0.1:${addr.port}/mcp`, 'tok-default')
      expect(defaultConfig.env).toContainEqual({ name: 'CHERRY_MCP_TOKEN', value: 'tok-default' })
      expect(defaultConfig.env).toContainEqual({ name: 'ALL_PROXY', value: '' })
      expect(defaultConfig.env).toContainEqual({ name: 'NO_PROXY', value: '127.0.0.1,localhost,::1' })

      const env = Object.fromEntries(config.env.map(({ name, value }) => [name, value]))
      const child = spawn(config.command, config.args, {
        env: { ...process.env, ...env, CHERRY_MCP_TOKEN: 'tok-script' },
        stdio: ['pipe', 'pipe', 'pipe']
      })
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) +
          '\n'
      )
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')

      await Promise.race([
        secondSseOpen,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE reconnect not received')), 3000))
      ])
      expect(reconnectLastEventId).toBe('get-7')

      child.stdin.end()
      secondSseRes?.end()
      await new Promise<number | null>((resolve) => child.once('exit', resolve))
    } finally {
      getPathSpy.mockRestore()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('re-materializes a corrupted or truncated cached shim script before reuse', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-shim-verify-'))
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      expect(key).toBe('feature.mcp.stdio_shim.temp')
      return filename ? path.join(tmpDir, filename) : tmpDir
    })
    try {
      const initial = buildStdioHttpMcpShimConfig('http://127.0.0.1:43123/mcp', 'tok-verify', { useScriptFile: true })
      const scriptPath = initial.args[0]
      const originalBytes = fs.readFileSync(scriptPath, 'utf8')
      expect(originalBytes.length).toBeGreaterThan(1000)

      fs.truncateSync(scriptPath, 0)
      expect(fs.statSync(scriptPath).size).toBe(0)

      const recovered = buildStdioHttpMcpShimConfig('http://127.0.0.1:43123/mcp', 'tok-verify', {
        useScriptFile: true
      })
      expect(recovered.args[0]).toBe(scriptPath)
      expect(fs.readFileSync(scriptPath, 'utf8')).toBe(originalBytes)
    } finally {
      getPathSpy.mockRestore()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
