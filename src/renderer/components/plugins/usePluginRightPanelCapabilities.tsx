import { useMemo } from 'react'

import {
  PluginScopeProvider,
  type RegisteredSlotEntry,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import {
  agentRightPanelSlot,
  type AgentRightPanelSlotContribution,
  type AgentSessionScope
} from '@cherrystudio/plugin-sdk/ui/agent'
import type { RightPanelCapability, RightPanelComponentProps } from '@renderer/components/chat/panes/Shell'
import type { RightPaneWidthPreset } from '@renderer/components/chat/shell/paneLayout'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

function mapWidthPreset(preset?: 'inspector' | 'wide' | 'editor'): RightPaneWidthPreset | undefined {
  if (!preset || preset === 'inspector') return undefined
  return 'inspector'
}

function createPluginRightPanelCapability<TScope>(
  entry: RegisteredSlotEntry<AgentRightPanelSlotContribution>,
  toSessionScope: (scope: TScope) => AgentSessionScope | null
): RightPanelCapability<TScope> {
  const PluginComponent = entry.contribution.component

  function PluginRightPanelSlotWrapper({ active, panelId, scope }: RightPanelComponentProps<TScope>) {
    const sessionScope = toSessionScope(scope)
    if (!sessionScope) return null
    return (
      <ErrorBoundary>
        <PluginScopeProvider pluginId={entry.pluginId}>
          <PluginComponent active={active} panelId={panelId} scope={sessionScope} />
        </PluginScopeProvider>
      </ErrorBoundary>
    )
  }

  return {
    component: PluginRightPanelSlotWrapper,
    widthPreset: mapWidthPreset(entry.contribution.widthPreset),
    resolve: (scope) => {
      const sessionScope = toSessionScope(scope)
      if (!sessionScope) return null
      const resolved = entry.contribution.resolve(sessionScope)
      if (!resolved) return null
      return {
        id: entry.contribution.id,
        instanceKey: resolved.instanceKey,
        title: resolved.title,
        readiness: resolved.readiness,
        headerMode: resolved.headerMode,
        canMaximize: resolved.canMaximize
      }
    }
  }
}

export function usePluginRightPanelCapabilities<TScope>(
  toSessionScope: (scope: TScope) => AgentSessionScope | null,
  registry: UiPluginRegistry = uiPluginRegistry
): readonly RightPanelCapability<TScope>[] {
  const snapshot = useUiPluginRegistrySnapshot(registry)
  return useMemo(() => {
    void snapshot.version
    return registry
      .getSlotEntries(agentRightPanelSlot)
      .map((entry) => createPluginRightPanelCapability(entry, toSessionScope))
  }, [registry, snapshot.version, toSessionScope])
}
