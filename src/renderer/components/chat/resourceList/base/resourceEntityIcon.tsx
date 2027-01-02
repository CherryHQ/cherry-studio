import type { TFunction } from 'i18next'
import { Bot, Check, Monitor } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { CherryIpState } from '@cherrystudio/cherry-avatar'
import { EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import type { ActionDescriptor, ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { usesLocalRuntimeDefaultAvatar } from '@shared/ai/localAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import { parseCherryIpAvatarSpec } from '@shared/utils/cherryIpAvatar'

import { buildResolvedResourceEntityMenuAction } from './resourceEntityActions'

export const RESOURCE_ICON_TYPE_OPTIONS: readonly AssistantIconType[] = ['emoji', 'model', 'none']

const RESOURCE_ICON_TYPE_LABEL_KEYS: Record<AssistantIconType, string> = {
  emoji: 'settings.assistant.icon.type.emoji',
  model: 'settings.assistant.icon.type.model',
  none: 'settings.assistant.icon.type.none'
}

function buildModelAvatarModel(uniqueModelId: unknown, modelName: string | null | undefined) {
  if (!isUniqueModelId(uniqueModelId)) return undefined

  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  return {
    id: modelId,
    name: modelName || modelId,
    providerId
  }
}

const RESOURCE_ICON_SIZE = 28
const RESOURCE_GLYPH_SIZE = 16

function renderFallbackAssistantIcon(emoji: string | null | undefined, size: number, glyphSize: number) {
  return emoji ? (
    <EmojiIcon emoji={emoji} size={size} />
  ) : (
    <span
      className="flex items-center justify-center rounded-full bg-background-subtle"
      style={{ width: size, height: size }}>
      <Bot size={glyphSize} />
    </span>
  )
}

/**
 * @param size - Rendered icon size; the sidebar renders smaller rows than the rails.
 */
export function renderAssistantEntityIcon(
  iconType: AssistantIconType,
  assistant: { emoji?: string | null; avatarSrc?: string; modelId?: string | null; modelName?: string | null },
  fallbackModelId?: string | null,
  size: number = RESOURCE_ICON_SIZE,
  fallbackGlyphSize: number = RESOURCE_GLYPH_SIZE
) {
  if (iconType === 'none') return undefined

  const modelAvatarModel = buildModelAvatarModel(assistant.modelId ?? fallbackModelId, assistant.modelName)
  if (iconType === 'model' && modelAvatarModel) {
    return <ModelAvatar model={modelAvatarModel} size={size} className="border border-border-subtle" />
  }

  return (
    <AssistantAvatarImage
      src={assistant.avatarSrc}
      alt=""
      size={size}
      animated={false}
      className="rounded-full object-cover"
      fallback={renderFallbackAssistantIcon(assistant.emoji, size, fallbackGlyphSize)}
    />
  )
}

type AgentEntityIconAgent =
  | (Partial<Pick<AgentEntity, 'id' | 'avatarSrc' | 'configuration' | 'localRuntime' | 'modelName'>> & {
      model?: string | null
    })
  | undefined

export interface AgentEntityIconOptions {
  cherryState?: CherryIpState
  animated?: boolean
}

/** Whether the resolved trailing icon is a Cherry IP avatar that can render state animation. */
export function supportsAgentAvatarState(
  iconType: AssistantIconType,
  agent: AgentEntityIconAgent,
  fallbackModelId?: string | null
) {
  if (iconType === 'none' || !agent || usesLocalRuntimeDefaultAvatar(agent)) return false

  const modelAvatarModel = buildModelAvatarModel(agent.model ?? fallbackModelId, agent.modelName)
  if (iconType === 'model' && modelAvatarModel) return false

  if (agent.avatarSrc) return Boolean(parseCherryIpAvatarSpec(agent.avatarSrc))
  const agentEmoji = getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id)
  return Boolean(parseCherryIpAvatarSpec(agentEmoji))
}

/**
 * @param size - Rendered icon size; the sidebar renders smaller rows than the rails.
 */
export function renderAgentEntityIcon(
  iconType: AssistantIconType,
  agent: AgentEntityIconAgent,
  fallbackModelId?: string | null,
  size: number = RESOURCE_ICON_SIZE,
  options?: AgentEntityIconOptions
) {
  if (iconType === 'none') return undefined

  if (usesLocalRuntimeDefaultAvatar(agent) && agent?.localRuntime)
    return <LocalAgentIcon presetId={agent.localRuntime.presetId} size={size} />

  const modelAvatarModel = buildModelAvatarModel(agent?.model ?? fallbackModelId, agent?.modelName)
  if (iconType === 'model' && modelAvatarModel) return <ModelAvatar model={modelAvatarModel} size={size} />

  const agentEmoji = getAgentAvatarFromConfiguration(agent?.configuration, undefined, agent?.id)

  return (
    <AssistantAvatarImage
      src={agent?.avatarSrc}
      alt=""
      size={size}
      cherryState={options?.cherryState}
      animated={options?.animated ?? false}
      className="rounded-full object-cover"
      fallback={<EmojiIcon emoji={agentEmoji} size={size} />}
    />
  )
}

export function LocalAgentBadge() {
  const { t } = useTranslation()
  return (
    <Monitor size={12} className="shrink-0 text-foreground-tertiary" role="img" aria-label={t('local_agents.badge')} />
  )
}

export function buildResolvedIconTypeActions(
  parentActionId: string,
  currentIconType: AssistantIconType,
  t: TFunction
): ResolvedAction[] {
  return RESOURCE_ICON_TYPE_OPTIONS.map((type) => ({
    id: `${parentActionId}.${type}`,
    label: t(RESOURCE_ICON_TYPE_LABEL_KEYS[type]),
    icon: currentIconType === type ? <Check size={14} /> : <span className="block size-4" />,
    order: 0,
    danger: false,
    availability: { visible: true, enabled: true },
    children: []
  }))
}

export function buildResolvedIconTypeMenuAction(
  parentActionId: string,
  label: string,
  icon: ReactNode,
  order: number,
  currentIconType: AssistantIconType,
  t: TFunction
): ResolvedAction {
  return buildResolvedResourceEntityMenuAction({
    id: parentActionId,
    label,
    icon,
    order,
    children: buildResolvedIconTypeActions(parentActionId, currentIconType, t)
  })
}

export function buildIconTypeActionDescriptors<TContext extends { assistantIconType: AssistantIconType; t: TFunction }>(
  commandPrefix: string
): ActionDescriptor<TContext>[] {
  return RESOURCE_ICON_TYPE_OPTIONS.map((type) => ({
    id: `${commandPrefix}.${type}`,
    commandId: `${commandPrefix}.${type}`,
    label: ({ t }) => t(RESOURCE_ICON_TYPE_LABEL_KEYS[type]),
    icon: ({ assistantIconType }) =>
      assistantIconType === type ? <Check size={14} /> : <span className="block size-4" />,
    order: 0,
    surface: 'menu'
  }))
}
