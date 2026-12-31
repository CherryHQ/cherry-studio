import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { EmojiAvatar } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { DEFAULT_AGENT_CREATE_AVATAR } from '@shared/ai/agentCreateCommand'

/** An Agent's avatar: its uploaded image, else its emoji, else the default. */
export function ResourceAvatar({
  emoji,
  avatarSrc,
  size
}: {
  kind: 'agent'
  emoji: string
  avatarSrc?: string
  size: number
}) {
  return (
    <AssistantAvatarImage
      src={avatarSrc}
      alt=""
      size={size}
      className="shrink-0 rounded-lg border border-border-subtle object-cover"
      fallback={
        <EmojiAvatar
          size={size}
          fontSize={Math.round(size * 0.53)}
          className="shrink-0 cursor-default rounded-lg border border-border-subtle bg-background hover:opacity-100">
          {emoji || DEFAULT_AGENT_CREATE_AVATAR}
        </EmojiAvatar>
      }
    />
  )
}

/** Avatar, name, kind and one meta line: the identity the create approval shows. */
export function ResourceIdentityRow({
  kind,
  name,
  emoji,
  avatarSrc,
  meta,
  badge,
  children
}: {
  kind: 'agent'
  name: string
  /** Empty falls back to the default avatar. */
  emoji: string
  /** An uploaded avatar, shown instead of the emoji. */
  avatarSrc?: string
  meta: ReactNode
  badge?: ReactNode
  /** Trailing actions. */
  children?: ReactNode
}) {
  const { t } = useTranslation()

  return (
    // The name keeps a readable width; on a narrow card the trailing actions wrap below it instead.
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
      <ResourceAvatar kind={kind} emoji={emoji} avatarSrc={avatarSrc} size={32} />
      <div className="min-w-40 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <OverflowTitle title={name}>
            <span className="truncate text-[13px] leading-5 font-medium text-foreground">{name}</span>
          </OverflowTitle>
          <span className="shrink-0 text-[11px] leading-5 text-foreground-tertiary">{t('library.type.agent')}</span>
          {badge}
        </div>
        {meta ? (
          <div
            className="truncate text-xs leading-4 text-muted-foreground"
            title={typeof meta === 'string' ? meta : undefined}>
            {meta}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  )
}
