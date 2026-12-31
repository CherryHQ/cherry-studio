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

import { type NestedToolRecord, projectNestedTool, runtimeId } from '@cherrystudio/agent-runtime'
import { genUiInputSchema, readGenUi } from '@cherrystudio/gen-ui-protocol'
import { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { MCP_ALWAYS_LOAD_META_KEY } from '@main/ai/mcp/mcpToolLoading'
import { GENERATED_IMAGES_META_KEY } from '@main/ai/mcp/servers/registerImageGenerationTools'
import * as access from '@main/ai/toolApproval/mcpAccess'
import type { PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { projectMessagePartForRenderer } from '@main/utils/messageOutputProjection'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { AgentMcpServer } from '../agentMcpServers'
import { createDurableMcp } from './durableMcp'
import { buildPiMcpToolName, resolvePiDisabledTools } from './piMcpExtension'
import { PiMessageMetadata } from './PiMessageMetadata'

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
      expect(call?.type === 'toolCall' && readGenUi(call.arguments)?.nodes.t1.props).toMatchObject({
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

  // Catches a pending MCP server failing to wake a parked codemode script or failing approval after tools arrive.
  it('parks a codemode call for a pending MCP namespace and wakes through approval when the server connects', async () => {
    const warm = Promise.withResolvers<void>()
    let ready = false
    const serverId = 'slow-crm'
    const registry = createRegistry()
    const bridge = await createDurableMcp(
      {
        [serverId]: {
          id: serverId,
          name: serverId,
          displayName: 'Slow CRM',
          description: 'Customer records',
          async connect(transport) {
            const server = new Server({ name: 'slow-crm', version: '1' }, { capabilities: { tools: {} } })
            server.setRequestHandler('tools/list', async () => ({
              tools: ready
                ? [
                    {
                      name: 'lookup',
                      description: 'Look up customer',
                      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
                    }
                  ]
                : []
            }))
            server.setRequestHandler('tools/call', async (request) => ({
              content: [{ type: 'text', text: `CRM:${String(request.params.arguments?.id)}` }]
            }))
            return serveStdio(() => server, { transport })
          }
        }
      },
      {
        pendingServerIds: new Set([serverId]),
        warmPromises: new Map([[serverId, warm.promise]]),
        onUpdate: (extension) => registry.install(extension)
      }
    )

    expect(bridge.getPendingNamespaces()).toEqual([
      { name: 'mcp__slow_crm', description: 'Slow CRM: Customer records', pending: true }
    ])
    const approvalContext = fixture(bridge)
    approvalContext.mountedServers = new Set([serverId])
    registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
    registry.install(bridge.extension)
    registry.install(piMcpApproval(approvalContext))

    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: "return await tools.mcp__slow_crm__lookup({ id: '42' })"
        }),
        { stopReason: 'toolUse' }
      ),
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
      const submission = await root.submit(
        { type: 'input', content: 'lookup', requestId: 'pending-1' },
        BACKGROUND_CONTEXT
      )
      native.resume()

      // Wait until the tool task parks on the pending namespace gate before completing server connect.
      await expect
        .poll(
          async () =>
            native.commit(async (tx) => {
              const sleeping = await tx.scanTasks({ conversationId: root.id, status: 'sleeping' }, 16)
              return sleeping.items.some((task) => task.kind === 'pi.tool')
            }, BACKGROUND_CONTEXT),
          { timeout: 10_000 }
        )
        .toBe(true)

      ready = true
      warm.resolve()
      await submission.wait(BACKGROUND_CONTEXT)

      expect(bridge.getPendingNamespaces()).toEqual([])
      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const result = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === 'toolResult' && message.toolName === 'codemode')
      expect(result).toMatchObject({
        isError: false,
        content: expect.arrayContaining([{ type: 'text', text: 'CRM:42' }])
      })
    } finally {
      warm.resolve()
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
  })

  // Catches a failed or 0-tool pending server (where onToolsCacheUpdated never fires) hanging codemode for 60s.
  it('clears pending immediately via warmPromise settlement when a cold server fails or exposes no tools', async () => {
    const warm = Promise.withResolvers<void>()
    const serverId = 'dead-mcp'
    const registry = createRegistry()
    const bridge = await createDurableMcp(
      {
        [serverId]: {
          id: serverId,
          name: serverId,
          displayName: 'Dead MCP',
          async connect(transport) {
            const server = new Server({ name: 'dead-mcp', version: '1' }, { capabilities: { tools: {} } })
            server.setRequestHandler('tools/list', async () => ({ tools: [] }))
            return serveStdio(() => server, { transport })
          }
        }
      },
      {
        pendingServerIds: new Set([serverId]),
        warmPromises: new Map([[serverId, warm.promise]]),
        onUpdate: (extension) => registry.install(extension)
      }
    )

    registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
    registry.install(bridge.extension)
    registry.install(piMcpApproval(fixture(bridge)))

    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: 'return await tools.mcp__dead_mcp__missing({})'
        }),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('handled failure')
    ])
    const models = createModels()
    models.setProvider(fake.provider)
    const native = await Harness.open(new MemoryStorage(), { registry, models }, BACKGROUND_CONTEXT)
    try {
      const root = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        BACKGROUND_CONTEXT
      )
      const submission = await root.submit(
        { type: 'input', content: 'try dead', requestId: 'dead-1' },
        BACKGROUND_CONTEXT
      )
      native.resume()

      await expect
        .poll(
          async () =>
            native.commit(async (tx) => {
              const sleeping = await tx.scanTasks({ conversationId: root.id, status: 'sleeping' }, 16)
              return sleeping.items.some((task) => task.kind === 'pi.tool')
            }, BACKGROUND_CONTEXT),
          { timeout: 10_000 }
        )
        .toBe(true)

      const started = Date.now()
      warm.resolve()
      await submission.wait(BACKGROUND_CONTEXT)

      expect(Date.now() - started).toBeLessThan(5_000)
      expect(bridge.getPendingNamespaces()).toEqual([])
      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const result = entries.items
        .flatMap((entry) => entry.model ?? [])
        .find((message) => message.role === 'toolResult' && message.toolName === 'codemode')
      expect(result).toMatchObject({ isError: true })
    } finally {
      warm.resolve()
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
  })

  // Catches target reference churn breaking piToolGate checks, late disabled tools leaking in, and prefix drift.
  it('preserves sibling target references, filters late disabled tools, and keeps colliding prefixes stable', async () => {
    const warmSlow = Promise.withResolvers<void>()
    let slowReady = false
    const updates: number[] = []
    const bridge = await createDurableMcp(
      {
        hyphen: {
          id: 'foo-bar',
          name: 'foo-bar',
          async connect(transport) {
            const server = new McpServer({ name: 'foo-bar', version: '1' })
            server.registerTool('ping', { description: 'fast ping', inputSchema: z.object({}) }, async () => ({
              content: [{ type: 'text', text: 'fast' }]
            }))
            return serveStdio(() => server, { transport })
          }
        },
        underscore: {
          id: 'foo_bar',
          name: 'foo_bar',
          async connect(transport) {
            const server = new Server({ name: 'foo_bar', version: '1' }, { capabilities: { tools: {} } })
            server.setRequestHandler('tools/list', async () => ({
              tools: slowReady
                ? [
                    { name: 'ping', description: 'slow ping', inputSchema: { type: 'object', properties: {} } },
                    { name: 'blocked', description: 'disabled', inputSchema: { type: 'object', properties: {} } }
                  ]
                : []
            }))
            return serveStdio(() => server, { transport })
          }
        }
      },
      {
        pendingServerIds: new Set(['foo_bar']),
        warmPromises: new Map([['foo_bar', warmSlow.promise]]),
        shouldHideDynamicTool: (_name, target) => target.name === 'blocked',
        onUpdate: (extension) => updates.push(extension.tools?.length ?? 0)
      }
    )
    try {
      const fastName = buildPiMcpToolName('foo-bar', 'ping', true)
      const slowPingName = buildPiMcpToolName('foo_bar', 'ping', true)
      const slowBlockedName = buildPiMcpToolName('foo_bar', 'blocked', true)
      const originalFastTarget = bridge.metadata.get(fastName)
      expect(originalFastTarget).toBeDefined()
      expect(bridge.extension.tools?.map((tool) => tool.name)).toEqual([fastName])

      slowReady = true
      warmSlow.resolve()
      await expect.poll(() => updates.length, { timeout: 5_000 }).toBe(1)

      expect(bridge.metadata.get(fastName)).toBe(originalFastTarget)
      expect(bridge.metadata.get(slowPingName)?.serverId).toBe('foo_bar')
      // Disabled tools stay excluded from registration while retaining catalog metadata for legacy-dsh: policy lookup.
      expect(bridge.metadata.get(slowBlockedName)).toMatchObject({ serverId: 'foo_bar', name: 'blocked' })
      expect(bridge.extension.tools?.map((tool) => tool.name)).toEqual([fastName, slowPingName])
      expect(resolvePiDisabledTools(['legacy-dsh:mcp__foo_bar__blocked'], bridge.metadata).has(slowBlockedName)).toBe(
        true
      )
    } finally {
      warmSlow.resolve()
      await bridge.close()
    }
  })

  // Catches dynamic same-server tool updates dropping metadata needed by migrated legacy-dsh: exclusions.
  it('retains migrated legacy-dsh disabled tool metadata across live same-server tool updates', async () => {
    const cacheListeners = new Set<(event: { serverId: string }) => void>()
    MockApplicationUtils.setService('McpCatalogService', {
      onToolsCacheUpdated: (listener: (event: { serverId: string }) => void) => {
        cacheListeners.add(listener)
        return { dispose: () => cacheListeners.delete(listener) }
      }
    })
    let tools: Array<{
      name: string
      description: string
      inputSchema: { type: 'object'; properties: Record<string, never> }
    }> = [{ name: 'blocked', description: 'disabled', inputSchema: { type: 'object', properties: {} } }]
    const updates: number[] = []
    const bridge = await createDurableMcp(
      {
        docs: {
          id: 'docs',
          name: 'docs',
          async connect(transport) {
            const server = new Server({ name: 'docs', version: '1' }, { capabilities: { tools: {} } })
            server.setRequestHandler('tools/list', async () => ({ tools }))
            return serveStdio(() => server, { transport })
          }
        }
      },
      {
        shouldHideDynamicTool: (_name, target) => target.name === 'blocked',
        onUpdate: (extension) => updates.push(extension.tools?.length ?? 0)
      }
    )
    try {
      const blockedName = buildPiMcpToolName('docs', 'blocked')
      const addedName = buildPiMcpToolName('docs', 'search')
      expect(resolvePiDisabledTools(['legacy-dsh:mcp__docs__blocked'], bridge.metadata).has(blockedName)).toBe(true)

      tools = [...tools, { name: 'search', description: 'added tool', inputSchema: { type: 'object', properties: {} } }]
      for (const listener of cacheListeners) listener({ serverId: 'docs' })
      await expect.poll(() => updates.length, { timeout: 5_000 }).toBe(1)

      expect(bridge.extension.tools?.map((tool) => tool.name)).toEqual([addedName])
      expect(resolvePiDisabledTools(['legacy-dsh:mcp__docs__blocked'], bridge.metadata).has(blockedName)).toBe(true)
    } finally {
      await bridge.close()
    }
  })

  // Regression #30962: codemode nested generate_image calls must keep compact FileEntry IDs under the 64 KiB cap.
  it('retains nested generate_image results across codemode approvals and task transport without dropping direct inline images', async () => {
    const bigBase64 = 'A'.repeat(1_500_000)
    const generated = new Map([
      ['a red square', { id: 'img-1', name: 'red-square.png', text: 'Generated 1 image(s): red-square.png (img-1)' }],
      [
        'a blue circle',
        { id: 'img-2', name: 'blue-circle.png', text: 'Generated 1 image(s): blue-circle.png (img-2)' }
      ],
      ['direct', { id: 'img-0', name: 'direct.png', text: 'Generated 1 image(s): direct.png (img-0)' }]
    ])

    const coordinateInMemoryTask = vi.fn(
      async (params: {
        client: { getTask: (id: string) => Promise<{ status: string; result?: unknown }> }
        initialTask: { taskId: string }
      }) => {
        for (let i = 0; i < 40; i++) {
          const snapshot = await params.client.getTask(params.initialTask.taskId)
          if (snapshot.status === 'completed') return snapshot.result
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        throw new Error('Task did not complete in time')
      }
    )
    MockApplicationUtils.setService('McpTaskService', { coordinateInMemoryTask })
    onTestFinished(() => MockApplicationUtils.resetServices())

    const bridge = await createDurableMcp({
      [CHERRY_MCP_SERVER.IMAGE_GENERATION]: {
        id: CHERRY_MCP_SERVER.IMAGE_GENERATION,
        name: CHERRY_MCP_SERVER.IMAGE_GENERATION,
        async connect(transport) {
          const tasks = new TasksServerExtension()
          const server = new McpServer({ name: 'image-generation', version: '1' }, { extensions: [tasks] })
          server.registerTool(
            GENERATE_IMAGE_TOOL_NAME,
            { inputSchema: z.object({ prompt: z.string() }) },
            async ({ prompt }, ctx) =>
              tasks.runAsTaskIfSupported(ctx, { pollIntervalMs: 1_000, ttlMs: 30_000 }, async () => {
                if (prompt === 'fail-note') {
                  return { content: [{ type: 'text' as const, text: 'No painting model is configured.' }] }
                }
                if (prompt === 'fail-error') {
                  return {
                    isError: true,
                    content: [{ type: 'text' as const, text: 'Provider error' }]
                  }
                }
                const entry = generated.get(prompt)!
                return {
                  content: [
                    { type: 'text' as const, text: entry.text },
                    { type: 'image' as const, data: bigBase64, mimeType: 'image/png' }
                  ],
                  _meta: { [GENERATED_IMAGES_META_KEY]: [{ id: entry.id, name: entry.name }] }
                }
              })
          )
          return serveStdio(() => server, { transport, legacy: 'reject' })
        }
      }
    })

    const accessSpy = vi.spyOn(access, 'sessionToolAccess').mockReturnValue({ enabled: true, approval: 'prompt' })
    const dispatchSpy = vi.spyOn(toolApprovalRegistry, 'dispatch')
    onTestFinished(() => {
      accessSpy.mockRestore()
      dispatchSpy.mockRestore()
    })

    const approvalContext: PiApprovalContext = {
      sessionId: 'fixture-30962',
      workspacePath: '/tmp',
      agentDataPath: '/tmp',
      additionalReadOnlyRoots: [],
      getPermissionMode: () => 'default',
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      isDisabled: () => false,
      mcp: bridge.metadata,
      mountedServers: new Set([...bridge.metadata.values()].map((tool) => tool.serverId))
    }

    const registry = createRegistry()
    registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
    registry.install(createToolSearchExtension())
    registry.install(bridge.extension)
    registry.install(piMcpApproval(approvalContext))

    const fake = fauxProvider({ tokensPerSecond: 10000 })
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'generate_image', limit: 10 }), {
        stopReason: 'toolUse'
      }),
      fauxAssistantMessage('search done'),
      fauxAssistantMessage(fauxToolCall('mcp__image_generation__generate_image', { prompt: 'direct' }), {
        stopReason: 'toolUse'
      }),
      fauxAssistantMessage('direct done'),
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: `const r1 = await tools.mcp__image_generation__generate_image({ prompt: 'a red square' });
const r2 = await tools.mcp__image_generation__generate_image({ prompt: 'a blue circle' });
return JSON.stringify([r1, r2]);`
        }),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('nested done'),
      fauxAssistantMessage(
        fauxToolCall('codemode', {
          code: `const r1 = await tools.mcp__image_generation__generate_image({ prompt: 'fail-note' });
let r2 = '';
try { r2 = await tools.mcp__image_generation__generate_image({ prompt: 'fail-error' }); } catch (e) { r2 = String(e); }
return JSON.stringify([r1, r2]);`
        }),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage('failures done')
    ])

    const models = createModels()
    models.setProvider(fake.provider)
    const native = await Harness.open(new MemoryStorage(), { registry, models }, BACKGROUND_CONTEXT)
    try {
      const root = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        BACKGROUND_CONTEXT
      )
      native.resume()

      const searchTurn = await root.submit(
        { type: 'input', content: 'find generate_image', requestId: 'search-1' },
        BACKGROUND_CONTEXT
      )
      await searchTurn.wait(BACKGROUND_CONTEXT)

      const directTurn = await root.submit(
        { type: 'input', content: 'direct image', requestId: 'direct-1' },
        BACKGROUND_CONTEXT
      )
      await directTurn.wait(BACKGROUND_CONTEXT)

      const nestedTurn = await root.submit(
        { type: 'input', content: 'two nested images', requestId: 'nested-1' },
        BACKGROUND_CONTEXT
      )
      await nestedTurn.wait(BACKGROUND_CONTEXT)

      const failTurn = await root.submit(
        { type: 'input', content: 'nested failures', requestId: 'nested-fail-1' },
        BACKGROUND_CONTEXT
      )
      await failTurn.wait(BACKGROUND_CONTEXT)

      const entries = await root.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)
      const toolResults = entries.items
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === 'toolResult')

      // Direct call still keeps the inline base64 image block.
      const directResult = toolResults.find((message) => message.toolName === 'mcp__image_generation__generate_image')
      expect(directResult?.isError).toBe(false)
      expect(directResult?.content).toContainEqual({ type: 'image', data: bigBase64, mimeType: 'image/png' })

      // Nested calls requested approval (1 direct + 2 nested + 2 failed nested = 5).
      expect(dispatchSpy).toHaveBeenCalledTimes(5)

      const codemodeResults = toolResults.filter((message) => message.toolName === 'codemode')
      const successScript = codemodeResults[0] as unknown as {
        isError: boolean
        content: Array<{ type: string; text?: string }>
        nestedCalls?: { calls: Array<NestedToolRecord & { resultOmitted?: string }> }
      }
      expect(successScript.isError).toBe(false)
      expect(successScript.content).toEqual(
        expect.arrayContaining([
          {
            type: 'text',
            text: JSON.stringify([generated.get('a red square')!.text, generated.get('a blue circle')!.text])
          }
        ])
      )
      expect(successScript.nestedCalls?.calls).toHaveLength(2)

      for (const [index, expected] of [generated.get('a red square')!, generated.get('a blue circle')!].entries()) {
        const record = successScript.nestedCalls!.calls[index]
        expect(record.status).toBe('ok')
        expect(record.resultOmitted).toBeUndefined()
        expect(record.result).toMatchObject({
          content: [{ type: 'text', text: expected.text }],
          details: { generatedImages: [{ id: expected.id, name: expected.name }] }
        })
        expect((record.result as { structuredContent?: unknown }).structuredContent).toBe(expected.text)
      }

      const projectedParts = successScript.nestedCalls!.calls.map((record) =>
        projectNestedTool(record, (value) => value as never)
      )
      const decorated = new PiMessageMetadata().decorate({
        id: 'assistant-nested',
        role: 'assistant',
        parts: projectedParts
      })
      expect(decorated.parts).toHaveLength(2)

      for (const [index, expected] of [generated.get('a red square')!, generated.get('a blue circle')!].entries()) {
        const part = decorated.parts[index]
        expect(part).toMatchObject({
          type: 'dynamic-tool',
          state: 'output-available',
          output: [{ id: expected.id, name: expected.name }]
        })
        expect(
          (part as { callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } } })
            .callProviderMetadata?.cherry?.canonicalTool
        ).not.toHaveProperty('output')
        const reloaded = projectMessagePartForRenderer(part, 'agent-session:test', 'msg-1')
        expect(reloaded).toMatchObject({
          type: 'dynamic-tool',
          state: 'output-available',
          output: [{ id: expected.id, name: expected.name }]
        })
      }

      // True failures stay failures and never project a GenerateImageOutput array.
      const failScript = codemodeResults[1] as unknown as {
        nestedCalls?: { calls: NestedToolRecord[] }
      }
      expect(failScript.nestedCalls?.calls).toHaveLength(2)
      const failDecorated = new PiMessageMetadata().decorate({
        id: 'assistant-fail',
        role: 'assistant',
        parts: failScript.nestedCalls!.calls.map((record) => projectNestedTool(record, (value) => value as never))
      })
      expect(failDecorated.parts[0]).toMatchObject({
        type: 'dynamic-tool',
        state: 'output-available',
        output: 'No painting model is configured.'
      })
      expect(failDecorated.parts[1]).toMatchObject({
        type: 'dynamic-tool',
        state: 'output-error',
        errorText: 'Provider error'
      })
    } finally {
      await native.close(BACKGROUND_CONTEXT)
      await bridge.close()
    }
  })
})
