import { createHash } from 'node:crypto'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import { buildMcpInstructionsContext } from '@main/ai/mcp/serverInstructions'
import {
  type McpServerSnapshotMap,
  type NotifyChannel,
  resolveAgentMcpServerIds,
  resolveAgentNotificationContext,
  resolveLinkedNotifyChannel
} from '@main/ai/runtime/agentMcpServers'
import { listPiSessionSkillSources } from '@main/ai/skills/piSessionSkills'
import { skillService } from '@main/ai/skills/SkillService'
import { getEffectiveAgentLanguage } from '@main/ai/utils/agentLanguage'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { resolveAgentCompactionPolicy } from '../agentConfigurationRuntime'
import { resolveAgentContextWindow } from '../agentContextWindow'
import { taskCompactionPercent } from '../taskCompaction'
import { resolvePromptMode } from './durablePrompt'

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
  mcpServerSnapshots: McpServerSnapshotMap
  linkedChannel: NotifyChannel | null
  effectiveLanguage: string | null
  mcpInstructions?: string
  compactionPercent?: number
  signature: string
}

export class PiInvalidConnectionSnapshotError extends Error {}

/**
 * Capture every reconcilable fact consumed while constructing a Pi connection.
 * Workspace prompt files remain connection-lifetime snapshots. Agent identity
 * files refresh through the turn hook without invalidating the warm connection.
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
  selectedKnowledgeBaseIds?: readonly string[]
): Promise<PiConnectionSnapshot> {
  const session = agentSessionService.getById(sessionId, { includeTaskReuse: true })
  const agent = agentService.getAgent(agentId)
  // A cleared agent default still routes when the caller passes the session's
  // own override — only a session with no effective model is unroutable.
  const modelId = requestedModelId ?? agent?.model
  if (!session?.agentId || session.agentId !== agentId || !agent || !modelId) {
    throw new PiInvalidConnectionSnapshotError(`Invalid Pi session snapshot: ${sessionId}`)
  }

  const parsed = parseUniqueModelId(modelId)
  const provider = providerService.getByProviderId(parsed.providerId)
  const model = modelService.getByKey(parsed.providerId, parsed.modelId)
  const linkedChannel = resolveLinkedNotifyChannel(sessionId, agent.id)
  const promptMode = resolvePromptMode(agent.configuration)
  const { enabledSkills, workspaceSkillPaths } =
    promptMode === 'instructions-only'
      ? { enabledSkills: [], workspaceSkillPaths: [] }
      : await listPiSessionSkillSources(agent, session, linkedChannel !== null)
  const mcpServerSnapshots = new Map<string, ReturnType<typeof mcpServerService.findByIdOrName>>()
  const mcpServers = resolveAgentMcpServerIds(agent).map((idOrName) => {
    const server = mcpServerService.findByIdOrName(idOrName)
    mcpServerSnapshots.set(idOrName, server)
    return server ?? { idOrName }
  })
  const catalog = application.get('McpCatalogService')
  const mcpInstructions = buildMcpInstructionsContext(
    mcpServers.flatMap((server) => ('id' in server ? [server.id] : []))
  )
  const mcpTools = mcpServers.flatMap((server) =>
    'id' in server ? [{ serverId: server.id, tools: catalog.listTools(server.id, { includeDisabled: false }) }] : []
  )
  const notificationContext = resolveAgentNotificationContext(sessionId, agent.id, linkedChannel)
  const apiKeys = providerService.getApiKeys(parsed.providerId, { enabled: true })
  const configuration = { ...agent.configuration, permission_mode: undefined, prompt_mode: promptMode }
  const effectiveLanguage = getEffectiveAgentLanguage(agent)
  const compactionPercent = taskCompactionPercent(session, agent)
  const compactionPolicy =
    agent.configuration?.context_settings != null
      ? resolveAgentCompactionPolicy(
          agent.configuration,
          resolveGlobalContextSettings(),
          resolveAgentContextWindow(model)
        )
      : undefined
  const signature = createHash('sha256')
    .update(
      JSON.stringify(
        stableValue({
          agent: { ...agent, updatedAt: undefined, configuration },
          session: { workspaceId: session.workspaceId, workspace: session.workspace },
          compactionPercent,
          compactionPolicy,
          modelId,
          provider,
          model,
          apiKeys,
          enabledSkills,
          workspaceSkillPaths,
          mcpServers,
          mcpTools,
          mcpInstructions,
          linkedChannel,
          notificationContext,
          browserEnabled: application.get('PreferenceService').get('app.browser.agent_control.enabled'),
          computerUseEnabled: application.get('PreferenceService').get('app.computer_use.agent_control.enabled'),
          genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
          knowledgeBaseIds: resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds),
          effectiveLanguage,
          modelTransport: 'gateway-objects'
        })
      )
    )
    .digest('hex')

  return {
    agent,
    compactionPercent,
    session,
    provider,
    model,
    effectiveLanguage,
    mcpInstructions,
    additionalSkillPaths: [
      ...enabledSkills.map((skill) => skillService.getInstalledSkillDirectory(skill)),
      ...workspaceSkillPaths
    ],
    mcpServerSnapshots,
    linkedChannel,
    signature
  }
}
