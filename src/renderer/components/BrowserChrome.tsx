import type { ComponentProps, ReactNode } from 'react'

import { WebviewAutofillPopup } from './WebviewAutofillPopup'
import { WebviewNavigation } from './WebviewNavigation'

type Props = ComponentProps<typeof WebviewNavigation> & {
  banner?: ReactNode
  children: ReactNode
}

export function BrowserChrome({ banner, children, ...navigation }: Props) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background dark:[[data-workbench-group]_&]:bg-transparent group-data-[transparent=true]/right-pane:bg-transparent">
      <WebviewNavigation {...navigation} />
      {banner}
      <div className="relative min-h-0 flex-1 bg-white">
        {children}
        {navigation.historyEnabled && (
          <WebviewAutofillPopup
            webviewRef={navigation.webviewRef}
            isWebviewReady={navigation.isWebviewReady}
            isHostActive={navigation.isHostActive}
          />
        )}
      </div>
    </div>
  )
}
