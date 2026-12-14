import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import type { BaseTool, McpTool } from '@renderer/types/tool'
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
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'

import { getAutomationReplKind } from '../automation/automationRepl'
import { isChannelAuthQrRequest } from '../channelConfigTool'
import { isMetaToolName } from '../meta/metaToolNames'
import { getAgentNavigateResult } from '../model/navigateResult'
import { getPrepareDiagnosticReportResult } from '../model/prepareDiagnosticReportResult'
import { toLegacyToolResponse } from '../model/projectToolCall'
import { getResourceIdentityResult } from '../model/resourceIdentityResult'
import { getScheduledTaskResult, isTaskWriteToolResponse } from '../model/scheduledTaskResult'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'
import { AgentToolsType, isAskUserQuestionToolName } from '../shared/agentToolTypes'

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

const DEDICATED_AGENT_SERVERS = new Set(['cherry-tools', 'agent-memory'])

const AGENT_TOOL_NAMES = new Set<string>(Object.values(AgentToolsType))

const CHERRY_SESSION_SHORT_NAMES = new Set<string>([
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_READ_TOOL_NAME
])

const CHERRY_AGENT_TOOL_NAMES = new Set<string>([
  'web_fetch',
  KB_SEARCH_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_MANAGE_TOOL_NAME,
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_SEND_TOOL_NAME,
  MCP_RESOURCE_LIST_TOOL_NAME,
  MCP_RESOURCE_READ_TOOL_NAME,
  'memory'
])

function normalizeServerId(serverId: string | undefined): string | undefined {
  return serverId === 'cherry_tools' ? 'cherry-tools' : serverId
}

function hasDeferredRawOutput(view: ToolCallView): boolean {
  const raw = getToolCallRawOutput(view)
  return isDeferredToolOutput(raw) || isPersistedToolOutput(raw)
}

function asAutomationToolDescriptor(view: ToolCallView): BaseTool | McpTool {
  const { wireName, toolType, mcp } = view.identity
  if (mcp) {
    return {
      id: wireName,
      name: wireName,
      type: 'mcp',
      serverId: mcp.serverId,
      serverName: mcp.serverName,
      inputSchema: { type: 'object', properties: {}, required: [] }
    }
  }
  return { id: wireName, name: wireName, type: toolType }
}

function isAgentToolName(wireName: string): boolean {
  return AGENT_TOOL_NAMES.has(wireName) || wireName.startsWith('mcp__')
}

function isCherrySessionWireTool(
  wireName: string,
  normalizedServer: string | undefined,
  mcpToolName: string | undefined
): boolean {
  if (CHERRY_SESSION_SHORT_NAMES.has(wireName))
    return normalizedServer === undefined || normalizedServer === 'cherry-tools'
  return normalizedServer === 'cherry-tools' && mcpToolName !== undefined && CHERRY_SESSION_SHORT_NAMES.has(mcpToolName)
}

function isGenerateImageName(wireName: string): boolean {
  return (
    wireName === GENERATE_IMAGE_TOOL_NAME ||
    wireName === `builtin_${GENERATE_IMAGE_TOOL_NAME}` ||
    wireName.endsWith(`__${GENERATE_IMAGE_TOOL_NAME}`)
  )
}

function routeDedicatedOrBuiltinTool(
  wireName: string,
  normalizedServer: string | undefined,
  mcpToolName: string | undefined,
  hasCanonical: boolean
): ResolvedToolRoute | null {
  if (isMetaToolName(wireName)) {
    return { kind: 'meta-tool', placement: 'timeline' }
  }
  if (wireName === KB_SEARCH_TOOL_NAME || wireName === 'builtin_knowledge_search') {
    return { kind: 'knowledge-search', placement: 'timeline' }
  }
  if (
    wireName === WEB_SEARCH_TOOL_NAME ||
    wireName === PROVIDER_WEB_SEARCH_TOOL_NAME ||
    wireName.startsWith('builtin_web_search') ||
    (normalizedServer === 'cherry-tools' && mcpToolName === 'web_search')
  ) {
    return { kind: 'web-search', placement: 'timeline' }
  }
  if (isGenerateImageName(wireName)) {
    return { kind: 'generate-image', placement: 'timeline' }
  }
  if (isAskUserQuestionToolName(wireName)) {
    return { kind: 'ask-user-question', placement: 'timeline' }
  }
  if (wireName === 'builtin_memory') {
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
 *
 * Priority order prevents MCP fallback from swallowing canonical / dedicated / domain tools:
 * 1. GenUI (`isGenUiToolName`)
 * 2. Report artifacts (`hidden` from ToolBlockGroup; rendered standalone)
 * 3. Subtask (`Agent` / `Task` / canonical `subagent`)
 * 4. Domain server inline cards & QR auth (`navigate`, `diagnostic-report`, `agent-config`/`resource-identity`, `scheduled-task`, `channel-auth-qr`)
 * 5. Automation REPL
 * 6. Built-in & dedicated agent server tools (`cherry-tools`, `agent-memory`, non-MCP built-ins)
 * 7. Canonical tool calls (`web_search` -> `'web-search'`, others -> `'agent-tool'`)
 * 8. Generic MCP fallback (`identity.mcp !== undefined` or `toolType === 'mcp'`)
 * 9. Provider tool (`toolType === 'provider'`) -> `'agent-tool'`
 * 10. Hidden otherwise
 */
export function resolveToolRoute(view: ToolCallView): ResolvedToolRoute {
  const { wireName, mcp, toolType } = view.identity
  const canonical = view.canonical
  const parsed = !mcp ? parseFunctionCallToolName(wireName) : undefined
  const rawServer = mcp?.serverId ?? parsed?.serverPart
  const mcpToolName = mcp?.toolName ?? parsed?.toolPart
  const normalizedServer = normalizeServerId(rawServer)

  let cachedLegacy: McpToolResponse | NormalToolResponse | undefined
  const getLegacy = () => (cachedLegacy ??= toLegacyToolResponse(view))

  // 1. GenUI
  if (isGenUiToolName(mcp?.toolName ?? wireName, mcp?.serverId)) {
    return { kind: 'gen-ui', placement: 'timeline' }
  }

  // 2. Report artifacts (standalone surface, excluded from ToolBlockGroup)
  const isCherryToolsServer = !mcp || normalizedServer === 'cherry-tools' || mcp.serverName === 'cherry-tools'
  if (
    isCherryToolsServer &&
    (wireName === REPORT_ARTIFACTS_TOOL_NAME || wireName.endsWith(`__${REPORT_ARTIFACTS_TOOL_NAME}`))
  ) {
    return { kind: 'report-artifacts', placement: 'hidden' }
  }

  // 3. Subtask launcher
  if (wireName === AgentToolsType.Agent || wireName === AgentToolsType.Task || canonical?.kind === 'subagent') {
    return { kind: 'agent-tool', placement: 'subtask' }
  }

  // 4. Domain server tools (evaluated before canonical and generic MCP fallback)
  if ((wireName === 'navigate' || wireName.endsWith('__navigate')) && view.execution.phase === 'done') {
    if (getAgentNavigateResult(getLegacy()) !== undefined) {
      return { kind: 'navigate-card', placement: 'inline-card' }
    }
  }

  if (
    (wireName === 'prepare_diagnostic_report' || wireName.endsWith('__prepare_diagnostic_report')) &&
    view.execution.phase === 'done' &&
    (hasDeferredRawOutput(view) || getPrepareDiagnosticReportResult(getLegacy()) !== undefined)
  ) {
    return { kind: 'diagnostic-report-card', placement: 'inline-card' }
  }

  if (isAgentConfigToolNameCandidate(wireName)) {
    const configKind = rawServer && mcpToolName ? getAgentConfigToolKind(rawServer, mcpToolName) : undefined
    if (configKind) {
      if (
        view.execution.phase === 'done' &&
        (hasDeferredRawOutput(view) || getResourceIdentityResult(getLegacy()) !== undefined)
      ) {
        return { kind: 'resource-identity-card', placement: 'inline-card' }
      }
      return { kind: 'agent-config', placement: 'timeline' }
    }
  }

  if (
    (wireName === CRON_TOOL_NAME || wireName.endsWith(`__${CRON_TOOL_NAME}`)) &&
    view.execution.phase === 'done' &&
    isTaskWriteToolResponse(getLegacy()) &&
    (hasDeferredRawOutput(view) || getScheduledTaskResult(getLegacy()) !== undefined)
  ) {
    return { kind: 'scheduled-task-card', placement: 'inline-card' }
  }

  if (wireName === 'config' || wireName.endsWith('__config')) {
    if (isChannelAuthQrRequest(getLegacy())) {
      return { kind: 'channel-auth-qr', placement: 'timeline' }
    }
  }

  // 5. Automation REPL
  if (getAutomationReplKind(asAutomationToolDescriptor(view))) {
    return { kind: 'automation-repl', placement: 'timeline' }
  }

  // 6. Dedicated agent servers & non-MCP built-in tools
  const isDedicatedServer = normalizedServer !== undefined && DEDICATED_AGENT_SERVERS.has(normalizedServer)
  if (toolType !== 'mcp' || isDedicatedServer) {
    const dedicatedRoute = routeDedicatedOrBuiltinTool(wireName, normalizedServer, mcpToolName, canonical !== undefined)
    if (dedicatedRoute) return dedicatedRoute
  }

  // 7. Canonical tool call (evaluated ahead of generic MCP fallback)
  if (canonical) {
    if (canonical.kind === 'web_search') {
      return { kind: 'web-search', placement: 'timeline' }
    }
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
