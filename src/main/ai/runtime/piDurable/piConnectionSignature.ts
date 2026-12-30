import { createHash } from 'node:crypto'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { mcpServerService } from '@data/services/McpServerService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { builtinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import {
  hasUnconfirmedSharedUserProfileSource,
  sharedUserProfilePolicyFact
} from '@main/ai/agents/sharedUserProfileEligibility'
import { hostedRegistration } from '@main/ai/mcp/hostedMcp'
import { buildMcpInstructionsContext } from '@main/ai/mcp/serverInstructions'
import {
  DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS,
  MAX_AGENT_MCP_WARM_TIMEOUT_MS,
  type McpServerSnapshotMap,
  type NotifyChannel,
  agentHasChannelBinding,
  warmAgentMcpToolCatalogs,
  resolveAgentNotificationContext,
  resolveLinkedNotifyChannel
} from '@main/ai/runtime/agentMcpServers'
import { listPiSessionSkillSources, piRoleSkillPaths } from '@main/ai/skills/piSessionSkills'
import { skillService } from '@main/ai/skills/SkillService'
import { getEffectiveAgentLanguage } from '@main/ai/utils/agentLanguage'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import { type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { resolveAgentContextWindow } from '../agentContextWindow'
import { globalCompactionPercent } from '../taskCompaction'

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableValue(entry)])
  )
}

export interface PiConnectionSnapshot {
  agent: AgentEntity
  session: AgentSessionEntity
  provider: Provider
  model: Model
  additionalSkillPaths: readonly string[]
  builtinMcp: ReturnType<typeof builtinMcpContext>
  mcpServerSnapshots: McpServerSnapshotMap
  linkedChannel: NotifyChannel | null
  effectiveLanguage: string | null
  mcpInstructions?: string
  compactionPercent?: number
  /** A task run session checks its final answer against the run result schema. */
  taskRunResult?: boolean
  /** External MCP server IDs whose catalog warm did not settle before startup proceeded. */
  pendingMcpServerIds?: ReadonlySet<string>
  /** Single-flighted per-server warm promises continuing in the background past the startup cap. */
  mcpWarmPromises?: ReadonlyMap<string, Promise<void>>
  /** Hash of reconcilable facts excluding external MCP tool lists (which hot-sync into `cherry.mcp`). */
  structuralSignature?: string
  signature: string
}

export class PiInvalidConnectionSnapshotError extends Error {}

/**
 * Capture every reconcilable fact consumed while constructing a Pi connection.
 * Workspace prompt files remain connection-lifetime snapshots. Agent identity
 * files refresh through the turn hook without invalidating the warm connection.
 * The inherited-profile policy fact is the exception for bootstrap: its
 * instructions are connection-lifetime, so source eligibility and recipient
 * channel binding changes rebuild the connection.
 * The effective agent language (per-agent `configuration.language` or global
 * `agent.language` preference) is a rebuild fact: changing it invalidates the
 * warm connection so the new language instruction is baked into the next
 * connection's system prompt and prompt cache. This trades cache preservation
 * for prompt correctness — the first turn after a language change pays full
 * input-token cost until the new prefix is cached, but the user sees the new
 * language on the next reconcile rather than only on the next natural connection.
 */
export async function capturePiConnectionSnapshot(
  sessionId: string,
  agentId: string,
  requestedModelId?: UniqueModelId,
  selectedKnowledgeBaseIds?: readonly string[],
  warmCatalogs: boolean | { timeoutMs: number } = false
): Promise<PiConnectionSnapshot> {
  function readSource() {
    const session = agentSessionService.getById(sessionId, { includeTaskReuse: true })
    const agent = agentService.getAgent(agentId)
    // A cleared agent default still routes when the caller passes the session's
    // own override — only a session with no effective model is unroutable.
    const modelId = requestedModelId ?? agent?.model
    if (!session?.agentId || session.agentId !== agentId || !agent || !modelId) {
      throw new PiInvalidConnectionSnapshotError(`Invalid Pi session snapshot: ${sessionId}`)
    }

    return { session, agent, modelId }
  }
  // Re-read the binding after bounded asynchronous discovery. Slow external MCP servers continue
  // warming in the background and mount as pending namespaces instead of stalling startup.
  let pendingMcpServerIds: ReadonlySet<string> | undefined
  let mcpWarmPromises: ReadonlyMap<string, Promise<void>> | undefined
  if (warmCatalogs) {
    const initial = readSource()
    const hasLegacyDisabled = initial.agent.disabledTools?.some((entry) => entry.startsWith(LEGACY_DSH_TOOL_PREFIX))
    const timeoutMs =
      typeof warmCatalogs === 'object'
        ? warmCatalogs.timeoutMs
        : hasLegacyDisabled
          ? MAX_AGENT_MCP_WARM_TIMEOUT_MS
          : DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS
    const warmed = await warmAgentMcpToolCatalogs(initial.agent.mcps ?? [], { timeoutMs })
    pendingMcpServerIds = warmed.pendingServerIds
    mcpWarmPromises = warmed.warmPromises
  }
  const { session, agent, modelId } = readSource()
  const parsed = parseUniqueModelId(modelId)
  const provider = providerService.getByProviderId(parsed.providerId)
  const catalogModel = modelService.getByKey(parsed.providerId, parsed.modelId)
  const model =
    parsed.providerId === LOCAL_LLM_PROVIDER_ID
      ? { ...catalogModel, contextWindow: resolveAgentContextWindow(catalogModel) }
      : catalogModel
  const linkedChannel = resolveLinkedNotifyChannel(sessionId, agent.id)
  const { enabledSkills, workspaceSkillPaths } = await listPiSessionSkillSources(agent, session, linkedChannel !== null)
  const mcpServerSnapshots = new Map<string, ReturnType<typeof mcpServerService.findByIdOrName>>()
  const mcpServers = (agent.mcps ?? []).map((idOrName) => {
    const server = mcpServerService.findByIdOrName(idOrName)
    mcpServerSnapshots.set(idOrName, server)
    return server ?? { idOrName }
  })
  const catalog = application.get('McpCatalogService')
  const knowledgeBaseIds = resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds)
  const notificationContext = resolveAgentNotificationContext(sessionId, agent.id, linkedChannel)
  const builtin = builtinMcpContext(agent, knowledgeBaseIds, notificationContext)
  const mcpInstructions =
    [
      builtin.facts.instructions,
      buildMcpInstructionsContext(mcpServers.flatMap((server) => ('id' in server ? [server.id] : [])))
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  const mcpTools = mcpServers.flatMap((server) =>
    'id' in server
      ? [{ serverId: server.id, tools: catalog.listTools(server.id, { audience: 'model', includeDisabled: false }) }]
      : []
  )
  const apiKeys = providerService.getApiKeysForRuntime(parsed.providerId, { enabled: true })
  const configuration = { ...agent.configuration, permission_mode: undefined }
  const effectiveLanguage = getEffectiveAgentLanguage(agent)
  const compactionPercent = globalCompactionPercent()
  const taskRunResult = agentTaskRunService.isRunSession(session.id)
  const structuralFacts = {
    agent: { ...agent, updatedAt: undefined, configuration },
    session: {
      workspaceId: session.workspaceId,
      workspace: session.workspace,
      environmentId: session.environmentId ?? null,
      environment: session.environment ?? null
    },
    compactionPercent,
    taskRunResult,
    modelId,
    provider,
    model,
    apiKeys,
    roleSkills: piRoleSkillPaths(agent),
    enabledSkills,
    workspaceSkillPaths,
    // The filtered catalog below captures enablement. Keep live approval choices out of the key.
    mcpServers: mcpServers.map((server) =>
      'id' in server
        ? { ...server, toolSettings: undefined, mount: hostedRegistration(server)?.mountKey(agent.id) }
        : server
    ),
    mcpInstructions,
    linkedChannel,
    notificationContext,
    builtinTools: builtin.facts.tools,
    knowledgeBaseIds,
    effectiveLanguage,
    // Inherited-profile policy (#25615): the prompt presents the
    // recorded source's profile only while it stays eligible and this
    // Agent stays unbound, so eligibility/binding changes must
    // invalidate a warm Pi connection on the next turn. This is a
    // structural (rebuild) fact, unlike the hot-synced mcpTools catalog.
    sharedUserProfilePolicy: hasUnconfirmedSharedUserProfileSource(agent.configuration)
      ? sharedUserProfilePolicyFact(agent.configuration, agentHasChannelBinding(agent.id))
      : null,
    modelTransport: 'gateway-objects'
  }
  const structuralSignature = createHash('sha256')
    .update(JSON.stringify(stableValue(structuralFacts)))
    .digest('hex')
  const signature = createHash('sha256')
    .update(JSON.stringify(stableValue({ ...structuralFacts, mcpTools })))
    .digest('hex')

  return {
    agent,
    compactionPercent,
    taskRunResult,
    session,
    provider,
    model,
    effectiveLanguage,
    mcpInstructions,
    additionalSkillPaths: [
      ...enabledSkills.map((skill) => skillService.getInstalledSkillDirectory(skill)),
      ...workspaceSkillPaths
    ],
    builtinMcp: builtin,
    mcpServerSnapshots,
    linkedChannel,
    ...(pendingMcpServerIds ? { pendingMcpServerIds } : {}),
    ...(mcpWarmPromises ? { mcpWarmPromises } : {}),
    structuralSignature,
    signature
  }
}
