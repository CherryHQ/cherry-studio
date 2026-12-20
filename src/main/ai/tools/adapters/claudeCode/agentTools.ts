import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { liveExternalToolAccess, unavailableMcpTool } from '@main/ai/toolApproval/mcpAccess'
import type { McpAccess } from '@main/ai/toolApproval/toolDecision'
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

const logger = loggerService.withContext('ClaudeCodeAgentTools')

// Claude Code keys an SDK MCP tool by its `mcpServers` record key (the `agent.mcps` entry, not the
// display name) and replaces every character outside [A-Za-z0-9_-] with `_`.
const normalize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_')
function buildClaudeMcpRuntimeToolName(serverKey: string, toolName: string): string {
  return `mcp__${normalize(serverKey)}__${normalize(toolName)}`
}

type McpIdentity = { serverId: string; serverKey: string; name: string }

function mcpIdentities(ids: readonly string[], previous: ReadonlyMap<string, McpIdentity | null>) {
  const tools = new Map<string, McpIdentity | null>()
  // Two wire names can collapse to the same SDK name. Neither grant applies in that case.
  const add = (key: string, identity: McpIdentity) => tools.set(key, tools.has(key) ? null : identity)
  for (const id of ids) {
    const server = mcpServerService.findByIdOrName(id)
    if (!server?.isActive) continue
    try {
      for (const tool of application.get('McpCatalogService').listTools(server.id, { audience: 'model' })) {
        add(buildClaudeMcpRuntimeToolName(id, tool.name), {
          serverId: server.id,
          serverKey: normalize(id),
          name: tool.name
        })
      }
    } catch (error) {
      // Keep identities through a transient cache error. Consent is always read live.
      for (const [key, tool] of previous) {
        if (tool?.serverId === server.id && key === buildClaudeMcpRuntimeToolName(id, tool.name)) add(key, tool)
      }
      logger.warn('Failed to list MCP tools for agent catalog', { id, serverId: server.id, error })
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
  resolveMcp(runtimeName: string): McpAccess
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

  const rebuild = (nextAgent: Pick<AgentEntity, 'mcps' | 'disabledTools'>) => {
    identities = mcpIdentities(nextAgent.mcps ?? [], identities)
    disallowed = new Set(resolveDisallowedTools(nextAgent, options.conditionContext))
  }

  rebuild(agent)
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

    resolveMcp(runtimeName) {
      const tool = boundTool(runtimeName)
      return tool ? liveExternalToolAccess(tool.serverId, { name: tool.name }) : unavailableMcpTool
    },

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
      return rebuild(agent)
    }
  }
}
