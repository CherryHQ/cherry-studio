import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { Emitter } from '@main/core/lifecycle'
import type { AutomationAccess } from '@main/services/automation'

import { createAutomationReplServer } from '../automationRepl'

describe.each(['modern', 'legacy'] as const)('Automation MCP output (%s)', (era) => {
  const dbh = setupTestDatabase()
  let client: Client
  let server: McpServer
  let handle: StdioServerHandle
  let output: CallToolResult
  let terminal: Emitter<{ sessionId: string; boundary: string }>
  let live: string
  let currentAccess: () => AutomationAccess
  const enabled = new Set<string>()
  let trace: AutomationAccess['traceOperation']
  const recordComputerOperation = vi.fn()
  let idle: Emitter<never>

  beforeEach(async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Workspace', path: '/test/workspace', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session', agentId: 'agent', workspaceId: 'workspace', name: 'Task', orderKey: 'a0' })
      .run()
    live = 'message'
    trace = undefined
    enabled.clear()
    enabled.add('app.computer_use.agent_control.enabled')
    recordComputerOperation.mockClear()
    terminal = new Emitter()
    idle = new Emitter()
    const get = application.getContainer().get.bind(application.getContainer())
    vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'PreferenceService') return { get: (key: string) => enabled.has(key) }
      if (name === 'AiStreamManager') return { recordComputerOperation }
      if (name === 'AutomationReplService')
        return {
          beginRun: (_owner: unknown, _id: string, access: () => AutomationAccess) => {
            currentAccess = access
            trace = access().traceOperation
            return { execute: async () => output, reset: async () => output, finish: async () => {} }
          },
          close: async () => {}
        }
      if (name === 'AgentSessionRuntimeService')
        return {
          getMcpInteractionHost: () => ({ windowId: 'window' }),
          getLiveAssistantMessageId: () => live,
          onTurnTerminal: terminal.event,
          onRuntimeIdle: idle.event
        }
      return get(name as Parameters<typeof get>[0])
    }) as typeof application.get)
    server = createAutomationReplServer('session', 'agent')
    client = new Client(
      { name: 'test', version: '1.0.0' },
      { versionNegotiation: { mode: era === 'legacy' ? 'legacy' : { pin: '2026-07-28' } } }
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    handle = serveStdio(() => server, { transport: serverTransport })
    await client.connect(clientTransport)
  })

  afterEach(async () => {
    await server?.close()
    await client?.close()
    await handle?.close()
    terminal?.dispose()
    idle?.dispose()
    vi.restoreAllMocks()
  })

  it('routes retained operations to the new reply after a row roll and drops late events after finish', async () => {
    output = { content: [] }
    await client.callTool({ name: 'js', arguments: { code: '1' } })
    const retained = trace!
    terminal.fire({ sessionId: 'session', boundary: 'row-roll' })
    live = 'successor'
    const fields = { operation: 'getAXState', status: 'completed' }
    retained('message', fields)
    expect(recordComputerOperation).toHaveBeenCalledWith('agent-session:session', 'successor', fields)

    terminal.fire({ sessionId: 'session', boundary: 'turn' })
    live = 'unrelated'
    await client.callTool({ name: 'js', arguments: { code: '2' } })
    retained('message', fields)
    expect(recordComputerOperation).toHaveBeenCalledTimes(1)
  })

  it('allows reset to release leases after disabling js on the only active surface', async () => {
    output = { content: [{ type: 'text', text: 'cleared' }] }
    enabled.clear()
    enabled.add('app.browser.agent_control.enabled')
    mockBuiltinPlugins([], { 'builtin.browser': { tools: { mcp: { js: { enabled: false } } } } })
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['reset'])
    expect((await client.callTool({ name: 'js', arguments: { code: '1' } })).isError).toBe(true)
    expect((await client.callTool({ name: 'reset', arguments: {} })).content).toEqual(output.content)
    expect(currentAccess().browser).toBe(false)
  })

  it('withdraws one plugin surface from a live REPL without disabling its peer', async () => {
    output = { content: [] }
    enabled.add('app.browser.agent_control.enabled')
    await client.callTool({ name: 'js', arguments: { code: '1' } })
    const reset = { enabled: true }
    mockBuiltinPlugins([], {
      'builtin.computer-use': { tools: { mcp: { js: { enabled: false }, reset: { enabled: false } } } },
      'builtin.browser': { tools: { mcp: { reset } } }
    })
    expect(currentAccess()).toMatchObject({ browser: true, computer: false })
    reset.enabled = false
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['js'])
    expect((await client.callTool({ name: 'reset', arguments: {} })).isError).toBe(true)
  })

  it('revokes each automation surface on a retained run without granting the other one', async () => {
    output = { content: [] }
    await client.callTool({ name: 'js', arguments: { code: '1' } })
    expect(currentAccess()).toMatchObject({ browser: false, computer: true })
    enabled.delete('app.computer_use.agent_control.enabled')
    expect(currentAccess()).toMatchObject({ browser: false, computer: false })
    enabled.add('app.browser.agent_control.enabled')
    expect(currentAccess()).toMatchObject({ browser: true, computer: false })
    enabled.delete('app.browser.agent_control.enabled')
    expect(currentAccess()).toMatchObject({ browser: false, computer: false })
  })

  it('advertises only the enabled surface over MCP before the first tool call', async () => {
    const tools = await client.listTools()
    const description = tools.tools.find((tool) => tool.name === 'js')?.description
    expect(description).toContain('cherry-computer')
    expect(description).not.toContain('cherry-browser')
  })

  it.each([false, true])(
    'preserves observation text and images without metadata shadowing (isError=%s)',
    async (isError) => {
      output = {
        content: [
          { type: 'text', text: '# Computer automation\nUse app.getAXState() to observe.' },
          { type: 'text', text: 'OBSERVATION calculator-1\nAXStaticText value="635.125"' },
          { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png', annotations: { audience: ['assistant'] } },
          { type: 'text', text: 'REPL_CONTEXT {"state":"retained"}', annotations: { audience: ['assistant'] } },
          { type: 'text', text: 'EXECUTION {"events":[]}', annotations: { audience: ['assistant'] } }
        ],
        structuredContent: { replContext: { state: 'retained' }, execution: { events: [] } },
        isError
      }
      const result = await client.callTool({ name: 'js', arguments: { code: 'await app.getAXState()' } })

      expect(result.content).toEqual(output.content)
      expect(result.isError).toBe(isError)
      expect(result.structuredContent).toBeUndefined()
      expect(output.structuredContent).toEqual({ replContext: { state: 'retained' }, execution: { events: [] } })
    }
  )

  it('delivers reset feedback without structured metadata replacing the text', async () => {
    output = {
      content: [
        { type: 'text', text: 'Automation REPL reset.' },
        { type: 'text', text: 'REPL_CONTEXT {"state":"cleared"}', annotations: { audience: ['assistant'] } }
      ],
      structuredContent: { replContext: { state: 'cleared' } }
    }
    const result = await client.callTool({ name: 'reset', arguments: {} })

    expect(result.content).toEqual(output.content)
    expect(result.structuredContent).toBeUndefined()
    expect(result.isError).not.toBe(true)
  })

  it('derives computerApproval.bypass and plan-mode restrictions from live runtime permissionMode()', async () => {
    enabled.add('app.browser.agent_control.enabled')
    enabled.add('app.computer_use.agent_control.enabled')
    let mode: 'default' | 'plan' | 'bypassPermissions' = 'default'
    const dynamicServer = createAutomationReplServer('session', 'agent', {
      skipApproval: true,
      permissionMode: () => mode
    })
    const dynamicClient = new Client(
      { name: 'dynamic-test', version: '1.0.0' },
      { versionNegotiation: { mode: era === 'legacy' ? 'legacy' : { pin: '2026-07-28' } } }
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const dynamicHandle = serveStdio(() => dynamicServer, { transport: serverTransport })
    await dynamicClient.connect(clientTransport)
    try {
      output = { content: [{ type: 'text', text: 'ok' }] }
      await dynamicClient.callTool({ name: 'js', arguments: { code: '1' } })
      expect(currentAccess()).toMatchObject({
        browser: true,
        computer: true,
        computerApproval: { bypass: false, windowId: 'window' }
      })

      mode = 'bypassPermissions'
      expect(currentAccess()).toMatchObject({
        browser: true,
        computer: true,
        computerApproval: { bypass: true, windowId: 'window' }
      })

      mode = 'plan'
      expect(currentAccess()).toEqual({
        browser: true,
        computer: false,
        browserReadOnly: true
      })
    } finally {
      await dynamicServer.close()
      await dynamicClient.close()
      await dynamicHandle.close()
    }
  })
})
