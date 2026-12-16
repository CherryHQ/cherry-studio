import { application } from '@application'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import { type ClaudeToolContext, resolveDisallowedTools } from '@main/ai/tools/adapters/claudeCode/toolConditions'
import { claudeRegistrySdkDescriptors } from '@shared/ai/claudecode/toolRegistry'
import {
  type ClaudeToolDecision,
  type ClaudeToolDescriptor,
  type ClaudeToolPolicy,
  normalizeClaudeBuiltinName,
  resolveClaudeToolAccess
} from '@shared/ai/claudecode/toolRules'
import type { Tool } from '@shared/ai/tool'
import { resolveMcpSourceToolAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentEntity, AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { McpServer } from '@shared/data/types/mcpServer'

function sanitizeDescription(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += value[i]
      continue
    }
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) continue
    out += value[i]
  }
  return out
}

const logger = loggerService.withContext('ClaudeCodeAgentTools')

function normalizeClaudeMcpSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_')
}

// Claude Code keys an SDK MCP tool by its `mcpServers` record key (the `agent.mcps` entry, not the
// display name) and replaces every character outside [A-Za-z0-9_-] with `_`.
function buildClaudeMcpRuntimeToolName(serverKey: string, toolName: string): string {
  return `mcp__${normalizeClaudeMcpSegment(serverKey)}__${normalizeClaudeMcpSegment(toolName)}`
}

function matchesLiveExternalMcpApproval(
  liveServer: McpServer,
  tool: { sourceToolId?: string; toolName: string }
): boolean {
  const currentWireId = buildMcpToolWireId({
    serverId: liveServer.id,
    serverName: liveServer.name,
    toolName: tool.toolName
  })
  const catalogId = tool.sourceToolId ?? currentWireId
  if (resolveMcpSourceToolAccess(liveServer, { id: catalogId, name: tool.toolName }).approval === 'prompt') {
    return true
  }
  if (currentWireId !== catalogId) {
    return resolveMcpSourceToolAccess(liveServer, { id: currentWireId, name: tool.toolName }).approval === 'prompt'
  }
  return false
}

export function descriptorToTool(descriptor: ClaudeToolDescriptor, policy: ClaudeToolPolicy): Tool {
  const access = resolveClaudeToolAccess(descriptor, policy)
  return descriptorToToolWithAccess(descriptor, access)
}

function descriptorToToolWithAccess(descriptor: ClaudeToolDescriptor, access: ClaudeToolDecision): Tool {
  return {
    id: descriptor.id,
    name: descriptor.name,
    description: descriptor.description,
    origin: descriptor.origin,
    approval: access.approval,
    sourceId: descriptor.sourceId,
    sourceName: descriptor.sourceName
  }
}

export function buildClaudeToolPolicy(agent: Partial<Pick<AgentEntity, 'configuration'>>): ClaudeToolPolicy {
  return {
    permissionMode: agent.configuration?.permission_mode
  }
}

async function listMcpDescriptors(mcpIds: readonly string[]): Promise<{
  descriptors: ClaudeToolDescriptor[]
  failedMcpIds: Set<string>
}> {
  if (mcpIds.length === 0) return { descriptors: [], failedMcpIds: new Set() }

  const descriptors: ClaudeToolDescriptor[] = []
  const failedMcpIds = new Set<string>()

  for (const id of mcpIds) {
    // `agent.mcps` entries may be a server id or a name (matching buildMcpServers / buildMcpToolMetadata).
    // A genuinely unknown/deleted server is skipped — not marked failed, so it can't spuriously trigger
    // the carry-forward of stale descriptors reserved for transient listTools fetch failures below.
    const server = mcpServerService.findByIdOrName(id)
    if (!server) continue
    try {
      const tools = application.get('McpCatalogService').listTools(server.id, { audience: 'model' })

      for (const tool of tools) {
        const sourceToolId =
          tool.id || buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: tool.name })
        const sourceAccess = resolveMcpSourceToolAccess(server, { id: sourceToolId, name: tool.name })
        if (!sourceAccess.enabled) continue
        descriptors.push({
          id: buildClaudeMcpRuntimeToolName(id, tool.name),
          name: tool.name,
          description: sanitizeDescription(tool.description || ''),
          origin: 'mcp',
          sourceId: server.id,
          sourceName: server.name,
          sourceToolId,
          sourceToolName: tool.name,
          sourceApproval: sourceAccess.approval
        })
      }
    } catch (error) {
      // Key by the resolved server.id, not the raw entry: the carry-forward in rebuild() matches
      // failedMcpIds against prior descriptors' sourceId (server.id), so a name-referenced entry keyed
      // by its name would lose its approvals on a transient failure instead of preserving them.
      failedMcpIds.add(server.id)
      logger.warn('Failed to list MCP tools for agent catalog', { id, serverId: server.id, error })
    }
  }

  return { descriptors, failedMcpIds }
}

export async function listClaudeAgentToolDescriptors(agent: Pick<AgentEntity, 'mcps'>): Promise<{
  descriptors: ClaudeToolDescriptor[]
  failedMcpIds: Set<string>
}> {
  const mcpCatalog = await listMcpDescriptors(agent.mcps ?? [])
  return {
    descriptors: [...claudeRegistrySdkDescriptors(), ...mcpCatalog.descriptors],
    failedMcpIds: mcpCatalog.failedMcpIds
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

function injectedRuntimeTool(runtimeName: string): Tool {
  return {
    id: runtimeName,
    name: runtimeName,
    origin: 'internal',
    approval: 'auto'
  }
}

// An injected runtime tool that matches an auto-allow prefix but must still prompt — used for
// mutating cherry-tools (e.g. kb_manage) so a destructive call goes through per-call user approval.
function injectedRuntimeToolRequiringApproval(runtimeName: string): Tool {
  return {
    id: runtimeName,
    name: runtimeName,
    origin: 'internal',
    approval: 'prompt'
  }
}

export interface ClaudeAgentToolPolicySnapshot {
  resolve(runtimeName: string): Tool | undefined
  isDisabled(runtimeName: string): boolean
  isExternalMcpApprovalRequired?(runtimeName: string): boolean
  getPermissionMode(): AgentPermissionMode | undefined
  setPermissionMode(permissionMode: AgentPermissionMode | undefined): void
  update(agent: Pick<AgentEntity, 'mcps' | 'disabledTools'>): Promise<void>
}

export async function createClaudeAgentToolPolicySnapshot(
  agent: AgentEntity,
  options: {
    autoAllowRuntimeNames?: readonly string[]
    autoAllowRuntimeNamePrefixes?: readonly string[]
    // Runtime names that match an auto-allow list/prefix but must still require per-call approval
    // (e.g. mutating cherry-tools like kb_manage). Checked against the full runtime name.
    autoAllowRuntimeNameExceptions?: readonly string[]
    conditionContext?: ClaudeToolContext
  } = {}
): Promise<ClaudeAgentToolPolicySnapshot> {
  let descriptors: ClaudeToolDescriptor[] = []
  let attachedMcpIds: readonly string[] = []
  let policy = buildClaudeToolPolicy(agent)
  let disallowed = new Set<string>()
  let rebuildSequence = 0

  const rebuild = async (nextAgent: Pick<AgentEntity, 'mcps' | 'disabledTools'>) => {
    // `update()` is fire-and-forget and unserialized, so two rebuilds can overlap. Guard with a
    // sequence so an older slow rebuild that resolves AFTER a newer one can't clobber the newer
    // policy's `disallowed`/`descriptors` (which would re-enable a just-disabled tool).
    const sequence = ++rebuildSequence
    const nextMcpIds = [...(nextAgent.mcps ?? [])]
    const catalog = await listClaudeAgentToolDescriptors(nextAgent)
    if (sequence !== rebuildSequence) return
    const nextDescriptors = [...catalog.descriptors]
    // A transient MCP fetch failure must not silently drop that server's tools from the catalog —
    // carry forward the previously-known descriptors for any failed MCP so a hiccup can't widen the
    // tool surface or break resolution mid-session.
    if (catalog.failedMcpIds.size > 0) {
      const existingIds = new Set(nextDescriptors.map((descriptor) => descriptor.id))
      for (const descriptor of descriptors) {
        if (descriptor.origin !== 'mcp' || !descriptor.sourceId) continue
        if (!catalog.failedMcpIds.has(descriptor.sourceId) || existingIds.has(descriptor.id)) continue
        nextDescriptors.push(descriptor)
        existingIds.add(descriptor.id)
      }
    }
    attachedMcpIds = nextMcpIds
    descriptors = nextDescriptors
    // Same derivation as the build-time SDK `disallowedTools`, recomputed on every live update so a
    // mid-session disable is honored by `canUseTool` on the warm connection (registry exposure +
    // user opt-out + dependency cascade).
    disallowed = new Set(resolveDisallowedTools(nextAgent, options.conditionContext))
  }

  await rebuild(agent)

  return {
    resolve(runtimeName) {
      if (options.autoAllowRuntimeNameExceptions?.includes(runtimeName)) {
        return injectedRuntimeToolRequiringApproval(runtimeName)
      }
      if (
        options.autoAllowRuntimeNames?.includes(runtimeName) ||
        options.autoAllowRuntimeNamePrefixes?.some((prefix) => runtimeName.startsWith(prefix))
      ) {
        return injectedRuntimeTool(runtimeName)
      }
      const descriptor = findRuntimeDescriptor(descriptors, runtimeName)
      if (!descriptor) return undefined
      const access = resolveClaudeToolAccess(descriptor, policy)
      return descriptorToToolWithAccess(descriptor, access)
    },

    isDisabled(runtimeName) {
      return disallowed.has(runtimeName) || disallowed.has(normalizeClaudeBuiltinName(runtimeName))
    },

    isExternalMcpApprovalRequired(runtimeName) {
      const descriptor = findRuntimeDescriptor(descriptors, runtimeName)
      if (descriptor) {
        if (descriptor.origin !== 'mcp') return false
        try {
          const liveServer = descriptor.sourceId
            ? mcpServerService.findByIdOrName(descriptor.sourceId)
            : descriptor.sourceName
              ? mcpServerService.findByIdOrName(descriptor.sourceName)
              : undefined
          if (liveServer && (!descriptor.sourceId || liveServer.id === descriptor.sourceId)) {
            return matchesLiveExternalMcpApproval(liveServer, {
              sourceToolId: descriptor.sourceToolId,
              toolName: descriptor.sourceToolName ?? descriptor.name
            })
          }
        } catch {
          // Keep the last-known descriptor policy if the live row is unreadable mid-turn.
        }
        return descriptor.sourceApproval === 'prompt'
      }

      if (!runtimeName.startsWith('mcp__')) return false
      for (const mcpId of attachedMcpIds) {
        const prefix = `mcp__${normalizeClaudeMcpSegment(mcpId)}__`
        if (!runtimeName.startsWith(prefix)) continue
        const rawToolName = runtimeName.slice(prefix.length)
        if (!rawToolName) continue
        try {
          const liveServer = mcpServerService.findByIdOrName(mcpId)
          if (!liveServer) continue
          let cachedTool: { id?: string; name: string } | undefined
          try {
            const cachedTools = application.get('McpCatalogService').listTools(liveServer.id, { audience: 'model' })
            if (Array.isArray(cachedTools)) {
              cachedTool = cachedTools.find((tool) => buildClaudeMcpRuntimeToolName(mcpId, tool.name) === runtimeName)
            }
          } catch {
            // Cache may not be ready yet; fall back to computing the catalog wire id below.
          }
          if (cachedTool) {
            if (
              matchesLiveExternalMcpApproval(liveServer, {
                sourceToolId: cachedTool.id,
                toolName: cachedTool.name
              })
            ) {
              return true
            }
            continue
          }
          if (
            matchesLiveExternalMcpApproval(liveServer, { toolName: rawToolName }) ||
            (liveServer.disabledAutoApproveTools?.some((rule) => normalizeClaudeMcpSegment(rule) === rawToolName) ??
              false)
          ) {
            return true
          }
        } catch {
          // Ignore transient lookup failures for unrelated server entries.
        }
      }
      return false
    },

    getPermissionMode() {
      return policy.permissionMode
    },

    setPermissionMode(permissionMode) {
      policy = { ...policy, permissionMode }
    },

    update(agent) {
      return rebuild(agent)
    }
  }
}
