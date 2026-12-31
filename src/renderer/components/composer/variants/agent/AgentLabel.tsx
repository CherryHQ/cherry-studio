import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'

import { EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { cn } from '@renderer/utils/style'
import { getLocalAgentPreset, isBaseLocalAgent, isCustomLocalAgent } from '@shared/ai/localAgent'
import type { AgentConfiguration, AgentEntity } from '@shared/data/api/schemas/agents'

export type AgentLabelProps = {
  agent:
    | (Partial<Pick<AgentEntity, 'id' | 'avatarSrc' | 'name' | 'localRuntime'>> & {
        configuration?: AgentConfiguration | null
      })
    | undefined
    | null
  avatarSize?: number
  classNames?: {
    container?: string
    avatar?: string
    name?: string
  }
  iconOnly?: boolean
  nameRef?: Ref<HTMLSpanElement>
}

export const AgentLabel = ({ agent, avatarSize = 24, classNames, iconOnly, nameRef }: AgentLabelProps) => {
  const { t } = useTranslation()
  const emoji = getAgentAvatarFromConfiguration(agent?.configuration, undefined, agent?.id)

  return (
    <div
      data-ui="agent.composer.label"
      className={cn('flex items-center gap-2 truncate', iconOnly ? 'w-max shrink-0' : 'w-full', classNames?.container)}>
      {isBaseLocalAgent(agent) && agent?.localRuntime ? (
        <LocalAgentIcon presetId={agent.localRuntime.presetId} size={avatarSize} className={classNames?.avatar} />
      ) : (
        <AssistantAvatarImage
          src={agent?.avatarSrc}
          alt=""
          size={avatarSize}
          className={cn('shrink-0 rounded-full object-cover', classNames?.avatar)}
          fallback={<EmojiIcon emoji={emoji} className={classNames?.avatar} size={avatarSize} />}
        />
      )}
      <span ref={nameRef} className={cn('truncate text-foreground', iconOnly && 'sr-only', classNames?.name)}>
        {agent?.name ?? ''}
      </span>
      {agent?.localRuntime &&
        !iconOnly &&
        (isCustomLocalAgent(agent) ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            <LocalAgentIcon presetId={agent.localRuntime.presetId} size={12} className="shrink-0" />
            <span>{getLocalAgentPreset(agent.localRuntime.presetId)?.name ?? t('local_agents.badge')}</span>
          </span>
        ) : (
          <span className="shrink-0 rounded bg-muted px-1 text-xs text-muted-foreground">
            {t('local_agents.badge')}
          </span>
        ))}
    </div>
  )
}
