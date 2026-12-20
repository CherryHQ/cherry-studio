import type { AgentType } from '@shared/data/api/schemas/agents'
import {
  type AgentSessionShowConfig,
  type AgentSessionShowField,
  DEFAULT_AGENT_SESSION_SHOW_CONFIG
} from '@shared/data/types/conversationList'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'

import type { AgentSessionDisplayMode } from './sessionListHelpers'

export type EffectiveSessionShow = {
  readonly agentAvatar: boolean
  readonly time: boolean
  readonly project: boolean
  readonly model: boolean
}

export function normalizeAgentSessionShowConfig(raw?: Partial<AgentSessionShowConfig> | null): AgentSessionShowConfig {
  return {
    agentAvatar:
      typeof raw?.agentAvatar === 'boolean' ? raw.agentAvatar : DEFAULT_AGENT_SESSION_SHOW_CONFIG.agentAvatar,
    time: typeof raw?.time === 'boolean' ? raw.time : DEFAULT_AGENT_SESSION_SHOW_CONFIG.time,
    project: typeof raw?.project === 'boolean' ? raw.project : DEFAULT_AGENT_SESSION_SHOW_CONFIG.project,
    model: typeof raw?.model === 'boolean' ? raw.model : DEFAULT_AGENT_SESSION_SHOW_CONFIG.model,
    slots: raw?.slots && typeof raw.slots === 'object' ? { ...raw.slots } : {}
  }
}

export function getSidebarBadgeSlotPreferenceKey(pluginId: string, contributionId: string): string {
  return `${pluginId}:${contributionId}`
}

export function isSessionShowSlotEnabled(
  config: AgentSessionShowConfig,
  slotKey: string,
  defaultVisible = false
): boolean {
  const value = config.slots?.[slotKey]
  return typeof value === 'boolean' ? value : defaultVisible
}

export function getSuppressedShowFieldForDisplayMode(
  displayMode: AgentSessionDisplayMode
): AgentSessionShowField | null {
  switch (displayMode) {
    case 'time':
      return 'time'
    case 'workdir':
      return 'project'
    case 'agent':
      return 'agentAvatar'
    default:
      return null
  }
}

export function resolveEffectiveSessionShow(
  config: AgentSessionShowConfig,
  displayMode: AgentSessionDisplayMode,
  options?: { readonly hasAgentFilter?: boolean }
): EffectiveSessionShow {
  return {
    agentAvatar: config.agentAvatar && displayMode !== 'agent' && !options?.hasAgentFilter,
    time: config.time && displayMode !== 'time',
    project: config.project && displayMode !== 'workdir',
    model: config.model
  }
}

export function resolveSessionDisplayModelLabel(
  session: { readonly model?: string | null },
  agent:
    | {
        readonly type?: AgentType
        readonly model?: string | null
        readonly modelName?: string | null
        readonly localRuntime?: {
          readonly nativeModel?: string
          readonly sourceModelId?: string
          readonly sourceModelViaGateway?: boolean
        }
      }
    | undefined,
  modelNameById: ReadonlyMap<string, string> | undefined,
  defaultModelId?: string | null
): string | null {
  if (agent?.type === 'local') {
    const runtime = agent.localRuntime
    if (runtime?.sourceModelViaGateway && runtime.sourceModelId) {
      return (
        modelNameById?.get(runtime.sourceModelId) ??
        (isUniqueModelId(runtime.sourceModelId)
          ? parseUniqueModelId(runtime.sourceModelId).modelId
          : runtime.sourceModelId)
      )
    }
    return runtime?.nativeModel?.trim() || null
  }

  const effectiveModelId = session.model ?? agent?.model ?? defaultModelId ?? null
  if (!effectiveModelId) return null

  const catalogName = modelNameById?.get(effectiveModelId)
  if (catalogName) return catalogName

  if (!session.model && agent?.modelName) return agent.modelName

  return isUniqueModelId(effectiveModelId) ? parseUniqueModelId(effectiveModelId).modelId : effectiveModelId
}
