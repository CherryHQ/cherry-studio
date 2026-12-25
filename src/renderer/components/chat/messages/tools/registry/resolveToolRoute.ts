import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { getAgentConfigToolKind, isAgentConfigToolNameCandidate } from '@shared/ai/agentConfigToolKind'
import {
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  CRON_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_MANAGE_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  MCP_RESOURCE_LIST_TOOL_NAME,
  MCP_RESOURCE_READ_TOOL_NAME,
  PROVIDER_WEB_SEARCH_TOOL_NAME,
  REPORT_ARTIFACTS_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import {
  CHERRY_CUSTOM_TOOL_TYPE,
  CHERRY_MCP_SERVER,
  isKnownCherryMcpServer,
  isSubagentToolName,
  LEGACY_CHERRY_MCP_SERVER,
  matchesCherryServer,
  normalizeCherryMcpServerId,
  stripCherryBuiltinPrefixes
} from '@shared/ai/tools/cherryToolIdentity'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import { extractDelegationReceiptFromToolView, isDelegationToolCall } from '../agent/sessionToolResult'
import { getAutomationReplKind } from '../automation/automationRepl'
import { isChannelAuthQrRequest } from '../channelConfigTool'
import { isCodemodeToolName, isMetaToolName } from '../meta/metaToolNames'
import { getAgentNavigateResult } from '../model/navigateResult'
import { getPrepareDiagnosticReportResult } from '../model/prepareDiagnosticReportResult'
import { getResourceIdentityResult } from '../model/resourceIdentityResult'
import { getScheduledTaskResult, isTaskWriteToolResponse } from '../model/scheduledTaskResult'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'
import { isGenerateImageToolName } from '../painting/generateImageTool'
import { AGENT_TOOL_NAME_SET, AgentToolsType, isAskUserQuestionToolName } from '../shared/agentToolTypes'

/**
 * Pure data routing descriptor returned by {@link resolveToolRoute}.
 * Must remain free of React/JSX imports so routing can be tested and reused without UI dependencies.
 */
export type ToolPlacement = 'timeline' | 'subtask' | 'inline-card' | 'hidden'

export type ToolRouteKind =
  | 'gen-ui'
  | 'navigate-card'
  | 'diagnostic-report-card'
  | 'resource-identity-card'
  | 'scheduled-task-card'
  | 'agent-delegation-card'
  | 'report-artifacts'
  | 'channel-auth-qr'
  | 'automation-repl'
  | 'meta-tool'
  | 'knowledge-search'
  | 'web-search'
  | 'generate-image'
  | 'ask-user-question'
  | 'cherry-session'
  | 'agent-config'
  | 'agent-tool'
  | 'mcp-fallback'

export interface ResolvedToolRoute {
  kind: ToolRouteKind
  placement: ToolPlacement
}

const DEDICATED_AGENT_SERVERS = new Set<string>([
  ...Object.values(CHERRY_MCP_SERVER),
  LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS,
  LEGACY_CHERRY_MCP_SERVER.AGENT_MEMORY
])

const CHERRY_SESSION_SHORT_NAMES = new Set<string>([
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_READ_TOOL_NAME
])

const CHERRY_AGENT_TOOL_NAMES = new Set<string>([
  'todo_write',
  'web_fetch',
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_MANAGE_TOOL_NAME,
  MCP_RESOURCE_LIST_TOOL_NAME,
  MCP_RESOURCE_READ_TOOL_NAME,
  'memory'
])

function hasDeferredRawOutput(view: ToolCallView): boolean {
  const raw = getToolCallRawOutput(view)
  return isDeferredToolOutput(raw) || isPersistedToolOutput(raw)
}

function isAgentToolName(wireName: string): boolean {
  return AGENT_TOOL_NAME_SET.has(wireName) || wireName.startsWith('mcp__')
}

function isCherrySessionWireTool(
  wireName: string,
  normalizedServer: string | undefined,
  mcpToolName: string | undefined
): boolean {
  const isWorkspace =
    normalizedServer === undefined ||
    matchesCherryServer(normalizedServer, CHERRY_MCP_SERVER.WORKSPACE, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS])
  if (CHERRY_SESSION_SHORT_NAMES.has(wireName)) return isWorkspace
  return (
    normalizedServer !== undefined &&
    matchesCherryServer(normalizedServer, CHERRY_MCP_SERVER.WORKSPACE, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]) &&
    mcpToolName !== undefined &&
    CHERRY_SESSION_SHORT_NAMES.has(mcpToolName)
  )
}

function isCodemodeCanonicalTool(canonical: CanonicalToolCall): boolean {
  if (canonical.kind !== 'custom') return false
  if (canonical.customType === 'pi:codemode') return true
  if (canonical.customType !== CHERRY_CUSTOM_TOOL_TYPE.META) return false
  const payload = canonical.payload
  if (!isPlainRecord(payload)) return false
  return isCodemodeToolName(typeof payload.toolName === 'string' ? payload.toolName : undefined)
}

function routeCanonicalTool(canonical: CanonicalToolCall): ResolvedToolRoute | null {
  if (canonical.kind === 'custom') {
    if (isCodemodeCanonicalTool(canonical)) {
      return { kind: 'agent-tool', placement: 'timeline' }
    }
    switch (canonical.customType) {
      case CHERRY_CUSTOM_TOOL_TYPE.REPORT_ARTIFACTS:
        return { kind: 'report-artifacts', placement: 'hidden' }
      case CHERRY_CUSTOM_TOOL_TYPE.AUTOMATION_REPL:
        return { kind: 'automation-repl', placement: 'timeline' }
      case CHERRY_CUSTOM_TOOL_TYPE.META:
        return { kind: 'meta-tool', placement: 'timeline' }
      case CHERRY_CUSTOM_TOOL_TYPE.KB_SEARCH:
        return { kind: 'knowledge-search', placement: 'timeline' }
      case CHERRY_CUSTOM_TOOL_TYPE.GENERATE_IMAGE:
        return { kind: 'generate-image', placement: 'timeline' }
      case CHERRY_CUSTOM_TOOL_TYPE.SESSION_CREATE:
      case CHERRY_CUSTOM_TOOL_TYPE.SESSION_SEND:
        return { kind: 'cherry-session', placement: 'timeline' }
      case CHERRY_CUSTOM_TOOL_TYPE.TO_MARKDOWN:
        return { kind: 'agent-tool', placement: 'timeline' }
      default:
        return null
    }
  }
  switch (canonical.kind) {
    case 'subagent':
      return { kind: 'agent-tool', placement: 'subtask' }
    case 'ask_user_question':
      return { kind: 'ask-user-question', placement: 'timeline' }
    case 'web_search':
      return { kind: 'web-search', placement: 'timeline' }
    default:
      return null
  }
}

function routeDedicatedOrBuiltinTool(
  wireName: string,
  normalizedServer: string | undefined,
  mcpToolName: string | undefined,
  hasCanonical: boolean
): ResolvedToolRoute | null {
  if (isCodemodeToolName(wireName)) {
    return { kind: 'agent-tool', placement: 'timeline' }
  }
  if (isMetaToolName(wireName)) {
    return { kind: 'meta-tool', placement: 'timeline' }
  }
  if (wireName === KB_SEARCH_TOOL_NAME || wireName === 'builtin_knowledge_search') {
    return { kind: 'knowledge-search', placement: 'timeline' }
  }
  if (
    wireName === WEB_SEARCH_TOOL_NAME ||
    wireName === PROVIDER_WEB_SEARCH_TOOL_NAME ||
    wireName === AgentToolsType.WebSearch ||
    wireName.startsWith('builtin_web_search') ||
    (matchesCherryServer(normalizedServer, CHERRY_MCP_SERVER.WEB_SEARCH, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]) &&
      mcpToolName === WEB_SEARCH_TOOL_NAME)
  ) {
    return { kind: 'web-search', placement: 'timeline' }
  }
  if (isGenerateImageToolName(wireName) || wireName.endsWith(`__${GENERATE_IMAGE_TOOL_NAME}`)) {
    return { kind: 'generate-image', placement: 'timeline' }
  }
  if (isAskUserQuestionToolName(wireName)) {
    return { kind: 'ask-user-question', placement: 'timeline' }
  }
  if (wireName === 'builtin_memory' || wireName === 'builtin_web_fetch') {
    return { kind: 'agent-tool', placement: 'timeline' }
  }
  if (wireName.startsWith('builtin_')) {
    return hasCanonical ? { kind: 'agent-tool', placement: 'timeline' } : { kind: 'agent-tool', placement: 'hidden' }
  }
  if (isCherrySessionWireTool(wireName, normalizedServer, mcpToolName)) {
    return { kind: 'cherry-session', placement: 'timeline' }
  }
  if (
    CHERRY_AGENT_TOOL_NAMES.has(wireName) ||
    (mcpToolName !== undefined && CHERRY_AGENT_TOOL_NAMES.has(mcpToolName)) ||
    isAgentToolName(wireName)
  ) {
    return { kind: 'agent-tool', placement: 'timeline' }
  }
  return null
}

/**
 * Resolve a {@link ToolCallView} into a single render route in O(1) without touching React/JSX.
 */
export function resolveToolRoute(view: ToolCallView): ResolvedToolRoute {
  const { wireName, mcp, toolType } = view.identity
  const canonical = view.canonical
  const parsed = !mcp ? parseFunctionCallToolName(wireName) : undefined
  const rawServer = mcp?.serverId ?? parsed?.serverPart
  const mcpToolName = mcp?.toolName ?? parsed?.toolPart
  const normalizedServer = normalizeCherryMcpServerId(rawServer)

  if (
    view.execution.phase === 'done' &&
    isDelegationToolCall(view) &&
    (hasDeferredRawOutput(view) || extractDelegationReceiptFromToolView(view) !== undefined)
  ) {
    return { kind: 'agent-delegation-card', placement: 'inline-card' }
  }

  // Unrelated servers can expose the same names and output shape as a local action.
  if (mcp && !canonical && !isKnownCherryMcpServer(normalizedServer ?? '')) {
    return { kind: 'mcp-fallback', placement: 'timeline' }
  }

  // 1. GenUI
  if (isGenUiToolName(mcp?.toolName ?? wireName, mcp?.serverId)) {
    return { kind: 'gen-ui', placement: 'timeline' }
  }

  // 2. Report artifacts (standalone surface, excluded from ToolBlockGroup)
  const isFilesServer =
    !mcp || matchesCherryServer(normalizedServer, CHERRY_MCP_SERVER.FILES, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS])
  if (
    isFilesServer &&
    (stripCherryBuiltinPrefixes(wireName) === REPORT_ARTIFACTS_TOOL_NAME ||
      wireName.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`))
  ) {
    return { kind: 'report-artifacts', placement: 'hidden' }
  }

  // 3. Subtask launcher
  if (isSubagentToolName(wireName)) {
    return { kind: 'agent-tool', placement: 'subtask' }
  }

  // 4. Domain server tools (evaluated before canonical and generic MCP fallback)
  if ((wireName === 'navigate' || wireName.endsWith('__navigate')) && view.execution.phase === 'done') {
    if (getAgentNavigateResult(view) !== undefined) {
      return { kind: 'navigate-card', placement: 'inline-card' }
    }
  }

  if (
    (wireName === 'prepare_diagnostic_report' || wireName.endsWith('__prepare_diagnostic_report')) &&
    view.execution.phase === 'done' &&
    (hasDeferredRawOutput(view) || getPrepareDiagnosticReportResult(view) !== undefined)
  ) {
    return { kind: 'diagnostic-report-card', placement: 'inline-card' }
  }

  if (isAgentConfigToolNameCandidate(wireName)) {
    const configKind = rawServer && mcpToolName ? getAgentConfigToolKind(rawServer, mcpToolName) : undefined
    if (configKind) {
      if (
        view.execution.phase === 'done' &&
        (hasDeferredRawOutput(view) || getResourceIdentityResult(view) !== undefined)
      ) {
        return { kind: 'resource-identity-card', placement: 'inline-card' }
      }
      return { kind: 'agent-config', placement: 'timeline' }
    }
  }

  if (
    (wireName === CRON_TOOL_NAME || wireName.endsWith(`__${CRON_TOOL_NAME}`)) &&
    view.execution.phase === 'done' &&
    isTaskWriteToolResponse(view) &&
    (hasDeferredRawOutput(view) || getScheduledTaskResult(view) !== undefined)
  ) {
    return { kind: 'scheduled-task-card', placement: 'inline-card' }
  }

  if (wireName === 'config' || wireName.endsWith('__config')) {
    if (isChannelAuthQrRequest(view)) {
      return { kind: 'channel-auth-qr', placement: 'timeline' }
    }
  }

  // 5. Explicit canonical tool routing (custom types + subagent/ask_user/web_search)
  if (canonical) {
    const canonicalRoute = routeCanonicalTool(canonical)
    if (canonicalRoute) return canonicalRoute
  }

  // 6. Automation REPL
  if (getAutomationReplKind(view.identity)) {
    return { kind: 'automation-repl', placement: 'timeline' }
  }

  // 7. Dedicated agent servers & non-MCP built-in tools
  const isDedicatedServer = normalizedServer !== undefined && DEDICATED_AGENT_SERVERS.has(normalizedServer)
  if (toolType !== 'mcp' || isDedicatedServer) {
    const dedicatedRoute = routeDedicatedOrBuiltinTool(wireName, normalizedServer, mcpToolName, canonical !== undefined)
    if (dedicatedRoute) return dedicatedRoute
  }

  // 8. Remaining canonical tool call kinds (ahead of generic MCP fallback)
  if (canonical) {
    return { kind: 'agent-tool', placement: 'timeline' }
  }

  // 8. Generic MCP fallback
  if (toolType === 'mcp' || mcp !== undefined) {
    return { kind: 'mcp-fallback', placement: 'timeline' }
  }

  // 9. Provider native tool fallback
  if (toolType === 'provider') {
    return { kind: 'agent-tool', placement: 'timeline' }
  }

  return { kind: 'agent-tool', placement: 'hidden' }
}

/** Whether a {@link ToolCallView} renders inside the message timeline / ToolBlockGroup. */
export function canRenderToolCall(view: ToolCallView): boolean {
  const route = resolveToolRoute(view)
  return route.placement !== 'hidden' && route.kind !== 'report-artifacts'
}
