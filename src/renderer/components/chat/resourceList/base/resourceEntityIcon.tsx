import type { TFunction } from 'i18next'
import { Bot, Check } from 'lucide-react'
import type { ReactNode } from 'react'

import { EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import type { ActionDescriptor, ResolvedAction } from '@renderer/components/chat/actions/menuPresentation'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AssistantIconType } from '@shared/data/preference/preferenceTypes'
import { DEFAULT_ASSISTANT_EMOJI } from '@shared/data/presets/defaultAssistant'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'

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

/**
 * @param size - Rendered icon size; the sidebar renders smaller rows than the rails.
 */
export function renderAgentEntityIcon(
  iconType: AssistantIconType,
  agent:
    | (Partial<Pick<AgentEntity, 'avatarSrc' | 'configuration' | 'localRuntime' | 'modelName'>> & {
        model?: string | null
      })
    | undefined,
  fallbackModelId?: string | null,
  size: number = RESOURCE_ICON_SIZE
) {
  if (iconType === 'none') return undefined

  if (agent?.localRuntime) return <LocalAgentIcon presetId={agent.localRuntime.presetId} size={size} />

  const modelAvatarModel = buildModelAvatarModel(agent?.model ?? fallbackModelId, agent?.modelName)
  if (iconType === 'model' && modelAvatarModel) return <ModelAvatar model={modelAvatarModel} size={size} />

  const agentEmoji = getAgentAvatarFromConfiguration(agent?.configuration) || DEFAULT_ASSISTANT_EMOJI

  return (
    <AssistantAvatarImage
      src={agent?.avatarSrc}
      alt=""
      size={size}
      animated={false}
      className="rounded-full object-cover"
      fallback={<EmojiIcon emoji={agentEmoji} size={size} />}
    />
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
