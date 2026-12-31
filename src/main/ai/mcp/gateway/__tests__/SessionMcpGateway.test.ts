import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { describe, expect, it, vi } from 'vitest'

import { InternalMcpGatewayRegistry } from '../InternalMcpGatewayRegistry'
import { SessionMcpGateway } from '../SessionMcpGateway'
import type { GatewayToolDescriptor, SessionMcpCapabilityProvider } from '../types'

const mcpApprovalMocks = vi.hoisted(() => ({
  approveLocalLeasedMcpTool: vi.fn<(...args: any[]) => Promise<void>>(async () => undefined)
}))

vi.mock('@main/ai/toolApproval/mcpApproval', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    approveLocalLeasedMcpTool: mcpApprovalMocks.approveLocalLeasedMcpTool
  }
})

function makeProvider(
  id: string,
  tools: GatewayToolDescriptor[],
  options: { hasPotential?: boolean; callImpl?: SessionMcpCapabilityProvider['callTool'] } = {}
): { provider: SessionMcpCapabilityProvider; emitChange: () => void; dispose: ReturnType<typeof vi.fn> } {
  const listeners = new Set<() => void>()
  const dispose = vi.fn(async () => undefined)
  const provider: SessionMcpCapabilityProvider = {
    id,
    hasPotentialTools: () => options.hasPotential ?? tools.length > 0,
    listTools: async () => tools,
    callTool:
      options.callImpl ??
      (async (descriptor, args) => ({
        content: [{ type: 'text', text: JSON.stringify({ key: descriptor.canonicalKey, args }) }]
      })),
    subscribeChanges: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    dispose
  }
  return {
    provider,
    emitChange: () => {
      for (const listener of listeners) listener()
    },
    dispose
  }
}

async function initSession(gateway: SessionMcpGateway): Promise<string> {
  const res = await gateway.handleRequest(
    new Request('http://127.0.0.1/v1/internal/mcp/test', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })
    }),
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    }
  )
  expect(res.status).toBe(200)
  const sessionId = res.headers.get('mcp-session-id')
  expect(sessionId).toBeTruthy()
  return sessionId!
}

async function postJsonRpc(gateway: SessionMcpGateway, sessionId: string, body: Record<string, unknown>) {
  const res = await gateway.handleRequest(
    new Request('http://127.0.0.1/v1/internal/mcp/test', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId
      },
      body: JSON.stringify(body)
    }),
    body
  )
  const text = await res.text()
  const dataLine = text
    .split('\n')
    .find((line) => line.startsWith('data:'))
    ?.slice(5)
    .trim()
  return { status: res.status, json: dataLine ? JSON.parse(dataLine) : JSON.parse(text) }
}

describe('InternalMcpGatewayRegistry & SessionMcpGateway', () => {
  it('returns undefined when no provider has potential tools (empty gateway optimization)', async () => {
    MockApplicationUtils.resetServices()
    const createScopedCredential = vi.fn()
    const registry = new InternalMcpGatewayRegistry({ createScopedCredential })
    const empty = makeProvider('empty', [], { hasPotential: false })

    const lease = await registry.issueLease({
      sessionId: 's1',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      providers: [empty.provider]
    })

    expect(lease).toBeUndefined()
    expect(createScopedCredential).not.toHaveBeenCalled()
    expect(empty.dispose).toHaveBeenCalledTimes(1)
  })

  it('aggregates providers, enforces unified approval gate, and pushes tools/list_changed over GET SSE', async () => {
    MockApplicationUtils.resetServices()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockReset()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockResolvedValue(undefined)

    const toolsA: GatewayToolDescriptor[] = [
      {
        canonicalKey: 'knowledge/kb_search',
        wirePrefix: 'knowledge',
        rawToolName: 'kb_search',
        serverDisplayName: 'knowledge',
        target: { kind: 'builtin', serverId: 'knowledge' },
        tool: { name: 'kb_search', description: 'Search KB', inputSchema: { type: 'object', properties: {} } },
        providerId: 'builtin'
      }
    ]
    const dynamicTools: GatewayToolDescriptor[] = []
    const builtin = makeProvider('builtin', toolsA, { hasPotential: true })
    const ext = makeProvider('external', dynamicTools, { hasPotential: true })
    const controller = new AbortController()

    const gateway = new SessionMcpGateway({
      leaseId: 'lease-1',
      sessionId: 's1',
      agentId: 'a1',
      headless: false,
      signal: controller.signal,
      permissionMode: () => 'default',
      providers: [builtin.provider, ext.provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    const sessionId = await initSession(gateway)
    const listed = await postJsonRpc(gateway, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(listed.status).toBe(200)
    expect(listed.json.result.tools.map((t: { name: string }) => t.name)).toEqual(['knowledge__kb_search'])

    // Open GET SSE stream to verify subscriber tracking & list_changed delivery.
    const sseAbort = new AbortController()
    const sseRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
        signal: sseAbort.signal
      })
    )
    expect(sseRes.status).toBe(200)
    expect(gateway.hasActiveSseSubscriber()).toBe(true)

    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()

    dynamicTools.push({
      canonicalKey: 'ext:s1/ping',
      wirePrefix: 'ext_s1',
      rawToolName: 'ping',
      serverDisplayName: 'Server One',
      target: {
        kind: 'external',
        serverId: 's1',
        wireServerName: 'ext_s1',
        resolvePolicyTool: (name) => ({ name })
      },
      tool: { name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } },
      providerId: 'external'
    })

    await gateway.notifyToolsChanged()

    let received = ''
    for (let i = 0; i < 6; i++) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((resolve) =>
          setTimeout(() => resolve({ value: undefined, done: true }), 300)
        )
      ])
      if (value) received += decoder.decode(value, { stream: true })
      if (received.includes('notifications/tools/list_changed')) break
      if (done) break
    }
    expect(received).toContain('notifications/tools/list_changed')

    const callRes = await postJsonRpc(gateway, sessionId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'knowledge__kb_search', arguments: { query: 'hello' } }
    })
    expect(callRes.status).toBe(200)
    expect(callRes.json.result.isError).not.toBe(true)
    expect(mcpApprovalMocks.approveLocalLeasedMcpTool).toHaveBeenCalledTimes(1)

    // Denied call returns MCP tool error without executing provider.
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockRejectedValueOnce(new Error('Denied by policy'))
    const deniedRes = await postJsonRpc(gateway, sessionId, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'knowledge__kb_search', arguments: { query: 'blocked' } }
    })
    expect(deniedRes.json.result.isError).toBe(true)
    expect(deniedRes.json.result.content[0].text).toContain('Denied by policy')

    sseAbort.abort()
    await gateway.dispose()
    expect(gateway.hasActiveSseSubscriber()).toBe(false)
  })

  it('aborts pending tool calls on gateway-owned turn terminal events while preserving row-roll', async () => {
    MockApplicationUtils.resetServices()
    const terminalListeners = new Set<(event: { sessionId: string; boundary?: string }) => void>()
    const idleListeners = new Set<(event: { sessionId: string }) => void>()
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      onTurnTerminal: (cb: (event: { sessionId: string; boundary?: string }) => void) => {
        terminalListeners.add(cb)
        return { dispose: () => terminalListeners.delete(cb) }
      },
      onRuntimeIdle: (cb: (event: { sessionId: string }) => void) => {
        idleListeners.add(cb)
        return { dispose: () => idleListeners.delete(cb) }
      },
      getLiveAssistantMessageId: () => undefined,
      getInteractionState: () => ({ currentTurn: 'interactive' as const, userResponse: 'stream' as const })
    })

    let observedSignal: AbortSignal | undefined
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockReset()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockImplementation(
      (_sid, _target, _tool, _input, signal: AbortSignal) => {
        observedSignal = signal
        return new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
        })
      }
    )

    const tool: GatewayToolDescriptor = {
      canonicalKey: 'automation/js',
      wirePrefix: 'automation',
      rawToolName: 'js',
      target: { kind: 'builtin', serverId: 'automation' },
      tool: { name: 'js', description: 'JS', inputSchema: { type: 'object', properties: {} } },
      providerId: 'automation'
    }
    const provider = makeProvider('automation', [tool])
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-turn',
      sessionId: 's-turn',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [provider.provider],
      disabledTools: () => []
    })

    const sessionId = await initSession(gateway)
    const callPromise = postJsonRpc(gateway, sessionId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'automation__js', arguments: { code: '1' } }
    })
    await vi.waitFor(() => expect(observedSignal).toBeDefined())

    // row-roll must NOT abort the originating turn.
    for (const listener of terminalListeners) listener({ sessionId: 's-turn', boundary: 'row-roll' })
    expect(observedSignal!.aborted).toBe(false)

    // Real terminal event aborts immediately even without a runtime-supplied turnSignal.
    for (const listener of terminalListeners) listener({ sessionId: 's-turn', boundary: 'stop' })
    const result = await callPromise
    expect(observedSignal!.aborted).toBe(true)
    expect(result.json.result.isError).toBe(true)
    await gateway.dispose()
  })

  it('rejects prepareCall and re-validates verifyBinding before executing provider.callTool', async () => {
    MockApplicationUtils.resetServices()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockReset()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockImplementation(
      async (_s, _t, _tool, _input, _sig, opts: { verifyBinding?: () => { valid: boolean; reason?: string } }) => {
        // Simulate server detached while approval card was open.
        bindingValid = false
        const check = opts.verifyBinding?.()
        if (check && !check.valid) throw new Error(check.reason ?? 'revoked')
      }
    )

    let bindingValid = true
    const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
    const provider: SessionMcpCapabilityProvider = {
      id: 'ext',
      listTools: async () => [
        {
          canonicalKey: 'ext:s1/ping',
          wirePrefix: 'ext_s1',
          rawToolName: 'ping',
          target: {
            kind: 'external',
            serverId: 's1',
            wireServerName: 'ext_s1',
            resolvePolicyTool: (name) => ({ name })
          },
          tool: { name: 'ping', inputSchema: { type: 'object', properties: {} } },
          providerId: 'ext'
        }
      ],
      prepareCall: () => ({
        binding: { tag: 'original' },
        verifyBinding: () =>
          bindingValid ? { valid: true } : { valid: false, reason: 'MCP server detached during approval' }
      }),
      callTool
    }

    const gateway = new SessionMcpGateway({
      leaseId: 'lease-bind',
      sessionId: 's1',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
    })
    const sessionId = await initSession(gateway)
    const res = await postJsonRpc(gateway, sessionId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ext_s1__ping', arguments: {} }
    })
    expect(res.json.result.isError).toBe(true)
    expect(res.json.result.content[0].text).toContain('detached')
    expect(callTool).not.toHaveBeenCalled()
    await gateway.dispose()
  })

  it.each(['auto', 'pinned'] as const)(
    'supports %s modern MCP (2026-07-28) negotiation alongside legacy sessions',
    async (mode) => {
      MockApplicationUtils.resetServices()
      mcpApprovalMocks.approveLocalLeasedMcpTool.mockReset()
      mcpApprovalMocks.approveLocalLeasedMcpTool.mockResolvedValue(undefined)
      const tool: GatewayToolDescriptor = {
        canonicalKey: 'skills/list_skills',
        wirePrefix: 'skills',
        rawToolName: 'list_skills',
        target: { kind: 'skills' },
        tool: { name: 'list_skills', inputSchema: { type: 'object', properties: {} } },
        providerId: 'skills'
      }
      const gateway = new SessionMcpGateway({
        leaseId: 'lease-modern',
        sessionId: 's1',
        agentId: 'a1',
        headless: false,
        signal: new AbortController().signal,
        permissionMode: () => 'default',
        providers: [makeProvider('skills', [tool]).provider],
        disabledTools: () => [],
        interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
      })

      const http = await import('node:http')
      const server = http.createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks)
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v)
        }
        const webReq = new Request(`http://127.0.0.1${req.url}`, {
          method: req.method,
          headers,
          body: req.method === 'POST' ? body : undefined
        })
        const parsedBody = req.method === 'POST' && body.length > 0 ? JSON.parse(body.toString('utf8')) : undefined
        const webRes = await gateway.handleRequest(webReq, parsedBody)
        res.statusCode = webRes.status
        webRes.headers.forEach((v, k) => res.setHeader(k, v))
        res.end(Buffer.from(await webRes.arrayBuffer()))
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as { port: number }).port
      const { buildStdioHttpMcpShimConfig } = await import('@main/ai/runtime/acp/stdioHttpMcpShim')
      const shimConfig = buildStdioHttpMcpShimConfig(`http://127.0.0.1:${port}/mcp`, 'tok')
      const client = new Client(
        { name: 'modern-test', version: '1.0.0' },
        { versionNegotiation: { mode: mode === 'auto' ? 'auto' : { pin: '2026-07-28' } } }
      )
      try {
        await client.connect(
          new StdioClientTransport({
            command: shimConfig.command,
            args: shimConfig.args,
            env: Object.fromEntries(shimConfig.env.map(({ name, value }) => [name, value]))
          })
        )
        expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
        expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['skills__list_skills'])
      } finally {
        await client.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await gateway.dispose()
      }
    }
  )
})
