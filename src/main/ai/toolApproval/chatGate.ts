import { isDeepStrictEqual } from 'node:util'

import type { ToolExecutionOptions } from '@ai-sdk/provider-utils'
import { getToolName, isToolUIPart, type Tool, type UIMessage } from 'ai'

import { application } from '@application'
import type { McpTool } from '@cherrystudio/protocol/domain/mcp'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import type { McpRuntimeService } from '@main/ai/mcp/McpRuntimeService'
import { MCP_RESOURCE_READ_TOOL_NAME } from '@shared/ai/builtinTools'
import type { McpServer } from '@shared/data/types/mcpServer'

import { externalToolAccess, liveExternalToolAccess, sessionToolAccess, unavailableMcpTool } from './mcpAccess'
import { authorizeTool, toolExposure, type McpAccess } from './toolDecision'

type Answer = { callId: string; name: string; input: string }
const responses = new WeakMap<object, Map<string, Answer>>()
const spent = new Set<string>()
const MAX_SPENT_APPROVALS = 10_000

// Calls whose execution consumed a real user approval response, keyed by request context.
// Consumers (e.g. the kb_manage synthesis writer) use this to distinguish "a human approved
// this exact call" from "settings let the tool run by itself" — a per-request set, GC'd with
// the request, never shared across requests.
const humanApprovedCalls = new WeakMap<object, Set<string>>()

function recordHumanApproval(context: unknown, toolCallId: string | undefined): void {
  if (!context || typeof context !== 'object' || !toolCallId) return
  let calls = humanApprovedCalls.get(context)
  if (!calls) {
    calls = new Set()
    humanApprovedCalls.set(context, calls)
  }
  calls.add(toolCallId)
}

/** True when the tool call with this id (on this request context) consumed a human approval response. */
export function hasHumanApproval(context: unknown, toolCallId: string): boolean {
  if (!context || typeof context !== 'object') return false
  return humanApprovedCalls.get(context)?.has(toolCallId) === true
}

function markSpent(approvalId: string) {
  if (spent.size >= MAX_SPENT_APPROVALS) {
    const oldest = spent.values().next().value
    if (oldest !== undefined) spent.delete(oldest)
  }
  spent.add(approvalId)
}

// Only Main's continuation can associate a saved decision with a production request.
export function bindChatApprovals(context: object, messages: readonly UIMessage[]) {
  const saved = new Map<string, Answer>()
  const message = messages.at(-1)
  if (message?.role === 'assistant') {
    for (const part of message.parts) {
      if (
        isToolUIPart(part) &&
        part.state === 'approval-responded' &&
        part.approval.approved &&
        !part.providerExecuted &&
        !spent.has(part.approval.id)
      )
        saved.set(part.approval.id, {
          callId: part.toolCallId,
          name: getToolName(part),
          input: JSON.stringify(part.input)
        })
    }
  }
  responses.set(context, saved)
}

function consumeResponse(
  name: string,
  input: unknown,
  { messages, toolCallId, experimental_context: context }: ToolExecutionOptions
) {
  if (!context || typeof context !== 'object') return false
  const saved = responses.get(context)
  if (!saved?.size) return false
  const tail = messages?.at(-1)
  const assistant = messages?.at(-2)
  if (tail?.role !== 'tool' || assistant?.role !== 'assistant' || typeof assistant.content === 'string') return false
  const request = assistant.content.find(
    (part) => part.type === 'tool-approval-request' && part.toolCallId === toolCallId
  )
  if (request?.type !== 'tool-approval-request') return false
  const response = tail.content.find(
    (part) => part.type === 'tool-approval-response' && part.approvalId === request.approvalId
  )
  if (response?.type !== 'tool-approval-response' || !response.approved || response.providerExecuted) return false
  if (
    !assistant.content.some(
      (part) =>
        part.type === 'tool-call' &&
        !part.providerExecuted &&
        part.toolCallId === toolCallId &&
        part.toolName === name &&
        isDeepStrictEqual(part.input, input)
    )
  )
    return false
  const answer = saved.get(request.approvalId)
  if (
    !answer ||
    spent.has(request.approvalId) ||
    answer.callId !== toolCallId ||
    answer.name !== name ||
    answer.input !== JSON.stringify(input)
  )
    return false
  saved.delete(request.approvalId)
  markSpent(request.approvalId)
  return true
}

function check(access: McpAccess, name: string, input: unknown, options: ToolExecutionOptions): boolean {
  options.abortSignal?.throwIfAborted()
  const result = authorizeTool(access, 'default', { currentTurn: 'interactive', userResponse: 'stream' })
  if (result.kind === 'block') throw new Error('Tool disabled or requires new approval')
  if (result.kind === 'ask') {
    if (!consumeResponse(name, input, options)) throw new Error('Tool disabled or requires new approval')
    // The only path where this line is reachable: a user approval response was found AND
    // consumed for this exact call (id, name, and input all match).
    return true
  }
  // `allow`: settings or the permission mode ran the tool by itself — no human act was involved.
  return false
}

export function chatTool(server: McpServer, tool: Pick<McpTool, 'name' | 'id'>) {
  return toolExposure(externalToolAccess(server, tool))
}

// Chat approvals are stateless persisted continuations checked at execution time without an in-flight revocation watcher.
export function bindExternalChatTool({ serverId, name, id }: McpTool) {
  const access = () => liveExternalToolAccess(serverId, { name, id })
  return {
    needsApproval: () => toolExposure(access())?.needsApproval ?? false,
    execute(
      args: Record<string, unknown>,
      options: ToolExecutionOptions,
      call: Pick<Parameters<McpRuntimeService['callTool']>[0], 'scope' | 'interactionContext' | 'onAppResult'>
    ) {
      const humanApproved = check(access(), id, args, options)
      if (humanApproved) recordHumanApproval(options.experimental_context, options.toolCallId)
      return application.get('McpRuntimeService').callTool({
        ...call,
        serverId,
        name,
        args,
        audience: 'model',
        callId: options.toolCallId,
        signal: options.abortSignal
      })
    }
  }
}

export function bindBuiltinChatTool(
  server: string,
  tool: string,
  name: string,
  candidate: Tool,
  isAvailable: () => boolean
): Tool | undefined {
  const access = () => sessionToolAccess(server, tool) ?? unavailableMcpTool
  const initial = toolExposure(access())
  if (!initial) return undefined
  const bound: Tool = { ...candidate, needsApproval: initial.needsApproval }
  const execute = bound.execute
  if (execute) {
    bound.execute = (input, options) => {
      if (!isAvailable()) throw new Error(tool + ' disabled or requires new approval')
      const humanApproved = check(access(), name, input, options)
      if (humanApproved) recordHumanApproval(options.experimental_context, options.toolCallId)
      return execute(input, options)
    }
  }
  return bound
}

const resource = { name: 'resources/read' }
export function chatResource(server: McpServer) {
  const access = externalToolAccess(server, resource)
  return {
    ...toolExposure(access),
    enabled: access.enabled,
    async read(
      input: { serverId: string; uri: string },
      options: ToolExecutionOptions,
      signal: AbortSignal | undefined,
      interactionContext: McpInteractionContext
    ) {
      if (input.serverId !== server.id) throw new Error('MCP resource server changed')
      check(access, MCP_RESOURCE_READ_TOOL_NAME, input, options)
      const result = await application
        .get('McpRuntimeService')
        .getResource({ serverId: server.id, uri: input.uri, signal, interactionContext, audience: 'model' })
      return result.contents
    }
  }
}
