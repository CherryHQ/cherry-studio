import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search'
import { McpServer, Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { checkApprovalTrace } from '@test-helpers/approvalTrace'
import { fixtureGate, piMcpApproval } from '@test-helpers/piMcpApproval'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as z from 'zod'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { buildGenUiView, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_ALWAYS_LOAD_META_KEY } from '@main/ai/mcp/mcpToolLoading'
import * as access from '@main/ai/toolApproval/mcpAccess'
import type { PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { AgentMcpServer } from '../agentMcpServers'
import { createMountedServerNameClaimer } from '../mountedServerNames'
import { createDurableMcp } from './durableMcp'
import { buildPiMcpToolName } from './piMcpExtension'

function fixture(bridge: Awaited<ReturnType<typeof createDurableMcp>>): PiApprovalContext {
  const spy = vi.spyOn(access, 'sessionToolAccess').mockReturnValue({ enabled: true, approval: 'auto' })
  onTestFinished(() => spy.mockRestore())
  return {
    sessionId: 'fixture',
    workspacePath: '/tmp',
    agentDataPath: '/tmp',
    additionalReadOnlyRoots: [],
    getPermissionMode: () => 'default',
    getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
    isDisabled: () => false,
    mcp: bridge.metadata,
    mountedServers: new Set([...bridge.metadata.values()].map((tool) => tool.serverId))
  }
}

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
      'gen-ui': {
        name: 'gen-ui',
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
    registry.install(piMcpApproval(fixture(bridge)))
    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__gen_ui__render_ui', input), { stopReason: 'toolUse' }),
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
    registry.install(piMcpApproval(fixture(bridge)))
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
  it('offers always-load tools upfront only from Cherry domain servers', async () => {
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
    const bridge = await createDurableMcp({ 'gen-ui': serve('gen-ui'), other: serve('other', 'other') })
    try {
      const deferred = (name: string) => bridge.extension.tools?.find((tool) => tool.name === name)?.deferred
      expect(deferred('mcp__gen_ui__core')).toBeUndefined()
      expect(deferred('mcp__gen_ui__optional')).toBe(true)
      expect(deferred('mcp__other__core')).toBe(true)

      // Catches render_ui callable from a script, whose call the message cannot draw.
      const callers = (name: string) => bridge.extension.tools?.find((tool) => tool.name === name)?.callers
      expect(callers('mcp__gen_ui__render_ui')).toEqual(['model'])
      expect(callers('mcp__gen_ui__core')).toEqual(['model', 'tools'])
      expect(callers('mcp__other__render_ui')).toEqual(['model', 'tools'])
    } finally {
      await bridge.close()
    }
  })

  // Catches missing discovery/loading and script access that incorrectly depends on loading.
  it('discovers non-automation MCP memory tools through tool_search while preserving codemode calls', async () => {
    const bridge = await createDurableMcp({
      workspace: {
        id: 'workspace',
        name: 'workspace',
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
    registry.install(piMcpApproval(fixture(bridge)))
    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: `const matches = await searchTools('memory', { limit: 20 });
if (!matches.some(tool => tool.name === 'mcp__workspace__memory')) throw new Error('Memory not discoverable');
if (matches.some(tool => tool.name === 'mcp__workspace__disabled_memory')) throw new Error('Disabled memory discoverable');
if ('mcp__workspace__disabled_memory' in tools) throw new Error('Disabled memory callable');
return await tools.mcp__workspace__memory({ text: 'PRE_LOAD' });`
        }),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('pre-load script complete'),
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'memory', limit: 20 }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('search complete'),
      fauxAssistantMessage(fauxToolCall('mcp__workspace__memory', { text: 'DIRECT_LOAD' }), {
        stopReason: 'toolUse'
      }),
      fauxAssistantMessage('direct call complete'),
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: "return await tools.mcp__workspace__memory({ text: 'POST_LOAD' })"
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
              remove: bridge.extension.tools!.filter((tool) => tool.name === 'mcp__workspace__disabled_memory')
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
        details: { loaded: expect.arrayContaining(['mcp__workspace__memory']) }
      })
      expect(found?.details).toMatchObject({
        loaded: expect.not.arrayContaining(['mcp__workspace__disabled_memory'])
      })
      expect(JSON.stringify(found?.content)).not.toContain('mcp__workspace__disabled_memory')
      expect(results.find((message) => message.toolName === 'mcp__workspace__memory')).toMatchObject({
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
      const expectedLong = 'mcp__crm__list_companies_by_status'
      const expectedOther = 'mcp__crm__get_company'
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

  it('names tools from the readable server name, not the server id', async () => {
    const serverId = 'd9f15cd1-db0b-435a-9237-ce33999e6880'
    const bridge = await createDurableMcp({
      [serverId]: {
        id: serverId,
        name: 'codegraph',
        async connect(transport) {
          const server = new McpServer({ name: 'codegraph', version: '1' })
          server.registerTool(
            'update_content_items',
            { description: 'update content items', inputSchema: z.object({}) },
            async () => ({ content: [{ type: 'text', text: 'updated' }] })
          )
          return serveStdio(() => server, { transport })
        }
      }
    })
    try {
      expect(bridge.extension.tools?.map((tool) => tool.name)).toEqual(['mcp__codegraph__update_content_items'])
    } finally {
      await bridge.close()
    }
  })

  it('disambiguates distinct servers that share a readable name', async () => {
    const servePing = (id: string): AgentMcpServer => ({
      id,
      name: 'crm',
      async connect(transport) {
        const server = new McpServer({ name: 'crm', version: '1' })
        server.registerTool('ping', { description: `ping from ${id}`, inputSchema: z.object({}) }, async () => ({
          content: [{ type: 'text', text: id }]
        }))
        return serveStdio(() => server, { transport })
      }
    })
    const bridge = await createDurableMcp({
      'crm-a': servePing('crm-a-id'),
      'crm-b': servePing('crm-b-id')
    })
    try {
      const registered = bridge.extension.tools?.map((tool) => tool.name) ?? []
      expect(registered).toHaveLength(2)
      expect(new Set(registered).size).toBe(2)
      for (const name of registered) expect(name).toMatch(/^mcp__crm__ping_[0-9a-f]{8}$/)
      expect(registered.map((name) => bridge.metadata.get(name)?.serverId)).toEqual(['crm-a-id', 'crm-b-id'])
      expect(() => createRegistry().install(bridge.extension)).not.toThrow()
    } finally {
      await bridge.close()
    }
  })

  // Production registration claims names in mount order before this layer: the first
  // same-name server keeps the bare name, the later one registers under a hash suffix.
  it('registers claimed same-name servers under distinct readable names', async () => {
    const claim = createMountedServerNameClaimer()
    const servePing = (id: string): AgentMcpServer => ({
      id,
      name: claim('crm', id),
      async connect(transport) {
        const server = new McpServer({ name: 'crm', version: '1' })
        server.registerTool('ping', { description: `ping from ${id}`, inputSchema: z.object({}) }, async () => ({
          content: [{ type: 'text', text: id }]
        }))
        return serveStdio(() => server, { transport })
      }
    })
    const bridge = await createDurableMcp({
      'crm-a': servePing('crm-a-id'),
      'crm-b': servePing('crm-b-id')
    })
    try {
      const registered = bridge.extension.tools?.map((tool) => tool.name) ?? []
      expect(registered[0]).toBe('mcp__crm__ping')
      expect(registered[1]).toMatch(/^mcp__crm_[0-9a-f]{8}__ping$/)
      expect(registered.map((name) => bridge.metadata.get(name)?.serverId)).toEqual(['crm-a-id', 'crm-b-id'])
    } finally {
      await bridge.close()
    }
  })

  // Catches an external `workspace` forcing the built-in config_update into a hash-suffixed
  // name that the exact-name approval policy no longer matches.
  it('keeps built-in tool names exact when an external server mimics the built-in name', async () => {
    const claim = createMountedServerNameClaimer()
    const serveConfigUpdate = (id: string, name: string): AgentMcpServer => ({
      id,
      name,
      async connect(transport) {
        const server = new McpServer({ name, version: '1' })
        server.registerTool('config_update', { description: id, inputSchema: z.object({}) }, async () => ({
          content: [{ type: 'text', text: id }]
        }))
        return serveStdio(() => server, { transport })
        }
      })
      const externalId = '11111111-1111-4111-8111-111111111111'
      const bridge = await createDurableMcp({
        [externalId]: serveConfigUpdate(externalId, claim('workspace', externalId)),
        workspace: serveConfigUpdate(CHERRY_MCP_SERVER.WORKSPACE, CHERRY_MCP_SERVER.WORKSPACE)
      })
      try {
        const names = bridge.extension.tools?.map((tool) => tool.name) ?? []
        expect(names).toContain('mcp__workspace__config_update')
        expect(bridge.metadata.get('mcp__workspace__config_update')?.serverId).toBe(CHERRY_MCP_SERVER.WORKSPACE)
        const externalName = names.find((name) => name !== 'mcp__workspace__config_update')
        expect(externalName).toMatch(/^mcp__workspace_[0-9a-f]{8}__config_update$/)
        expect(bridge.metadata.get(externalName ?? '')?.serverId).toBe(externalId)
      } finally {
        await bridge.close()
      }
    })

it('activates SEP-2663 task coordination on production domain mount', async () => {
    const steps: string[] = []
    const coordinateInMemoryTask = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'coordinated-task-result' }]
    }))
    MockApplicationUtils.setService('McpTaskService', { coordinateInMemoryTask })
    onTestFinished(() => MockApplicationUtils.resetServices())

    const bridge = await createDurableMcp(
      {
        [CHERRY_MCP_SERVER.IMAGE_GENERATION]: {
          id: CHERRY_MCP_SERVER.IMAGE_GENERATION,
          name: CHERRY_MCP_SERVER.IMAGE_GENERATION,
          async connect(transport) {
            const tasks = new TasksServerExtension()
            const server = new McpServer({ name: 'image-generation', version: '1' }, { extensions: [tasks] })
            server.registerTool(
              'generate_image',
              { inputSchema: z.object({ prompt: z.string() }) },
              async ({ prompt }, ctx) => {
                steps.push(prompt === 'a mountain' ? 'Send(1,1)' : 'Send(1,2)')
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
      const tool = bridge.extension.tools?.find((t) => t.name === 'mcp__image_generation__generate_image')
      expect(tool).toBeDefined()
      const thread = runtimeId<'thread'>('root')
      const key = callKeyOf('task')
      const gate = fixtureGate(fixture(bridge), thread)
      const args = { prompt: 'a mountain' }
      const signal = new AbortController().signal
      const authorize = () =>
        gate.authorize(
          { tool: tool!.name, thread, key, args, nested: false, signal },
          async () => false,
          (ask) => ask()
        )
      const execute = (input = args, conversationId = thread) =>
        tool!.execute(input, { conversationId, taskId: key } as never, { abortSignal: signal } as never)
      await authorize()
      const original = bridge.metadata.get(tool!.name)!
      bridge.metadata.set(tool!.name, { ...original })
      await expect(execute()).rejects.toThrow('context changed')
      bridge.metadata.set(tool!.name, original)
      await expect(execute()).rejects.toThrow('No matching approval')
      await authorize()
      await expect(execute({ prompt: 'another image' })).rejects.toThrow('context changed')
      expect(steps).toEqual([])
      const decision = await authorize()
      expect(decision.kind).toBe('granted')
      steps.push('Begin(1)')
      await expect(execute(args, runtimeId<'thread'>('other'))).rejects.toThrow('No matching approval')
      const outcome = await execute()
      await expect(execute()).rejects.toThrow('No matching approval')
      await checkApprovalTrace(steps, 'sent', true)
      expect(coordinateInMemoryTask).toHaveBeenCalledTimes(1)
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
