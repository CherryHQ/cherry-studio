import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { createMountedServerNameClaimer } from '@main/ai/runtime/mountedServerNames'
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

// Claude Code keys an SDK MCP tool by its `mcpServers` record key — the claimed readable server
// name — and replaces every character outside [A-Za-z0-9_-] with `_`.
const normalize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_')
function buildClaudeMcpRuntimeToolName(serverKey: string, toolName: string): string {
  return `mcp__${normalize(serverKey)}__${normalize(toolName)}`
}

type McpIdentity = {
  serverId: string
  /** Normalized claimed readable name: the SDK registration key segment. */
  serverKey: string
  /** Normalized mount reference (`agent.mcps` entry): the pre-rename registration key segment. */
  legacyServerKey: string
  name: string
}

function mcpIdentities(ids: readonly string[], previous: ReadonlyMap<string, McpIdentity | null>) {
  const tools = new Map<string, McpIdentity | null>()
  // Two wire names can collapse to the same SDK name. Neither grant applies in that case.
  const add = (key: string, identity: McpIdentity) => tools.set(key, tools.has(key) ? null : identity)
  // Same mount-order claiming as registration, so identity keys match the SDK runtime names.
  const claimMountedName = createMountedServerNameClaimer()
  const mountedServerIds = new Set<string>()
  for (const id of ids) {
    const server = mcpServerService.findByIdOrName(id)
    // Registration mounts a server once even if referenced by both id and name; mirror that
    // here or the second entry would collapse the identity to null.
    if (!server?.isActive || mountedServerIds.has(server.id)) continue
    mountedServerIds.add(server.id)
    const claimedName = claimMountedName(server.name || id, server.id)
    try {
      for (const tool of application.get('McpCatalogService').listTools(server.id, { audience: 'model' })) {
        add(buildClaudeMcpRuntimeToolName(claimedName, tool.name), {
          serverId: server.id,
          serverKey: normalize(claimedName),
          legacyServerKey: normalize(id),
          name: tool.name
        })
      }
    } catch (error) {
      // Keep identities through a transient cache error. Consent is always read live.
      for (const [key, tool] of previous) {
        if (tool?.serverId === server.id && key === buildClaudeMcpRuntimeToolName(claimedName, tool.name))
          add(key, tool)
      }
      logger.warn('Failed to list MCP tools for agent catalog', { id, serverId: server.id, error })
    }
  }
  return tools
}

// Stored exclusions may carry the pre-readable-name runtime form keyed by mount reference
// or server id (exact tool, `mcp__<id>`, or `mcp__<id>__*`).
function isLegacyDisabled(identity: McpIdentity, disallowed: ReadonlySet<string>): boolean {
  return [identity.legacyServerKey, normalize(identity.serverId)].some((key) =>
    isAgentMcpToolDisabled(buildClaudeMcpRuntimeToolName(key, identity.name), disallowed, key)
  )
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
  /** Current disallowed runtime names, including legacy exclusions translated to claimed names. */
  disallowedToolNames(): string[]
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
    // Translate legacy exclusions onto the claimed-name runtime name so the rename cannot
    // re-enable a tool or a whole server.
    for (const [runtimeName, identity] of identities) {
      if (identity && isLegacyDisabled(identity, disallowed)) disallowed.add(runtimeName)
    }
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

    mcpIdentity: boundTool,

    isDisabled(runtimeName) {
      const identity = mounted.get(runtimeName)
      // A warm handle may still ask under the pre-rename runtime name.
      const legacyIdentity = identity
        ? undefined
        : [...mounted.values()].find(
            (candidate) =>
              candidate != null &&
              [candidate.legacyServerKey, normalize(candidate.serverId)].some(
                (key) => buildClaudeMcpRuntimeToolName(key, candidate.name) === runtimeName
              )
          )
      return (
        (mounted.has(runtimeName) && !boundTool(runtimeName)) ||
        isAgentMcpToolDisabled(runtimeName, disallowed, identity?.serverKey) ||
        (identity != null && isLegacyDisabled(identity, disallowed)) ||
        (legacyIdentity != null && isLegacyDisabled(legacyIdentity, disallowed)) ||
        disallowed.has(runtimeName) ||
        disallowed.has(normalizeClaudeBuiltinName(runtimeName))
      )
    },
    disallowedToolNames() {
      return [...disallowed]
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
