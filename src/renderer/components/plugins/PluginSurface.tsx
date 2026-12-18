import type { ReactNode } from 'react'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { DialogPortalContainerProvider, PortalContainerProvider } from '@cherrystudio/ui'
import type { RegisteredExtension } from '@renderer/services/plugins/uiPluginRegistry'

export function PluginSurface({ entry, children }: { entry: RegisteredExtension<unknown>; children: ReactNode }) {
  const { portal, pluginId } = entry
  return (
    <PluginScopeProvider pluginId={pluginId}>
      {portal ? (
        <PortalContainerProvider container={portal}>
          <DialogPortalContainerProvider container={portal}>
            <div className="contents" data-cherry-plugin={pluginId}>
              {children}
            </div>
          </DialogPortalContainerProvider>
        </PortalContainerProvider>
      ) : (
        children
      )}
    </PluginScopeProvider>
  )
}
