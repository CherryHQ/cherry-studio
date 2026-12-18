import { memo, type ReactNode, useMemo } from 'react'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { agentSessionDetailsSlot, useAgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  uiPluginRegistry,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'

function DetailsSlotErrorFallback(): ReactNode {
  return null
}

/**
 * Renders plugin-contributed sections inside the session details accordion. The
 * host's own groups stay owned by `agent.details.sections`; contributions here
 * always render after them and are not user-reorderable.
 */
export const AgentSessionDetailsSlots = memo(function AgentSessionDetailsSlots({
  registry = uiPluginRegistry
}: {
  readonly registry?: UiPluginRegistry
}) {
  const scope = useAgentSessionScope()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const entries = useMemo(() => {
    void snapshot.version
    return registry.getExtensions(agentSessionDetailsSlot)
  }, [registry, snapshot.version])

  if (!scope || entries.length === 0) return null

  return (
    <>
      {entries.map((entry) => {
        const Component = entry.contribution.component
        return (
          <ErrorBoundary
            key={`${entry.pluginId}:${entry.contribution.id}`}
            fallbackComponent={DetailsSlotErrorFallback}>
            <PluginScopeProvider pluginId={entry.pluginId}>
              <Component scope={scope} />
            </PluginScopeProvider>
          </ErrorBoundary>
        )
      })}
    </>
  )
})
