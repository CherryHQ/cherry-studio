import { type AgentCreateSettings, buildAgentSettingsConfiguration } from '@shared/ai/agentForm'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentChannelDraft } from '@shared/data/api/schemas/agentChannels'
import type { AgentConfiguration, AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentType } from '@shared/data/types/agent'
import type { UniqueModelId } from '@shared/data/types/model'
import type { CreateAgentCommand } from '@shared/ipc/schemas/ai'

/** The avatar a new Agent starts with when none (or no valid emoji) was chosen. */
export const DEFAULT_AGENT_CREATE_AVATAR = '✨'

/** The values every Agent create entry point (wizard, auto create, conversation tools) collects. */
export type AgentCreateValues = {
  /** A prepared avatar image, bound to the Agent in its create transaction. */
  avatarImage?: Uint8Array<ArrayBuffer>
  agentType: AgentType
  permissionMode: AgentPermissionMode
  avatar: string
  name: string
  modelId: UniqueModelId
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
  const caps = AGENT_RUNTIME_CAPABILITIES[values.agentType]
  const permissionMode = caps.permissionModes.some((mode) => mode === values.permissionMode)
    ? values.permissionMode
    : caps.createDefaults.permissionMode
  const configuration: AgentConfiguration = values.agentSettings
    ? buildAgentSettingsConfiguration(values.agentSettings)
    : {}
  configuration.avatar = values.avatar
  configuration.permission_mode = permissionMode

  const command: CreateAgentCommand = {
    type: values.agentType,
    name: values.name,
    model: values.modelId,
    description: values.description,
    instructions: values.prompt,
    configuration
  }
  if (values.avatarImage) command.avatarImage = values.avatarImage
  if (caps.modelTiers) {
    command.planModel = values.modelId
    command.smallModel = values.modelId
  }
  if (caps.knowledgeBases) command.knowledgeBaseIds = values.knowledgeBaseIds
  if (caps.skills) command.skillIds = values.skillIds
  if (caps.mcp && values.mcpServerIds?.length) command.mcps = values.mcpServerIds
  if (values.disabledTools?.length) command.disabledTools = values.disabledTools
  if (values.channels?.length) command.channels = values.channels
  return command
}
