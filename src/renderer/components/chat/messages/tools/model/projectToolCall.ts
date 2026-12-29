import type { DynamicToolUIPart, ProviderMetadata, ToolUIPart, UIDataTypes, UIMessagePart, UITools } from 'ai'
import { getToolName, isToolUIPart } from 'ai'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { extractOutputMetadata, isToolType, type ToolMetadata, type ToolType } from '@renderer/utils/message/toolOutput'
import { GENERATE_IMAGE_TOOL_NAME, PROVIDER_WEB_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import { isDeferredToolInput, isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

import { isMetaToolName } from '../meta/metaToolNames'
import { AGENT_TOOL_NAME_SET, AgentToolsType } from '../shared/agentToolTypes'
import { getPartParentToolCallId } from '../toolParentMetadata'
import { readCachedCherryCallMeta } from './cherryMetaCache'
import { extractNormalizedErrorText, normalizeToolOutput } from './normalizeToolOutput'
import {
  type NormalizedToolOutput,
  type ToolCallMcpIdentity,
  type ToolCallView,
  type ToolExecutionState
} from './toolCallView'

type ToolResponsePart = ToolUIPart<UITools> | DynamicToolUIPart

const AGENT_MCP_TOOLS_PREFIX = 'mcp__'
const TASK_PLAN_LEGACY_TOOL_NAMES = new Set<string>([
  AgentToolsType.TodoWrite,
  'todo_write',
  AgentToolsType.TaskCreate,
  AgentToolsType.TaskUpdate,
  AgentToolsType.TaskList,
  AgentToolsType.TaskGet
])
const toolCallViewCache = new WeakMap<object, ToolCallView>()
const fallbackToolCallViewCache = new WeakMap<object, Map<string, ToolCallView | null>>()

/** Map a canonical core tool kind to its legacy display `AgentToolsType` label. */
export function getCanonicalCoreDisplayToolName(canonical: CanonicalToolCall): AgentToolsType | undefined {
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

function hasProviderMetadata(part: ToolResponsePart, provider: string): boolean {
  return isPlainRecord(part.callProviderMetadata) && provider in part.callProviderMetadata
}

function hasCherryTransport(metadata: ProviderMetadata | undefined): boolean {
  if (!isPlainRecord(metadata)) return false
  const cherry = isPlainRecord(metadata.cherry) ? metadata.cherry : undefined
  return typeof cherry?.transport === 'string' && cherry.transport.length > 0
}

function extractCherryToolMetadataFrom(metadata: unknown): ToolMetadata | undefined {
  if (!isPlainRecord(metadata)) return undefined
  const cherry = isPlainRecord(metadata.cherry) ? metadata.cherry : undefined
  const tool = cherry && isPlainRecord(cherry.tool) ? cherry.tool : undefined
  if (!tool) return undefined
  return {
    connector: tool.type === 'mcp' && typeof tool.connector === 'string' ? tool.connector : undefined,
    title: typeof tool.title === 'string' ? tool.title : undefined,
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

function isLegacyAgentToolName(toolName: string): boolean {
  return AGENT_TOOL_NAME_SET.has(toolName) || toolName.startsWith(AGENT_MCP_TOOLS_PREFIX)
}

function resolveToolType(
  part: ToolResponsePart,
  displayName: string,
  wireName: string,
  metadata?: ToolMetadata,
  canonical?: CanonicalToolCall
): ToolType {
  if (isMetaToolName(displayName) || isMetaToolName(wireName)) return 'builtin'
  if (metadata?.type === 'mcp') return 'mcp'
  if (metadata?.type === 'provider') return 'provider'
  if (canonical && canonical.kind !== 'custom' && canonical.kind !== 'generic') return 'provider'
  if (parseFunctionCallToolName(displayName) || parseFunctionCallToolName(wireName)) return 'mcp'
  if ('providerExecuted' in part && part.providerExecuted === true) return 'provider'
  if (
    wireName === WEB_SEARCH_TOOL_NAME ||
    wireName === PROVIDER_WEB_SEARCH_TOOL_NAME ||
    wireName === GENERATE_IMAGE_TOOL_NAME
  ) {
    return 'builtin'
  }
  if (canonical && canonical.kind !== 'custom') return 'provider'
  if (canonical) return 'builtin'
  if (hasProviderMetadata(part, 'claude-code') || hasCherryTransport(part.callProviderMetadata)) return 'provider'
  if (metadata?.type) return metadata.type
  if (part.type === 'dynamic-tool' && isLegacyAgentToolName(wireName)) return 'provider'
  if (part.type === 'dynamic-tool') return 'mcp'
  if (wireName.startsWith('builtin_')) return 'builtin'
  return 'builtin'
}

function buildMcpIdentity(
  wireName: string,
  displayName: string,
  metadata?: ToolMetadata,
  connector?: string
): ToolCallMcpIdentity {
  const parsed = parseFunctionCallToolName(wireName) ?? parseFunctionCallToolName(displayName)
  return {
    ...(connector && { connector }),
    serverId: metadata?.serverId ?? parsed?.serverPart ?? 'unknown',
    serverName: metadata?.serverName ?? parsed?.serverPart ?? 'MCP',
    toolName: metadata?.name ?? parsed?.toolPart ?? displayName,
    ...(metadata?.title?.trim() ? { title: metadata.title.trim() } : {}),
    ...(metadata?.description ? { description: metadata.description } : {})
  }
}

function buildInlineErrorOutput(text: string): NormalizedToolOutput {
  return {
    storage: 'inline',
    raw: { isError: true, content: [{ type: 'text', text }] },
    text,
    isError: true
  }
}

function isExplicitPlanToolFailure(part: ToolResponsePart, canonical: CanonicalToolCall | undefined): boolean {
  const name = canonical ? getCanonicalCoreDisplayToolName(canonical) : getToolName(part).trim()
  if (!name || !TASK_PLAN_LEGACY_TOOL_NAMES.has(name)) return false
  const raw = part.output !== undefined ? part.output : canonical?.output
  if (!isPlainRecord(raw)) return false
  const wrapped = isPlainRecord(raw.content) ? raw.content : undefined
  if (raw.isError === true || wrapped?.isError === true) return true
  return name === AgentToolsType.TaskUpdate && (raw.success === false || wrapped?.success === false)
}

function buildExecutionState(
  part: ToolResponsePart,
  output: NormalizedToolOutput | undefined,
  canonical: CanonicalToolCall | undefined,
  approvalPrompt: ToolCallView['approvalPrompt']
): { execution: ToolExecutionState; approval: ToolCallView['approval'] } {
  const approval =
    typeof part.approval?.approved === 'boolean'
      ? {
          approved: part.approval.approved,
          ...(typeof part.approval.reason === 'string' ? { reason: part.approval.reason } : {})
        }
      : undefined
  const partState = part.state as string | undefined

  if (partState === 'input-streaming') {
    return {
      execution: {
        phase: 'streaming-input',
        ...(typeof part.input === 'string' ? { partialInput: part.input } : {})
      },
      approval
    }
  }

  if (partState === 'approval-requested') {
    return {
      execution: {
        phase: 'awaiting-approval',
        ...(typeof part.approval?.id === 'string' ? { approvalId: part.approval.id } : {}),
        ...(approvalPrompt ? { prompt: approvalPrompt } : {})
      },
      approval
    }
  }

  if (partState === 'approval-responded') {
    if (approval?.approved === false) {
      return {
        execution: {
          phase: 'denied',
          ...(approval.reason ? { reason: approval.reason } : {}),
          ...(output ? { output } : {})
        },
        approval
      }
    }
    return {
      execution: {
        phase: 'running',
        ...(output ? { preliminaryOutput: output } : {})
      },
      approval
    }
  }

  if (partState === 'output-denied') {
    return {
      execution: {
        phase: 'denied',
        ...(approval?.reason ? { reason: approval.reason } : {}),
        ...(output ? { output } : {})
      },
      approval
    }
  }

  if (partState === 'cancelled') {
    if (approval?.approved === false) {
      return {
        execution: {
          phase: 'denied',
          ...(approval.reason ? { reason: approval.reason } : {}),
          ...(output ? { output } : {})
        },
        approval
      }
    }
    return {
      execution: {
        phase: 'aborted',
        ...(output ? { output } : {})
      },
      approval
    }
  }

  if (partState === 'output-error') {
    const resultMetadata = 'resultProviderMetadata' in part ? part.resultProviderMetadata : undefined
    const resultCherry = isPlainRecord(resultMetadata?.cherry) ? resultMetadata.cherry : undefined
    const deferredError = resultCherry?.deferredToolOutput
    if (isDeferredToolOutput(deferredError)) {
      const errorText = extractNormalizedErrorText(undefined, 'errorText' in part ? part.errorText : undefined)
      return {
        execution: {
          phase: 'error',
          ...(errorText ? { errorText } : {}),
          output: { storage: 'deferred', ref: deferredError }
        },
        approval
      }
    }
    const rawErrorText = 'errorText' in part ? part.errorText : undefined
    const errorText = extractNormalizedErrorText(
      output?.storage === 'inline' ? output.raw : undefined,
      rawErrorText || 'Error'
    )
    const normalizedErrorOutput =
      output ?? (errorText ? buildInlineErrorOutput(errorText) : buildInlineErrorOutput('Error'))
    return {
      execution: {
        phase: 'error',
        ...(errorText ? { errorText } : {}),
        output: normalizedErrorOutput
      },
      approval
    }
  }

  if (partState === 'output-available') {
    if ('preliminary' in part && Boolean(part.preliminary)) {
      return {
        execution: {
          phase: 'running',
          ...(output ? { preliminaryOutput: output } : {})
        },
        approval
      }
    }
    const isFailed =
      canonical?.status === 'failed' ||
      (output?.storage === 'inline' && output.isError) ||
      isExplicitPlanToolFailure(part, canonical)
    if (isFailed) {
      const errorText =
        extractNormalizedErrorText(output?.storage === 'inline' ? output.raw : undefined) ??
        extractNormalizedErrorText(part.output)
      return {
        execution: {
          phase: 'error',
          ...(errorText ? { errorText } : {}),
          ...(output ? { output } : {})
        },
        approval
      }
    }
    return {
      execution: {
        phase: 'done',
        output: output ?? { storage: 'inline', raw: undefined, isError: false }
      },
      approval
    }
  }

  // `input-available` or unrecognized state falls into active running state.
  return {
    execution: {
      phase: 'running',
      ...(output ? { preliminaryOutput: output } : {})
    },
    approval
  }
}

/**
 * Single boundary projection from a raw AI SDK `ToolUIPart` to an immutable `ToolCallView`.
 * Memoized by `(part, effectiveToolCallId)` so repeated layout/digest/render passes parse metadata at most once.
 */
export function projectToolCall(part: CherryMessagePart, fallbackId?: string): ToolCallView | null {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return null

  const cacheKey = part as object
  const toolPart = part as unknown as ToolResponsePart
  const explicitToolCallId = toolPart.toolCallId || undefined

  if (explicitToolCallId) {
    const cached = toolCallViewCache.get(cacheKey)
    if (cached) return cached
  } else {
    const idKey = fallbackId ?? ''
    const byId = fallbackToolCallViewCache.get(cacheKey)
    if (byId?.has(idKey)) {
      return byId.get(idKey) ?? null
    }
    if (!fallbackId) {
      const nextById = byId ?? new Map<string, ToolCallView | null>()
      nextById.set(idKey, null)
      fallbackToolCallViewCache.set(cacheKey, nextById)
      return null
    }
  }

  const toolCallId = explicitToolCallId ?? fallbackId
  if (!toolCallId) return null

  const cherryMeta = readCachedCherryCallMeta(toolPart)
  const canonicalTool = cherryMeta?.canonicalTool
  const deferredEdit = cherryMeta?.deferredEdit
  const approvalPrompt = cherryMeta?.approval
  const deferredInput = isDeferredToolInput(toolPart.input) ? toolPart.input : undefined
  const wireName = getToolName(toolPart).trim() || 'unknown'
  const canonicalDisplay = canonicalTool ? getCanonicalCoreDisplayToolName(canonicalTool) : undefined
  const displayName = canonicalDisplay ?? wireName

  const { response: extractedResponse, metadata: outputMetadata } = extractOutputMetadata(toolPart.output)
  const cherryMetadata = extractCherryToolMetadata(toolPart)
  const metadata = outputMetadata ?? cherryMetadata
  const toolType = resolveToolType(toolPart, displayName, wireName, metadata, canonicalTool)
  const mcp =
    toolType === 'mcp' ? buildMcpIdentity(wireName, displayName, metadata, cherryMetadata?.connector) : undefined

  const resultMetadata = 'resultProviderMetadata' in toolPart ? toolPart.resultProviderMetadata : undefined
  const resultPi = isPlainRecord(resultMetadata?.pi) ? resultMetadata.pi : undefined
  const isPi = hasCherryTransport(toolPart.callProviderMetadata)
    ? isPlainRecord(toolPart.callProviderMetadata?.cherry) &&
      toolPart.callProviderMetadata.cherry.transport === 'pi-agent'
    : hasProviderMetadata(toolPart, 'pi')
  const piResult = toolPart.state === 'output-error' ? resultPi?.result : toolPart.output

  const normalizedOutput = normalizeToolOutput({
    rawOutput: toolPart.output,
    canonicalOutput: canonicalTool?.output,
    piResult,
    isPiTransport: toolType === 'mcp' && isPi,
    preExtractedResponse: extractedResponse
  })

  const { execution, approval } = buildExecutionState(toolPart, normalizedOutput, canonicalTool, approvalPrompt)
  const parentToolCallId = getPartParentToolCallId(part)
  const canonicalAskArgs =
    canonicalTool?.kind === 'ask_user_question'
      ? { questions: canonicalTool.questions, ...(canonicalTool.answers && { answers: canonicalTool.answers }) }
      : undefined

  const displayInput = canonicalAskArgs ?? (deferredInput ? (deferredInput.summary ?? {}) : toolPart.input)
  const toolTaskId = toolPart.callProviderMetadata?.pi?.toolTaskId
  const view: ToolCallView = {
    id: toolCallId,
    identity: {
      toolCallId,
      ...(typeof toolTaskId === 'string' && { toolTaskId }),
      wireName,
      displayName: mcp ? mcp.toolName : displayName,
      toolType,
      ...(parentToolCallId ? { parentToolCallId } : {}),
      ...(mcp ? { mcp } : {})
    },
    ...(canonicalTool ? { canonical: canonicalTool } : {}),
    input: displayInput,
    ...(deferredInput ? { deferredInput } : {}),
    ...(deferredEdit ? { deferredEdit } : {}),
    execution,
    ...(approvalPrompt ? { approvalPrompt } : {}),
    ...(approval ? { approval } : {}),
    turnEnded: Boolean(canonicalTool?.turnEnded)
  }

  if (explicitToolCallId) {
    toolCallViewCache.set(cacheKey, view)
  } else {
    let byId = fallbackToolCallViewCache.get(cacheKey)
    if (!byId) {
      byId = new Map()
      fallbackToolCallViewCache.set(cacheKey, byId)
    }
    byId.set(fallbackId ?? '', view)
  }
  return view
}
