import { Puzzle } from 'lucide-react'
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { assertValidPluginId } from '@cherrystudio/plugin-sdk'
import { appLaunchpadPageSlot, type ExtensionPoint, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import {
  type AgentSessionScope,
  agentSessionSidebarBadgeSlot,
  agentWorkspaceSourceSlot,
  agentSessionHeaderSlot,
  agentSessionDetailsSlot,
  agentRightPanelSlot,
  useAgentSessionActions
} from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { genUiIcons } from '@cherrystudio/ui/gen-ui'
import { type SurfaceGesture, SurfaceViews } from '@renderer/services/SurfaceViews'
import type { PluginExtension } from '@renderer/types/plugin'
import { defaultLanguage } from '@shared/utils/languages'
import { publishedSurfaces } from '@shared/utils/pluginSurfaces'

import { PluginPage } from './PluginPage'
import { SurfaceBadge, SurfaceContent, useSurfaceScope } from './PluginSurface'
import { WorkspaceSource } from './WorkspaceSource'

function useOpenPanel(views: SurfaceViews, scope: AgentSessionScope, panelId: string) {
  const { openRightPanel } = useAgentSessionActions()
  const source = useSurfaceScope(scope)
  const active = useRef<typeof source | undefined>(undefined)
  useLayoutEffect(() => {
    active.current = source
    return () => {
      active.current = undefined
    }
  }, [source])
  return async (gesture?: SurfaceGesture) => {
    // A sidebar badge can retain a source after its overview has switched sessions.
    if ((await views.navigate(source, gesture)) && active.current === source) openRightPanel(panelId)
  }
}

/** Only the host constructs components. A server contributes data and packaged page names. */
export function createSurfaceModule(pluginId: string, generation: number, source: unknown) {
  const publication = publishedSurfaces.parse(source)
  assertValidPluginId(pluginId)
  if (publication.pluginId !== pluginId || publication.generation !== generation) throw new Error('Stale publication')
  const { badge, summary, header, routes, workspace } = publication.declaration
  // Feed literal labels to the plugin namespace as values so punctuation cannot be interpreted as a key.
  if (!publication.declaration.i18n) {
    const labels: Record<string, string> = {}
    let index = 0
    const literal = (text: string) => {
      const key = 'surfaceLabel' + index++
      labels[key] = text
      return key
    }
    for (const entry of [badge, summary, header, workspace, ...routes]) {
      if (entry) entry.label = literal(entry.label)
    }
    if (workspace) {
      workspace.search = literal(workspace.search)
      workspace.empty = literal(workspace.empty)
      workspace.more = literal(workspace.more)
    }
    publication.declaration.i18n = { [defaultLanguage]: labels }
  }
  const views = new SurfaceViews(pluginId, generation, publication.workers)
  const extensions: PluginExtension[] = []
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
      icon: route.icon ? genUiIcons[route.icon] : Puzzle,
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
  if (workspace)
    add(agentWorkspaceSourceSlot, {
      id: id(workspace.id),
      labelKey: workspace.label,
      icon: workspace.icon ? genUiIcons[workspace.icon] : Puzzle,
      component: (props) => <WorkspaceSource {...props} {...identity} labels={workspace} />
    })
  if (badge)
    add(agentSessionSidebarBadgeSlot, {
      id: id(badge.id),
      labelKey: badge.label,
      icon: badge.icon ? genUiIcons[badge.icon] : Puzzle,
      defaultVisible: true,
      component: ({ scope }) => <SurfaceBadge scope={scope} views={views} />
    })
  if (summary)
    add(agentSessionDetailsSlot, {
      id: id(summary.id),
      labelKey: summary.label,
      icon: summary.icon ? genUiIcons[summary.icon] : Puzzle,
      component: function Summary({ scope, renderSection }) {
        const open = useOpenPanel(views, scope, panelId)
        return <SurfaceContent scope={scope} views={views} renderSection={renderSection} open={open} />
      }
    })
  if (header) {
    const Icon = header.icon ? genUiIcons[header.icon] : Puzzle
    add(agentSessionHeaderSlot, {
      id: id(header.id),
      labelKey: header.label,
      icon: Icon,
      component: function Header({ scope }) {
        const open = useOpenPanel(views, scope, panelId)
        const { t } = useTranslation(getPluginI18nNamespace(pluginId))
        if (!header.route) return <SurfaceContent scope={scope} views={views} slot="header" open={open} />
        if (!scope.workspacePath) return null
        return (
          <Button size="sm" variant="ghost" onClick={() => void open()}>
            <Icon />
            {t(header.label)}
          </Button>
        )
      }
    })
  }
  const panel = summary ?? header
  if (panel)
    add(agentRightPanelSlot, {
      id: panelId,
      titleKey: panel.label,
      icon: panel.icon ? genUiIcons[panel.icon] : Puzzle,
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
              <SurfaceContent
                views={views}
                scope={scope}
                open={async (gesture) => {
                  await views.navigate(source, gesture)
                }}
              />
            </ScrollArea>
          )
        if (!token && !header?.route)
          return <p className="p-3 text-sm text-muted-foreground">{t('sidebar.resource_unavailable')}</p>
        const route = token
          ? { kind: 'selection' as const, scope: source, token }
          : { kind: 'header' as const, scope: source }
        return <PluginPage {...identity} route={route} label={token ? panel.label : header!.label} />
      }
    })
  return {
    id: pluginId,
    execution: 'declarative' as const,
    settings: publication.declaration.settings,
    i18n: { resources: publication.declaration.i18n },
    actions: undefined,
    extensions,
    views
  }
}
