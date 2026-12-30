import { createContext, type ReactNode, use, useMemo, useState } from 'react'

import { cn } from '@renderer/utils/style'

type ConversationTopBarElements = { bar: HTMLElement | null; end: HTMLElement | null }

const ConversationTopBarElementsContext = createContext<ConversationTopBarElements>({ bar: null, end: null })

/** Elements whose widths decide how much room the centered content has. */
export const useConversationTopBarElements = () => use(ConversationTopBarElementsContext)

interface ConversationTopBarLayoutProps {
  /** Stays in the middle of the bar, and moves aside rather than overlap wider content at either end. */
  center?: ReactNode
  end?: ReactNode
  className?: string
  children?: ReactNode
}

export function ConversationTopBarLayout({ center, end, className, children }: ConversationTopBarLayoutProps) {
  const [bar, setBar] = useState<HTMLDivElement | null>(null)
  const [endElement, setEndElement] = useState<HTMLDivElement | null>(null)
  const elements = useMemo(() => ({ bar, end: endElement }), [bar, endElement])

  return (
    <div
      ref={setBar}
      data-conversation-shell-topbar
      className={cn(
        'relative w-full min-w-0 items-center',
        center ? 'grid grid-cols-[minmax(min-content,1fr)_minmax(0,auto)_minmax(min-content,1fr)]' : 'flex h-fit',
        className
      )}>
      <div data-conversation-shell-topbar-content className="min-w-0 flex-1">
        {children}
      </div>
      {center && (
        <ConversationTopBarElementsContext value={elements}>
          <div className="flex min-w-0 px-1.5 [-webkit-app-region:no-drag]">{center}</div>
        </ConversationTopBarElementsContext>
      )}
      {end && (
        <div ref={setEndElement} className="flex shrink-0 items-center justify-self-end">
          {end}
        </div>
      )}
    </div>
  )
}
