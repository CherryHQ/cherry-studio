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
import { isBrowserMcpServer } from '@shared/utils/mcp'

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

type MountedServer = { ref: string; server: { id: string; name: string }; claimedName: string }

// Mounted servers in registration order, claimed exactly as registration claims them. This
// needs no tool catalog, so it stays correct while discovery is still warming.
function mountedServers(ids: readonly string[]): MountedServer[] {
  const claimMountedName = createMountedServerNameClaimer()
  const mountedServerIds = new Set<string>()
  const mounted: MountedServer[] = []
  for (const id of ids) {
    const server = mcpServerService.findByIdOrName(id)
    // Mirror registration: mount a server once even if referenced by id and name, and skip
    // the legacy browser bridge unclaimed so it cannot take `cherry-browser` from a namesake.
    if (!server?.isActive || mountedServerIds.has(server.id) || isBrowserMcpServer(server)) continue
    mountedServerIds.add(server.id)
    mounted.push({ ref: id, server, claimedName: claimMountedName(server.name || id, server.id) })
  }
  return mounted
}

function mcpIdentities(ids: readonly string[], previous: ReadonlyMap<string, McpIdentity | null>) {
  const tools = new Map<string, McpIdentity | null>()
  // Two wire names can collapse to the same SDK name. Neither grant applies in that case.
  const add = (key: string, identity: McpIdentity) => tools.set(key, tools.has(key) ? null : identity)
  for (const { ref: id, server, claimedName } of mountedServers(ids)) {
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

// Translate stored legacy exclusions onto the claimed name by server prefix alone, without
// waiting for tool discovery: a cold catalog (past the bounded warm window) must not leave a
// server-scoped or exact UUID exclusion untranslated in the SDK disallowed list. A legacy key
// shared by mounts claiming different names is ambiguous and left to the identity path.
function translateLegacyExclusions(ids: readonly string[], disallowed: Set<string>): void {
  const claimedByLegacyKey = new Map<string, Set<string>>()
  for (const { ref, server, claimedName } of mountedServers(ids)) {
    for (const legacyKey of [normalize(ref), normalize(server.id)]) {
      const claimed = claimedByLegacyKey.get(legacyKey) ?? new Set<string>()
      claimed.add(normalize(claimedName))
      claimedByLegacyKey.set(legacyKey, claimed)
    }
  }
  for (const entry of [...disallowed]) {
    if (!entry.startsWith('mcp__')) continue
    const legacyKey = [...claimedByLegacyKey.keys()]
      .filter((key) => entry === `mcp__${key}` || entry.startsWith(`mcp__${key}__`))
      .sort((a, b) => b.length - a.length)[0]
    if (!legacyKey) continue
    const claimed = claimedByLegacyKey.get(legacyKey)
    if (!claimed || claimed.size !== 1) continue
    const [claimedKey] = claimed
    if (claimedKey !== legacyKey) disallowed.add(`mcp__${claimedKey}${entry.slice(`mcp__${legacyKey}`.length)}`)
  }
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
    translateLegacyExclusions(nextAgent.mcps ?? [], disallowed)
    // Translate legacy exclusions onto the claimed-name runtime name so the rename cannot
    // re-enable a tool or a whole server.
    for (const [runtimeName, identity] of identities) {
      if (identity && isLegacyDisabled(identity, disallowed)) disallowed.add(runtimeName)
    }
  }

  // Servers mounted at snapshot time, discovered or not: a cold-catalog survivor must
  // still bind after a rebuild re-registers it under a removed namesake's bare name.
  const initiallyMounted = new Set(mountedServers(agent.mcps ?? []).map(({ server }) => server.id))
  rebuild(agent)
  const mounted = identities
  const boundTool = (runtimeName: string) => {
    const tool = identities.get(runtimeName)
    const original = mounted.get(runtimeName)
    // Bind a currently mounted tool whose server was mounted at snapshot time under its
    // current claimed name; a later arrival cannot inherit a removed mount's approvals.
    if (tool && initiallyMounted.has(tool.serverId)) return tool
    // Removing an earlier same-name mount mid-turn re-claims the survivor under the bare
    // name; its running registration still asks under the hash-suffixed name. Bind by
    // server id + tool name so the refresh does not invalidate the live identity.
    if (!original) {
      // Prewarm snapshot: bind only when nothing was mounted yet, or the same server was
      // already mounted and this tool was merely discovered late. Otherwise a server that
      // takes over a removed mount's claimed name would inherit its approvals.
      if (!tool) return undefined
      const serverWasMounted = [...mounted.values()].some((candidate) => candidate?.serverId === tool.serverId)
      return mounted.size === 0 || serverWasMounted ? tool : undefined
    }
    return [...identities.values()].find(
      (candidate): candidate is McpIdentity =>
        candidate != null && candidate.serverId === original.serverId && candidate.name === original.name
    )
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
      const bound = boundTool(runtimeName)
      return (
        (mounted.has(runtimeName) && !bound) ||
        // Exclusions stored under the survivor's re-claimed name still gate its running
        // hash-suffixed registration.
        (bound != null &&
          isAgentMcpToolDisabled(
            buildClaudeMcpRuntimeToolName(bound.serverKey, bound.name),
            disallowed,
            bound.serverKey
          )) ||
        isAgentMcpToolDisabled(runtimeName, disallowed, identity?.serverKey) ||
        // Legacy exclusions follow the bound server, not the mount this snapshot first
        // mapped the name to, or a removed mount's exclusion would gate its survivor.
        (bound != null && isLegacyDisabled(bound, disallowed)) ||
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
