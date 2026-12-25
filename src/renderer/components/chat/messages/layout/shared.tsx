import type { ComponentPropsWithoutRef, ReactNode } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

import { useMessageRenderConfig } from '../MessageListProvider'

/**
 * Inner padded container for the chat list. Used by `MessageVirtualList`
 * consumers that want consistent padding inside the virtualized
 * scroller. Flex-direction is now natural (column) — `MessageVirtualList`
 * handles its own scroll-to-bottom semantics.
 */
export const ScrollContainer = ({ className, ...props }: ComponentPropsWithoutRef<'div'>) => (
  <div className={cn('flex flex-col px-2.5 pt-2.5 pb-5 in-[.multi-select-mode]:pb-15', className)} {...props} />
)

interface ContainerProps {
  $right?: boolean
}

/**
 * Outer wrapper for the chat surface. **Not** the scroll element —
 * `MessageVirtualList` owns scrolling. Acts as the flex parent for the
 * virtualized list, the system-prompt banner, the anchor rail, and
 * the multi-select selection box.
 */
export const MessagesContainer = ({
  className,
  $right,
  ...props
}: ComponentPropsWithoutRef<'div'> & ContainerProps) => {
  return (
    <div
      data-ui="chat.message-list"
      className={cn('relative flex h-full flex-col overflow-hidden', className)}
      {...props}
    />
  )
}

/** The body is independent of the history, actions and tool state of the surrounding message. */
export function MessageBody({
  bubble,
  className,
  children
}: {
  bubble?: boolean
  className?: string
  children: ReactNode
}) {
  const { messageFont, fontSize } = useMessageRenderConfig()
  return (
    <div
      data-ui="part:message-content"
      className={cn(
        'message-content-container mt-0 max-w-full',
        bubble
          ? 'self-end rounded-[10px] bg-[var(--chat-user)] px-4 py-2.5 empty:hidden has-[.code-block]:w-full [&_.block-wrapper:last-child>*:last-child]:mb-0! [&_.markdown>p:last-child]:mb-0!'
          : 'min-h-0',
        className
      )}
      style={{
        fontFamily: messageFont === 'serif' ? 'var(--font-family-serif)' : 'var(--font-family)',
        fontSize,
        overflowY: 'visible'
      }}>
      {children}
    </div>
  )
}
