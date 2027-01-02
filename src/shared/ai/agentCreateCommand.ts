import { type AgentCreateSettings, buildAgentSettingsConfiguration } from '@shared/ai/agentForm'
import { AGENT_RUNTIME_CAPABILITIES, supportsLocalRuntimeFullAccessDefault } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentChannelDraft } from '@shared/data/api/schemas/agentChannels'
import type { AgentPermissionMode, CreateLocalAgentBindingDto } from '@shared/data/api/schemas/agents'
import type { AgentType } from '@shared/data/types/agent'
import type { UniqueModelId } from '@shared/data/types/model'
import type { CreateAgentCommand } from '@shared/ipc/schemas/ai'

/** The avatar shown for an Agent that has none; new Agents get a random Cherry IP avatar instead. */
export const DEFAULT_AGENT_CREATE_AVATAR = '✨'

/** The values every Agent create entry point (wizard, auto create, conversation tools) collects. */
export type AgentCreateValues = {
  /** A prepared avatar image, bound to the Agent in its create transaction. */
  avatarImage?: Uint8Array<ArrayBuffer>
  agentType: AgentType
  permissionMode: AgentPermissionMode
  avatar: string
  name: string
  modelId: UniqueModelId | null
  localRuntime?: CreateLocalAgentBindingDto
  description: string
  prompt: string
  knowledgeBaseIds: string[]
  skillIds: string[]
  mcpServerIds?: string[]
  /** Opt-out list of built-in tools (empty = all enabled). */
  disabledTools?: string[]
  agentSettings?: AgentCreateSettings
  /** Channels created with the Agent. */
  channels?: AgentChannelDraft[]
}

/** Map the shared create values to the Agent create command. */
export function buildCreateAgentCommand(values: AgentCreateValues): CreateAgentCommand {
  const isCustomLocal = values.agentType === 'local' && Boolean(values.localRuntime)
  const caps = AGENT_RUNTIME_CAPABILITIES[values.agentType]
  const hasExplicitSupportedPermission = caps.permissionModes.some((mode) => mode === values.permissionMode)
  const permissionMode = hasExplicitSupportedPermission ? values.permissionMode : caps.createDefaults.permissionMode
  const localFullAccessDefault =
    isCustomLocal &&
    values.permissionMode === 'bypassPermissions' &&
    supportsLocalRuntimeFullAccessDefault(values.localRuntime?.presetId)
  const normalizedChannels = values.channels?.map((channel) =>
    channel.permissionMode && !caps.permissionModes.some((mode) => mode === channel.permissionMode)
      ? { ...channel, permissionMode: null }
      : channel
  )
  if (isCustomLocal) {
    return {
      type: 'local',
      ...(values.avatarImage ? { avatarImage: values.avatarImage } : {}),
      name: values.name,
      model: null,
      localRuntime: values.localRuntime,
      description: values.description,
      instructions: values.prompt,
      ...(caps.knowledgeBases ? { knowledgeBaseIds: values.knowledgeBaseIds } : {}),
      ...(caps.skills ? { skillIds: values.skillIds } : {}),
      ...(caps.mcp && values.mcpServerIds?.length ? { mcps: values.mcpServerIds } : {}),
      ...(values.disabledTools?.length ? { disabledTools: values.disabledTools } : {}),
      ...(normalizedChannels?.length ? { channels: normalizedChannels } : {}),
      configuration: {
        ...(values.agentSettings ? buildAgentSettingsConfiguration(values.agentSettings) : {}),
        avatar: values.avatar,
        ...(hasExplicitSupportedPermission
          ? { permission_mode: permissionMode }
          : localFullAccessDefault
            ? { permission_mode: 'bypassPermissions' }
            : {}),
        local_profile: true
      }
    }
  }
  return {
    type: values.agentType,
    ...(values.avatarImage ? { avatarImage: values.avatarImage } : {}),
    name: values.name,
    model: values.modelId,
    ...(caps.modelTiers && values.modelId ? { planModel: values.modelId, smallModel: values.modelId } : {}),
    description: values.description,
    instructions: values.prompt,
    ...(caps.knowledgeBases ? { knowledgeBaseIds: values.knowledgeBaseIds } : {}),
    ...(caps.skills ? { skillIds: values.skillIds } : {}),
    ...(caps.mcp && values.mcpServerIds?.length ? { mcps: values.mcpServerIds } : {}),
    ...(values.disabledTools?.length ? { disabledTools: values.disabledTools } : {}),
    ...(normalizedChannels?.length ? { channels: normalizedChannels } : {}),
    configuration: {
      ...(values.agentSettings ? buildAgentSettingsConfiguration(values.agentSettings) : {}),
      avatar: values.avatar,
      ...(caps.permissionModes.length > 0 ? { permission_mode: permissionMode } : {})
    }
  }
}
