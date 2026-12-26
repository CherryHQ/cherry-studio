import { Puzzle } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { assertValidPluginId } from '@cherrystudio/plugin-sdk'
import { appLaunchpadPageSlot, type ExtensionPoint, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import {
  agentSessionSidebarBadgeSlot,
  agentSessionHeaderSlot,
  agentSessionDetailsSlot,
  agentRightPanelSlot,
  useAgentSessionActions
} from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, ScrollArea } from '@cherrystudio/ui'
import type { UiModule } from '@renderer/services/plugins/pluginActivation'
import type { Extension } from '@renderer/services/plugins/pluginManifest'
import { SurfaceViews } from '@renderer/services/plugins/surfaceViews'
import { publishedSurfaces } from '@shared/utils/pluginSurfaces'

import { PluginPage } from './PluginPage'
import { SurfaceBadge, SurfaceSummary, useSurfaceScope } from './PluginSurface'

/** Only the host constructs components. A server contributes data and packaged page names. */
export function createSurfaceModule(pluginId: string, generation: number, source: unknown): UiModule {
  const publication = publishedSurfaces.parse(source)
  assertValidPluginId(pluginId)
  if (publication.pluginId !== pluginId || publication.generation !== generation) throw new Error('Stale publication')
  const { badge, summary, header, routes } = publication.declaration
  const views = new SurfaceViews(pluginId, generation)
  const extensions: Extension[] = []
  function add<T>(point: ExtensionPoint<T>, contribution: T) {
    extensions.push({ point, contribution })
  }
  const id = (key: string) => 'plugin.' + pluginId + '.' + key
  const panelId = id('page')
  const identity = { pluginId, generation }
  for (const route of routes) {
    if (!route.launchpad) continue
    add(appLaunchpadPageSlot, {
      id: id(route.id),
      titleKey: route.label,
      icon: Puzzle,
      component: function LaunchpadPage() {
        const { i18n } = useTranslation()
        return (
          <PluginPage
            {...identity}
            label={route.label}
            route={{ kind: 'launchpad', route: route.id, locale: i18n.language || 'en-us' }}
          />
        )
      }
    })
  }
  if (badge)
    add(agentSessionSidebarBadgeSlot, {
      id: id(badge.id),
      labelKey: badge.label,
      icon: Puzzle,
      defaultVisible: true,
      component: ({ scope }) => <SurfaceBadge scope={scope} views={views} />
    })
  if (summary)
    add(agentSessionDetailsSlot, {
      id: id(summary.id),
      labelKey: summary.label,
      icon: Puzzle,
      component: function Summary({ scope, renderSection }) {
        const { openRightPanel } = useAgentSessionActions()
        const source = useSurfaceScope(scope)
        return (
          <SurfaceSummary
            scope={scope}
            views={views}
            renderSection={renderSection}
            open={async (gesture) => {
              if (await views.navigate(source, gesture)) openRightPanel(panelId)
            }}
          />
        )
      }
    })
  if (header)
    add(agentSessionHeaderSlot, {
      id: id(header.id),
      labelKey: header.label,
      icon: Puzzle,
      component: function Header({ scope }) {
        const { openRightPanel } = useAgentSessionActions()
        const { t } = useTranslation(getPluginI18nNamespace(pluginId))
        const source = useSurfaceScope(scope)
        if (!source.workspacePath) return null
        return (
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              if (await views.navigate(source)) openRightPanel(panelId)
            }}>
            <Puzzle />
            {t(header.label)}
          </Button>
        )
      }
    })
  if (header || summary)
    add(agentRightPanelSlot, {
      id: panelId,
      titleKey: summary?.label ?? header?.label,
      widthPreset: 'inspector',
      whenHidden: 'close',
      resolve: (scope) => ({
        instanceKey: JSON.stringify([
          panelId,
          scope.sessionId,
          scope.workspaceId,
          scope.environment?.id,
          scope.workspacePath
        ]),
        readiness: 'ready',
        canMaximize: true
      }),
      component: function Panel({ scope, active }) {
        const source = useSurfaceScope(scope)
        const token = useSyncExternalStore(views.onNavigation, () => views.target(source))
        const { t } = useTranslation()
        if (!active) return null
        if (token === undefined && summary)
          return (
            <ScrollArea className="h-full" contentProps={{ className: 'p-3' }}>
              <SurfaceSummary
                views={views}
                scope={scope}
                open={async (gesture) => {
                  await views.navigate(source, gesture)
                }}
              />
            </ScrollArea>
          )
        if (!token && !header)
          return <p className="p-3 text-sm text-muted-foreground">{t('sidebar.resource_unavailable')}</p>
        const route = token
          ? { kind: 'selection' as const, scope: source, token }
          : { kind: 'header' as const, scope: source }
        return <PluginPage {...identity} route={route} label={token ? summary!.label : header!.label} />
      }
    })
  return {
    id: pluginId,
    execution: 'declarative',
    settings: publication.declaration.settings,
    i18n: { resources: publication.declaration.i18n },
    actions: undefined,
    extensions,
    views
  }
}
