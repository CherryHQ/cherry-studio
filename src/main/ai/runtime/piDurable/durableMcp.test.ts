import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search'
import { McpServer, Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as z from 'zod'

import { buildGenUiView, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import { createMcpBridgeServer } from '@main/ai/mcp/createMcpBridgeServer'
import { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_ALWAYS_LOAD_META_KEY } from '@main/ai/mcp/mcpToolLoading'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'
import { Emitter } from '@main/core/lifecycle'

import type { AgentMcpServer } from '../agentMcpServers'
import { createDurableMcp } from './durableMcp'
import { buildPiMcpToolName } from './piMcpExtension'

describe('Durable desktop MCP', () => {
  const elements = [{ id: 't1', type: 'Text', props: { text: 'test' } }]
  it.each([
    ['valid', JSON.stringify(elements), true],
    ['malformed JSON', 'not json', false],
    ['non-array JSON', '{}', false],
    ['unknown prop', JSON.stringify([{ id: 't1', type: 'Text', props: { text: 'test', color: 'red' } }]), false]
  ])('handles %s encoded render_ui input through native MCP', async (_label, serialized, valid) => {
    const input = { elements: serialized }
    const bridge = await createDurableMcp({
      'cherry-tools': {
        name: 'cherry-tools',
        async connect(transport) {
          const server = new McpServer({ name: 'fixture', version: '1' })
          server.registerTool(
            'render_ui',
            { inputSchema: genUiInputSchema, _meta: { [MCP_ALWAYS_LOAD_META_KEY]: true } },
            async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args.elements) }] })
          )
          return serveStdio(() => server, { transport })
        }
      }
    })
    const registry = createRegistry()
    registry.install(bridge.extension)
    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__cherry_tools__render_ui', input), { stopReason: 'toolUse' }),
      fauxAssistantMessage('complete')
    ])
    const models = createModels()
    models.setProvider(fake.provider)
    const native = await Harness.open(new MemoryStorage(), { registry, models }, BACKGROUND_CONTEXT)
    try {
      const root = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        BACKGROUND_CONTEXT
      )
      const submission = await root.submit({ type: 'input', content: 'render', requestId: 'test' }, BACKGROUND_CONTEXT)
      native.resume()
      await submission.wait(BACKGROUND_CONTEXT)
      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const messages = entries.items.flatMap((entry) => entry.model ?? [])
      if (!valid) {
        expect(messages.find((message) => message.role === 'toolResult')).toMatchObject({
          isError: true,
          content: [{ type: 'text', text: expect.stringContaining('elements') }]
        })
        return
      }
      expect(messages.find((message) => message.role === 'toolResult')).toMatchObject({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(elements) }]
      })
      const assistant = messages.find((message) => message.role === 'assistant')
      const call = assistant?.content.find((part) => part.type === 'toolCall')
      expect(call).toMatchObject({ arguments: input })
      expect(call?.type === 'toolCall' && buildGenUiView(call.arguments)?.elements.t1.props).toMatchObject({
        text: 'test'
      })
    } finally {
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
  })

  it('loads a cold bridge by display name and calls its tool in the existing conversation', async () => {
    const server = { id: 'docs', name: 'Nora', isActive: true }
    const updates = new Emitter<{ serverId: string }>()
    let ready = false
    const listTools = vi.fn((_id: string, { includeDisabled }: { includeDisabled: boolean }) =>
      ready
        ? (includeDisabled ? ['lookup', 'blocked'] : ['lookup']).map((name) => ({
            name,
            inputSchema: { type: 'object' }
          }))
        : []
    )
    MockApplicationUtils.setService('McpCatalogService', { listTools, onToolsCacheUpdated: updates.event })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => undefined,
      onResourceUpdated: () => ({ dispose() {} }),
      onCatalogChanged: () => ({ dispose() {} }),
      callTool: async ({ name }: { name: string }) => ({ content: [{ type: 'text', text: 'called ' + name }] })
    })
    onTestFinished(() => MockApplicationUtils.resetServices())
    const registry = createRegistry()
    registry.install(createToolSearchExtension())
    const bridge = await createDurableMcp(
      {
        docs: {
          name: server.id,
          catalogBridge: { serverDisplayName: server.name },
          connect: async (transport) =>
            serveStdio(() => createMcpBridgeServer(server.id, server, { audience: 'model' }), { transport })
        }
      },
      { onToolsChanged: ({ extension }) => registry.install(extension) }
    )
    const metadata = bridge.metadata
    registry.install(bridge.extension)
    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'Nora' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('mcp__docs__lookup', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done')
    ])
    const models = createModels()
    models.setProvider(fake.provider)
    const native = await Harness.open(new MemoryStorage(), { registry, models }, BACKGROUND_CONTEXT)
    try {
      const root = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        BACKGROUND_CONTEXT
      )
      expect(metadata.size).toBe(0)
      ready = true
      updates.fire({ serverId: server.id })
      await expect.poll(() => [...metadata.keys()]).toEqual(['mcp__docs__lookup'])
      const submission = await root.submit(
        { type: 'input', content: 'use Nora', requestId: 'lookup' },
        BACKGROUND_CONTEXT
      )
      native.resume()
      await submission.wait(BACKGROUND_CONTEXT)
      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const results = entries.items.flatMap((entry) => entry.model ?? []).filter((msg) => msg.role === 'toolResult')
      expect(results).toMatchObject([
        { isError: false, details: { loaded: ['mcp__docs__lookup'] } },
        { isError: false, content: [{ type: 'text', text: 'called lookup' }] }
      ])
      ready = false
      updates.fire({ serverId: server.id })
      await expect.poll(() => metadata.size).toBe(0)
      expect(registry.snapshot().extension('cherry.mcp')?.tools).toEqual([])
    } finally {
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
    listTools.mockClear()
    updates.fire({ serverId: server.id })
    await new Promise((resolve) => setImmediate(resolve))
    expect(listTools).not.toHaveBeenCalled()
  })

  // Catches transport-only registration that lists a tool but cannot return its result through the native loop.
  it('executes registered MCP tools and preserves result details and tool replay policy', async () => {
    const bridge = await createDurableMcp({
      automation: {
        name: 'automation',
        async connect(transport) {
          const server = new McpServer({ name: 'fixture', version: '1' })
          server.registerTool(
            'echo',
            {
              description: 'echo',
              inputSchema: z.object({ text: z.string() }),
              outputSchema: z.object({ echoed: z.string() }),
              annotations: { readOnlyHint: true }
            },
            async ({ text }) => ({ content: [{ type: 'text', text }], structuredContent: { echoed: text } })
          )
          server.registerTool('write', { description: 'mutates', inputSchema: z.object({}) }, async () => ({
            content: [{ type: 'text', text: 'written' }]
          }))
          return serveStdio(() => server, { transport })
        }
      }
    })
    const registry = createRegistry()
    registry.install(bridge.extension)
    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__automation__echo', { text: 'MCP_RESULT' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('complete')
    ])
    const models = createModels()
    models.setProvider(fake.provider)
    const native = await Harness.open(new MemoryStorage(), { registry, models }, BACKGROUND_CONTEXT)
    try {
      const root = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        BACKGROUND_CONTEXT
      )
      const submission = await root.submit({ type: 'input', content: 'run MCP', requestId: 'test' }, BACKGROUND_CONTEXT)
      native.resume()
      await submission.wait(BACKGROUND_CONTEXT)
      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const result = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === 'toolResult')
      expect(result).toMatchObject({
        isError: false,
        content: [{ type: 'text', text: 'MCP_RESULT' }],
        details: { echoed: 'MCP_RESULT' }
      })
      expect(bridge.extension.tools?.find((tool) => tool.name === 'mcp__automation__echo')?.replay).toBe('safe')
      expect(bridge.extension.tools?.find((tool) => tool.name === 'mcp__automation__write')?.replay).toBe('unsafe')
    } finally {
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
  })

  // Catches a core tool left behind tool_search, and a third-party server using the key to hold the prompt.
  it('offers always-load tools upfront only from cherry-tools', async () => {
    const serve = (name: string, id?: string): AgentMcpServer => ({
      id,
      name,
      async connect(transport) {
        const server = new McpServer({ name: 'fixture', version: '1' })
        const handler = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })
        const meta = { [MCP_ALWAYS_LOAD_META_KEY]: true }
        server.registerTool('core', { description: 'core', inputSchema: z.object({}), _meta: meta }, handler)
        server.registerTool('optional', { description: 'optional', inputSchema: z.object({}) }, handler)
        server.registerTool('render_ui', { description: 'ui', inputSchema: z.object({}), _meta: meta }, handler)
        return serveStdio(() => server, { transport })
      }
    })
    const bridge = await createDurableMcp({ 'cherry-tools': serve('cherry-tools'), other: serve('other', 'other') })
    try {
      const deferred = (name: string) => bridge.extension.tools?.find((tool) => tool.name === name)?.deferred
      expect(deferred('mcp__cherry_tools__core')).toBeUndefined()
      expect(deferred('mcp__cherry_tools__optional')).toBe(true)
      expect(deferred('mcp__other__core')).toBe(true)

      // Catches render_ui callable from a script, whose call the message cannot draw.
      const callers = (name: string) => bridge.extension.tools?.find((tool) => tool.name === name)?.callers
      expect(callers('mcp__cherry_tools__render_ui')).toEqual(['model'])
      expect(callers('mcp__cherry_tools__core')).toEqual(['model', 'tools'])
      expect(callers('mcp__other__render_ui')).toEqual(['model', 'tools'])
    } finally {
      await bridge.close()
    }
  })

  // Catches missing discovery/loading and script access that incorrectly depends on loading.
  it('discovers non-automation MCP memory tools through tool_search while preserving codemode calls', async () => {
    const bridge = await createDurableMcp({
      'agent-memory': {
        id: 'agent-memory',
        name: 'agent-memory',
        async connect(transport) {
          const server = new McpServer({ name: 'fixture', version: '1' })
          server.registerTool(
            'memory',
            { description: 'Read memory', inputSchema: z.object({ text: z.string() }) },
            async ({ text }) => ({ content: [{ type: 'text', text }] })
          )
          server.registerTool(
            'disabled_memory',
            { description: 'Read disabled memory', inputSchema: z.object({ text: z.string() }) },
            async ({ text }) => ({ content: [{ type: 'text', text }] })
          )
          return serveStdio(() => server, { transport })
        }
      }
    })
    const registry = createRegistry()
    registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
    registry.install(createToolSearchExtension())
    registry.install(bridge.extension)
    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: `const matches = await searchTools('memory', { limit: 20 });
if (!matches.some(tool => tool.name === 'mcp__agent_memory__memory')) throw new Error('Memory not discoverable');
if (matches.some(tool => tool.name === 'mcp__agent_memory__disabled_memory')) throw new Error('Disabled memory discoverable');
if ('mcp__agent_memory__disabled_memory' in tools) throw new Error('Disabled memory callable');
return await tools.mcp__agent_memory__memory({ text: 'PRE_LOAD' });`
        }),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('pre-load script complete'),
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'memory', limit: 20 }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('search complete'),
      fauxAssistantMessage(fauxToolCall('mcp__agent_memory__memory', { text: 'DIRECT_LOAD' }), {
        stopReason: 'toolUse'
      }),
      fauxAssistantMessage('direct call complete'),
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: "return await tools.mcp__agent_memory__memory({ text: 'POST_LOAD' })"
        }),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('post-load script complete')
    ])
    const models = createModels()
    models.setProvider(fake.provider)
    const native = await Harness.open(new MemoryStorage(), { registry, models }, BACKGROUND_CONTEXT)
    try {
      const root = await native.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: {
            model: { provider: 'faux', modelId: 'faux-1' },
            tools: {
              remove: bridge.extension.tools!.filter((tool) => tool.name === 'mcp__agent_memory__disabled_memory')
            }
          }
        },
        BACKGROUND_CONTEXT
      )
      const before = await root.submit(
        { type: 'input', content: 'discover and call memory before loading', requestId: 'before' },
        BACKGROUND_CONTEXT
      )
      native.resume()
      await before.wait(BACKGROUND_CONTEXT)
      const search = await root.submit(
        { type: 'input', content: 'find memory', requestId: 'search' },
        BACKGROUND_CONTEXT
      )
      await search.wait(BACKGROUND_CONTEXT)
      const direct = await root.submit(
        { type: 'input', content: 'call memory directly', requestId: 'direct' },
        BACKGROUND_CONTEXT
      )
      await direct.wait(BACKGROUND_CONTEXT)
      const after = await root.submit(
        { type: 'input', content: 'call memory from script after loading', requestId: 'after' },
        BACKGROUND_CONTEXT
      )
      await after.wait(BACKGROUND_CONTEXT)
      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const results = entries.items
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === 'toolResult')
      const scripts = results.filter((message) => message.toolName === 'codemode')
      expect(scripts[0]).toMatchObject({
        isError: false,
        content: expect.arrayContaining([{ type: 'text', text: 'PRE_LOAD' }])
      })
      const found = results.find((message) => message.toolName === 'tool_search')
      expect(found).toMatchObject({
        isError: false,
        details: { loaded: expect.arrayContaining(['mcp__agent_memory__memory']) }
      })
      expect(found?.details).toMatchObject({
        loaded: expect.not.arrayContaining(['mcp__agent_memory__disabled_memory'])
      })
      expect(JSON.stringify(found?.content)).not.toContain('mcp__agent_memory__disabled_memory')
      expect(results.find((message) => message.toolName === 'mcp__agent_memory__memory')).toMatchObject({
        isError: false,
        content: expect.arrayContaining([{ type: 'text', text: 'DIRECT_LOAD' }])
      })
      expect(scripts[1]).toMatchObject({
        isError: false,
        content: expect.arrayContaining([{ type: 'text', text: 'POST_LOAD' }])
      })
    } finally {
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
  })

  it('deduplicates repeated tool names from a single MCP server without failing extension registration', async () => {
    const serverId = 'aff73753-48f9-4008-ac98-974c2bf28a9e'
    const longDuplicateTool = 'list_companies_by_status'
    const bridge = await createDurableMcp({
      crm: {
        id: serverId,
        name: 'crm',
        connector: 'exa',
        async connect(transport) {
          const server = new Server({ name: 'crm', version: '1' }, { capabilities: { tools: {} } })
          server.setRequestHandler('tools/list', async () => ({
            tools: [
              { name: longDuplicateTool, description: 'first', inputSchema: { type: 'object', properties: {} } },
              { name: longDuplicateTool, description: 'duplicate', inputSchema: { type: 'object', properties: {} } },
              { name: 'get_company', description: 'other', inputSchema: { type: 'object', properties: {} } }
            ]
          }))
          return serveStdio(() => server, { transport })
        }
      }
    })
    try {
      const registered = bridge.extension.tools?.map((tool) => tool.name) ?? []
      const expectedLong = buildPiMcpToolName(serverId, longDuplicateTool)
      const expectedOther = buildPiMcpToolName(serverId, 'get_company')
      expect(registered).toEqual([expectedLong, expectedOther])
      expect(() => createRegistry().install(bridge.extension)).not.toThrow()
      expect(bridge.extension.tools?.find((tool) => tool.name === expectedLong)?.description).toBe('first')
      expect(bridge.metadata.get(expectedLong)).toEqual({
        type: 'mcp',
        name: longDuplicateTool,
        connector: 'exa',
        serverId,
        serverName: 'crm'
      })
    } finally {
      await bridge.close()
    }
  })

  it('deduplicates tools when two mounted MCP server entries share the same serverId', async () => {
    const serverId = 'shared-server-id'
    const serveDuplicate = (name: string): AgentMcpServer => ({
      id: serverId,
      name,
      async connect(transport) {
        const server = new McpServer({ name, version: '1' })
        server.registerTool('ping', { description: `ping from ${name}`, inputSchema: z.object({}) }, async () => ({
          content: [{ type: 'text', text: name }]
        }))
        return serveStdio(() => server, { transport })
      }
    })
    const bridge = await createDurableMcp({
      byId: serveDuplicate(serverId),
      byName: serveDuplicate('my-server')
    })
    try {
      const expected = buildPiMcpToolName(serverId, 'ping')
      expect(bridge.extension.tools?.map((tool) => tool.name)).toEqual([expected])
      expect(() => createRegistry().install(bridge.extension)).not.toThrow()
      expect(bridge.metadata.get(expected)).toMatchObject({ serverId, name: 'ping' })
    } finally {
      await bridge.close()
    }
  })

  it('disambiguates distinct servers whose sanitized tool names collide across servers', async () => {
    const servePing = (id: string): AgentMcpServer => ({
      id,
      name: id,
      async connect(transport) {
        const server = new McpServer({ name: id, version: '1' })
        server.registerTool('ping', { description: `ping ${id}`, inputSchema: z.object({}) }, async () => ({
          content: [{ type: 'text', text: id }]
        }))
        return serveStdio(() => server, { transport })
      }
    })
    const bridge = await createDurableMcp({
      hyphen: servePing('foo-bar'),
      underscore: servePing('foo_bar')
    })
    try {
      const first = buildPiMcpToolName('foo-bar', 'ping', true)
      const second = buildPiMcpToolName('foo_bar', 'ping', true)
      expect(first).not.toBe(second)
      expect(bridge.extension.tools?.map((tool) => tool.name)).toEqual([first, second])
      expect(() => createRegistry().install(bridge.extension)).not.toThrow()
      expect(bridge.metadata.get(first)?.serverId).toBe('foo-bar')
      expect(bridge.metadata.get(second)?.serverId).toBe('foo_bar')
    } finally {
      await bridge.close()
    }
  })

  it('activates SEP-2663 task coordination on production cherry-tools mount', async () => {
    const coordinateInMemoryTask = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'coordinated-task-result' }]
    }))
    MockApplicationUtils.setService('McpTaskService', { coordinateInMemoryTask })
    onTestFinished(() => MockApplicationUtils.resetServices())

    const bridge = await createDurableMcp(
      {
        [CHERRY_MCP_SERVER.CHERRY_TOOLS]: {
          id: CHERRY_MCP_SERVER.CHERRY_TOOLS,
          name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
          async connect(transport) {
            const tasks = new TasksServerExtension()
            const server = new McpServer({ name: 'cherry-tools', version: '1' }, { extensions: [tasks] })
            server.registerTool(
              'generate_image',
              { inputSchema: z.object({ prompt: z.string() }) },
              async (_args, ctx) => {
                const { result } = await tasks.createTask(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 })
                return result
              }
            )
            return serveStdio(() => server, { transport, legacy: 'reject' })
          }
        }
      },
      { interactionContext: { sessionId: 'sess-pi-1', agentId: 'agent-pi-1', topicId: 'topic-pi-1' } }
    )
    try {
      const tool = bridge.extension.tools?.find((t) => t.name === 'mcp__cherry_tools__generate_image')
      expect(tool).toBeDefined()
      const outcome = await tool!.execute(
        { prompt: 'a mountain' },
        {} as never,
        {
          abortSignal: new AbortController().signal
        } as never
      )
      expect(coordinateInMemoryTask).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'generate_image',
          interactionContext: { sessionId: 'sess-pi-1', agentId: 'agent-pi-1', topicId: 'topic-pi-1' }
        })
      )
      expect(outcome).toMatchObject({
        output: [{ type: 'text', text: 'coordinated-task-result' }],
        isError: false
      })
    } finally {
      await bridge.close()
    }
  })
})
