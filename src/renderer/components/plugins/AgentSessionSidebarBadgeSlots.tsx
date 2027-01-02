import { memo, type ReactNode, useMemo } from 'react'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import type { RegisteredExtension } from '@renderer/services/plugins/uiContributions'
import {
  type UiPluginRegistry,
  uiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import {
  agentSessionSidebarBadgeSlot,
  type AgentSessionSidebarBadgeSlotContribution
} from '@renderer/utils/agentPluginSlots'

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
    snapshot.version
    return registry.getExtensions(agentSessionSidebarBadgeSlot)
  }, [registry, snapshot.version])
}

/**
 * Renders enabled plugin-contributed badges for a single Agent session sidebar row.
 */
export const AgentSessionSidebarBadgeSlots = memo(function AgentSessionSidebarBadgeSlots({
  entries,
  scope,
  onSelectSession
}: {
  readonly entries: readonly RegisteredExtension<AgentSessionSidebarBadgeSlotContribution>[]
  readonly scope: AgentSessionScope
  readonly onSelectSession?: () => void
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
              <Component scope={scope} onSelectSession={onSelectSession} />
            </PluginScopeProvider>
          </ErrorBoundary>
        )
      })}
    </>
  )
})
