import { CallToolResultSchema } from '@modelcontextprotocol/core'
import type { DynamicToolUIPart, ProviderMetadata, ToolUIPart, UIDataTypes, UIMessagePart, UITools } from 'ai'
import { getToolName, isToolUIPart } from 'ai'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import type { McpToolResponse, McpToolResponseStatus, NormalToolResponse } from '@renderer/types/mcpTool'
import type { BaseTool, McpTool } from '@renderer/types/tool'
import { type MessagePartRows, messagePartEntries } from '@renderer/utils/message/messagePartRows'
import { extractOutputMetadata, isToolType, type ToolMetadata, type ToolType } from '@renderer/utils/message/toolOutput'
import { GENERATE_IMAGE_TOOL_NAME, PROVIDER_WEB_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryCallMeta } from '@shared/data/types/uiParts'

import { isMetaToolName } from './meta/metaToolNames'
import { AgentToolsType } from './shared/agentToolTypes'

export function isSubagentCanonicalTool(canonical: CanonicalToolCall | undefined): boolean {
  return canonical?.kind === 'subagent'
}

export function isSubagentToolResponse(response: ToolResponseLike | undefined | null): boolean {
  if (!response) return false
  if (response.canonicalTool) return isSubagentCanonicalTool(response.canonicalTool)
  return response.tool.name === AgentToolsType.Agent || response.tool.name === AgentToolsType.Task
}

function addNonEmptyId(ids: Set<string>, value: unknown): void {
  if (typeof value === 'string' && value.trim()) ids.add(value.trim())
}

function collectIdentifiersFromOutput(ids: Set<string>, output: unknown): void {
  if (Array.isArray(output)) {
    for (const item of output) {
      if (isRecord(item) && item.type === 'session') addNonEmptyId(ids, item.sessionId)
    }
    return
  }
  if (!isRecord(output)) return
  if (isRecord(output.details)) addNonEmptyId(ids, output.details.sessionId)
  addNonEmptyId(ids, output.sessionId)
  addNonEmptyId(ids, output.subagent_id)
  addNonEmptyId(ids, output.agent_id)
  addNonEmptyId(ids, output.id)
}

export function collectSubagentIdentifiersFromPart(part: CherryMessagePart): string[] {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return []
  const toolPart = part as unknown as ToolResponsePart
  const canonical = extractCanonicalTool(toolPart)
  const toolName = getToolName(toolPart).trim()
  const isSubagent = canonical
    ? isSubagentCanonicalTool(canonical)
    : toolName === AgentToolsType.Agent || toolName === AgentToolsType.Task
  if (!isSubagent) return []

  const ids = new Set<string>()
  addNonEmptyId(ids, toolPart.toolCallId)
  if (canonical?.kind === 'subagent') {
    addNonEmptyId(ids, canonical.sessionId)
    collectIdentifiersFromOutput(ids, canonical.output)
  }
  collectIdentifiersFromOutput(ids, toolPart.output)
  if (toolPart.output !== undefined) {
    collectIdentifiersFromOutput(ids, extractOutputMetadata(toolPart.output).response)
  }
  return [...ids]
}

export type SubagentControlNormalizedStatus = 'in_progress' | 'completed' | 'stopped' | 'error'

export function parseSubagentControlStateMap(
  output: unknown
): Map<string, { status: SubagentControlNormalizedStatus; message?: string }> {
  const result = new Map<string, { status: SubagentControlNormalizedStatus; message?: string }>()
  if (!isRecord(output)) return result

  for (const [agentId, rawEntry] of Object.entries(output)) {
    if (!agentId.trim() || !isRecord(rawEntry) || typeof rawEntry.status !== 'string') continue
    const normalized = rawEntry.status.trim().toLowerCase()
    let status: SubagentControlNormalizedStatus | undefined
    if (normalized === 'completed') status = 'completed'
    else if (normalized === 'failed' || normalized === 'error' || normalized === 'declined') status = 'error'
    else if (normalized === 'stopped' || normalized === 'interrupted' || normalized === 'cancelled') status = 'stopped'
    else if (
      normalized === 'running' ||
      normalized === 'in_progress' ||
      normalized === 'inprogress' ||
      normalized === 'pending' ||
      normalized === 'waiting'
    ) {
      status = 'in_progress'
    }
    if (!status) continue
    const message =
      typeof rawEntry.message === 'string' && rawEntry.message.trim() ? rawEntry.message.trim() : undefined
    result.set(agentId.trim(), { status, ...(message && { message }) })
  }

  return result
}

export function shouldAbsorbSubagentControlInStream(
  response: ToolResponseLike | undefined | null,
  ownSubagentIds: ReadonlySet<string>
): boolean {
  if (!response || response.canonicalTool?.kind !== 'subagent_control') return false
  if (
    response.status === 'error' ||
    response.canonicalTool.status === 'failed' ||
    (isRecord(response.response) && response.response.isError === true)
  ) {
    return false
  }
  if (response.canonicalTool.action === 'list') return true

  const targetIds = (response.canonicalTool.targetIds ?? []).filter((id) => id.trim())
  const candidateIds =
    targetIds.length > 0
      ? targetIds
      : response.canonicalTool.action === 'wait'
        ? [...parseSubagentControlStateMap(response.response ?? response.canonicalTool.output).keys()]
        : []
  return candidateIds.length > 0 && candidateIds.every((id) => ownSubagentIds.has(id))
}

function canonicalCoreDisplayToolName(canonical: CanonicalToolCall): AgentToolsType | undefined {
  switch (canonical.kind) {
    case 'read':
      return AgentToolsType.Read
    case 'write':
      return AgentToolsType.Write
    case 'edit':
      return AgentToolsType.Edit
    case 'multi_edit':
      return AgentToolsType.MultiEdit
    case 'grep':
      return AgentToolsType.Grep
    case 'glob':
      return AgentToolsType.Glob
    case 'shell':
      return AgentToolsType.Bash
    case 'shell_output':
      return AgentToolsType.BashOutput
    case 'web_search':
      return AgentToolsType.WebSearch
    case 'web_fetch':
      return AgentToolsType.WebFetch
    case 'ask_user_question':
      return AgentToolsType.AskUserQuestion
    case 'todo_write':
      return AgentToolsType.TodoWrite
    case 'exit_plan_mode':
      return AgentToolsType.ExitPlanMode
    case 'subagent':
      return AgentToolsType.Task
    case 'skill':
      return AgentToolsType.Skill
    case 'task_control':
      switch (canonical.action) {
        case 'create':
          return AgentToolsType.TaskCreate
        case 'get':
          return AgentToolsType.TaskGet
        case 'update':
          return AgentToolsType.TaskUpdate
        case 'list':
          return AgentToolsType.TaskList
        case 'output':
          return AgentToolsType.TaskOutput
        case 'stop':
          return AgentToolsType.TaskStop
      }
      return undefined
    default:
      return undefined
  }
}

/** AI-SDK-v6 ToolUIPart approval-state string literals. */
export const APPROVAL_REQUESTED = 'approval-requested'
export const APPROVAL_RESPONDED = 'approval-responded'
const AGENT_MCP_TOOLS_PREFIX = 'mcp__'
const AGENT_TOOL_NAMES = new Set<string>(Object.values(AgentToolsType))

type ToolResponsePart = ToolUIPart<UITools> | DynamicToolUIPart

export type ToolResponseLike = McpToolResponse | NormalToolResponse

export interface ToolRenderItem {
  part?: CherryMessagePart
  id: string
  toolResponse: ToolResponseLike
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractCanonicalTool(part: ToolResponsePart): CanonicalToolCall | undefined {
  return readCherryCallMeta(part)?.canonicalTool
}

/**
 * Canonical tool identity for a tool part: reads `callProviderMetadata.cherry.canonicalTool`
 * when attached by runtime/read-boundary adapters; otherwise falls back to wire name.
 */
export function getCanonicalToolName(part: CherryMessagePart): string | undefined {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return undefined
  const toolPart = part as unknown as ToolResponsePart
  const canonical = extractCanonicalTool(toolPart)
  if (canonical) {
    const coreDisplayName = canonicalCoreDisplayToolName(canonical)
    if (coreDisplayName) return coreDisplayName
  }
  const toolName = getToolName(toolPart).trim()
  return toolName || undefined
}

function getDisplayToolName(part: ToolResponsePart, canonical?: CanonicalToolCall): string {
  if (canonical) {
    const coreDisplayName = canonicalCoreDisplayToolName(canonical)
    if (coreDisplayName) return coreDisplayName
  }
  return getToolName(part).trim() || 'unknown'
}

function mapPartStateToStatus(state: string | undefined, approved?: boolean): McpToolResponseStatus {
  switch (state) {
    case 'output-available':
      return 'done'
    case 'output-error':
      return 'error'
    case 'output-denied':
    case 'cancelled':
      return 'cancelled'
    case 'input-streaming':
      return 'streaming'
    case 'input-available':
      return 'invoking'
    case 'approval-responded':
      return approved === false ? 'cancelled' : 'pending'
    case 'approval-requested':
      return 'pending'
    default:
      return 'pending'
  }
}

function hasProviderMetadata(part: ToolResponsePart, provider: string): boolean {
  return isRecord(part.callProviderMetadata) && provider in part.callProviderMetadata
}

function isLegacyAgentToolName(toolName: string): boolean {
  return AGENT_TOOL_NAMES.has(toolName) || toolName.startsWith(AGENT_MCP_TOOLS_PREFIX)
}

function extractCherryToolMetadataFrom(metadata: unknown): ToolMetadata | undefined {
  if (!isRecord(metadata)) return undefined
  const cherry = isRecord(metadata.cherry) ? metadata.cherry : undefined
  const tool = cherry && isRecord(cherry.tool) ? cherry.tool : undefined
  if (!tool) return undefined
  return {
    description: typeof tool.description === 'string' ? tool.description : undefined,
    name: typeof tool.name === 'string' ? tool.name : undefined,
    serverId: typeof tool.serverId === 'string' ? tool.serverId : undefined,
    serverName: typeof tool.serverName === 'string' ? tool.serverName : undefined,
    type: isToolType(tool.type) ? tool.type : undefined
  }
}

function extractCherryToolMetadata(part: ToolResponsePart): ToolMetadata | undefined {
  const resultProviderMetadata = 'resultProviderMetadata' in part ? part.resultProviderMetadata : undefined
  const toolMetadata = 'toolMetadata' in part ? part.toolMetadata : undefined
  return (
    extractCherryToolMetadataFrom(toolMetadata) ??
    extractCherryToolMetadataFrom(part.callProviderMetadata) ??
    extractCherryToolMetadataFrom(resultProviderMetadata)
  )
}

function extractParentToolCallIdFrom(metadata: ProviderMetadata | undefined): string | undefined {
  if (!isRecord(metadata)) return undefined
  // claude's own namespace first, then the runtime-neutral one (dsh et al.).
  for (const namespace of ['claude-code', 'cherry'] as const) {
    const entry = isRecord(metadata[namespace]) ? metadata[namespace] : undefined
    const parentToolCallId = entry?.parentToolCallId ?? entry?.parentToolUseId
    if (typeof parentToolCallId === 'string' && parentToolCallId) return parentToolCallId
  }
  return undefined
}

function extractParentToolUseId(part: ToolResponsePart): string | undefined {
  const resultProviderMetadata = 'resultProviderMetadata' in part ? part.resultProviderMetadata : undefined
  return extractParentToolCallIdFrom(part.callProviderMetadata) ?? extractParentToolCallIdFrom(resultProviderMetadata)
}

function hasCherryTransport(metadata: ProviderMetadata | undefined): boolean {
  if (!isRecord(metadata)) return false
  const cherry = isRecord(metadata.cherry) ? metadata.cherry : undefined
  return typeof cherry?.transport === 'string' && cherry.transport.length > 0
}

function resolveToolType(
  part: ToolResponsePart,
  toolName: string,
  metadata?: ToolMetadata,
  canonical?: CanonicalToolCall
): ToolType {
  if (isMetaToolName(toolName)) return 'builtin'
  if (metadata?.type === 'mcp') return 'mcp'
  if (metadata?.type === 'provider') return 'provider'
  if (parseFunctionCallToolName(toolName)) return 'mcp'
  if (toolPartWasProviderExecuted(part)) return 'provider'
  if (
    toolName === WEB_SEARCH_TOOL_NAME ||
    toolName === PROVIDER_WEB_SEARCH_TOOL_NAME ||
    toolName === GENERATE_IMAGE_TOOL_NAME
  ) {
    return 'builtin'
  }
  if (canonical && canonical.kind !== 'custom') return 'provider'
  if (canonical) return 'builtin'
  if (hasProviderMetadata(part, 'claude-code') || hasCherryTransport(part.callProviderMetadata)) return 'provider'
  if (metadata?.type) return metadata.type
  if (part.type === 'dynamic-tool' && isLegacyAgentToolName(toolName)) return 'provider'
  if (part.type === 'dynamic-tool') return 'mcp'
  if (toolName.startsWith('builtin_')) return 'builtin'
  return 'builtin'
}

function toolPartWasProviderExecuted(part: ToolResponsePart): boolean {
  return 'providerExecuted' in part && part.providerExecuted === true
}

function buildMcpToolDescriptor(toolName: string, metadata?: ToolMetadata): McpTool {
  const parsed = parseFunctionCallToolName(toolName)
  const serverId = metadata?.serverId ?? parsed?.serverPart ?? 'unknown'
  const serverName = metadata?.serverName ?? parsed?.serverPart ?? 'MCP'
  const displayName = metadata?.name ?? parsed?.toolPart ?? toolName
  return {
    id: `${serverId}__${toolName}`,
    name: displayName,
    description: metadata?.description,
    type: 'mcp',
    serverId,
    serverName,
    inputSchema: { type: 'object', properties: {}, required: [] }
  }
}

function buildBaseToolDescriptor(toolType: Exclude<ToolType, 'mcp'>, toolCallId: string, toolName: string): BaseTool {
  const baseTool: BaseTool = {
    id: toolCallId,
    name: toolName,
    type: toolType
  }
  return baseTool
}

export function normalizeToolErrorResponse(errorText: string): unknown {
  return {
    isError: true,
    content: [{ type: 'text', text: errorText || 'Error' }]
  }
}

function normalizeErrorOutput(part: ToolResponsePart): unknown {
  if (part.state !== 'output-error') return undefined
  const deferred = part.resultProviderMetadata?.cherry?.deferredToolOutput
  return isDeferredToolOutput(deferred) ? deferred : normalizeToolErrorResponse(part.errorText)
}

export function buildToolResponseFromPart(part: CherryMessagePart, fallbackId?: string): ToolResponseLike | null {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return null

  const toolPart = part as unknown as ToolResponsePart
  const toolCallId = toolPart.toolCallId || fallbackId
  if (!toolCallId) return null
  const cherryMeta = readCherryCallMeta(toolPart)
  const canonicalTool = cherryMeta?.canonicalTool
  const approvalPrompt = cherryMeta?.approval
  const toolName = getDisplayToolName(toolPart, canonicalTool)
  const approval =
    typeof toolPart.approval?.approved === 'boolean'
      ? {
          approved: toolPart.approval.approved,
          ...(typeof toolPart.approval.reason === 'string' ? { reason: toolPart.approval.reason } : {})
        }
      : undefined
  const status =
    toolPart.state === 'output-available' && toolPart.preliminary
      ? 'invoking'
      : mapPartStateToStatus(toolPart.state, approval?.approved)

  const { response: rawResponse, metadata: outputMetadata } = extractOutputMetadata(toolPart.output)
  const cherryMetadata = extractCherryToolMetadata(toolPart)
  const metadata = outputMetadata ?? cherryMetadata
  const toolType = resolveToolType(toolPart, toolName, metadata, canonicalTool)
  const response = status === 'error' ? normalizeErrorOutput(toolPart) : (rawResponse ?? canonicalTool?.output)
  const parentToolUseId = extractParentToolUseId(toolPart)

  const partialArguments =
    (status === 'streaming' || status === 'invoking') && typeof toolPart.input === 'string' ? toolPart.input : undefined

  const canonicalAskArgs =
    canonicalTool?.kind === 'ask_user_question'
      ? { questions: canonicalTool.questions, ...(canonicalTool.answers && { answers: canonicalTool.answers }) }
      : undefined

  if (toolType === 'mcp') {
    const piResult = toolPart.state === 'output-error' ? toolPart.resultProviderMetadata?.pi?.result : toolPart.output
    const isPi = toolPart.callProviderMetadata?.cherry?.transport === 'pi-agent' || hasProviderMetadata(toolPart, 'pi')
    // Pi stores results with non-text blocks (e.g. a QR image) as a bare content array.
    const mcpResult = CallToolResultSchema.safeParse(
      isPi && isRecord(piResult)
        ? piResult.structuredContent
        : isPi && Array.isArray(piResult)
          ? { content: piResult }
          : undefined
    )
    const tool = buildMcpToolDescriptor(toolName, metadata)
    const mcpResponse: McpToolResponse = {
      id: toolCallId,
      tool,
      arguments: (canonicalAskArgs ?? toolPart.input) as McpToolResponse['arguments'],
      status,
      response: mcpResult.success ? mcpResult.data : response,
      ...(approval ? { approval } : {}),
      ...(canonicalTool ? { canonicalTool } : {}),
      ...(approvalPrompt ? { approvalPrompt } : {}),
      toolCallId,
      ...(parentToolUseId ? { parentToolUseId } : {}),
      ...(partialArguments ? { partialArguments } : {})
    }
    return mcpResponse
  }

  const tool = buildBaseToolDescriptor(toolType, toolCallId, toolName)
  const normalResponse: NormalToolResponse = {
    id: toolCallId,
    tool,
    arguments: (canonicalAskArgs ?? toolPart.input) as NormalToolResponse['arguments'],
    status,
    response,
    ...(approval ? { approval } : {}),
    ...(canonicalTool ? { canonicalTool } : {}),
    ...(approvalPrompt ? { approvalPrompt } : {}),
    toolCallId,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    ...(partialArguments ? { partialArguments } : {})
  }
  return normalResponse
}

/** Matched `ToolUIPart` plus decoded approval fields. */
export type ToolApprovalMatch = {
  part: CherryMessagePart
  state: string
  toolCallId: string
  messageId: string
  approvalId: string
  input?: unknown
}

/**
 * Locate the `ToolUIPart` in PartsContext matching `toolCallId`. Used by
 * every approval card + waiting-state check — AI-SDK-v6 is the sole
 * source of truth for approval state after the message-parts migration.
 */
export function findToolPartByCallId(
  partsMap: MessagePartRows | null | undefined,
  toolCallId: string | undefined
): ToolApprovalMatch | null {
  if (!partsMap || !toolCallId) return null
  for (const [messageId, parts] of messagePartEntries(partsMap)) {
    for (const part of parts) {
      if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) continue
      const p = part as unknown as ToolResponsePart
      if (p.toolCallId !== toolCallId) continue
      const approvalId = p.approval?.id
      if (!approvalId) continue
      return {
        part,
        state: p.state ?? '',
        toolCallId,
        messageId,
        approvalId,
        input: p.input
      }
    }
  }
  return null
}

export function isToolPartAwaitingApproval(
  partsMap: MessagePartRows | null | undefined,
  toolCallId: string | undefined
): boolean {
  return findToolPartByCallId(partsMap, toolCallId)?.state === APPROVAL_REQUESTED
}
