import { type ReactNode, type Ref, useState } from 'react'

import { Tooltip } from '@cherrystudio/ui'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { cn } from '@renderer/utils/style'

import { useCompactLevel } from './useCompactLevel'

interface ConversationIdentityCapsuleProps {
  name: string
  /** Display-only text after the name. */
  title?: string
  /** Renders the avatar and name. `nameRef` belongs on the text that may be clipped. */
  children: (args: { iconOnly: boolean; nameRef: Ref<HTMLSpanElement> }) => ReactNode
}

/** Says who the conversation is with, for when messages do not show it themselves. */
export function ConversationIdentityCapsule({ name, title, children }: ConversationIdentityCapsuleProps) {
  const [capsule, setCapsule] = useState<HTMLDivElement | null>(null)
  const level = useCompactLevel(capsule, `${name}\n${title ?? ''}`)
  const [nameRef, nameClipped] = useTextOverflow<HTMLSpanElement>(name)
  const [titleRef, titleClipped] = useTextOverflow<HTMLSpanElement>(title ?? '')
  const iconOnly = level === 2
  const titleVisible = Boolean(title) && level === 0
  const textHidden = iconOnly || nameClipped || titleClipped || (Boolean(title) && !titleVisible)

  return (
    <Tooltip
      asChild
      placement="bottom"
      isOpen={textHidden ? undefined : false}
      content={
        <>
          <div className="font-medium">{name}</div>
          {title && <div className="opacity-75">{title}</div>}
        </>
      }>
      <div
        ref={setCapsule}
        data-ui="chat.identity-capsule"
        className={cn(
          'flex max-w-full min-w-0 items-center rounded-full border border-border text-foreground [&_button]:h-7 [&_button]:rounded-full',
          iconOnly ? '[&_button]:w-7' : '[&_button]:pr-2.5 [&_button]:pl-1',
          titleVisible && 'pr-3 [&_button]:pr-1.5'
        )}>
        {children({ iconOnly, nameRef })}
        {titleVisible && (
          <>
            <span aria-hidden className="mr-1.5 h-3 w-px shrink-0 bg-border" />
            <span
              ref={titleRef}
              className="max-w-40 min-w-[calc-size(max-content,min(size,3rem))] shrink-[9999] truncate text-xs text-muted-foreground">
              {title}
            </span>
          </>
        )}
      </div>
    </Tooltip>
  )
}
