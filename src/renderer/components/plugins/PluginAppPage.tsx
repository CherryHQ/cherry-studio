import type { ReactNode } from 'react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import { useTabSelfVisuals } from '@renderer/hooks/tab'
import {
  type UiPluginRegistry,
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { appLaunchpadPageSlot } from '@renderer/utils/pluginUi'

import { buildPluginPageUrl } from './pluginPageRoute'

function PluginPageErrorFallback(): ReactNode {
  const { t } = useTranslation()
  return (
    <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">{t('common.error')}</div>
  )
}

export function PluginAppPage({
  pluginId,
  pageId,
  registry = uiPluginRegistry
}: {
  readonly pluginId: string
  readonly pageId: string
  readonly registry?: UiPluginRegistry
}) {
  const { t } = useTranslation()
  const { t: tPlugin } = usePluginNamespaceTranslation(pluginId)
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const entry = useMemo(() => {
    snapshot.version
    return registry
      .getExtensions(appLaunchpadPageSlot)
      .find((item) => item.pluginId === pluginId && item.contribution.id === pageId)
  }, [pageId, pluginId, registry, snapshot.version])

  useTabSelfVisuals({
    title: entry ? tPlugin(entry.contribution.titleKey, { defaultValue: pageId }) : pageId,
    routePrefix: buildPluginPageUrl(pluginId, pageId)
  })

  const Component = entry?.contribution.component
  if (!entry || !Component) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        {t('sidebar.resource_unavailable')}
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <ErrorBoundary key={`${entry.pluginId}:${entry.contribution.id}`} fallbackComponent={PluginPageErrorFallback}>
        <PluginScopeProvider pluginId={entry.pluginId}>
          <Component />
        </PluginScopeProvider>
      </ErrorBoundary>
    </div>
  )
}
