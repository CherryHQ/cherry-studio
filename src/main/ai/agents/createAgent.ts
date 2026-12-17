import { v4 as uuidv4, v5 as uuidv5 } from 'uuid'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { withCreatedImageEntry } from '@main/services/entityImageBinding'
import { protectLocalAgentEnvironment } from '@main/services/localAgentCredentials'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { CreateAgentCommand } from '@shared/ipc/schemas/ai'

import { createAgentDataDirectoryWithSeedResult, removeAgentDataDirectory } from './agentDataDirectory'
import { resolveSharedUserProfile, type SharedUserProfileSource } from './sharedUserProfile'

const logger = loggerService.withContext('CreateAgent')

export interface CreateAgentOptions {
  /**
   * Inherit the newest active sibling `USER.md` profile at creation (#25615).
   * Only the desktop `ai.agent.create` IPC entry point opts in: model-tool
   * creation (`agentConfigTool`) must not silently disclose an existing
   * personal profile to a newly created Agent.
   */
  inheritSharedUserProfile?: boolean
}

export async function createAgent(request: CreateAgentCommand, options: CreateAgentOptions = {}) {
  const { avatarImage, ...rest } = request
  // Inherited-profile provenance is derived by main from the actual seed
  // below (#25615); a caller-supplied source id is never honored, so an
  // unseeded Agent cannot arrive pre-pointed at an unrelated sibling.
  const data =
    rest.configuration?.shared_user_profile_source_agent_id === undefined
      ? rest
      : { ...rest, configuration: { ...rest.configuration, shared_user_profile_source_agent_id: undefined } }
  const presetId = request.type === 'local' ? request.localRuntime?.presetId : undefined
  const agentId = presetId ? uuidv5(`cherry-local-agent:${presetId}`, uuidv5.URL) : uuidv4()
  if (request.type === 'local') {
    if (presetId && agentService.getLifecycleState(agentId) === 'trashed') agentService.restoreAgent(agentId)
    const existing = presetId ? agentService.getAgent(agentId) : null
    const prepared = request.localRuntime && protectLocalAgentEnvironment(request.localRuntime, existing?.id)
    if (!existing) return agentService.createAgentWithId(agentId, { ...data, localRuntime: prepared })
    const { encryptedEnv, account, ...localRuntime } = prepared ?? {}
    // Local re-creation is an update, not creation: never forward any
    // inherited-profile source (creation-only, `z.never()` in the update DTO).
    const configuration = request.configuration
      ? { ...request.configuration, shared_user_profile_source_agent_id: undefined }
      : undefined
    return agentService.updateAgent(
      agentId,
      { name: request.name, configuration, localRuntime },
      { localAccount: account, encryptedLocalEnv: encryptedEnv }
    )!
  }
  const agentsDataRoot = application.getPath('feature.agents.data')
  // Inherit the newest sibling USER.md (#25615) so first-conversation bootstrap
  // confirms the known profile instead of re-asking. Restricted to the desktop
  // creation entry point (`inheritSharedUserProfile`), to Agents created
  // without channels (a channel-linked first conversation must never summarize
  // a copied profile to external participants), and to still-active sibling
  // Agents (a trashed/deleted Agent's retained directory is not a source).
  // Best-effort: built-in Agents' stock profiles are excluded, and any failure
  // creates unseeded without recording a source.
  let sharedProfile: SharedUserProfileSource | undefined
  if (options.inheritSharedUserProfile && !data.channels?.length) {
    try {
      // `listAgents` without `inTrash` returns only active (non-trashed)
      // Agents, which is exactly the eligible-source allowlist.
      const activeAgents = agentService.listAgents({}).agents
      const builtinAgentIds = new Set<string>()
      for (const role of Object.values(BUILTIN_AGENT_ROLE)) {
        for (const builtin of agentService.listAgents({ builtinRole: role }).agents) {
          builtinAgentIds.add(builtin.id)
        }
      }
      const eligibleAgentIds = activeAgents.map((agent) => agent.id).filter((id) => !builtinAgentIds.has(id))
      sharedProfile = await resolveSharedUserProfile(agentsDataRoot, {
        excludeAgentIds: [agentId],
        eligibleAgentIds
      })
    } catch (error) {
      logger.warn('Failed to resolve shared user profile for new agent', {
        agentId,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  const { userProfileSeeded } = await createAgentDataDirectoryWithSeedResult(
    agentsDataRoot,
    agentId,
    sharedProfile ? { userProfileContent: sharedProfile.content } : undefined
  )
  // Provenance is recorded only when the seed write actually landed; a
  // resolved-but-unwritten profile must not later activate write-back.
  const createData =
    sharedProfile && userProfileSeeded
      ? {
          ...data,
          configuration: { ...data.configuration, shared_user_profile_source_agent_id: sharedProfile.agentId }
        }
      : data

  try {
    const agent = avatarImage
      ? await withCreatedImageEntry(avatarImage, 'delete_when_unreferenced', (fileId) =>
          agentService.createAgentWithId(agentId, createData, fileId)
        )
      : agentService.createAgentWithId(agentId, createData)
    // Adapters start only once the Agent and its channels are committed.
    if (data.channels?.length) {
      try {
        application.get('ChannelManager').reconcileAgent(agent.id)
      } catch (error) {
        logger.warn('Failed to start channels for new agent', { agentId, error })
      }
    }
    return agent
  } catch (error) {
    try {
      await removeAgentDataDirectory(agentsDataRoot, agentId)
    } catch (cleanupError) {
      logger.warn('Failed to roll back agent data directory after database create failure', {
        agentId,
        cleanupError
      })
    }
    throw error
  }
}
