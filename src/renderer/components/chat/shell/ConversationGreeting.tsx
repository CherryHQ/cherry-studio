import type { ReactNode } from 'react'

import { Button, EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { isEmoji } from '@renderer/utils/naming'
import { cn } from '@renderer/utils/style'

export interface ConversationGreetingProps {
  /** Assistant / agent avatar — an emoji glyph or an image URL. */
  avatar?: string
  avatarIcon?: ReactNode
  avatarAction?: { label: string; onClick: () => void }
  /** Saved emoji shown when an image `avatar` fails to load. */
  fallbackEmoji?: string
  title: string
  children?: ReactNode
}

/**
 * Welcome state for an empty conversation (chat or agent session).
 *
 * Deliberately distinct from `EmptyState` (no-data): this is an invitation to
 * begin, so it leads with the assistant's own avatar and a warm greeting rather
 * than a muted "no results" glyph. Centered within the space above the docked
 * composer via the bottom-overlay inset, so it reads as connected to the input.
 */
export function ConversationGreeting({
  avatar,
  avatarIcon,
  avatarAction,
  fallbackEmoji,
  title,
  children
}: ConversationGreetingProps) {
  const inset = useChatBottomOverlayInset()
  const minimalMode = useMinimalMode()?.enabled
  const avatarContent =
    avatarIcon ??
    (avatar &&
      (isEmoji(avatar) ? (
        <EmojiIcon emoji={avatar} size={48} />
      ) : (
        <AssistantAvatarImage
          src={avatar}
          alt=""
          size={48}
          className="rounded-full object-cover"
          fallback={<EmojiIcon emoji={fallbackEmoji || '🤖'} size={48} />}
        />
      )))

  return (
    <div
      data-testid="conversation-greeting"
      className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center"
      style={{ paddingBottom: inset?.contentBottomPadding ?? 0 }}>
      {avatarAction && avatarContent ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          className="pointer-events-auto size-12 cursor-pointer rounded-full hover:bg-transparent focus-visible:bg-transparent focus-visible:inset-ring-1 focus-visible:inset-ring-ring"
          aria-label={avatarAction.label}
          onClick={avatarAction.onClick}>
          {avatarContent}
        </Button>
      ) : (
        avatarContent
      )}
      <h2 className={cn('m-0 text-lg text-foreground', minimalMode ? 'font-normal' : 'font-medium')}>{title}</h2>
      {children}
    </div>
  )
}

export default ConversationGreeting
