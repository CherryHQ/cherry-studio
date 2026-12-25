import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'

import { EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { isEmoji } from '@renderer/utils/naming'
import { cn } from '@renderer/utils/style'

export interface ConversationGreetingProps {
  /** Assistant / agent avatar — an emoji glyph or an image URL. */
  avatar?: string
  avatarIcon?: ReactNode
  /** Saved emoji shown when an image `avatar` fails to load. */
  fallbackEmoji?: string
  title: string
}

/**
 * Welcome state for an empty conversation (chat or agent session).
 *
 * Deliberately distinct from `EmptyState` (no-data): this is an invitation to
 * begin, so it leads with the assistant's own avatar and a warm greeting rather
 * than a muted "no results" glyph. The greeting yields when it cannot fit above
 * the composer.
 */
export function ConversationGreeting({ avatar, avatarIcon, fallbackEmoji, title }: ConversationGreetingProps) {
  const inset = useChatBottomOverlayInset()
  const bottomInset = inset ? inset.contentBottomPadding + inset.scrollerBottomMargin : 0
  const regionRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [fits, setFits] = useState(true)

  useLayoutEffect(() => {
    const region = regionRef.current
    const content = contentRef.current
    if (!region || !content) return
    const measure = () => setFits(content.getBoundingClientRect().height <= region.getBoundingClientRect().height)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    observer.observe(content)
    return () => observer.disconnect()
  }, [])
  const minimalMode = useIsMinimalHome()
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
      ref={regionRef}
      className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col justify-center overflow-clip"
      style={{ insetBlockEnd: `min(100%, ${bottomInset}px)` }}>
      <div
        ref={contentRef}
        data-testid="conversation-greeting"
        className={cn('flex w-full shrink-0 flex-col items-center gap-4 px-6 text-center', !fits && 'invisible')}
        inert={!fits}>
        {avatarContent}
        <h2 className={cn('m-0 text-lg text-foreground', minimalMode ? 'font-normal' : 'font-medium')}>{title}</h2>
      </div>
    </div>
  )
}

export default ConversationGreeting
