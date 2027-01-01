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
      const { buildStdioHttpMcpShimConfig } = await import('@main/ai/runtime/stdioHttpMcpShim')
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

  it('tracks modern POST subscriptions/listen SSE streams without counting ordinary tools/call streams', async () => {
    MockApplicationUtils.resetServices()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockReset()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockResolvedValue(undefined)

    const tools: GatewayToolDescriptor[] = [
      {
        canonicalKey: 'skills/list_skills',
        wirePrefix: 'skills',
        rawToolName: 'list_skills',
        target: { kind: 'skills' },
        tool: { name: 'list_skills', inputSchema: { type: 'object', properties: {} } },
        providerId: 'skills'
      }
    ]
    const provider = makeProvider('skills', tools)
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-modern-sub',
      sessionId: 's-mod',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [provider.provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
    })

    // Ordinary modern POST tools/call streaming response must NOT count as a subscriber.
    let callStarted!: () => void
    const callInFlight = new Promise<void>((resolve) => {
      callStarted = resolve
    })
    let finishCall!: () => void
    const callGate = new Promise<void>((resolve) => {
      finishCall = resolve
    })
    const slowProvider: SessionMcpCapabilityProvider = {
      id: 'skills',
      listTools: async () => tools,
      callTool: async () => {
        callStarted()
        await callGate
        return { content: [{ type: 'text', text: 'done' }] }
      }
    }
    const callGateway = new SessionMcpGateway({
      leaseId: 'lease-modern-call',
      sessionId: 's-mod-call',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [slowProvider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
    })
    await callGateway.listApprovedToolNames()
    const callBody = {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'skills__list_skills',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {}
        }
      }
    }
    const callPromise = callGateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/lease-modern-call', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'skills__list_skills'
        },
        body: JSON.stringify(callBody)
      }),
      callBody
    )
    let callBodyText = ''
    const callFinished = callPromise.then(async (res) => {
      callBodyText = await res.text()
      return `finished:${res.status}:${callBodyText}` as const
    })
    const firstSettled = await Promise.race([callInFlight.then(() => 'started' as const), callFinished])
    expect(firstSettled).toBe('started')
    expect(callGateway.hasActiveSseSubscriber()).toBe(false)
    finishCall()
    await callFinished
    expect(callBodyText).toContain('done')
    expect(callGateway.hasActiveSseSubscriber()).toBe(false)
    await callGateway.dispose()

    // Modern POST subscriptions/listen SSE stream MUST count as an active subscriber.
    const subAbort = new AbortController()
    const subBody = {
      jsonrpc: '2.0',
      id: 11,
      method: 'subscriptions/listen',
      params: {
        notifications: { toolsListChanged: true },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {}
        }
      }
    }
    const subRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/lease-modern-sub', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'subscriptions/listen'
        },
        body: JSON.stringify(subBody),
        signal: subAbort.signal
      }),
      subBody
    )
    expect(subRes.status).toBe(200)
    expect(subRes.headers.get('content-type')).toContain('text/event-stream')
    expect(gateway.hasActiveSseSubscriber()).toBe(true)

    // A non-toolsListChanged modern subscription must NOT enable tools hot-reload.
    const otherSubAbort = new AbortController()
    const otherSubBody = {
      jsonrpc: '2.0',
      id: 12,
      method: 'subscriptions/listen',
      params: {
        notifications: { promptsListChanged: true },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {}
        }
      }
    }
    subAbort.abort()
    await subRes.body?.cancel().catch(() => {})
    await vi.waitFor(() => expect(gateway.hasActiveSseSubscriber()).toBe(false))

    const otherSubRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/lease-modern-sub', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'subscriptions/listen'
        },
        body: JSON.stringify(otherSubBody),
        signal: otherSubAbort.signal
      }),
      otherSubBody
    )
    expect(otherSubRes.status).toBe(200)
    expect(gateway.hasActiveSseSubscriber()).toBe(false)
    otherSubAbort.abort()
    await otherSubRes.body?.cancel().catch(() => {})
    await gateway.dispose()
  })

  it('evicts oldest idle legacy sessions at cap while preserving active SSE and in-flight tools/call sessions', async () => {
    MockApplicationUtils.resetServices()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockReset()
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockResolvedValue(undefined)
    let releaseSlowCall!: () => void
    const slowCallGate = new Promise<void>((resolve) => {
      releaseSlowCall = resolve
    })
    let slowCallStarted!: () => void
    const slowCallInFlight = new Promise<void>((resolve) => {
      slowCallStarted = resolve
    })
    const slowTool: GatewayToolDescriptor = {
      canonicalKey: 'skills/list_skills',
      wirePrefix: 'skills',
      rawToolName: 'list_skills',
      target: { kind: 'skills' },
      tool: { name: 'list_skills', inputSchema: { type: 'object', properties: {} } },
      providerId: 'skills'
    }
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-evict',
      sessionId: 's-evict',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [
        makeProvider('skills', [slowTool], {
          callImpl: async () => {
            slowCallStarted()
            await slowCallGate
            return { content: [{ type: 'text', text: 'slow-ok' }] }
          }
        }).provider
      ],
      disabledTools: () => [],
      sessionIdleTimeoutMs: 60_000,
      sessionSweepIntervalMs: 60_000
    })

    const sseAbort = new AbortController()
    const sseSessionId = await initSession(gateway)
    const sseRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': sseSessionId },
        signal: sseAbort.signal
      })
    )
    expect(sseRes.status).toBe(200)

    const inFlightSessionId = await initSession(gateway)
    await postJsonRpc(gateway, inFlightSessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const inFlightCall = postJsonRpc(gateway, inFlightSessionId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'skills__list_skills', arguments: {} }
    })
    await slowCallInFlight

    const idleIds: string[] = []
    for (let i = 0; i < 18; i++) {
      idleIds.push(await initSession(gateway))
    }

    // Active SSE session and in-flight POST tools/call session both survive LRU eviction; oldest idle session was evicted.
    expect((await postJsonRpc(gateway, sseSessionId, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).status).toBe(200)
    const evictedCheck = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': idleIds[0]
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' })
      }),
      { jsonrpc: '2.0', id: 5, method: 'tools/list' }
    )
    expect(evictedCheck.status).toBe(404)

    releaseSlowCall()
    const inFlightRes = await inFlightCall
    expect(inFlightRes.status).toBe(200)
    expect(inFlightRes.json.result.content[0].text).toBe('slow-ok')

    // Pre-aborted GET SSE signal must not leak subscriber count.
    const preAborted = new AbortController()
    preAborted.abort()
    const preAbortedRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': idleIds.at(-1)! },
        signal: preAborted.signal
      })
    )
    await preAbortedRes.body?.cancel().catch(() => {})
    sseAbort.abort()
    await sseRes.body?.cancel().catch(() => {})
    await vi.waitFor(() => expect(gateway.hasActiveSseSubscriber()).toBe(false))
    await gateway.dispose()
  })

  it('reaps expired idle legacy sessions while keeping active SSE sessions alive', async () => {
    MockApplicationUtils.resetServices()
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-reap',
      sessionId: 's-reap',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [makeProvider('stub', []).provider],
      disabledTools: () => [],
      sessionIdleTimeoutMs: 40,
      sessionSweepIntervalMs: 25
    })

    const sseAbort = new AbortController()
    const sseSessionId = await initSession(gateway)
    const sseRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': sseSessionId },
        signal: sseAbort.signal
      })
    )
    const idleSessionId = await initSession(gateway)

    await new Promise((resolve) => setTimeout(resolve, 120))
    const reapedCheck = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': idleSessionId
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      }),
      { jsonrpc: '2.0', id: 2, method: 'tools/list' }
    )
    expect(reapedCheck.status).toBe(404)
    expect((await postJsonRpc(gateway, sseSessionId, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).status).toBe(200)

    sseAbort.abort()
    await sseRes.body?.cancel().catch(() => {})
    await gateway.dispose()
  })

  it('suppresses no-op tools/list_changed broadcasts and does not let another session tools/list clobber pending notifications', async () => {
    MockApplicationUtils.resetServices()
    const tools: GatewayToolDescriptor[] = [
      {
        canonicalKey: 'knowledge/kb_search',
        wirePrefix: 'knowledge',
        rawToolName: 'kb_search',
        target: { kind: 'builtin', serverId: 'knowledge' },
        tool: {
          name: 'kb_search',
          description: 'Search KB',
          inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } }
        },
        providerId: 'builtin'
      }
    ]
    const provider = makeProvider('builtin', tools)
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-digest',
      sessionId: 's-digest',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [provider.provider],
      disabledTools: () => []
    })

    const sessionId = await initSession(gateway)
    const sessionTwoId = await initSession(gateway)
    await postJsonRpc(gateway, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })

    const sseAbort = new AbortController()
    const sseRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
        signal: sseAbort.signal
      })
    )
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) received += decoder.decode(value, { stream: true })
        }
      } catch {
        // Stream aborted on teardown.
      }
    })()

    // Reordering inputSchema keys only -> identical digest -> 0 notifications.
    tools[0] = {
      ...tools[0],
      tool: {
        name: 'kb_search',
        description: 'Search KB',
        inputSchema: { properties: { limit: { type: 'number' }, query: { type: 'string' } }, type: 'object' }
      }
    }
    await gateway.notifyToolsChanged()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(received).not.toContain('notifications/tools/list_changed')

    // Adding a tool and having session 2 call tools/list BEFORE notifyToolsChanged must NOT clobber session 1's notification.
    tools.push({
      canonicalKey: 'knowledge/kb_read',
      wirePrefix: 'knowledge',
      rawToolName: 'kb_read',
      target: { kind: 'builtin', serverId: 'knowledge' },
      tool: { name: 'kb_read', description: 'Read KB', inputSchema: { type: 'object', properties: {} } },
      providerId: 'builtin'
    })
    await postJsonRpc(gateway, sessionTwoId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await gateway.notifyToolsChanged()
    await vi.waitFor(() => expect(received).toContain('notifications/tools/list_changed'))

    // Changing only wire-visible execution metadata must also trigger notifications/tools/list_changed.
    const countBefore = received.split('notifications/tools/list_changed').length - 1
    tools[0] = {
      ...tools[0],
      tool: {
        ...tools[0].tool,
        execution: { taskSupport: 'required' }
      }
    }
    await gateway.notifyToolsChanged()
    await vi.waitFor(() => expect(received.split('notifications/tools/list_changed').length - 1).toBe(countBefore + 1))

    sseAbort.abort()
    await reader.cancel().catch(() => {})
    await pump
    await gateway.dispose()
  })

  it('does not evict idle sessions on malformed/non-initialize POST, caps 16 active sessions at 429, and preserves modern JSON string errors', async () => {
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-caps',
      sessionId: 's-caps',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [makeProvider('builtin', []).provider],
      disabledTools: () => []
    })

    try {
      const sessionIds: string[] = []
      for (let i = 0; i < 16; i += 1) {
        sessionIds.push(await initSession(gateway))
      }

      // Malformed / non-initialize legacy POSTs must return 400 without evicting existing idle sessions.
      const malformedRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-caps', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: '{bad'
        })
      )
      expect(malformedRes.status).toBe(400)
      expect(await malformedRes.text()).toContain('-32700')

      const nonInitRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-caps', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        })
      )
      expect(nonInitRes.status).toBe(400)
      expect(await nonInitRes.text()).toContain('-32000')

      // All 16 sessions must still be alive (none evicted by malformed/non-init probes).
      const checkRes = await postJsonRpc(gateway, sessionIds[0], { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      expect(checkRes.status).toBe(200)

      // Keep all 16 sessions pinned by opening GET SSE streams -> 17th initialize must return 429.
      const sseAborts: AbortController[] = []
      const sseStreams: Response[] = []
      for (const sid of sessionIds) {
        const ac = new AbortController()
        sseAborts.push(ac)
        sseStreams.push(
          await gateway.handleRequest(
            new Request('http://127.0.0.1/v1/internal/mcp/lease-caps', {
              method: 'GET',
              headers: { accept: 'text/event-stream', 'mcp-session-id': sid },
              signal: ac.signal
            })
          )
        )
      }
      const seventeenth = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-caps', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }
          })
        })
      )
      expect(seventeenth.status).toBe(429)

      for (const ac of sseAborts) ac.abort()
      await Promise.allSettled(sseStreams.flatMap((res) => (res.body ? [res.body.cancel()] : [])))

      // Modern POST with JSON string primitive must return -32600 (Invalid Request), not -32700 (Parse error).
      const primitiveRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-caps', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28'
          },
          body: JSON.stringify('hello')
        }),
        'hello'
      )
      expect(primitiveRes.status).toBe(400)
      expect(await primitiveRes.text()).toContain('-32600')
    } finally {
      await gateway.dispose()
    }
  })

  it('re-runs evaluateTools synchronously when a concurrent change arrives right as the loop exits', async () => {
    let calls = 0
    const provider: SessionMcpCapabilityProvider = {
      id: 'race-provider',
      listTools: async () => {
        calls += 1
        return [
          {
            canonicalKey: `skills/tool_${calls}`,
            wirePrefix: 'skills',
            rawToolName: `tool_${calls}`,
            target: { kind: 'skills' as const },
            tool: { name: `tool_${calls}`, inputSchema: { type: 'object', properties: {} } },
            providerId: 'race-provider'
          }
        ]
      },
      callTool: async () => ({ content: [] })
    }
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-race',
      sessionId: 's-race',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [provider],
      disabledTools: () => []
    })
    try {
      const internal = gateway as unknown as { evaluateTools(): Promise<Array<{ name: string }>> }
      const first = internal.evaluateTools()
      const settledAndFollowUp = first.then(() => internal.evaluateTools())
      const [firstTools, secondTools] = await Promise.all([first, settledAndFollowUp])
      expect(firstTools.map((t) => t.name)).toEqual(['skills__tool_1'])
      expect(secondTools.map((t) => t.name)).toEqual(['skills__tool_2'])
      expect(calls).toBe(2)
    } finally {
      await gateway.dispose()
    }
  })

  it('aggregates provider instructions deterministically within per-section and total budgets', async () => {
    const longText = 'A'.repeat(400)
    const providerA = {
      ...makeProvider('zeta', []),
      provider: {
        ...makeProvider('zeta', []).provider,
        getInstructions: () => [{ label: 'zeta', text: longText }]
      }
    }
    const providerB = {
      ...makeProvider('alpha', []),
      provider: {
        ...makeProvider('alpha', []).provider,
        getInstructions: () => [
          { label: 'alpha', text: 'Use alpha first.' },
          ...Array.from({ length: 12 }, (_, idx) => ({
            label: `s-${String(idx).padStart(2, '0')}`,
            text: 'B'.repeat(240)
          }))
        ]
      }
    }
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-inst',
      sessionId: 's-inst',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      providers: [providerA.provider, providerB.provider]
    })
    try {
      const res = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-inst', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }
          })
        })
      )
      const body = await res.text()
      const dataLine = body.split('\n').find((line) => line.startsWith('data:'))
      const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : body) as {
        result: { instructions?: string }
      }
      const instructions = parsed.result.instructions ?? ''
      expect(instructions.startsWith('[alpha] Use alpha first.')).toBe(true)
      expect(instructions.length).toBeLessThanOrEqual(2000)
      expect(instructions).not.toContain('A'.repeat(260))
    } finally {
      await gateway.dispose()
    }
  })

  it('passes resolved external display info into presentApproval for truncated wire tool names', async () => {
    const toolName = 'create_pull_request_with_very_long_descriptive_suffix'
    const externalProvider = makeProvider('external-mcps', [
      {
        canonicalKey: `ext:srv-1/${toolName}`,
        wirePrefix: 'ext_github_prod',
        rawToolName: toolName,
        serverDisplayName: 'GitHub Prod',
        displayName: 'GitHub Prod: Create PR',
        target: {
          kind: 'external',
          serverId: 'srv-1',
          serverName: 'GitHub Prod',
          wireServerName: 'ext_github_prod',
          resolvePolicyTool: () => ({ id: 't-1', name: toolName })
        },
        tool: { name: toolName, description: 'Create PR', inputSchema: { type: 'object', properties: {} } },
        providerId: 'external-mcps'
      }
    ])
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-display',
      sessionId: 's-display',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [externalProvider.provider]
    })
    mcpApprovalMocks.approveLocalLeasedMcpTool.mockClear()
    try {
      const wireNames = await gateway.listApprovedToolNames()
      const wireName = wireNames[0]
      expect(wireName.length).toBeLessThanOrEqual(44)
      const sessionId = await initSession(gateway)
      await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: wireName, arguments: {} }
      })
      expect(mcpApprovalMocks.approveLocalLeasedMcpTool).toHaveBeenCalledTimes(1)
      const callOptions = mcpApprovalMocks.approveLocalLeasedMcpTool.mock.calls[0]?.[5] as {
        displayInfo?: { serverName?: string; toolName?: string; displayName?: string }
      }
      expect(callOptions?.displayInfo).toMatchObject({
        serverName: 'GitHub Prod',
        toolName,
        displayName: 'GitHub Prod: Create PR'
      })
    } finally {
      await gateway.dispose()
    }
  })

  it('releases pendingAdmissions on mid-admission failure and returns 410 if disposed during initialize', async () => {
    let unblockDispose!: () => void
    let disposeGate: Promise<void> | undefined
    const provider: SessionMcpCapabilityProvider = {
      id: 'flaky-inst',
      listTools: async () => [],
      getInstructions: async () => {
        if (disposeGate) {
          await disposeGate
        }
        return [
          { label: 'zeta', text: 'Second section.' },
          { label: 'alpha', text: 'First section.' },
          { label: 'alpha', text: 'First section.' }
        ]
      },
      callTool: async () => ({ content: [] })
    }
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-admit',
      sessionId: 's-admit',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider]
    })
    const initRequest = () =>
      new Request('http://127.0.0.1/v1/internal/mcp/lease-admit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }
        })
      })

    try {
      // Force createProtocolServer to throw directly to prove pendingAdmissions never leaks.
      const createSpy = vi
        .spyOn(gateway as unknown as { createProtocolServer: () => Promise<never> }, 'createProtocolServer')
        .mockRejectedValueOnce(new Error('protocol server boom'))
      await expect(gateway.handleRequest(initRequest())).rejects.toThrow('protocol server boom')
      createSpy.mockRestore()

      // Subsequent admission succeeds and deduplicates identical instruction sections deterministically.
      const okRes = await gateway.handleRequest(initRequest())
      expect(okRes.status).toBe(200)
      const body = await okRes.text()
      const dataLine = body.split('\n').find((line) => line.startsWith('data:'))
      const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : body) as {
        result: { instructions?: string }
      }
      expect(parsed.result.instructions).toBe('[alpha] First section.\n\n[zeta] Second section.')

      // Mid-admission dispose returns 410 instead of registering a dead session.
      disposeGate = new Promise<void>((resolve) => {
        unblockDispose = resolve
      })
      const pendingInit = gateway.handleRequest(initRequest())
      await Promise.resolve()
      const disposeTask = gateway.dispose()
      unblockDispose()
      const lateRes = await pendingInit
      expect(lateRes.status).toBe(410)
      await disposeTask
    } finally {
      await gateway.dispose()
    }
  })

  it('folds large on-demand catalogs behind tool_search/tool_invoke with zero cache-breaking list_changed', async () => {
    const tools: GatewayToolDescriptor[] = [
      {
        canonicalKey: 'knowledge/kb_search',
        wirePrefix: 'knowledge',
        rawToolName: 'kb_search',
        serverDisplayName: 'knowledge',
        target: { kind: 'builtin', serverId: 'knowledge' },
        tool: { name: 'kb_search', description: 'Search KB', inputSchema: { type: 'object', properties: {} } },
        providerId: 'mixed'
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        canonicalKey: `ext:srv/tool_${i}`,
        wirePrefix: 'ext_srv',
        rawToolName: `tool_${i}`,
        serverDisplayName: 'Docs',
        target: { kind: 'skills' as const },
        tool: {
          name: `tool_${i}`,
          description: i === 7 ? '查询项目进度' : `Tool ${i}`,
          inputSchema: { type: 'object' as const, properties: {} }
        },
        providerId: 'mixed'
      }))
    ]
    const provider = makeProvider('mixed', tools)
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-ondemand',
      sessionId: 's-ondemand',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 10
    })

    const sessionId = await initSession(gateway)
    const sseAbort = new AbortController()
    const sseRes = await gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/test', {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
        signal: sseAbort.signal
      })
    )
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let sseData = ''
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) sseData += decoder.decode(value, { stream: true })
        }
      } catch {
        // Teardown.
      }
    })()

    try {
      const listed = await postJsonRpc(gateway, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const names = (listed.json.result.tools as Array<{ name: string }>).map((t) => t.name)
      expect(names).toEqual(['knowledge__kb_search', 'tool_search', 'tool_invoke', 'codemode'])
      expect(await gateway.listApprovedToolNames()).toEqual([
        'knowledge__kb_search',
        'tool_search',
        'tool_invoke',
        'codemode'
      ])

      // Adding another non-always-load tool must NOT emit list_changed or alter exposed tools.
      tools.push({
        canonicalKey: 'ext:srv/tool_extra',
        wirePrefix: 'ext_srv',
        rawToolName: 'tool_extra',
        serverDisplayName: 'Docs',
        target: { kind: 'skills' as const },
        tool: { name: 'tool_extra', description: 'Extra tool', inputSchema: { type: 'object', properties: {} } },
        providerId: 'mixed'
      })
      await gateway.notifyToolsChanged()
      await new Promise((r) => setTimeout(r, 120))
      expect(sseData).not.toContain('notifications/tools/list_changed')

      // Bilingual tool_search discovers deferred tool.
      const searched = await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'tool_search', arguments: { query: '项目进度' } }
      })
      const searchText = searched.json.result.content[0].text as string
      expect(searchText).toContain('ext_srv__tool_7')

      // tool_invoke routes through unified approveLocalLeasedMcpTool gate.
      mcpApprovalMocks.approveLocalLeasedMcpTool.mockClear()
      const invoked = await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'tool_invoke', arguments: { name: 'ext_srv__tool_7', arguments: { hello: 'world' } } }
      })
      expect(invoked.json.result.content[0].text).toContain('ext:srv/tool_7')
      expect(mcpApprovalMocks.approveLocalLeasedMcpTool).toHaveBeenCalledTimes(1)

      // codemode discovers deferred tools via api(), runs parallel calls through approval gate, and persists session store.
      mcpApprovalMocks.approveLocalLeasedMcpTool.mockClear()
      const scripted = await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'codemode',
          arguments: {
            description: 'Discover and invoke two tools',
            code: `
              const docs = await api('Docs');
              const [r1, r2] = await Promise.all([
                tools.ext_srv__tool_1({ seq: 1 }),
                tools.ext_srv__tool_7({ seq: 7 })
              ]);
              store('seen', [JSON.parse(r1).key, JSON.parse(r2).key]);
              return { hasTool7: docs.includes('ext_srv__tool_7'), count: 2 };
            `
          }
        }
      })
      expect(scripted.json.result.isError).toBeUndefined()
      expect(JSON.parse(scripted.json.result.content[0].text)).toEqual({ hasTool7: true, count: 2 })
      expect(mcpApprovalMocks.approveLocalLeasedMcpTool).toHaveBeenCalledTimes(2)

      const loadedStore = await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'codemode', arguments: { code: `return load('seen');` } }
      })
      expect(loadedStore.json.result.isError).toBeUndefined()
      expect(JSON.parse(loadedStore.json.result.content[0].text)).toEqual(['ext:srv/tool_1', 'ext:srv/tool_7'])

      // A separate MCP session gets an isolated codemode store.
      const otherSessionId = await initSession(gateway)
      const isolatedStore = await postJsonRpc(gateway, otherSessionId, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'codemode', arguments: { code: `return { seen: load('seen') ?? null };` } }
      })
      expect(JSON.parse(isolatedStore.json.result.content[0].text)).toEqual({ seen: null })
    } finally {
      sseAbort.abort()
      await reader.cancel().catch(() => {})
      await pump
      await gateway.dispose()
    }
  })

  it('forwards legacy bidirectional elicitation/create with [ServerName] prefix', async () => {
    let seenElicitResult: unknown
    const provider = makeProvider(
      'ext',
      [
        {
          canonicalKey: 'ext:gh/needs_input',
          wirePrefix: 'ext_gh',
          rawToolName: 'needs_input',
          serverDisplayName: 'GitHub',
          target: { kind: 'skills' as const },
          tool: { name: 'needs_input', description: 'Asks user', inputSchema: { type: 'object', properties: {} } },
          providerId: 'ext'
        }
      ],
      {
        callImpl: async (_desc, _args, ctx) => {
          seenElicitResult = await ctx.elicitInput?.(
            'GitHub',
            {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Enter branch name',
                requestedSchema: { type: 'object', properties: { branch: { type: 'string' } } }
              }
            },
            ctx.signal
          )
          return { content: [{ type: 'text', text: JSON.stringify(seenElicitResult) }] }
        }
      }
    )

    const gateway = new SessionMcpGateway({
      leaseId: 'lease-elicit',
      sessionId: 's-elicit',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider]
    })
    try {
      const initRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-elicit', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: { elicitation: { form: {} } },
              clientInfo: { name: 'elicit-client', version: '1.0.0' }
            }
          })
        })
      )
      const sessionId = initRes.headers.get('mcp-session-id')!
      const callRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-elicit', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': sessionId
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'ext_gh__needs_input', arguments: {} }
          })
        })
      )
      const reader = callRes.body!.getReader()
      const decoder = new TextDecoder()
      let chunkText = ''
      let elicitedId: number | string | undefined
      while (elicitedId === undefined) {
        const { value, done } = await reader.read()
        if (done) break
        chunkText += decoder.decode(value, { stream: true })
        for (const line of chunkText.split('\n')) {
          if (!line.startsWith('data:')) continue
          const msg = JSON.parse(line.slice(5).trim())
          if (msg.method === 'elicitation/create') {
            expect(msg.params.message).toBe('[GitHub] Enter branch name')
            elicitedId = msg.id
          }
        }
      }
      expect(elicitedId).toBeDefined()
      if (elicitedId === undefined) throw new Error(`Expected elicitation/create event, got: ${chunkText}`)
      await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-elicit', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': sessionId
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: elicitedId,
            result: { action: 'accept', content: { branch: 'main' } }
          })
        })
      )
      while (!chunkText.includes('branch') || !chunkText.includes('accept')) {
        const { value, done } = await reader.read()
        if (done) break
        chunkText += decoder.decode(value, { stream: true })
      }
      expect(seenElicitResult).toEqual({ action: 'accept', content: { branch: 'main' } })
      await reader.cancel().catch(() => {})
    } finally {
      await gateway.dispose()
    }
  })

  it('rejects tool_search/tool_invoke when on-demand is inactive, rejects non-object arguments, and enforces approval denial', async () => {
    const provider = makeProvider('skills', [
      {
        canonicalKey: 'skills/list_skills',
        wirePrefix: 'skills',
        rawToolName: 'list_skills',
        target: { kind: 'skills' },
        tool: { name: 'list_skills', inputSchema: { type: 'object', properties: {} } },
        providerId: 'skills'
      }
    ])

    for (const tier of ['flat', 'native-ts', 'on-demand'] as const) {
      const gw = new SessionMcpGateway({
        leaseId: `lease-inactive-${tier}`,
        sessionId: `s-inactive-${tier}`,
        agentId: 'a1',
        headless: false,
        signal: new AbortController().signal,
        permissionMode: () => 'default',
        disabledTools: () => [],
        interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        providers: [provider.provider],
        capabilityTier: tier,
        metaToolThreshold: 10
      })
      try {
        const sessionId = await initSession(gw)
        const searchRes = await postJsonRpc(gw, sessionId, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'tool_search', arguments: {} }
        })
        expect(searchRes.json.result.isError).toBe(true)
        const invokeRes = await postJsonRpc(gw, sessionId, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'tool_invoke', arguments: { name: 'skills__list_skills', arguments: {} } }
        })
        expect(invokeRes.json.result.isError).toBe(true)
        const codemodeRes = await postJsonRpc(gw, sessionId, {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'codemode', arguments: { code: 'return 1;' } }
        })
        expect(codemodeRes.json.result.isError).toBe(true)
      } finally {
        await gw.dispose()
      }
    }

    const activeTools: GatewayToolDescriptor[] = Array.from({ length: 3 }, (_, i) => ({
      canonicalKey: `ext:srv/t_${i}`,
      wirePrefix: 'ext_srv',
      rawToolName: `t_${i}`,
      target: { kind: 'skills' as const },
      tool: { name: `t_${i}`, inputSchema: { type: 'object' as const, properties: {} } },
      providerId: 'mixed'
    }))
    const callSpy = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'called' }] }))
    const activeProvider = makeProvider('mixed', activeTools, { callImpl: callSpy })
    const activeGw = new SessionMcpGateway({
      leaseId: 'lease-active-guard',
      sessionId: 's-active-guard',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [activeProvider.provider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 1
    })
    try {
      const sessionId = await initSession(activeGw)
      await postJsonRpc(activeGw, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })

      for (const badArgs of ['bad', [1], 42]) {
        const res = await postJsonRpc(activeGw, sessionId, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'tool_invoke', arguments: { name: 'ext_srv__t_0', arguments: badArgs } }
        })
        expect(res.json.result.isError).toBe(true)
      }

      mcpApprovalMocks.approveLocalLeasedMcpTool.mockRejectedValueOnce(new Error('denied by policy'))
      const denied = await postJsonRpc(activeGw, sessionId, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'tool_invoke', arguments: { name: 'ext_srv__t_0', arguments: {} } }
      })
      expect(denied.json.result.isError).toBe(true)
      expect(denied.json.result.content[0].text).toContain('denied by policy')
      expect(callSpy).not.toHaveBeenCalled()

      // Codemode nested call also enforces approval denial and never executes the underlying provider.
      mcpApprovalMocks.approveLocalLeasedMcpTool.mockRejectedValueOnce(new Error('denied in codemode'))
      const deniedScript = await postJsonRpc(activeGw, sessionId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'codemode', arguments: { code: 'return await tools.ext_srv__t_0({});' } }
      })
      expect(deniedScript.json.result.isError).toBe(true)
      expect(deniedScript.json.result.content[0].text).toContain('denied in codemode')
      expect(callSpy).not.toHaveBeenCalled()
    } finally {
      await activeGw.dispose()
    }
  })

  it('checks explicit form/url elicitation modes and declines unsupported url requests without throwing', async () => {
    let emptyCapsHasElicit: boolean | undefined
    let formCapsSeen: unknown
    let urlResultSeen: unknown
    const provider = makeProvider(
      'elicit-modes',
      [
        {
          canonicalKey: 'ext:modes/check',
          wirePrefix: 'ext_modes',
          rawToolName: 'check',
          serverDisplayName: 'Modes',
          target: { kind: 'skills' as const },
          tool: { name: 'check', inputSchema: { type: 'object', properties: {} } },
          providerId: 'elicit-modes'
        }
      ],
      {
        callImpl: async (_desc, args, ctx) => {
          if (args.phase === 'empty') {
            emptyCapsHasElicit = ctx.elicitInput !== undefined
            return { content: [{ type: 'text', text: String(emptyCapsHasElicit) }] }
          }
          formCapsSeen = ctx.elicitCapabilities
          urlResultSeen = await ctx.elicitInput?.(
            'Modes',
            {
              method: 'elicitation/create',
              params: { mode: 'url', message: 'Open URL', url: 'https://example.com', elicitationId: 'e-1' }
            },
            ctx.signal
          )
          return { content: [{ type: 'text', text: JSON.stringify(urlResultSeen) }] }
        }
      }
    )
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-elicit-modes',
      sessionId: 's-elicit-modes',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider]
    })
    try {
      // Without any elicitation capability, elicitInput is disabled.
      const noneInit = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-elicit-modes', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'no-elicit', version: '1.0.0' }
            }
          })
        })
      )
      await postJsonRpc(gateway, noneInit.headers.get('mcp-session-id')!, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ext_modes__check', arguments: { phase: 'empty' } }
      })
      expect(emptyCapsHasElicit).toBe(false)

      // Per MCP SDK pre-mode rule, `{ elicitation: {} }` normalizes to form-only support; url requests decline cleanly.
      const emptyInit = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-elicit-modes', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: { elicitation: {} },
              clientInfo: { name: 'empty-elicit', version: '1.0.0' }
            }
          })
        })
      )
      await postJsonRpc(gateway, emptyInit.headers.get('mcp-session-id')!, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ext_modes__check', arguments: { phase: 'url' } }
      })
      expect(formCapsSeen).toEqual({ form: {} })
      expect(urlResultSeen).toEqual({ action: 'decline' })

      const formInit = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-elicit-modes', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: { elicitation: { form: {} } },
              clientInfo: { name: 'form-only-elicit', version: '1.0.0' }
            }
          })
        })
      )
      await postJsonRpc(gateway, formInit.headers.get('mcp-session-id')!, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ext_modes__check', arguments: { phase: 'url' } }
      })
      expect(formCapsSeen).toEqual({ form: {} })
      expect(urlResultSeen).toEqual({ action: 'decline' })
    } finally {
      await gateway.dispose()
    }
  })

  it('forwards modern input_required continuation inputResponses and requestState with server prefix', async () => {
    let seenCallCtx: { inputResponses?: Record<string, unknown>; requestState?: string } | undefined
    const provider = makeProvider(
      'modern-mrtr',
      [
        {
          canonicalKey: 'ext:mrtr/ask',
          wirePrefix: 'ext_mrtr',
          rawToolName: 'ask',
          serverDisplayName: 'MrtrServer',
          target: { kind: 'skills' as const },
          tool: { name: 'ask', inputSchema: { type: 'object', properties: {} } },
          providerId: 'modern-mrtr'
        }
      ],
      {
        callImpl: async (_desc, _args, ctx) => {
          seenCallCtx = { inputResponses: ctx.inputResponses, requestState: ctx.requestState }
          return {
            resultType: 'input_required',
            requestState: 'rs-2',
            inputRequests: {
              confirm: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: '[MrtrServer] Confirm action',
                  requestedSchema: { type: 'object', properties: {} }
                }
              }
            }
          }
        }
      }
    )
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-mrtr',
      sessionId: 's-mrtr',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider]
    })
    try {
      const body = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'ext_mrtr__ask',
          arguments: {},
          inputResponses: { prev: { action: 'accept', content: { ok: true } } },
          requestState: 'rs-1',
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } }
          }
        }
      }
      const res = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-mrtr', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': 'tools/call',
            'mcp-name': 'ext_mrtr__ask'
          },
          body: JSON.stringify(body)
        }),
        body
      )
      const text = await res.text()
      expect(seenCallCtx).toEqual({
        inputResponses: { prev: { action: 'accept', content: { ok: true } } },
        requestState: 'rs-1'
      })
      expect(text).toContain('rs-2')
      expect(text).toContain('[MrtrServer] Confirm action')
    } finally {
      await gateway.dispose()
    }
  })

  it('pushes tools/list_changed and updates tools/list on an open session when remote MCP skill permissions toggle (#31469)', async () => {
    MockApplicationUtils.resetServices()
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { Emitter } = await import('@main/core/lifecycle')
    const { RemoteMcpSkillsProvider } = await import('../providers/RemoteMcpSkillsProvider')

    const serverChangedEmitter = new Emitter<{ serverId: string; kind: 'updated' | 'projected' | 'deleted' }>()
    let enabledSkills: Array<{ serverId: string; uri: string }> = []

    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue({ id: 'a-remote-skill', mcps: ['srv-skill'], disabledTools: [] } as unknown as ReturnType<
        typeof agentService.getAgent
      >)
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'srv-skill') {
        return {
          id: 'srv-skill',
          name: 'Remote Skill Server',
          isActive: true,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9995/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })
    const onChangedSpy = vi
      .spyOn(mcpServerService, 'onChanged')
      .mockImplementation((listener) => serverChangedEmitter.event(listener))

    MockApplicationUtils.setService('McpCatalogService', {
      listSkills: vi.fn().mockImplementation(async () => enabledSkills),
      onToolsCacheUpdated: () => ({ dispose: () => {} })
    })

    const controller = new AbortController()
    const provider = new RemoteMcpSkillsProvider({ sessionId: 's-remote-skill', agentId: 'a-remote-skill' })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-remote-skill',
      sessionId: 's-remote-skill',
      agentId: 'a-remote-skill',
      headless: false,
      signal: controller.signal,
      permissionMode: () => 'default',
      providers: [provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    const sseAbort = new AbortController()
    try {
      const mcpSessionId = await initSession(gateway)
      const initialList = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      expect(initialList.status).toBe(200)
      expect(initialList.json.result.tools).toEqual([])

      const sseRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-remote-skill', {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': mcpSessionId },
          signal: sseAbort.signal
        })
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      const readLoop = (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) received += decoder.decode(value, { stream: true })
        }
      })().catch(() => undefined)

      // Enable the remote skill -> open session must receive list_changed and see all 3 skill tools.
      enabledSkills = [{ serverId: 'srv-skill', uri: 'skill://demo/SKILL.md' }]
      serverChangedEmitter.fire({ serverId: 'srv-skill', kind: 'updated' })

      await vi.waitFor(() => expect(received.split('notifications/tools/list_changed').length - 1).toBe(1), {
        timeout: 1_000
      })
      const afterEnable = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
      expect(afterEnable.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        'extensions__list_mcp_skills',
        'extensions__load_mcp_skill',
        'extensions__read_mcp_skill_file'
      ])

      // Disable the last skill -> open session must receive another list_changed and return [].
      enabledSkills = []
      serverChangedEmitter.fire({ serverId: 'srv-skill', kind: 'updated' })

      await vi.waitFor(() => expect(received.split('notifications/tools/list_changed').length - 1).toBe(2), {
        timeout: 1_000
      })
      const afterDisable = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 4, method: 'tools/list' })
      expect(afterDisable.json.result.tools).toEqual([])

      sseAbort.abort()
      await readLoop
    } finally {
      sseAbort.abort()
      await gateway.dispose()
      serverChangedEmitter.dispose()
      onChangedSpy.mockRestore()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('publishes codemode namespace directory in initialize instructions and pauses codemode idle timeout during approval', async () => {
    const tools: GatewayToolDescriptor[] = Array.from({ length: 3 }, (_, i) => ({
      canonicalKey: `ext:jira/action_${i}`,
      wirePrefix: 'ext_jira',
      rawToolName: `action_${i}`,
      serverDisplayName: 'Jira',
      target: { kind: 'skills' as const },
      tool: { name: `action_${i}`, description: `Jira action ${i}`, inputSchema: { type: 'object', properties: {} } },
      providerId: 'jira'
    }))
    const provider = makeProvider('jira', tools)
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-codemode-pause',
      sessionId: 's-codemode-pause',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 1,
      codemodeIdleTimeoutMs: 120,
      codemodeMaxTotalTimeoutMs: 5_000
    })

    try {
      const initRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-codemode-pause', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'codemode-client', version: '1.0.0' }
            }
          })
        })
      )
      const sessionId = initRes.headers.get('mcp-session-id')!
      const initText = await initRes.text()
      const initData = initText
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice(5)
        .trim()
      const initJson = JSON.parse(initData ?? initText) as { result: { instructions?: string } }
      expect(initJson.result.instructions).toContain('ext_jira')
      expect(initJson.result.instructions).toContain('api("<namespace>")')

      // Slow approval exceeds codemodeIdleTimeoutMs (120ms) yet succeeds because approval pauses the idle timer.
      mcpApprovalMocks.approveLocalLeasedMcpTool.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 240))
      })
      const approved = await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'codemode', arguments: { code: 'return await tools.ext_jira__action_0({});' } }
      })
      expect(approved.json.result.isError).toBeUndefined()
      expect(approved.json.result.content[0].text).toContain('ext:jira/action_0')
    } finally {
      await gateway.dispose()
    }
  })

  it('aborts an in-flight codemode script cleanly when the gateway is disposed', async () => {
    let releaseCall: (() => void) | undefined
    const tools: GatewayToolDescriptor[] = Array.from({ length: 3 }, (_, i) => ({
      canonicalKey: `ext:hang/op_${i}`,
      wirePrefix: 'ext_hang',
      rawToolName: `op_${i}`,
      serverDisplayName: 'Hang',
      target: { kind: 'skills' as const },
      tool: { name: `op_${i}`, description: `Op ${i}`, inputSchema: { type: 'object', properties: {} } },
      providerId: 'hang'
    }))
    let callStarted: (() => void) | undefined
    const startedPromise = new Promise<void>((resolve) => {
      callStarted = resolve
    })
    let aborted = false
    const provider = makeProvider('hang', tools, {
      callImpl: async (_desc, _args, ctx) => {
        callStarted?.()
        await new Promise<void>((resolve, reject) => {
          releaseCall = resolve
          ctx.signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('aborted by dispose'))
            },
            { once: true }
          )
        })
        return { content: [{ type: 'text', text: 'done' }] }
      }
    })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-codemode-dispose',
      sessionId: 's-codemode-dispose',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 1
    })

    const sessionId = await initSession(gateway)
    const inflight = gateway.handleRequest(
      new Request('http://127.0.0.1/v1/internal/mcp/lease-codemode-dispose', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'codemode', arguments: { code: 'return await tools.ext_hang__op_0({});' } }
        })
      })
    )
    await startedPromise
    await gateway.dispose()
    releaseCall?.()
    const response = await inflight
    await response.text()
    expect(aborted).toBe(true)
  })

  it('preserves mixed workspace QR text and PNG image through HTTP codemode', async () => {
    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const qrText =
      'WeChat channel created (ID: ch-wechat). QR code generated — display it to the user so they can scan with WeChat to log in.'
    const tools: GatewayToolDescriptor[] = [
      {
        canonicalKey: 'workspace/config',
        wirePrefix: 'workspace',
        rawToolName: 'config',
        serverDisplayName: 'Workspace',
        target: { kind: 'skills' as const },
        tool: { name: 'config', description: 'Configure channels', inputSchema: { type: 'object', properties: {} } },
        providerId: 'workspace'
      },
      {
        canonicalKey: 'ext:extra/t1',
        wirePrefix: 'ext_extra',
        rawToolName: 't1',
        serverDisplayName: 'Extra',
        target: { kind: 'skills' as const },
        tool: { name: 't1', description: 'Extra 1', inputSchema: { type: 'object', properties: {} } },
        providerId: 'workspace'
      },
      {
        canonicalKey: 'ext:extra/t2',
        wirePrefix: 'ext_extra',
        rawToolName: 't2',
        serverDisplayName: 'Extra',
        target: { kind: 'skills' as const },
        tool: { name: 't2', description: 'Extra 2', inputSchema: { type: 'object', properties: {} } },
        providerId: 'workspace'
      }
    ]
    const provider = makeProvider('workspace', tools, {
      callImpl: async (desc) => {
        if (desc.canonicalKey === 'workspace/config') {
          return {
            content: [
              { type: 'text', text: qrText },
              { type: 'image', data: tinyPngBase64, mimeType: 'image/png' }
            ]
          }
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      }
    })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-codemode-qr',
      sessionId: 's-codemode-qr',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [provider.provider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 1
    })

    try {
      const sessionId = await initSession(gateway)
      const res = await postJsonRpc(gateway, sessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'codemode',
          arguments: {
            code: `const r = await tools.workspace__config({}); image(r.images[0]); return r.text;`
          }
        }
      })
      expect(res.json.result.isError).toBeUndefined()
      expect(res.json.result.content).toEqual([
        { type: 'text', text: qrText },
        { type: 'image', data: tinyPngBase64, mimeType: 'image/png' }
      ])
    } finally {
      await gateway.dispose()
    }
  })

  it('avoids redundant catalog enumeration on modern MCP requests while keeping discovery instructions intact', async () => {
    const tools: GatewayToolDescriptor[] = Array.from({ length: 3 }, (_, i) => ({
      canonicalKey: `ext:crm/op_${i}`,
      wirePrefix: 'ext_crm',
      rawToolName: `op_${i}`,
      serverDisplayName: 'CRM',
      target: { kind: 'skills' as const },
      tool: { name: `op_${i}`, description: `CRM operation ${i}`, inputSchema: { type: 'object', properties: {} } },
      providerId: 'crm'
    }))
    const listToolsSpy = vi.fn(async () => tools)
    const getInstructionsSpy = vi.fn(async () => [{ label: 'CRM', text: 'Always pass tenantId.' }])
    const crmProvider: SessionMcpCapabilityProvider = {
      id: 'crm',
      listTools: listToolsSpy,
      getInstructions: getInstructionsSpy,
      callTool: async (desc) => ({ content: [{ type: 'text', text: `ran:${desc.canonicalKey}` }] })
    }

    const sendModern = async (
      gateway: SessionMcpGateway,
      id: number,
      method: string,
      params: Record<string, unknown> = {},
      extraHeaders: Record<string, string> = {}
    ) => {
      const body = {
        jsonrpc: '2.0',
        id,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {}
          }
        }
      }
      const res = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-modern-enum', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...extraHeaders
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
      return JSON.parse(dataLine ?? text) as { result?: Record<string, unknown>; error?: unknown }
    }

    const gateway = new SessionMcpGateway({
      leaseId: 'lease-modern-enum',
      sessionId: 's-modern-enum',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [crmProvider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 1
    })

    try {
      // 1. server/discover enumerates once and emits the codemode namespace directory.
      const discover = await sendModern(gateway, 1, 'server/discover')
      expect(discover.error).toBeUndefined()
      expect(discover.result?.instructions).toContain('ext_crm')
      expect(discover.result?.instructions).toContain('api("<namespace>")')
      expect(listToolsSpy).toHaveBeenCalledTimes(1)

      // 2. Warm modern tool_invoke performs 0 catalog enumerations.
      listToolsSpy.mockClear()
      const invoke = await sendModern(
        gateway,
        2,
        'tools/call',
        { name: 'tool_invoke', arguments: { name: 'ext_crm__op_0', arguments: {} } },
        { 'mcp-name': 'tool_invoke' }
      )
      expect(invoke.error).toBeUndefined()
      expect(listToolsSpy).toHaveBeenCalledTimes(0)

      // 3. Warm modern tool_search performs exactly 1 catalog enumeration.
      listToolsSpy.mockClear()
      const search = await sendModern(
        gateway,
        3,
        'tools/call',
        { name: 'tool_search', arguments: { query: 'CRM' } },
        { 'mcp-name': 'tool_search' }
      )
      expect(search.error).toBeUndefined()
      expect(listToolsSpy).toHaveBeenCalledTimes(1)

      // 4. Warm modern codemode performs exactly 1 catalog enumeration.
      listToolsSpy.mockClear()
      const codemode = await sendModern(
        gateway,
        4,
        'tools/call',
        { name: 'codemode', arguments: { code: 'return await tools.ext_crm__op_1({});' } },
        { 'mcp-name': 'codemode' }
      )
      expect(codemode.error).toBeUndefined()
      expect(listToolsSpy).toHaveBeenCalledTimes(1)

      // 5. Modern tools/list performs exactly 1 catalog enumeration.
      listToolsSpy.mockClear()
      const list = await sendModern(gateway, 5, 'tools/list')
      expect(list.error).toBeUndefined()
      expect(listToolsSpy).toHaveBeenCalledTimes(1)
    } finally {
      await gateway.dispose()
    }

    // 6. Cold modern codemode (without prior server/discover) enumerates only once and still loads provider instructions.
    listToolsSpy.mockClear()
    getInstructionsSpy.mockClear()
    const coldGateway = new SessionMcpGateway({
      leaseId: 'lease-modern-cold',
      sessionId: 's-modern-cold',
      agentId: 'a1',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [crmProvider],
      capabilityTier: 'on-demand',
      metaToolThreshold: 1
    })
    try {
      const coldCodemode = await sendModern(
        coldGateway,
        6,
        'tools/call',
        { name: 'codemode', arguments: { code: `return await describeNamespace('ext_crm');` } },
        { 'mcp-name': 'codemode' }
      )
      expect(coldCodemode.error).toBeUndefined()
      expect(listToolsSpy).toHaveBeenCalledTimes(1)
      expect(getInstructionsSpy).toHaveBeenCalledTimes(1)
      const content = coldCodemode.result?.content as Array<{ type: string; text?: string }>
      expect(content[0]?.text).toContain('Always pass tenantId.')
    } finally {
      await coldGateway.dispose()
    }
  })

  it('pushes tools/list_changed and exposes remote skill tools on an open session when McpCatalogService observes newly published skills (#31624)', async () => {
    MockApplicationUtils.resetServices()
    const { agentService } = await import('@data/services/AgentService')
    const { mcpServerService } = await import('@data/services/McpServerService')
    const { Emitter } = await import('@main/core/lifecycle')
    const { RemoteMcpSkillsProvider } = await import('../providers/RemoteMcpSkillsProvider')

    const skillsObservedEmitter = new Emitter<{
      serverId: string
      hasEnabledSkills: boolean
      scope?: { agentId: string; sessionId: string }
    }>()
    let enabledSkills: Array<{ serverId: string; uri: string }> = []

    const getAgentSpy = vi
      .spyOn(agentService, 'getAgent')
      .mockReturnValue({ id: 'a-remote-obs', mcps: ['srv-skill'], disabledTools: [] } as unknown as ReturnType<
        typeof agentService.getAgent
      >)
    const findServerSpy = vi.spyOn(mcpServerService, 'findByIdOrName').mockImplementation((entry) => {
      if (entry === 'srv-skill') {
        return {
          id: 'srv-skill',
          name: 'Remote Skill Server',
          isActive: true,
          type: 'streamableHttp',
          baseUrl: 'http://127.0.0.1:9995/mcp'
        } as unknown as ReturnType<typeof mcpServerService.findByIdOrName>
      }
      return undefined
    })

    const listSkills = vi.fn().mockImplementation(async (serverId: string) => {
      const result = enabledSkills
      skillsObservedEmitter.fire({ serverId, hasEnabledSkills: result.length > 0 })
      return result
    })
    MockApplicationUtils.setService('McpCatalogService', {
      listSkills,
      onToolsCacheUpdated: () => ({ dispose: () => {} }),
      onSkillsObserved: (
        listener: (event: {
          serverId: string
          hasEnabledSkills: boolean
          scope?: { agentId: string; sessionId: string }
        }) => void
      ) => skillsObservedEmitter.event(listener)
    })

    const controller = new AbortController()
    const provider = new RemoteMcpSkillsProvider({ sessionId: 's-remote-obs', agentId: 'a-remote-obs' })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-remote-obs',
      sessionId: 's-remote-obs',
      agentId: 'a-remote-obs',
      headless: false,
      signal: controller.signal,
      permissionMode: () => 'default',
      providers: [provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    const sseAbort = new AbortController()
    let readLoop: Promise<void> | undefined
    try {
      const mcpSessionId = await initSession(gateway)
      const initialList = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      expect(initialList.status).toBe(200)
      expect(initialList.json.result.tools).toEqual([])
      expect(listSkills).toHaveBeenCalledTimes(1)

      const sseRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-remote-obs', {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': mcpSessionId },
          signal: sseAbort.signal
        })
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let received = ''
      readLoop = (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) received += decoder.decode(value, { stream: true })
        }
      })().catch(() => undefined)

      // Server publishes its first skill and the catalog observes it (no resources/list_changed, no onChanged).
      enabledSkills = [{ serverId: 'srv-skill', uri: 'skill://demo/SKILL.md' }]
      skillsObservedEmitter.fire({ serverId: 'srv-skill', hasEnabledSkills: true })

      await vi.waitFor(() => expect(received.split('notifications/tools/list_changed').length - 1).toBe(1), {
        timeout: 1_000
      })
      const afterPublish = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
      expect(afterPublish.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        'extensions__list_mcp_skills',
        'extensions__load_mcp_skill',
        'extensions__read_mcp_skill_file'
      ])
      expect(listSkills).toHaveBeenCalledTimes(2)

      // Subsequent steady-state tools/list must reuse cache without re-probing.
      const steadyList = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 4, method: 'tools/list' })
      expect(steadyList.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
        'extensions__list_mcp_skills',
        'extensions__load_mcp_skill',
        'extensions__read_mcp_skill_file'
      ])
      expect(listSkills).toHaveBeenCalledTimes(2)

      sseAbort.abort()
      await readLoop
    } finally {
      sseAbort.abort()
      await readLoop
      await gateway.dispose()
      skillsObservedEmitter.dispose()
      getAgentSpy.mockRestore()
      findServerSpy.mockRestore()
    }
  })

  it('excludes cross-server tools with matching names during on-demand tool_search(server) filtering (#31499)', async () => {
    MockApplicationUtils.resetServices()
    const makeExtTool = (serverId: string, serverName: string, wirePrefix: string, rawToolName: string) => ({
      canonicalKey: `ext:${serverId}/${rawToolName}`,
      wirePrefix,
      rawToolName,
      serverDisplayName: serverName,
      target: {
        kind: 'external' as const,
        serverId,
        serverName,
        wireServerName: wirePrefix,
        resolvePolicyTool: (name: string) => ({ name })
      },
      tool: {
        name: rawToolName,
        description: `${serverName} ${rawToolName}`,
        inputSchema: { type: 'object' as const }
      },
      providerId: 'ext-search'
    })

    const descriptors: GatewayToolDescriptor[] = [
      ...['list_events', 'create_event', 'update_event', 'delete_event', 'free_busy', 'list_calendars'].map((name) =>
        makeExtTool('srv-calendar', 'Calendar', 'ext_calendar', name)
      ),
      ...[
        'export_calendar_report',
        'list_reports',
        'create_report',
        'delete_report',
        'share_report',
        'report_status'
      ].map((name) => makeExtTool('srv-reports', 'Reports', 'ext_reports', name))
    ]
    const provider = makeProvider('ext-search', descriptors, { hasPotential: true })
    const gateway = new SessionMcpGateway({
      leaseId: 'lease-search-server-scope',
      sessionId: 's-search-scope',
      agentId: 'a-search-scope',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      capabilityTier: 'on-demand',
      metaToolThreshold: 10,
      providers: [provider.provider],
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      presentApproval: vi.fn()
    })

    try {
      const mcpSessionId = await initSession(gateway)
      const listRes = await postJsonRpc(gateway, mcpSessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      expect(listRes.json.result.tools.map((t: { name: string }) => t.name)).toContain('tool_search')

      const calendarSearch = await postJsonRpc(gateway, mcpSessionId, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'tool_search', arguments: { server: 'Calendar' } }
      })
      const calendarPayload = JSON.parse(calendarSearch.json.result.content[0].text) as {
        total: number
        matches: Array<{ server: string; tool: string }>
      }
      expect(calendarPayload.total).toBe(6)
      expect(calendarPayload.matches.every((m) => m.server === 'Calendar')).toBe(true)

      const crossToolSearch = await postJsonRpc(gateway, mcpSessionId, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'tool_search',
          arguments: { server: 'Calendar', query: 'export_calendar_report', limit: 1 }
        }
      })
      const crossPayload = JSON.parse(crossToolSearch.json.result.content[0].text) as {
        total: number
        matches: Array<{ server: string; tool: string }>
      }
      expect(crossPayload.matches.every((m) => m.server === 'Calendar')).toBe(true)
      expect(crossPayload.matches.some((m) => m.tool === 'export_calendar_report')).toBe(false)

      const unrelatedReportSearch = await postJsonRpc(gateway, mcpSessionId, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'tool_search',
          arguments: { server: 'Calendar', query: 'share_report', limit: 1 }
        }
      })
      const unrelatedPayload = JSON.parse(unrelatedReportSearch.json.result.content[0].text) as {
        total: number
        matches: Array<{ server: string; tool: string }>
      }
      expect(unrelatedPayload).toEqual({ total: 0, matches: [] })
    } finally {
      await gateway.dispose()
    }
  })
})
