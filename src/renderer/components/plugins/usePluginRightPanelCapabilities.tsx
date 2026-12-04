import { type RefObject, useMemo, useRef } from 'react'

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
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

function createPluginRightPanelCapability<TScope>(
  entry: RegisteredSlotEntry<AgentRightPanelSlotContribution>,
  toSessionScopeRef: RefObject<(scope: TScope) => AgentSessionScope | null>
): RightPanelCapability<TScope> {
  const PluginComponent = entry.contribution.component

  function PluginRightPanelSlotWrapper({ active, panelId, scope }: RightPanelComponentProps<TScope>) {
    const sessionScope = toSessionScopeRef.current(scope)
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
    widthPreset: entry.contribution.widthPreset,
    resolve: (scope) => {
      const sessionScope = toSessionScopeRef.current(scope)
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
  const toSessionScopeRef = useRef(toSessionScope)
  toSessionScopeRef.current = toSessionScope
  return useMemo(() => {
    void snapshot.version
    return registry
      .getSlotEntries(agentRightPanelSlot)
      .map((entry) => createPluginRightPanelCapability(entry, toSessionScopeRef))
  }, [registry, snapshot.version])
}
