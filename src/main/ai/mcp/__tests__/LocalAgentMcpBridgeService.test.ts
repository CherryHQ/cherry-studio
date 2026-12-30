import { spawn } from 'node:child_process'
import http from 'node:http'
import { createInterface } from 'node:readline'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpServer } from '@modelcontextprotocol/server'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceService, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentProviderService } from '@data/services/AgentProviderService'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { redactionEntryService } from '@data/services/RedactionEntryService'
import { createAppServer } from '@main/ai/mcp/servers/appServer'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService, Emitter } from '@main/core/lifecycle'
import type { AutomationAccess, AutomationOwner } from '@main/services/automation/contracts'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import { buildStdioHttpMcpShimConfig } from '../../runtime/acp/stdioHttpMcpShim'
import { LocalAgentMcpBridgeService } from '../LocalAgentMcpBridgeService'
import { acquireLocalAgentMcpLease } from '../localAgentMcpLease'

describe('LocalAgentMcpBridgeService', () => {
  const dbh = setupTestDatabase()
  const present = vi.fn()
  const preferences = MockMainPreferenceService.getInstance()
  const key = 'feature.redaction.settings'
  let bridge: LocalAgentMcpBridgeService
  let terminal: Emitter<never>
  let idle: Emitter<never>
  let browserEnabled: boolean
  let liveMessageId: string | undefined
  let capturedAccess: AutomationAccess | undefined
  let closeOwnerCalls: number
  let blockingCall: { started: boolean; aborted: boolean }

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    present.mockReset()
    browserEnabled = true
    liveMessageId = 'assistant-msg-1'
    capturedAccess = undefined
    closeOwnerCalls = 0
    blockingCall = { started: false, aborted: false }
    terminal = new Emitter()
    idle = new Emitter()

    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-1',
        type: 'local',
        name: 'Claude Local',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    dbh.db.transaction((tx) => agentProviderService.setBindingTx(tx, 'agent-1', { presetId: 'claude', enabled: true }))
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Workspace', path: '/test/workspace', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', agentId: 'agent-1', workspaceId: 'ws-1', name: 'Task', orderKey: 'a0' })
      .run()

    const get = application.getContainer().get.bind(application.getContainer())
    vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'PreferenceService') {
        return {
          get: (name: string) =>
            name === 'app.browser.agent_control.enabled'
              ? browserEnabled
              : name === key
                ? preferences.get(key)
                : undefined,
          set: preferences.set
        }
      }
      if (name === 'RedactionInferenceService') return { isModelReady: () => false }
      if (name === 'AgentSessionRuntimeService') {
        return {
          getInteractionState: () => ({
            currentTurn: liveMessageId ? 'interactive' : 'none',
            userResponse: liveMessageId ? 'stream' : 'unavailable'
          }),
          presentLocalToolApproval: present,
          getLiveAssistantMessageId: () => liveMessageId,
          onTurnTerminal: terminal.event,
          onRuntimeIdle: idle.event
        }
      }
      if (name === 'AutomationReplService') {
        return {
          beginRun: (_owner: AutomationOwner, _runId: string, access: () => AutomationAccess) => ({
            execute: async (code: string, signal?: AbortSignal) => {
              capturedAccess = access()
              if (code === 'block') {
                blockingCall.started = true
                await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
                blockingCall.aborted = true
              }
              return { content: [{ type: 'text', text: `ran:${code}` }] }
            },
            reset: async () => {
              capturedAccess = access()
              return { content: [{ type: 'text', text: 'reset-ok' }] }
            },
            finish: async () => {}
          }),
          close: async () => {
            closeOwnerCalls++
          }
        }
      }
      return get(name as Parameters<typeof get>[0])
    }) as typeof application.get)

    bridge = new LocalAgentMcpBridgeService()
    await bridge._doInit()
    MockApplicationUtils.setService('LocalAgentMcpBridgeService', bridge)
  })

  afterEach(async () => {
    MockApplicationUtils.resetServices()
    await bridge._doStop()
    terminal.dispose()
    idle.dispose()
    vi.restoreAllMocks()
  })

  async function rawHttp(
    urlString: string,
    options: { method?: string; headers?: Record<string, string>; body?: string } = {}
  ): Promise<{ status: number; body: string }> {
    const target = new URL(urlString)
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method: options.method ?? 'POST',
          headers: options.headers
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        }
      )
      req.on('error', reject)
      if (options.body) req.write(options.body)
      req.end()
    })
  }

  function startShim(url: string, token: string) {
    const config = buildStdioHttpMcpShimConfig(url, token)
    const child = spawn(config.command, config.args, {
      env: { ...process.env, ...Object.fromEntries(config.env.map((item) => [item.name, item.value])) },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const lines = createInterface({ input: child.stdout })
    const received: Array<Record<string, unknown>> = []
    lines.on('line', (line) => {
      received.push(JSON.parse(line) as Record<string, unknown>)
    })
    return {
      config,
      received,
      send: (message: Record<string, unknown>) =>
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`),
      stop: () => {
        lines.close()
        child.kill()
      }
    }
  }

  async function initializeShim(shim: ReturnType<typeof startShim>) {
    shim.send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'shim-test', version: '1.0.0' } }
    })
    await vi.waitFor(() => expect(shim.received.some((msg) => msg.id === 1)).toBe(true))
    shim.send({ method: 'notifications/initialized' })
  }

  it('restricts desktop redaction results to settings and numeric counters within retention', async () => {
    const sensitive = 'private-test-data'
    MockMainPreferenceServiceUtils.setPreferenceValue(key, {
      ...DefaultPreferences.default[key],
      retentionDays: 7,
      exemptModelIds: [sensitive]
    })
    redactionEntryService.addWhitelistItem(sensitive)
    redactionEntryService.addRule({
      name: sensitive,
      pattern: sensitive,
      isRegex: false,
      category: 'custom',
      enabled: true
    })
    for (const age of [1, 10])
      redactionAuditService.recordRequestAudit({
        requestId: String(age),
        sessionId: 's',
        sourceType: 'chat',
        sourceName: sensitive,
        providerId: 'p',
        providerName: sensitive,
        modelId: sensitive,
        status: 'clean',
        createdAt: Date.now() - age * 86400000,
        hits: []
      })
    const client = await connectMcpTestClient(() =>
      createAppServer({ sessionId: 'session-1', hostAppTools: [], doctor: false, redaction: true })
    )
    try {
      const status = await client.callTool({ name: 'redaction_status', arguments: {} })
      expect(JSON.stringify(status)).not.toContain(sensitive)
      const summary = status.content[0]
      if (summary.type !== 'text') throw new Error('Expected a text result')
      expect(JSON.parse(summary.text)).toMatchObject({
        whitelistCount: 1,
        customRuleCount: 1,
        exemptModelCount: 1,
        retentionDays: 7,
        localModelReady: false
      })
      const result = await client.callTool({ name: 'redaction_overview', arguments: { days: 30 } })
      expect(JSON.stringify(result)).not.toContain(sensitive)
      const block = result.content[0]
      if (block.type !== 'text') throw new Error('Expected a text result')
      const counts = JSON.parse(block.text)
      expect(counts).toMatchObject({ days: 7, checkedRequestCount: 1 })
      expect(Object.values(counts).every((value) => typeof value === 'number')).toBe(true)
      for (const args of [
        {},
        { layers: {} },
        { enabled: true, whitelist: [] },
        { layers: { unknown: true } },
        { layers: { localModel: true } },
        { retentionDays: 90 }
      ]) {
        expect((await client.callTool({ name: 'redaction_update', arguments: args })).isError).toBe(true)
      }
      expect(preferences.set).not.toHaveBeenCalled()
      vi.spyOn(redactionAuditService, 'getOverviewStats').mockImplementationOnce(() => {
        throw new Error(sensitive)
      })
      const failure = await client.callTool({ name: 'redaction_overview', arguments: {} })
      expect(failure.isError).toBe(true)
      expect(JSON.stringify(failure)).not.toContain(sensitive)
    } finally {
      await client.close()
    }
  })

  async function openRedactionLease(permissionMode: () => 'plan' | 'bypassPermissions') {
    const connection = new AbortController()
    const turn = new AbortController()
    const lease = await acquireLocalAgentMcpLease(
      {
        sessionId: 'session-1',
        agentId: 'agent-1',
        headless: false,
        signal: connection.signal,
        turnSignal: () => turn.signal,
        permissionMode
      },
      (service, input) => service.issueRedactionLease(input)
    )
    if (!lease) throw new Error('Expected a redaction lease')
    const client = new Client({ name: 'redaction', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(lease.url), { requestInit: { headers: { ...lease.headers } } })
    )
    return { lease, client, connection, turn }
  }

  it.each(['connection', 'native turn', 'lease'])(
    'revokes pending redaction consent as soon as the %s closes',
    async (owner) => {
      const { lease, client, connection, turn } = await openRedactionLease(() => 'bypassPermissions')
      try {
        const pending = client.callTool({ name: 'redaction_update', arguments: { enabled: false } }).then(
          (response) => response.isError,
          () => true
        )
        await vi.waitFor(() => expect(present).toHaveBeenCalledTimes(1))
        const [, request] = present.mock.lastCall!
        if (owner === 'connection') connection.abort()
        else if (owner === 'native turn') turn.abort()
        else void lease.dispose()

        // The live message can outlast slow native shutdown. An answer on its old card must already be stale.
        expect(toolApprovalRegistry.dispatch(request.approvalId, { approved: true })).toBeUndefined()
        expect(await pending).toBe(true)
        expect(preferences.set).not.toHaveBeenCalled()
      } finally {
        await client.close()
        await lease.dispose()
      }
    }
  )

  it('requires live Cherry consent on the redaction lease even with browser off and full access', async () => {
    browserEnabled = false
    let plan = false
    const updateSettings = { enabled: false, autoApprove: true }
    mockBuiltinPlugins([], { 'builtin.app': { tools: { mcp: { redaction_update: updateSettings } } } })
    const { lease, client } = await openRedactionLease(() => (plan ? 'plan' : 'bypassPermissions'))
    const patch = { enabled: true, layers: { rules: false } }
    const update = () => client.callTool({ name: 'redaction_update', arguments: patch })
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('redaction_update')
      expect((await update()).isError).toBe(true)
      terminal.fire({ sessionId: 'session-1', boundary: 'turn' } as never)
      updateSettings.enabled = true
      liveMessageId = 'assistant-msg-2'
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
        'redaction_overview',
        'redaction_status',
        'redaction_update'
      ])
      plan = true
      expect((await update()).isError).toBe(true)
      expect(present).not.toHaveBeenCalled()
      plan = false
      for (const answer of ['deny', 'end-turn', 'disabled', 'approve']) {
        present.mockClear()
        const pending = update()
        await vi.waitFor(() => expect(present).toHaveBeenCalledTimes(1))
        const [session, request] = present.mock.lastCall!
        expect(session).toBe('session-1')
        expect(request).toMatchObject({
          toolName: 'mcp__app__redaction_update',
          input: patch,
          presentation: 'message',
          providerMetadata: { cherry: { transport: 'local-mcp-approval' } }
        })
        expect(preferences.set).not.toHaveBeenCalled()
        if (answer === 'end-turn') terminal.fire({ sessionId: 'session-1', boundary: 'completed' } as never)
        else {
          if (answer === 'approve')
            MockMainPreferenceServiceUtils.setPreferenceValue(key, {
              ...DefaultPreferences.default[key],
              exemptProviderIds: ['private-id'],
              layers: { ...DefaultPreferences.default[key].layers, secrets: false }
            })
          if (answer === 'disabled') updateSettings.enabled = false
          toolApprovalRegistry.dispatch(request.approvalId, { approved: answer !== 'deny' })
        }
        const result = await pending
        updateSettings.enabled = true
        expect(Boolean(result.isError)).toBe(answer !== 'approve')
        expect(JSON.stringify(result)).not.toContain('private-id')
      }
      expect(preferences.set).toHaveBeenCalledTimes(1)
      expect(preferences.get(key)).not.toHaveProperty('customRules')
      expect(preferences.get(key)).not.toHaveProperty('whitelist')
      expect(preferences.get(key)).toMatchObject({
        enabled: true,
        layers: { rules: false, secrets: false },
        exemptProviderIds: ['private-id']
      })
      liveMessageId = undefined
      expect((await client.callTool({ name: 'redaction_status', arguments: {} })).isError).toBe(true)
      liveMessageId = 'new'
      mockBuiltinPlugins(['builtin.app'])
      expect((await client.listTools()).tools).toEqual([])
      expect((await update()).isError).toBe(true)
      expect(preferences.set).toHaveBeenCalledTimes(1)
    } finally {
      await client.close()
      await lease.dispose()
    }
    expect(
      (
        await rawHttp(lease.url, {
          headers: { ...lease.headers, 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
        })
      ).status
    ).toBe(401)
  })

  it('requires the host answer for each manual browser request over the leased HTTP endpoint', async () => {
    mockBuiltinPlugins([], { 'builtin.browser': { tools: { mcp: { js: { autoApprove: false } } } } })
    const lease = await bridge.issueBrowserLease({ sessionId: 'session-1', agentId: 'agent-1' })
    const client = new Client({ name: 'manual', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(lease.url), { requestInit: { headers: { ...lease.headers } } })
    )
    try {
      for (const approved of [false, true]) {
        present.mockClear()
        const call = client.callTool({ name: 'js', arguments: { code: '1+1' } })
        await vi.waitFor(() => expect(present).toHaveBeenCalledTimes(1))
        expect(capturedAccess).toBeUndefined()
        const [session, request] = present.mock.lastCall!
        expect(session).toBe('session-1')
        expect(request).toMatchObject({ toolName: 'mcp__automation__js', input: { code: '1+1' } })
        toolApprovalRegistry.dispatch(request.approvalId, { approved })
        const result = await call
        expect(Boolean(result.isError)).toBe(!approved)
      }
      expect(capturedAccess?.browser).toBe(true)
    } finally {
      await client.close()
      await lease.dispose()
    }
  })

  it('enforces Bearer token, Host, Origin, browser-only exposure, read-only propagation, and lease disposal', async () => {
    let readOnly = false
    let browserAllowed = true
    const lease = await bridge.issueBrowserLease({
      sessionId: 'session-1',
      agentId: 'agent-1',
      isBrowserAllowed: () => browserAllowed,
      isReadOnly: () => readOnly
    })
    const url = new URL(lease.url)

    expect(
      (
        await rawHttp(lease.url, {
          headers: { 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
        })
      ).status
    ).toBe(401)

    expect(
      (
        await rawHttp(lease.url, {
          headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
        })
      ).status
    ).toBe(401)

    expect(
      (
        await rawHttp(lease.url, {
          headers: {
            host: `evil.example:${url.port}`,
            authorization: `Bearer ${lease.token}`,
            'content-type': 'application/json'
          },
          body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
        })
      ).status
    ).toBe(403)

    expect(
      (
        await rawHttp(lease.url, {
          headers: {
            origin: 'https://evil.example',
            authorization: `Bearer ${lease.token}`,
            'content-type': 'application/json'
          },
          body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}'
        })
      ).status
    ).toBe(403)

    const client = new Client({ name: 'test-http', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { ...lease.headers } }
    })
    await client.connect(transport)
    try {
      const listed = await client.listTools()
      expect(listed.tools.map((tool) => tool.name)).toEqual(['js', 'reset'])
      const jsTool = listed.tools.find((tool) => tool.name === 'js')
      expect(jsTool?.description).toContain('cherry-browser')
      expect(jsTool?.description).not.toContain('computer.getApp')

      const okResult = await client.callTool({ name: 'js', arguments: { code: '1+1' } })
      expect(okResult.isError).not.toBe(true)
      expect(capturedAccess).toEqual({ browser: true, computer: false, browserReadOnly: false })

      readOnly = true
      await client.callTool({ name: 'js', arguments: { code: 'read' } })
      expect(capturedAccess).toEqual({ browser: true, computer: false, browserReadOnly: true })

      browserAllowed = false
      capturedAccess = undefined
      const denied = await client.callTool({ name: 'js', arguments: { code: 'denied' } })
      expect(denied.isError).toBe(true)
      expect(capturedAccess).toBeUndefined()
      expect((await client.listTools()).tools).toEqual([])

      browserAllowed = true
      liveMessageId = undefined
      const inactiveResult = await client.callTool({ name: 'js', arguments: { code: 'after-turn' } })
      expect(inactiveResult.isError).toBe(true)
    } finally {
      await transport.close().catch(() => {})
    }

    await lease.dispose()
    expect(closeOwnerCalls).toBe(1)

    expect(
      (
        await rawHttp(lease.url, {
          headers: { ...lease.headers, 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
        })
      ).status
    ).toBe(401)
  })

  it.each(['auto', 'pinned'])('supports %s modern MCP negotiation through the ACP stdio shim', async (mode) => {
    const lease = await bridge.issueBrowserLease({ sessionId: 'session-1', agentId: 'agent-1' })
    const { command, args, env } = buildStdioHttpMcpShimConfig(lease.url, lease.token)
    const client = new Client(
      { name: 'acp-test', version: '1.0.0' },
      { versionNegotiation: { mode: mode === 'auto' ? 'auto' : { pin: '2026-07-28' } } }
    )
    try {
      await client.connect(
        new StdioClientTransport({
          command,
          args,
          env: Object.fromEntries(env.map(({ name, value }) => [name, value]))
        })
      )
      expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['js', 'reset'])
      const result = await client.callTool({ name: 'js', arguments: { code: 'via-shim' } })
      expect(result.content).toEqual([{ type: 'text', text: 'ran:via-shim' }])
    } finally {
      await client.close()
      await lease.dispose()
    }
  })

  it('relays MCP JSON-RPC through stdioHttpMcpShim without exposing tokens in argv', async () => {
    const lease = await bridge.issueBrowserLease({
      sessionId: 'session-1',
      agentId: 'agent-1'
    })
    const shim = startShim(lease.url, lease.token)
    expect(shim.config.args.join(' ')).not.toContain(lease.token)
    expect(shim.config.env).toEqual(
      expect.arrayContaining([
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'CHERRY_MCP_URL', value: lease.url },
        { name: 'CHERRY_MCP_TOKEN', value: lease.token }
      ])
    )

    try {
      await initializeShim(shim)
      shim.send({ id: 2, method: 'tools/list' })
      await vi.waitFor(() => expect(shim.received.some((msg) => msg.id === 2)).toBe(true))

      const toolsResponse = shim.received.find((msg) => msg.id === 2) as {
        result?: { tools?: Array<{ name: string }> }
      }
      expect(toolsResponse.result?.tools?.map((t) => t.name)).toEqual(['js', 'reset'])

      shim.send({ id: 3, method: 'tools/call', params: { name: 'js', arguments: { code: 'via-shim' } } })
      await vi.waitFor(() => expect(shim.received.some((msg) => msg.id === 3)).toBe(true))
      const callResponse = shim.received.find((msg) => msg.id === 3) as {
        result?: { content?: Array<{ type: string; text: string }> }
      }
      expect(callResponse.result?.content).toEqual([{ type: 'text', text: 'ran:via-shim' }])
    } finally {
      shim.stop()
      await lease.dispose()
    }
  })

  it('serves later requests during a long tool call and cancels it through the shim', async () => {
    const lease = await bridge.issueBrowserLease({ sessionId: 'session-1', agentId: 'agent-1' })
    const shim = startShim(lease.url, lease.token)

    try {
      await initializeShim(shim)
      shim.send({ id: 3, method: 'tools/call', params: { name: 'js', arguments: { code: 'block' } } })
      await vi.waitFor(() => expect(blockingCall.started).toBe(true))

      shim.send({ id: 4, method: 'tools/list' })
      await vi.waitFor(() => expect(shim.received.some((msg) => msg.id === 4)).toBe(true))

      shim.send({ method: 'notifications/cancelled', params: { requestId: 3, reason: 'user stopped' } })
      await vi.waitFor(() => expect(blockingCall.aborted).toBe(true))

      shim.send({ id: 5, method: 'tools/list' })
      await vi.waitFor(() => expect(shim.received.some((msg) => msg.id === 5)).toBe(true))
      expect(shim.received.some((msg) => msg.id === 3)).toBe(false)
    } finally {
      shim.stop()
      await lease.dispose()
    }
  })

  it('cancels an in-flight modern (2026-07-28) tool call when the HTTP client disconnects', async () => {
    const lease = await bridge.issueBrowserLease({ sessionId: 'session-1', agentId: 'agent-1' })
    const url = new URL(lease.url)
    const client = new Client(
      { name: 'test-http-cancel', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { ...lease.headers } }
    })

    try {
      await client.connect(transport)
      const pendingCall = client.callTool({ name: 'js', arguments: { code: 'block' } }).catch(() => undefined)
      await vi.waitFor(() => expect(blockingCall.started).toBe(true))

      await transport.close()
      await vi.waitFor(() => expect(blockingCall.aborted).toBe(true))
      await pendingCall

      const followUpClient = new Client(
        { name: 'test-http-followup', version: '1.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } }
      )
      const followUpTransport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { ...lease.headers } }
      })
      try {
        await followUpClient.connect(followUpTransport)
        const result = await followUpClient.callTool({ name: 'js', arguments: { code: 'after-cancel' } })
        expect(result.isError).not.toBe(true)
      } finally {
        await followUpTransport.close().catch(() => {})
      }
    } finally {
      await transport.close().catch(() => {})
      await lease.dispose()
    }
  })

  it('aborts an in-flight modern (2026-07-28) tool call when its HTTP request aborts before response headers', async () => {
    const lease = await bridge.issueBrowserLease({ sessionId: 'session-1', agentId: 'agent-1' })
    const url = new URL(lease.url)
    let callAbort: AbortController | undefined
    const client = new Client(
      { name: 'test-http-abort', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    )
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { ...lease.headers } },
      fetch: (input, init) => {
        const body = typeof init?.body === 'string' ? init.body : ''
        if (!body.includes('"code":"block"')) return globalThis.fetch(input, init)
        callAbort = new AbortController()
        const signal = init?.signal ? AbortSignal.any([init.signal, callAbort.signal]) : callAbort.signal
        return globalThis.fetch(input, { ...init, signal })
      }
    })

    try {
      await client.connect(transport)
      const pendingCall = client.callTool({ name: 'js', arguments: { code: 'block' } }).catch(() => undefined)

      await vi.waitFor(() => expect(blockingCall.started).toBe(true))
      callAbort!.abort()
      await vi.waitFor(() => expect(blockingCall.aborted).toBe(true))
      await pendingCall

      const nextResult = await client.callTool({ name: 'js', arguments: { code: 'after-abort' } })
      expect(nextResult.isError).not.toBe(true)
    } finally {
      await transport.close().catch(() => {})
      await lease.dispose()
    }
  })

  it('serves multiple concurrent custom MCP server leases with independent tokens and disposal', async () => {
    const disposed: string[] = []
    const makeServer = (name: string, toolName: string, reply: string) => {
      const server = new McpServer({ name, version: '1.0.0' })
      server.registerTool(toolName, { description: `Run ${name}` }, async () => ({
        content: [{ type: 'text', text: reply }]
      }))
      return server
    }

    const alpha = await bridge.issueServerLease({
      name: 'cherry_alpha',
      createServer: () => makeServer('cherry_alpha', 'ping_alpha', 'pong-alpha'),
      onDispose: () => {
        disposed.push('alpha')
      }
    })
    const beta = await bridge.issueServerLease({
      name: 'cherry_beta',
      createServer: () => makeServer('cherry_beta', 'ping_beta', 'pong-beta'),
      onDispose: () => {
        disposed.push('beta')
      }
    })

    expect(alpha.token).not.toBe(beta.token)
    expect(alpha.url).not.toBe(beta.url)

    const clientA = new Client({ name: 'client-a', version: '1.0.0' })
    const clientB = new Client({ name: 'client-b', version: '1.0.0' })
    await clientA.connect(
      new StreamableHTTPClientTransport(new URL(alpha.url), { requestInit: { headers: { ...alpha.headers } } })
    )
    await clientB.connect(
      new StreamableHTTPClientTransport(new URL(beta.url), { requestInit: { headers: { ...beta.headers } } })
    )
    try {
      expect((await clientA.listTools()).tools.map((tool) => tool.name)).toEqual(['ping_alpha'])
      expect((await clientB.listTools()).tools.map((tool) => tool.name)).toEqual(['ping_beta'])
      expect((await clientA.callTool({ name: 'ping_alpha', arguments: {} })).content).toEqual([
        { type: 'text', text: 'pong-alpha' }
      ])
      expect((await clientB.callTool({ name: 'ping_beta', arguments: {} })).content).toEqual([
        { type: 'text', text: 'pong-beta' }
      ])
      expect(
        (
          await rawHttp(alpha.url, {
            headers: { ...beta.headers, 'content-type': 'application/json' },
            body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
          })
        ).status
      ).toBe(401)
    } finally {
      await clientA.close().catch(() => {})
      await clientB.close().catch(() => {})
      await alpha.dispose()
    }

    expect(disposed).toEqual(['alpha'])
    expect(
      (
        await rawHttp(alpha.url, {
          headers: { ...alpha.headers, 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
        })
      ).status
    ).toBe(401)
    expect(
      (
        await rawHttp(beta.url, {
          headers: { ...beta.headers, 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":3,"method":"initialize"}'
        })
      ).status
    ).not.toBe(401)

    await beta.dispose()
    expect(disposed).toEqual(['alpha', 'beta'])
  })
})
