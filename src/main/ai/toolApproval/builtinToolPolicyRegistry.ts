/**
 * Runtime-neutral approval policy for Cherry-owned MCP tools.
 *
 * This is a registry of tool entries, not parallel allow/approval name lists. Each tool declares
 * its canonical MCP identity and approval behavior once; Claude and Pi only translate that
 * identity into their runtime-specific wire names. Arrays or sets produced by consumers are
 * derived boundary formats for the SDK/bridge and are never policy sources.
 *
 * This deliberately does not extend the AI-SDK `ToolEntry`: that adapter does not own or even see
 * every Cherry-owned tool (Assistant MCP and the other agent runtimes bypass it). Cross-runtime
 * approval is a security policy and belongs in the runtime-neutral approval layer.
 */

import { computerUseToolDefinitions } from '@main/ai/tools/computerUse'
import { builtinToolDefaults } from '@main/services/plugins/builtinAgentPlugins'
import {
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  MCP_TASK_CANCEL_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  MCP_EVENTS_WATCH_TOOL_NAME,
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { listBrowserToolPolicies } from './browserToolPolicy'

export type BuiltinToolApproval = 'auto' | 'required' | 'delegation'
export type BuiltinToolBypassApproval = 'lift' | 'enforce'

/** Re-export shared Cherry MCP server identifiers for approval-layer consumers. */
export { CHERRY_MCP_SERVER }

export interface BuiltinToolPolicyEntry {
  readonly serverName: string
  readonly toolName: string
  /** `auto`: pre-approved; `required`: asks unless bypassed.
   * `delegation`: interactive-only, with approval following the session permission mode. */
  readonly approval: BuiltinToolApproval
  /** Whether Full Access lifts a `required` approval. */
  readonly bypassApproval: BuiltinToolBypassApproval
}

function tool(
  serverName: string,
  toolName: string,
  approval: BuiltinToolApproval,
  bypassApproval: BuiltinToolBypassApproval = 'lift'
): BuiltinToolPolicyEntry {
  return { serverName, toolName, approval, bypassApproval }
}

// Preserve the existing session-mode behavior for unmodified presets during the settings migration.
function presetPolicy({
  serverName,
  toolName,
  autoApprove
}: {
  serverName: string
  toolName: string
  autoApprove: boolean
}) {
  if (autoApprove) return tool(serverName, toolName, 'auto')
  if (serverName === CHERRY_MCP_SERVER.CHERRY_TOOLS) {
    if ([SESSION_CREATE_TOOL_NAME, AGENT_DELEGATE_TOOL_NAME, SESSION_SEND_TOOL_NAME].some((name) => name === toolName))
      return tool(serverName, toolName, 'delegation')
    if (
      [MCP_EVENTS_WATCH_TOOL_NAME, AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME].some(
        (name) => name === toolName
      )
    )
      return tool(serverName, toolName, 'required', 'enforce')
  }
  if (
    serverName === CHERRY_MCP_SERVER.ASSISTANT &&
    ['create_agent', 'create_assistant', 'update_agent'].includes(toolName)
  )
    return tool(serverName, toolName, 'required', 'enforce')
  return tool(serverName, toolName, 'required')
}

export const BUILTIN_TOOL_POLICY_ENTRIES: readonly BuiltinToolPolicyEntry[] = [
  ...Array.from(builtinToolDefaults.values(), presetPolicy),
  // Host operations have no plugin component. Remote skill access depends on the requested URI.
  ...[MCP_TASK_LIST_TOOL_NAME, MCP_TASK_STATUS_TOOL_NAME, MCP_TASK_CANCEL_TOOL_NAME].map((name) =>
    tool(CHERRY_MCP_SERVER.CHERRY_TOOLS, name, 'auto')
  ),
  tool(CHERRY_MCP_SERVER.SKILLS, 'list_mcp_skills', 'auto'),
  tool(CHERRY_MCP_SERVER.SKILLS, 'load_mcp_skill', 'required'),
  tool(CHERRY_MCP_SERVER.SKILLS, 'read_mcp_skill_file', 'required')
]
export const MOUNTED_TOOL_POLICY_PROVIDERS: ReadonlyMap<string, () => BuiltinToolPolicyEntry[]> = new Map([
  [CHERRY_MCP_SERVER.BROWSER, listBrowserToolPolicies],
  [
    CHERRY_MCP_SERVER.COMPUTER,
    () => computerUseToolDefinitions.map(({ name }) => tool(CHERRY_MCP_SERVER.COMPUTER, name, 'auto'))
  ]
])
