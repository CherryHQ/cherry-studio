import { memo, type ReactNode, useMemo } from 'react'

import { PluginScopeProvider, type UiPluginRegistry, useUiPluginRegistrySnapshot } from '@cherrystudio/plugin-sdk/ui'
import { agentSessionHeaderSlot, useAgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

function HeaderSlotErrorFallback(): ReactNode {
  return null
}

export const AgentSessionHeaderSlots = memo(function AgentSessionHeaderSlots({
  registry = uiPluginRegistry
}: {
  readonly registry?: UiPluginRegistry
}) {
  const scope = useAgentSessionScope()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const entries = useMemo(() => {
    void snapshot.version
    return registry.getSlotEntries(agentSessionHeaderSlot)
  }, [registry, snapshot.version])

  if (!scope || entries.length === 0) return null

  return (
    <>
      {entries.map((entry) => {
        const Component = entry.contribution.component
        return (
          <ErrorBoundary key={`${entry.pluginId}:${entry.contribution.id}`} fallbackComponent={HeaderSlotErrorFallback}>
            <PluginScopeProvider pluginId={entry.pluginId}>
              <Component scope={scope} />
            </PluginScopeProvider>
          </ErrorBoundary>
        )
      })}
    </>
  )
})
