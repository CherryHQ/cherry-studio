import { v4 as uuidv4, v5 as uuidv5 } from 'uuid'

import { application } from '@application'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { withCreatedImageEntry } from '@main/services/entityImageBinding'
import { protectLocalAgentEnvironment } from '@main/services/localAgentCredentials'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { CreateAgentCommand } from '@shared/ipc/schemas/ai'

import { createAgentDataDirectory, removeAgentDataDirectory } from './agentDataDirectory'
import { resolveSharedUserProfile, type SharedUserProfileSource } from './sharedUserProfile'

const logger = loggerService.withContext('CreateAgent')

export interface CreateAgentOptions {
  /**
   * Record the newest eligible sibling `USER.md` as this Agent's deferred
   * inheritance source at creation (#25615). No content is copied into the
   * new Agent; the source profile is presented only by its first desktop
   * bootstrap. Only the desktop `ai.agent.create` IPC entry point opts in:
   * model-tool creation (`agentConfigTool`) must not silently disclose an
   * existing personal profile to a newly created Agent.
   */
  inheritSharedUserProfile?: boolean
}

export async function createAgent(request: CreateAgentCommand, options: CreateAgentOptions = {}) {
  const { avatarImage, ...rest } = request
  // Inherited-profile provenance is derived by main from the resolved source
  // below (#25615); a caller-supplied source id is never honored, so an
  // Agent cannot arrive pre-pointed at an unrelated sibling.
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
    // inherited-profile source or channel-linked marker (both are
    // `z.never()` in the update DTO).
    const configuration = request.configuration
      ? {
          ...request.configuration,
          shared_user_profile_source_agent_id: undefined,
          ever_channel_linked: undefined
        }
      : undefined
    return agentService.updateAgent(
      agentId,
      { name: request.name, configuration, localRuntime },
      { localAccount: account, encryptedLocalEnv: encryptedEnv }
    )!
  }
  const agentsDataRoot = application.getPath('feature.agents.data')
  // Record the newest sibling USER.md as a deferred inheritance source
  // (#25615) so first-conversation desktop bootstrap confirms the known
  // profile instead of re-asking. No content is copied into the new Agent:
  // the source is read back only when that desktop bootstrap is built, so a
  // later channel binding can never surface a pre-copied profile to external
  // participants. Restricted to the desktop creation entry point
  // (`inheritSharedUserProfile`), to Agents created without channels, and to
  // still-active sibling Agents (a trashed/deleted Agent's retained
  // directory is not a source). Channel-linked Agents are never sources
  // either: their `USER.md` may have been written from answers given by
  // external channel participants during onboarding, and that must not
  // propagate into every new Agent — including Agents that were bound to a
  // channel in the past and have since been unbound (session history).
  // Best-effort: built-in Agents' stock profiles are excluded, and any
  // failure creates the Agent without recording a source.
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
      const channelLinkedAgentIds = new Set(agentChannelService.listChannelLinkedAgentIds())
      const eligibleAgentIds = activeAgents
        .map((agent) => agent.id)
        .filter((id) => !builtinAgentIds.has(id) && !channelLinkedAgentIds.has(id))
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
  await createAgentDataDirectory(agentsDataRoot, agentId)
  const createData = sharedProfile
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
