import { mcpServerService } from '@data/services/McpServerService'
import { pluginAutoApproval } from '@main/services/plugins/builtinAgentPlugins'
import { buildCherryBuiltinMcpToolName, buildRawMcpToolName } from '@shared/ai/tools/cherryToolIdentity'
import { resolveMcpSourceSkillAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import {
  BUILTIN_TOOL_POLICY_ENTRIES,
  type BuiltinToolApproval,
  type BuiltinToolBypassApproval,
  type BuiltinToolPolicyEntry,
  MOUNTED_TOOL_POLICY_PROVIDERS
} from './builtinToolPolicyRegistry'
import type { ToolGuardInteractionState } from './toolGuards'

export type {
  BuiltinToolApproval,
  BuiltinToolBypassApproval,
  BuiltinToolPolicyEntry
} from './builtinToolPolicyRegistry'
export { CHERRY_MCP_SERVER } from './builtinToolPolicyRegistry'

/** Auto-approval never authorizes another unattended delegation hop. */
export function resolveDelegationApproval(
  mode: AgentPermissionMode | undefined,
  interaction: ToolGuardInteractionState
): 'allow' | 'ask' | 'deny' {
  if (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable') return 'deny'
  return mode === 'auto' || mode === 'bypassPermissions' ? 'allow' : 'ask'
}

const BUILTIN_TOOL_POLICY_BY_RUNTIME_NAME = new Map(
  BUILTIN_TOOL_POLICY_ENTRIES.map((entry) => [toMcpRuntimeName(entry), entry])
)

export interface BuiltinToolPolicyQuery {
  readonly approval?: BuiltinToolApproval
  readonly bypassApproval?: BuiltinToolBypassApproval
  /** Omit for static policies; mounted servers also resolve their live, context-dependent policies. */
  readonly mountedServers?: ReadonlySet<string>
}

function withPluginApproval(entry: BuiltinToolPolicyEntry): BuiltinToolPolicyEntry {
  const auto = pluginAutoApproval(entry.serverName, entry.toolName)
  if (auto === undefined || auto === (entry.approval === 'auto')) return entry
  return { ...entry, approval: auto ? 'auto' : 'required', bypassApproval: 'lift' }
}

/** Query entries without exposing a mutable registry or a maintained name list. */
export function listBuiltinToolPolicies(query: BuiltinToolPolicyQuery = {}): BuiltinToolPolicyEntry[] {
  const entries = [
    ...BUILTIN_TOOL_POLICY_ENTRIES,
    ...Array.from(query.mountedServers ?? []).flatMap((server) => MOUNTED_TOOL_POLICY_PROVIDERS.get(server)?.() ?? [])
  ]
  return (query.mountedServers ? entries.map(withPluginApproval) : entries).filter(
    (entry) =>
      (query.approval === undefined || entry.approval === query.approval) &&
      (query.bypassApproval === undefined || entry.bypassApproval === query.bypassApproval) &&
      (query.mountedServers === undefined || query.mountedServers.has(entry.serverName))
  )
}

/** Resolve a Claude-style MCP runtime name against the servers this session actually mounted. */
export function findBuiltinToolPolicy(
  runtimeName: string,
  mountedServers: ReadonlySet<string>,
  input?: Readonly<Record<string, unknown>>
): BuiltinToolPolicyEntry | undefined {
  const entry = BUILTIN_TOOL_POLICY_BY_RUNTIME_NAME.get(runtimeName)
  if (entry && mountedServers.has(entry.serverName)) {
    const access = input && resolveMcpSkillToolAccess(runtimeName, input)
    return access ? { ...entry, approval: access.approval === 'auto' ? 'auto' : 'required' } : withPluginApproval(entry)
  }
  for (const server of mountedServers) {
    const policy = MOUNTED_TOOL_POLICY_PROVIDERS.get(server)?.().find(
      (candidate) => toMcpRuntimeName(candidate) === runtimeName
    )
    if (policy) return policy
  }
  return undefined
}

export function resolveMcpSkillToolAccess(runtimeName: string, input: Readonly<Record<string, unknown>>) {
  const entry = BUILTIN_TOOL_POLICY_BY_RUNTIME_NAME.get(runtimeName)
  if (
    entry?.serverName !== 'skills' ||
    (entry.toolName !== 'load_mcp_skill' && entry.toolName !== 'read_mcp_skill_file') ||
    typeof input.server_id !== 'string' ||
    typeof input.skill_uri !== 'string'
  )
    return undefined
  const server = mcpServerService.findByIdOrName(input.server_id)
  return server?.id === input.server_id && server.isActive
    ? resolveMcpSourceSkillAccess(server, input.skill_uri)
    : { enabled: false, approval: 'prompt' as const }
}

/** Standard MCP runtime name used by Claude Code and legacy bridged identities. */
export function toMcpRuntimeName(ref: Pick<BuiltinToolPolicyEntry, 'serverName' | 'toolName'>): string {
  return buildRawMcpToolName(ref.serverName, ref.toolName)
}

/** Convenience for the non-policy citation call site. */
export function toCherryBuiltinRuntimeName(toolName: string): string {
  return buildCherryBuiltinMcpToolName(toolName)
}
