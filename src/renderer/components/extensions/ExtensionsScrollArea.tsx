import type { ReactNode } from 'react'

import { ScrollArea } from '@cherrystudio/ui'

/** Scrolls extension rows with the scrollbar in the outer gutter. The padding keeps focus rings inside the clip. */
export function ExtensionsScrollArea({ children }: { children: ReactNode }) {
  return (
    <div className="-mt-[3px] -mr-(--extensions-page-scroll-offset) -ml-3 flex min-h-0 flex-1 flex-col [--extensions-page-scroll-offset:--spacing(4)]">
      <ScrollArea
        className="extensions-page-scroll min-h-0 flex-1"
        viewportProps={{ className: '@container' }}
        contentProps={{ className: 'pt-[3px] pr-4 pb-4 pl-3' }}>
        {children}
      </ScrollArea>
    </div>
  )
}
