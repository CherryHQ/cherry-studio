import type { ReactElement, ReactNode } from 'react'

import { HoverCard, HoverCardContent, HoverCardTrigger, ScrollArea } from '@cherrystudio/ui'

/** Shared card shell for the status capsule's hover lists: one width, padding and scroll limit. */
export function AgentStatusCapsulePopover({
  trigger,
  children,
  viewportTestId
}: {
  trigger: ReactElement
  children: ReactNode
  viewportTestId: string
}) {
  return (
    <HoverCard openDelay={120} closeDelay={100}>
      <HoverCardTrigger asChild>{trigger}</HoverCardTrigger>
      <HoverCardContent
        align="center"
        side="top"
        sideOffset={8}
        className="w-80 max-w-[calc(100vw-2rem)] overflow-hidden p-2.5 shadow-lg">
        <ScrollArea viewportProps={{ 'data-testid': viewportTestId }} className="max-h-64">
          {children}
        </ScrollArea>
      </HoverCardContent>
    </HoverCard>
  )
}
