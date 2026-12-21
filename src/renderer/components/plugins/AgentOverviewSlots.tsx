import type { ReactNode } from 'react'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { type PluginIconDescriptor } from '@cherrystudio/plugin-sdk/ui'
import {
  agentSessionDetailsSlot,
  agentSessionHeaderSlot,
  useAgentSessionScope
} from '@cherrystudio/plugin-sdk/ui/agent'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  translatePluginNamespaceKey,
  uiPluginRegistry,
  usePluginsI18nVersion,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'

import { PluginIcon } from './PluginIcon'
import { PluginSurface } from './PluginSurface'

function EmptySlot() {
  return null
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
) {
  const scope = useAgentSessionScope()
  useUiPluginRegistrySnapshot(registry)
  const entries = [
    ...registry.getExtensions(agentSessionHeaderSlot).map((entry) => ({ ...entry, kind: 'header' })),
    ...registry.getExtensions(agentSessionDetailsSlot).map((entry) => ({ ...entry, kind: 'details' }))
  ]
  usePluginsI18nVersion(entries.map((entry) => entry.pluginId))
  if (!scope) return []
  return entries.map((entry) => {
    const { pluginId, contribution, kind } = entry
    const { component: Component, icon, labelKey } = contribution
    const id = `plugin:${kind}:${pluginId}:${contribution.id}`
    const label = labelKey ? translatePluginNamespaceKey(pluginId, labelKey) : contribution.id
    const glyph = <OverviewPluginIcon pluginId={pluginId} icon={icon} />
    return {
      id,
      label,
      visible: contribution.defaultVisible ?? true,
      icon: glyph,
      content: (
        <ErrorBoundary key={id} fallbackComponent={EmptySlot}>
          <PluginSurface entry={entry}>
            <div className={kind === 'header' ? 'min-w-0 px-3 py-1 empty:hidden' : 'min-w-0 empty:hidden'}>
              <Component scope={scope} renderSection={(body, count) => renderSection(label, body, count, glyph, id)} />
            </div>
          </PluginSurface>
        </ErrorBoundary>
      )
    }
  })
}
