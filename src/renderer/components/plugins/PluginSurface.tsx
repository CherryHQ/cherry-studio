import { type ReactNode, useState } from 'react'
import { createPortal } from 'react-dom'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { DialogPortalContainerProvider, PortalContainerProvider, usePortalContainer } from '@cherrystudio/ui'
import type { RegisteredExtension } from '@renderer/services/plugins/uiPluginRegistry'

export function PluginSurface({ entry, children }: { entry: RegisteredExtension<unknown>; children: ReactNode }) {
  const { portal, pluginId } = entry
  const container = usePortalContainer()
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null)
  return (
    <PluginScopeProvider pluginId={pluginId}>
      {/* A host dialog hides siblings from assistive technology. Keep interactive overlays inside its boundary. */}
      {portal &&
        container &&
        createPortal(<div ref={setOverlay} className="contents" data-cherry-plugin={pluginId} />, container)}
      {portal ? (
        <PortalContainerProvider container={overlay ?? portal} tooltipContainer={portal}>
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
