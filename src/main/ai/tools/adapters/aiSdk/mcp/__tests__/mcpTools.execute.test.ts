import type { CallToolResult } from '@modelcontextprotocol/client'
import { checkApprovalTrace } from '@test-helpers/approvalTrace'
import { mcpApprovalCases } from '@test-helpers/mcpApprovalCases'
import type { UIMessage } from 'ai'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createToolInvokeTool } from '@main/ai/tools/adapters/aiSdk/meta/toolInvoke'
import type { McpAppReference } from '@shared/types/mcpApp'

import { createMcpJsonSchemaValidator } from '../../mcpSchema'
import { ToolRegistry } from '../../registry'

const listTools = vi.fn()
const list = vi.fn()
const getById = vi.fn()
const callTool = vi.fn<(req: unknown) => Promise<CallToolResult>>()

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    McpCatalogService: { listTools },
    McpRuntimeService: { callTool }
  } as Record<string, unknown>)
})

vi.mock('@main/data/services/McpServerService', () => ({
  mcpServerService: { list, getById, getByIdWithSecrets: getById }
}))

// Import AFTER vi.mock so the mocks bind correctly.
const { syncMcpToolsToRegistry } = await import('../mcpTools')

function mcpTool(serverId: string, name: string, description = '') {
  return {
    id: `mcp__${serverId}__${name}`,
    serverId,
    serverName: serverId,
    name,
    description,
    inputSchema: { type: 'object', properties: {} }
  }
}

function activeServer(id: string, prompt: string[] = []) {
  return {
    id,
    name: id,
    isActive: true,
    toolSettings: Object.fromEntries(prompt.map((name) => [name, { autoApprove: false }]))
  }
}

/** Register a single tool via the production sync path and return its SDK execute fn. */
async function registerToolExecute(reg: ToolRegistry) {
  list.mockReturnValue({ items: [activeServer('s1')] })
  listTools.mockReturnValue([mcpTool('s1', 't')])
  await syncMcpToolsToRegistry(reg)
  const entry = reg.getByName('mcp__s1__t')
  if (!entry) throw new Error('expected mcp__s1__t to be registered')
  const execute = entry.tool.execute
  if (!execute) throw new Error('expected the registered tool to have an execute fn')
  return execute
}

describe('mcpTools execute wrapper', () => {
  it('honors declared schema dialects and rejects unsupported dialects', () => {
    const schema = { type: 'array' as const, items: [{ type: 'string' as const }], additionalItems: false }
    const validate = createMcpJsonSchemaValidator({ ...schema, $schema: 'http://json-schema.org/draft-07/schema#' })
    expect(validate(['ok']).success).toBe(true)
    expect(validate([42]).success).toBe(false)
    expect(validate(['ok', 'extra']).success).toBe(false)
    expect(() => createMcpJsonSchemaValidator({ $schema: 'https://example.org/unknown-schema' })).toThrow(
      /unsupported dialect/
    )
  })

  beforeEach(() => {
    listTools.mockReset()
    list.mockReset()
    getById.mockReset()
    callTool.mockReset()
  })

  it.each(mcpApprovalCases.filter(([mode]) => mode === 'default'))(
    'materializes %s, enabled=%s, %s on the SDK tool',
    async (_, enabled, approval, expected) => {
      const reg = new ToolRegistry()
      const server = activeServer('s1', approval === 'prompt' ? ['t'] : [])
      list.mockReturnValue({ items: [enabled ? server : { ...server, toolSettings: { t: { enabled: false } } }] })
      listTools.mockReturnValue([mcpTool('s1', 't')])
      await syncMcpToolsToRegistry(reg)
      if (expected === 'deny') {
        expect(reg.getByName('mcp__s1__t')).toBeUndefined()
        return
      }
      const entry = reg.getByName('mcp__s1__t')!
      getById.mockReturnValue(server)
      const needsApproval = entry.tool.needsApproval
      if (typeof needsApproval !== 'function') throw new Error('expected a live approval check')
      expect(await needsApproval({}, { toolCallId: 'tc', messages: [] })).toBe(expected === 'ask')
      expect(entry.defer).toBe(expected === 'ask' ? 'never' : 'auto')
    }
  )

  it('refuses a stale automatic call after the user switches to manual approval', async () => {
    const reg = new ToolRegistry()
    const execute = await registerToolExecute(reg)
    getById.mockReturnValue(activeServer('s1', ['t']))
    callTool.mockResolvedValue({ content: [] })
    await expect(execute({}, { toolCallId: 'before-change', messages: [] })).rejects.toThrow(/approval/)
    const name = 'mcp__s1__t'
    const invoke = createToolInvokeTool(reg, new Set([name]), new Set([name]))
    await expect(invoke.execute!({ name, params: {} }, { toolCallId: 'deferred', messages: [] })).rejects.toThrow(
      /approval/
    )
    expect(callTool).not.toHaveBeenCalled()
  })

  it.each(['allow', 'revoke'])(
    'binds an approved continuation to one request, tool call and input on %s',
    async (action) => {
      const { bindChatApprovals } = await import('@main/ai/toolApproval/chatGate')
      const execute = await registerToolExecute(new ToolRegistry())
      getById.mockReturnValue(activeServer('s1', ['t']))
      const { McpRuntimeService } = await import('@main/ai/mcp/McpRuntimeService')
      const { BaseService } = await import('@main/core/lifecycle/BaseService')
      const runtime = new McpRuntimeService()
      onTestFinished(() => BaseService.resetInstances())
      const steps: string[] = []
      const sent = vi.fn(async (name: string, args: unknown) => {
        steps.push(name === 't' && JSON.stringify(args) === JSON.stringify(input) ? 'Send(1,1)' : 'Send(1,2)')
        return { content: [] }
      })
      vi.spyOn(runtime as any, 'getOrCreateConnection').mockResolvedValue({
        listTools: async () => {
          if (action === 'revoke') {
            getById.mockReturnValue({ ...activeServer('s1'), isActive: false })
            steps.push('Stop(1)')
          }
          return [mcpTool('s1', 't')]
        },
        callTool: sent
      })
      callTool.mockImplementation((req) => runtime.callTool(req as Parameters<typeof runtime.callTool>[0]))
      const context = {}
      const toolCallId = 'tc'
      const toolName = 'mcp__s1__t'
      const approvalId = 'approval-' + action
      const input = { q: 'approved' }
      const options = (args = input, id = toolCallId, name = toolName) => ({
        toolCallId: id,
        experimental_context: context,
        messages: [
          {
            role: 'assistant' as const,
            content: [
              { type: 'tool-call' as const, toolCallId: id, toolName: name, input: args },
              { type: 'tool-approval-request' as const, toolCallId: id, approvalId }
            ]
          },
          { role: 'tool' as const, content: [{ type: 'tool-approval-response' as const, approvalId, approved: true }] }
        ]
      })
      await expect(execute(input, options())).rejects.toThrow(/approval/)
      const { toModelMessages } = await import('@main/ai/messages/messageRules')
      const messages: UIMessage[] = [
        {
          id: 'message',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName,
              toolCallId,
              input,
              state: 'approval-responded',
              approval: { id: approvalId, approved: true }
            }
          ]
        }
      ]
      // The persisted assistant part is the initial request and answer for this continuation.
      bindChatApprovals(context, messages)
      steps.push('Begin(1)', 'Answer(1,1)', 'Restore(1)')
      const changed = { q: 'other' }
      await expect(execute(changed, options(changed))).rejects.toThrow(/approval/)
      await expect(execute(input, options(input, 'other'))).rejects.toThrow(/approval/)
      await expect(execute(input, options(input, toolCallId, 'other'))).rejects.toThrow(/approval/)
      const result = execute(input, { ...options(), messages: await toModelMessages(messages) })
      if (action === 'allow') await expect(result).resolves.toMatchObject({ content: [] })
      else await expect(result).rejects.toThrow(/disabled/)
      getById.mockReturnValue(activeServer('s1', ['t']))
      await expect(execute(input, options())).rejects.toThrow(/approval/)
      expect(callTool).toHaveBeenCalledTimes(1)
      const end = action === 'allow' ? 'sent' : 'dead'
      await checkApprovalTrace(steps, end)
      if (action === 'allow') {
        const next = {}
        bindChatApprovals(next, messages)
        steps.push('Restore(1)')
        await expect(
          execute(input, { ...options(), experimental_context: next, messages: await toModelMessages(messages) })
        ).rejects.toThrow(/approval/)
        await checkApprovalTrace(steps, end)
      }
    }
  )

  it('rejects when the server is no longer active or registered', async () => {
    const reg = new ToolRegistry()
    const execute = await registerToolExecute(reg)

    getById.mockReturnValue({ id: 's1', name: 's1', isActive: false })

    await expect(execute({}, { toolCallId: 'call-1' } as any)).rejects.toThrow(/disabled/)
    // Never reaches the runtime when the server is inactive.
    expect(callTool).not.toHaveBeenCalled()
  })

  it.each([{ enabled: false }, { autoApprove: false }])(
    'rechecks a stale SDK handle and nested tool_invoke after a server change %j',
    async (change) => {
      const reg = new ToolRegistry()
      const execute = await registerToolExecute(reg)
      const name = 'mcp__s1__t'
      const invoke = createToolInvokeTool(reg, new Set([name]), new Set([name]))
      getById.mockReturnValue({ ...activeServer('s1'), toolSettings: { t: change } })
      callTool.mockResolvedValue({ content: [{ type: 'text', text: 'unexpected execution' }] })
      const options = { toolCallId: 'stale-call', messages: [] }
      await expect(execute({}, options)).rejects.toThrow(/disabled|approval/)
      await expect(invoke.execute!({ name, params: {} }, options)).rejects.toThrow(/disabled|approval/)
      expect(callTool).not.toHaveBeenCalled()
    }
  )

  it('rejects with the result summary when callTool returns isError', async () => {
    const reg = new ToolRegistry()
    const execute = await registerToolExecute(reg)

    getById.mockReturnValue(activeServer('s1'))
    callTool.mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'boom from server' }]
    })

    await expect(execute({ q: 'x' }, { toolCallId: 'call-2' } as any)).rejects.toThrow('boom from server')
  })

  it('returns the runtime result plus mcp metadata on success', async () => {
    const reg = new ToolRegistry()
    const execute = await registerToolExecute(reg)

    getById.mockReturnValue(activeServer('s1'))
    const runtimeResult: CallToolResult = {
      isError: false,
      content: [{ type: 'text', text: 'ok' }]
    }
    callTool.mockResolvedValue(runtimeResult)
    const abortSignal = new AbortController().signal

    const out = (await execute({ q: 'x' }, { toolCallId: 'call-3', abortSignal } as any)) as CallToolResult & {
      metadata: { description: string; name: string; serverId: string; serverName: string; type: string }
    }

    expect(callTool).toHaveBeenCalledWith({
      serverId: 's1',
      name: 't',
      audience: 'model',
      onAppResult: expect.any(Function),
      args: { q: 'x' },
      callId: 'call-3',
      scope: undefined,
      signal: abortSignal,
      interactionContext: undefined
    })
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(out.metadata).toEqual({ description: '', name: 't', serverName: 's1', serverId: 's1', type: 'mcp' })
  })

  it('records the invocation input and the runtime-issued App reference on the tool result', async () => {
    const execute = await registerToolExecute(new ToolRegistry())
    getById.mockReturnValue(activeServer('s1'))
    const reference = { serverId: 's1', serverKey: 'source', toolName: 't', resourceUri: 'ui://test/app' }
    callTool.mockImplementationOnce(async (request) => {
      const { onAppResult } = request as { onAppResult: (reference: McpAppReference) => void }
      onAppResult(reference)
      return { content: [], structuredContent: { count: 3 }, _meta: { viewOnly: 'private' } }
    })
    await expect(execute({ count: 3 }, { toolCallId: 'call-app', messages: [] })).resolves.toMatchObject({
      structuredContent: { count: 3 },
      _meta: { viewOnly: 'private' },
      metadata: { type: 'mcp', app: reference, appInput: { count: 3 } }
    })
  })

  it('rejects Draft 2020-12-invalid deferred arguments before calling the MCP runtime', async () => {
    const reg = new ToolRegistry()
    const tool = {
      ...mcpTool('s1', 't'),
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        unevaluatedProperties: false
      }
    }
    list.mockReturnValue({ items: [activeServer('s1')] })
    listTools.mockReturnValue([tool])
    getById.mockReturnValue(activeServer('s1'))
    callTool.mockResolvedValue({
      isError: false,
      content: [{ type: 'text', text: 'should not run' }]
    })
    await syncMcpToolsToRegistry(reg)

    const invoke = createToolInvokeTool(reg, new Set([tool.id]), new Set([tool.id]))
    const execute = invoke.execute
    if (!execute) throw new Error('expected tool_invoke to have an execute fn')

    await expect(
      execute(
        { name: tool.id, params: { query: 'hello', unexpected: true } },
        {
          toolCallId: 'outer-1',
          messages: []
        }
      )
    ).rejects.toThrow(/Invalid params/)
    expect(callTool).not.toHaveBeenCalled()
  })

  it('executes the explicitly selected server when display names normalize alike', async () => {
    const reg = new ToolRegistry()
    const reimbursement = {
      ...mcpTool('server-a', 'executeSql'),
      id: 'mcp__mysql__executeSql_a',
      serverName: 'mysql_报销'
    }
    const elevator = {
      ...mcpTool('server-b', 'executeSql'),
      id: 'mcp__mysql__executeSql_b',
      serverName: 'mysql_电梯'
    }
    list.mockReturnValue({
      items: [
        { ...activeServer('server-b'), name: 'mysql_电梯', sortOrder: 2 },
        { ...activeServer('server-a'), name: 'mysql_报销', sortOrder: 1 }
      ]
    })
    listTools.mockImplementation((serverId: string) => (serverId === 'server-a' ? [reimbursement] : [elevator]))
    getById.mockReturnValue({ id: 'server-a', name: 'mysql_报销', isActive: true })
    callTool.mockResolvedValue({
      isError: false,
      content: [{ type: 'text', text: 'ok' }]
    })

    await syncMcpToolsToRegistry(reg, { selectedToolIds: new Set([reimbursement.id]) })
    const execute = reg.getByName(reimbursement.id)?.tool.execute
    if (!execute) throw new Error('expected selected reimbursement tool')
    await execute({ sql: 'select 1' }, { toolCallId: 'call-reimbursement' } as any)

    expect(callTool).toHaveBeenCalledExactlyOnceWith({
      serverId: 'server-a',
      name: 'executeSql',
      audience: 'model',
      onAppResult: expect.any(Function),
      args: { sql: 'select 1' },
      callId: 'call-reimbursement'
    })
  })
})
