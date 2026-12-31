import type { ReactNode } from 'react'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useAgentSessionScope } from '@renderer/hooks/plugins/agentScope'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import {
  translatePluginNamespaceKey,
  uiPluginRegistry,
  usePluginsI18nVersion,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import {
  type AgentOverviewReplaceableSectionId,
  agentSessionDetailsSlot,
  agentSessionHeaderSlot
} from '@renderer/utils/agentPluginSlots'
import type { PluginIconDescriptor } from '@renderer/utils/pluginUi'

import { PluginIcon } from './PluginIcon'

function EmptySlot() {
  return null
}

export interface AgentOverviewSlotEntry {
  readonly id: string
  readonly label: string
  readonly visible: boolean
  readonly icon: ReactNode
  readonly content: ReactNode
  readonly replacesSection?: AgentOverviewReplaceableSectionId
  readonly renderWithFallback?: (fallback: ReactNode) => ReactNode
}

export function OverviewPluginIcon({ pluginId, icon, svgIcon }: PluginIconDescriptor & { pluginId: string }) {
  return (
    <ErrorBoundary fallbackComponent={EmptySlot}>
      <PluginScopeProvider pluginId={pluginId}>
        <PluginIcon icon={icon} svgIcon={svgIcon} className="size-3.5" strokeWidth={1.5} />
      </PluginScopeProvider>
    </ErrorBoundary>
  )
}

export function useAgentOverviewSlots(
  renderSection: (title: string, body: ReactNode, count: ReactNode, icon: ReactNode, id: string) => ReactNode,
  registry = uiPluginRegistry
): AgentOverviewSlotEntry[] {
  const scope = useAgentSessionScope()
  useUiPluginRegistrySnapshot(registry)
  const entries = [
    ...registry.getExtensions(agentSessionHeaderSlot).map((entry) => ({ ...entry, kind: 'header' as const })),
    ...registry.getExtensions(agentSessionDetailsSlot).map((entry) => ({ ...entry, kind: 'details' as const }))
  ]
  usePluginsI18nVersion(entries.map((entry) => entry.pluginId))
  if (!scope) return []
  return entries.map(({ pluginId, contribution, kind }) => {
    const { component: Component, icon, labelKey, replacesSection } = contribution
    const id = `plugin:${kind}:${pluginId}:${contribution.id}`
    const label = labelKey ? translatePluginNamespaceKey(pluginId, labelKey) : contribution.id
    const glyph = <OverviewPluginIcon pluginId={pluginId} icon={icon} />
    const renderSlot = (fallback?: ReactNode) => (
      <ErrorBoundary key={id} fallbackComponent={EmptySlot}>
        <PluginScopeProvider pluginId={pluginId}>
          <div className={kind === 'header' ? 'min-w-0 px-3 py-1 empty:hidden' : 'min-w-0 empty:hidden'}>
            <Component
              scope={scope}
              renderSection={(body, count) => renderSection(label, body, count, glyph, id)}
              fallback={fallback}
            />
          </div>
        </PluginScopeProvider>
      </ErrorBoundary>
    )
    return {
      id,
      label,
      visible: contribution.defaultVisible ?? true,
      icon: glyph,
      content: renderSlot(),
      replacesSection: kind === 'details' ? replacesSection : undefined,
      renderWithFallback: kind === 'details' ? renderSlot : undefined
    }
  })
}
