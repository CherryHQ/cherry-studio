import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { type ClaudeToolContext, resolveDisallowedTools } from '@main/ai/tools/adapters/claudeCode/toolConditions'
import { claudeRegistrySdkDescriptors } from '@shared/ai/claudecode/toolRegistry'
import {
  type ClaudeToolDecision,
  type ClaudeToolDescriptor,
  type ClaudeToolPolicy,
  normalizeClaudeBuiltinName,
  resolveClaudeToolAccess
} from '@shared/ai/claudecode/toolRules'
import { isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity, AgentPermissionMode } from '@shared/data/api/schemas/agents'
import { isHostedMcpServer } from '@shared/utils/mcp'

const logger = loggerService.withContext('ClaudeCodeAgentTools')

// Claude Code keys an SDK MCP tool by its `mcpServers` record key (the `agent.mcps` entry, not the
// display name) and replaces every character outside [A-Za-z0-9_-] with `_`.
const normalize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_')
function buildClaudeMcpRuntimeToolName(serverKey: string, toolName: string): string {
  return `mcp__${normalize(serverKey)}__${normalize(toolName)}`
}

type McpIdentity = { serverId: string; serverKey: string; name: string }

function mcpIdentities(
  ids: readonly string[],
  previous: ReadonlyMap<string, McpIdentity | null>,
  mountedHosts?: Set<string>
) {
  const tools = new Map<string, McpIdentity | null>()
  // Two wire names can collapse to the same SDK name. Neither grant applies in that case.
  const add = (key: string, identity: McpIdentity) => tools.set(key, tools.has(key) ? null : identity)
  for (const id of ids) {
    const server = mcpServerService.findByIdOrName(id)
    if (!server?.isActive) continue
    const hosted = isHostedMcpServer(server)
    if (hosted && server.id === id) mountedHosts?.add(id)
    try {
      for (const tool of application
        .get('McpCatalogService')
        .listTools(server.id, { audience: 'model', includeDisabled: false })) {
        add(buildClaudeMcpRuntimeToolName(id, tool.name), {
          serverId: server.id,
          serverKey: normalize(id),
          name: tool.name
        })
      }
    } catch (error) {
      logger.warn('Failed to list MCP tools for agent catalog', { id, serverId: server.id, error })
      if (hosted) continue
      // Keep identities through a transient cache error. Consent is always read live.
      for (const [key, tool] of previous) {
        if (tool?.serverId === server.id && key === buildClaudeMcpRuntimeToolName(id, tool.name)) add(key, tool)
      }
    }
  }
  return tools
}

function findRuntimeDescriptor(
  descriptors: readonly ClaudeToolDescriptor[],
  runtimeName: string
): ClaudeToolDescriptor | undefined {
  const normalizedRuntimeName = normalizeClaudeBuiltinName(runtimeName)
  return descriptors.find(
    (item) =>
      item.id === runtimeName ||
      normalizeClaudeBuiltinName(item.id) === normalizedRuntimeName ||
      item.name === normalizedRuntimeName
  )
}

export interface ClaudeAgentToolPolicySnapshot {
  resolve(runtimeName: string): ClaudeToolDecision | undefined
  mcpIdentity(runtimeName: string): Readonly<McpIdentity> | undefined
  isDisabled(runtimeName: string): boolean
  permissionModePending?: 'startup' | 'switch'
  getPermissionMode(): AgentPermissionMode | undefined
  setPermissionMode(permissionMode: AgentPermissionMode | undefined): void
  update(agent: Pick<AgentEntity, 'mcps' | 'disabledTools'>): Promise<void>
}

export async function createClaudeAgentToolPolicySnapshot(
  agent: AgentEntity,
  options: {
    conditionContext?: ClaudeToolContext
  } = {}
): Promise<ClaudeAgentToolPolicySnapshot> {
  let identities = new Map<string, McpIdentity | null>()
  const native = claudeRegistrySdkDescriptors()
  let policy: ClaudeToolPolicy = { permissionMode: agent.configuration?.permission_mode }
  let disallowed = new Set<string>()

  const mountedHosts = new Set<string>()
  const rebuild = (nextAgent: Pick<AgentEntity, 'mcps' | 'disabledTools'>, initial?: Set<string>) => {
    identities = mcpIdentities(nextAgent.mcps ?? [], identities, initial)
    disallowed = new Set(resolveDisallowedTools(nextAgent, options.conditionContext))
  }

  rebuild(agent, mountedHosts)
  const mounted = identities
  const boundTool = (runtimeName: string) => {
    const tool = identities.get(runtimeName)
    const original = mounted.get(runtimeName)
    return tool && original?.serverId === tool.serverId && original.name === tool.name ? tool : undefined
  }

  return {
    resolve(runtimeName) {
      const descriptor = findRuntimeDescriptor(native, runtimeName)
      return descriptor && resolveClaudeToolAccess(descriptor, policy)
    },

    mcpIdentity: boundTool,

    isDisabled(runtimeName) {
      return (
        (mounted.has(runtimeName) && !boundTool(runtimeName)) ||
        isAgentMcpToolDisabled(runtimeName, disallowed, mounted.get(runtimeName)?.serverKey) ||
        disallowed.has(runtimeName) ||
        disallowed.has(normalizeClaudeBuiltinName(runtimeName))
      )
    },

    getPermissionMode() {
      return policy.permissionMode
    },

    setPermissionMode(permissionMode) {
      policy = { ...policy, permissionMode }
    },

    async update(agent) {
      rebuild(agent)
      // Discovery can finish after the SDK session starts. Never rebind a name to a different tool.
      for (const [name, tool] of identities) {
        if (tool && mountedHosts.has(tool.serverId) && !mounted.has(name)) mounted.set(name, tool)
      }
    }
  }
}
