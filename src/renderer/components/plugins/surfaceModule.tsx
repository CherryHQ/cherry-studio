import { Puzzle } from 'lucide-react'
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { assertValidPluginId } from '@cherrystudio/plugin-sdk'
import {
  appLaunchpadPageSlot,
  localStorageSettingsSlot,
  type ExtensionPoint,
  type PluginSettingsComponentProps,
  getPluginI18nNamespace
} from '@cherrystudio/plugin-sdk/ui'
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

import { createPluginIconComponent } from './PluginIcon'
import { PluginPage } from './PluginPage'
import { SurfaceBadge, SurfaceContent, useSurfaceSetup, useSurfaceScope } from './PluginSurface'
import { addVersionControls } from './versionControl/addVersionControls'
import { VcsSettingsCard } from './versionControl/VcsSettingsCard'
import { WorkspaceSource } from './WorkspaceSource'

function useOpenPanel(views: SurfaceViews, scope: AgentSessionScope, panelId: string | undefined) {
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
    if (panelId && (await views.navigate(source, gesture)) && active.current === source) openRightPanel(panelId)
  }
}

/** Only the host constructs components. A server contributes data and packaged page names. */
export function createSurfaceModule(pluginId: string, generation: number, source: unknown) {
  const publication = publishedSurfaces.parse(source)
  assertValidPluginId(pluginId)
  if (publication.pluginId !== pluginId || publication.generation !== generation) throw new Error('Stale publication')
  const {
    badge,
    summary,
    header,
    launchpad,
    panel,
    workspace,
    setup,
    settings,
    versionControl: vcs
  } = publication.declaration
  // Feed literal labels to the plugin namespace as values so punctuation cannot be interpreted as a key.
  if (!publication.declaration.i18n) {
    const labels: Record<string, string> = {}
    let index = 0
    const literal = (text: string) => {
      const key = 'surfaceLabel' + index++
      labels[key] = text
      return key
    }
    for (const entry of [badge, summary, header, workspace, vcs?.header, vcs?.summary, vcs?.badge, vcs?.clone]) {
      if (entry) entry.labelKey = literal(entry.labelKey)
    }
    for (const entry of [panel, settings, setup, ...launchpad]) {
      if (entry) entry.titleKey = literal(entry.titleKey)
    }
    if (vcs?.clone?.descriptionKey) vcs.clone.descriptionKey = literal(vcs.clone.descriptionKey)
    if (vcs?.statusTitleKey) vcs.statusTitleKey = literal(vcs.statusTitleKey)
    if (setup) setup.recheckKey = literal(setup.recheckKey)
    if (settings?.descriptionKey) settings.descriptionKey = literal(settings.descriptionKey)
    if (workspace) {
      if (workspace.descriptionKey) workspace.descriptionKey = literal(workspace.descriptionKey)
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
  const panelId = panel && id(panel.id)
  const identity = { pluginId, generation }
  const svgIcon = publication.artwork?.['icon.svg']
  function artwork(entry: { artwork?: string; icon?: keyof typeof genUiIcons }) {
    const svg = (entry.artwork && publication.artwork?.[entry.artwork]) || svgIcon
    const icon = entry.icon ? genUiIcons[entry.icon] : Puzzle
    if (!svg) return { icon }
    return { svgIcon: svg, icon: entry.icon && !entry.artwork ? icon : createPluginIconComponent({ svgIcon: svg }) }
  }
  const storageFields = settings?.schema.filter((field) => field.placement === 'local-storage')
  if (storageFields?.length) {
    add(localStorageSettingsSlot, {
      id: id('local-storage-settings'),
      order: 10,
      titleKey: storageFields[0].sectionKey,
      schema: storageFields
    })
  }
  if (vcs) addVersionControls(vcs, pluginId, artwork({}), id, add)
  for (const route of launchpad) {
    add(appLaunchpadPageSlot, {
      id: id(route.id),
      titleKey: route.titleKey,
      order: route.order,
      ...artwork(route),
      component: function LaunchpadPage() {
        const { i18n } = useTranslation()
        return (
          <PluginPage
            {...identity}
            label={route.titleKey}
            route={{ kind: 'launchpad', route: route.route, locale: i18n.language || 'en-us' }}
          />
        )
      }
    })
  }
  if (workspace)
    add(agentWorkspaceSourceSlot, {
      id: id(workspace.id),
      labelKey: workspace.labelKey,
      order: workspace.order,
      descriptionKey: workspace.descriptionKey,
      ...artwork(workspace),
      component: (props) => <WorkspaceSource {...props} {...identity} labels={workspace} setup={setup} />
    })
  if (badge)
    add(agentSessionSidebarBadgeSlot, {
      id: id(badge.id),
      labelKey: badge.labelKey,
      order: badge.order,
      defaultVisible: badge.defaultVisible,
      ...artwork(badge),
      component: ({ scope }) => <SurfaceBadge scope={scope} views={views} />
    })
  if (summary)
    add(agentSessionDetailsSlot, {
      id: id(summary.id),
      labelKey: summary.labelKey,
      order: summary.order,
      defaultVisible: summary.defaultVisible,
      ...artwork(summary),
      component: function Summary({ scope, renderSection }) {
        const open = useOpenPanel(views, scope, panelId)
        return <SurfaceContent scope={scope} views={views} renderSection={renderSection} open={open} />
      }
    })
  if (header) {
    const { icon: Icon } = artwork(header)
    add(agentSessionHeaderSlot, {
      id: id(header.id),
      labelKey: header.labelKey,
      order: header.order,
      defaultVisible: header.defaultVisible,
      icon: Icon,
      component: function Header({ scope }) {
        const open = useOpenPanel(views, scope, panelId)
        const { t } = useTranslation(getPluginI18nNamespace(pluginId))
        if (!header.route) return <SurfaceContent scope={scope} views={views} slot="header" open={open} />
        if (!scope.workspacePath) return null
        return (
          <Button size="sm" variant="ghost" onClick={() => void open()}>
            <Icon />
            {t(header.labelKey)}
          </Button>
        )
      }
    })
  }
  if (panel && panelId)
    add(agentRightPanelSlot, {
      id: panelId,
      titleKey: panel.titleKey,
      order: panel.order,
      overview: panel.overview,
      ...artwork(panel),
      widthPreset: 'inspector',
      whenHidden: 'close',
      resolve: (scope) =>
        panel.requiresWorkspace && !scope.workspacePath
          ? null
          : {
              instanceKey: JSON.stringify([
                panelId,
                scope.sessionId,
                scope.workspaceId,
                scope.environment?.id,
                scope.workspacePath
              ]),
              readiness: 'ready',
              canMaximize: true
            },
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
        return <PluginPage {...identity} route={route} label={token ? panel.titleKey : header!.labelKey} />
      }
    })
  return {
    id: pluginId,
    execution: 'declarative' as const,
    svgIcon,
    settings: settings && {
      ...settings,
      schema: storageFields?.length
        ? settings.schema.filter((field) => !storageFields.includes(field))
        : settings.schema,
      svgIcon,
      ...(vcs?.statusTitleKey && {
        componentTitleKey: vcs.statusTitleKey,
        componentPlacement: 'top' as const,
        component: VcsSettingsCard
      }),
      ...(setup && {
        componentTitleKey: setup.titleKey,
        componentPlacement: 'top' as const,
        component: function Setup({ enabled, settingsRevision }: PluginSettingsComponentProps) {
          return useSurfaceSetup(pluginId, generation, enabled === false ? undefined : setup, settingsRevision).content
        }
      })
    },
    i18n: { resources: publication.declaration.i18n },
    actions: undefined,
    extensions,
    usesWindowApi: Boolean(vcs?.branch || vcs?.header || vcs?.summary || vcs?.diff || vcs?.statusTitleKey),
    views
  }
}
