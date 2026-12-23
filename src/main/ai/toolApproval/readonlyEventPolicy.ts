import {
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  CONFIG_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  NOTIFY_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  TO_MARKDOWN_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import {
  CHERRY_MCP_SERVER,
  LEGACY_CHERRY_MCP_SERVER,
  normalizeCherryMcpServerId
} from '@shared/ai/tools/cherryToolIdentity'

export const READONLY_EVENT_TURN_BLOCK_REASON =
  'This MCP event watch is restricted to read-only inspection and notifications (readonly_notify).'

export const PA_OBSERVATION_READ_TOOL = 'schedule_read_source'
export const PA_OBSERVATION_RECORD_TOOL = 'schedule_record_observation'
export const PA_OBSERVATION_PREVIOUS_TOOL = 'schedule_previous_observation'
export const PA_OBSERVATION_BLOCK_REASON =
  'Scheduled initialization only permits approved source reads and internal observations.'

export function isAllowedInPaObservation(toolName: string): boolean {
  return toolName === PA_OBSERVATION_READ_TOOL || toolName === PA_OBSERVATION_RECORD_TOOL
}

export function isPaScheduledObservationTool(toolName: string): boolean {
  return isAllowedInPaObservation(toolName) || toolName === PA_OBSERVATION_PREVIOUS_TOOL
}

const ALLOWED_CHERRY_SERVERS = new Set<string>([
  CHERRY_MCP_SERVER.WORKSPACE,
  CHERRY_MCP_SERVER.KNOWLEDGE,
  CHERRY_MCP_SERVER.SCHEDULES,
  CHERRY_MCP_SERVER.EXTENSIONS,
  CHERRY_MCP_SERVER.FILES,
  CHERRY_MCP_SERVER.APP,
  CHERRY_MCP_SERVER.WEB_SEARCH,
  CHERRY_MCP_SERVER.IMAGE_GENERATION,
  CHERRY_MCP_SERVER.GEN_UI,
  // Legacy names remain recognized for persisted/in-flight checks.
  LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS,
  LEGACY_CHERRY_MCP_SERVER.SKILLS,
  LEGACY_CHERRY_MCP_SERVER.ASSISTANT,
  LEGACY_CHERRY_MCP_SERVER.ASSISTANT_FILES
])

/**
 * Strict allowlist of non-mutating Cherry built-in tools + user notification
 * permitted during a `readonly_notify` MCP event turn.
 */
export const READONLY_EVENT_TURN_ALLOWED_CHERRY_TOOLS = new Set<string>([
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  NOTIFY_TOOL_NAME,
  CONFIG_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  'agent_list',
  SESSION_DELIVERIES_TOOL_NAME,
  'cli_list',
  'cli_search',
  TO_MARKDOWN_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  MCP_EVENTS_LIST_TOOL_NAME,
  'list_mcp_skills',
  'search_skills',
  'product_info',
  READ_FILE_TOOL_NAME
])

const CLAUDE_READONLY_NATIVE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoRead'])
const SAFE_META_TOOLS = new Set(['todo_write', 'get_goal'])

function parseMcpPrefixedToolName(name: string): { server: string; tool: string } | null {
  const doublePrefix = name.match(/^mcp__(.+?)__(.+)$/)
  if (doublePrefix) {
    return { server: doublePrefix[1], tool: doublePrefix[2] }
  }
  const singlePrefix = name.match(/^mcp_(.+?)__(.+)$/)
  if (singlePrefix) {
    return { server: singlePrefix[1], tool: singlePrefix[2] }
  }
  return null
}

/**
 * Fail-closed check for `readonly_notify` event turns across Pi, Claude Code,
 * and Cherry built-in MCP handlers.
 */
export function isAllowedInReadonlyEventTurn(toolName: string, category?: 'read' | 'edit' | 'meta' | 'other'): boolean {
  const mcpParts = parseMcpPrefixedToolName(toolName)
  if (mcpParts) {
    const server = normalizeCherryMcpServerId(mcpParts.server) ?? mcpParts.server
    if (!ALLOWED_CHERRY_SERVERS.has(server)) return false
    // `app/read_file` reads Doctor diagnostic sessions, not conversation attachments.
    if (mcpParts.tool === READ_FILE_TOOL_NAME) {
      return server === CHERRY_MCP_SERVER.FILES || server === LEGACY_CHERRY_MCP_SERVER.ASSISTANT_FILES
    }
    return READONLY_EVENT_TURN_ALLOWED_CHERRY_TOOLS.has(mcpParts.tool)
  }
  if (category === 'read' || CLAUDE_READONLY_NATIVE_TOOLS.has(toolName)) {
    return true
  }
  if (SAFE_META_TOOLS.has(toolName)) {
    return true
  }
  return READONLY_EVENT_TURN_ALLOWED_CHERRY_TOOLS.has(toolName)
}
