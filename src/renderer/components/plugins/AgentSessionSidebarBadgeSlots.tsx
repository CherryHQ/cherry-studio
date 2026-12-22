import { memo, type ReactNode, useMemo } from 'react'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import {
  agentSessionSidebarBadgeSlot,
  type AgentSessionScope,
  type AgentSessionSidebarBadgeSlotContribution
} from '@cherrystudio/plugin-sdk/ui/agent'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import type { RegisteredExtension } from '@renderer/services/plugins/uiContributions'
import {
  type UiPluginRegistry,
  uiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'

function SidebarBadgeErrorFallback(): ReactNode {
  return null
}

/**
 * Subscribes once to sidebar badge contributions registered under `agent.session.sidebarBadge`.
 */
export function useAgentSessionSidebarBadgeContributions(
  registry: UiPluginRegistry = uiPluginRegistry
): readonly RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[] {
  const snapshot = useUiPluginRegistrySnapshot(registry)
  return useMemo(() => {
    void snapshot.version
    return registry.getExtensions(agentSessionSidebarBadgeSlot)
  }, [registry, snapshot.version])
}

/**
 * Renders enabled plugin-contributed badges for a single Agent session sidebar row.
 */
export const AgentSessionSidebarBadgeSlots = memo(function AgentSessionSidebarBadgeSlots({
  entries,
  scope
}: {
  readonly entries: readonly RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[]
  readonly scope: AgentSessionScope
}) {
  if (entries.length === 0) return null

  return (
    <>
      {entries.map((entry) => {
        const Component = entry.contribution.component
        return (
          <ErrorBoundary
            key={`${entry.pluginId}:${entry.contribution.id}`}
            fallbackComponent={SidebarBadgeErrorFallback}>
            <PluginScopeProvider pluginId={entry.pluginId}>
              <Component scope={scope} />
            </PluginScopeProvider>
          </ErrorBoundary>
        )
      })}
    </>
  )
})
