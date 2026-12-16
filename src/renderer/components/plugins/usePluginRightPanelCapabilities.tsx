import { type RefObject, useMemo, useRef } from 'react'

import {
  type PluginIconComponent,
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
import { loggerService } from '@logger'
import type { RightPanelCapability, RightPanelComponentProps } from '@renderer/components/chat/panes/Shell'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { uiPluginRegistry, usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'

import { createPluginIconComponent } from './PluginIcon'

function PluginPanelTitle({ pluginId, titleKey }: { readonly pluginId: string; readonly titleKey: string }) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  return <>{t(titleKey)}</>
}

const logger = loggerService.withContext('PluginRightPanel')

export interface PluginRightPanelLauncherMeta {
  readonly id: string
  readonly pluginId: string
  readonly titleKey?: string
  readonly icon: PluginIconComponent
  readonly defaultOrder: number
}

export interface PluginRightPanelCapability<TScope> extends RightPanelCapability<TScope> {
  readonly pluginId: string
  readonly contributionId: string
  readonly titleKey?: string
  readonly launcher?: PluginRightPanelLauncherMeta
}

function createPluginRightPanelCapability<TScope>(
  entry: RegisteredSlotEntry<AgentRightPanelSlotContribution>,
  toSessionScopeRef: RefObject<(scope: TScope) => AgentSessionScope | null>
): PluginRightPanelCapability<TScope> {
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

  const launcher =
    entry.contribution.icon || entry.contribution.svgIcon
      ? {
          id: entry.contribution.id,
          pluginId: entry.pluginId,
          titleKey: entry.contribution.titleKey,
          icon:
            entry.contribution.icon ??
            createPluginIconComponent({ svgIcon: entry.contribution.svgIcon }, { prefer: 'svgIcon' }),
          defaultOrder: entry.contribution.order ?? 100
        }
      : undefined

  return {
    pluginId: entry.pluginId,
    contributionId: entry.contribution.id,
    titleKey: entry.contribution.titleKey,
    launcher,
    component: PluginRightPanelSlotWrapper,
    widthPreset: entry.contribution.widthPreset,
    resolve: (scope) => {
      const sessionScope = toSessionScopeRef.current(scope)
      if (!sessionScope) return null
      let resolved: ReturnType<AgentRightPanelSlotContribution['resolve']>
      try {
        resolved = entry.contribution.resolve(sessionScope)
      } catch (err) {
        logger.warn(`Plugin "${entry.pluginId}" right-panel resolver "${entry.contribution.id}" threw`, {
          error: err instanceof Error ? err.message : String(err)
        })
        return null
      }
      if (!resolved) return null
      return {
        id: entry.contribution.id,
        instanceKey: resolved.instanceKey,
        title:
          resolved.title ??
          (entry.contribution.titleKey ? (
            <PluginPanelTitle pluginId={entry.pluginId} titleKey={entry.contribution.titleKey} />
          ) : (
            entry.contribution.id
          )),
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
): readonly PluginRightPanelCapability<TScope>[] {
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
