import { createContext, type ReactNode, use, useCallback, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import { useActiveComposerOverride } from '@renderer/components/composer/ComposerContext'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { useOverflowIconOnly } from '@renderer/hooks/useOverflowIconOnly'
import { cn } from '@renderer/utils/style'

type ConversationTopBarPortalContextValue = {
  iconOnly: boolean
  target: HTMLDivElement | null
  setTarget: (target: HTMLDivElement | null) => void
}

const ConversationTopBarPortalContext = createContext<ConversationTopBarPortalContextValue | undefined>(undefined)

export function ConversationTopBarPortalProvider({ children }: { children: ReactNode }) {
  const { iconOnly, containerRef } = useOverflowIconOnly()
  const [target, setPortalTarget] = useState<HTMLDivElement | null>(null)
  const setTarget = useCallback(
    (nextTarget: HTMLDivElement | null) => {
      containerRef(nextTarget)
      setPortalTarget(nextTarget)
    },
    [containerRef]
  )
  const value = useMemo(() => ({ iconOnly, target, setTarget }), [iconOnly, setTarget, target])

  return <ConversationTopBarPortalContext value={value}>{children}</ConversationTopBarPortalContext>
}

export function ConversationTopBarPortalHost({ children, className }: { children?: ReactNode; className?: string }) {
  const context = use(ConversationTopBarPortalContext)
  const minimalHome = useMinimalMode()?.isHome

  return (
    <div
      ref={context?.setTarget}
      data-conversation-topbar-controls
      className={cn(
        'ml-2 flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden [-webkit-app-region:no-drag] [&_button]:h-7 [&_button]:px-1.5',
        '[&_button]:font-normal',
        minimalHome
          ? '[&_button:not(.text-warning)]:text-foreground'
          : '[&_button:not(.text-warning)]:text-muted-foreground',
        '[&_button:not(.text-warning):hover]:text-foreground [&_button:not(.text-warning):focus-visible]:text-foreground [&_button:not(.text-warning)[data-state=open]]:text-foreground',
        '[&_button_.truncate]:text-inherit [&_button_.lucide]:text-current',
        minimalHome && 'ml-0 gap-1 [&_button]:rounded-full',
        className
      )}>
      {children}
    </div>
  )
}

export function ConversationTopBarPortal({ children }: { children: ReactNode }) {
  const context = use(ConversationTopBarPortalContext)
  const composerOverridden = useActiveComposerOverride() !== null

  if (!context) return children
  if (!context.target || composerOverridden) return null

  return createPortal(children, context.target)
}

export function useConversationTopBarPortalLayout() {
  const context = use(ConversationTopBarPortalContext)
  return { available: context !== undefined, iconOnly: context?.iconOnly ?? false }
}
