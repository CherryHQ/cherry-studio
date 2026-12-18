import type { ReactNode } from 'react'

import { useCommandRuntime } from '@renderer/hooks/command'
import {
  TabCommandRuntimeContext,
  TabIdContext,
  TabRouteActiveContext,
  TabRouteReadyContext
} from '@renderer/hooks/tab'

export function TabIdProvider({
  tabId,
  isActive = true,
  isRouteReady = true,
  children
}: {
  tabId: string
  isActive?: boolean
  isRouteReady?: boolean
  children: ReactNode
}) {
  const runtime = useCommandRuntime()
  return (
    <TabIdContext value={tabId}>
      <TabRouteActiveContext value={isActive}>
        <TabRouteReadyContext value={isRouteReady}>
          <TabCommandRuntimeContext value={runtime}>{children}</TabCommandRuntimeContext>
        </TabRouteReadyContext>
      </TabRouteActiveContext>
    </TabIdContext>
  )
}
