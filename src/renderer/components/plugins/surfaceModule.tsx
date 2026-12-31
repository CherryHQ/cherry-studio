import { Puzzle } from 'lucide-react'
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { assertValidPluginId, type VcsCommitReview } from '@cherrystudio/plugin-sdk'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import { Button, ScrollArea } from '@cherrystudio/ui'
import { GenUiIcon } from '@cherrystudio/ui/gen-ui'
import { useAgentSessionActions, useAgentSessionScope } from '@renderer/hooks/plugins/agentScope'
import { type SurfaceGesture, SurfaceViews } from '@renderer/services/SurfaceViews'
import type { ExtensionPoint, PluginExtension } from '@renderer/types/plugin'
import {
  agentSessionSidebarBadgeSlot,
  agentWorkspaceSourceSlot,
  agentSessionHeaderSlot,
  agentSessionDetailsSlot,
  agentRightPanelSlot
} from '@renderer/utils/agentPluginSlots'
import {
  appLaunchpadPageSlot,
  type PluginIconProps,
  type PluginSettingsComponentProps,
  getPluginI18nNamespace
} from '@renderer/utils/pluginUi'
import { defaultLanguage } from '@shared/utils/languages'
import { publishedSurfaces } from '@shared/utils/pluginSurfaces'

import { createPluginIconComponent } from './PluginIcon'
import { PluginPage } from './PluginPage'
import { SurfaceBadge, SurfaceContent, useSurfaceSetup, useSurfaceScope } from './PluginSurface'
import { addVersionControls } from './versionControl/addVersionControls'
import { useCommitDialog } from './versionControl/useCommitDialog'
import { VcsSettingsCard } from './versionControl/VcsSettingsCard'
import { WorkspaceSource } from './WorkspaceSource'

function useSurfaceAction(
  views: SurfaceViews,
  scope: AgentSessionScope,
  panelId?: string,
  diffSource?: string,
  openCommit?: (review: VcsCommitReview) => void
) {
  const { openRightPanel, openDiffReview } = useAgentSessionActions()
  const session = useAgentSessionScope()
  const source = useSurfaceScope(scope, views.pluginId)
  const selected =
    session?.sessionId === scope.sessionId &&
    session.workspaceId === scope.workspaceId &&
    session.workspacePath === scope.workspacePath &&
    session.environment?.id === scope.environment?.id
  const active = useRef<typeof source | undefined>(undefined)
  useLayoutEffect(() => {
    if (!selected) return
    active.current = source
    return () => {
      active.current = undefined
    }
  }, [source, selected])
  return async (gesture?: SurfaceGesture, headerContributionId?: string) => {
    if (
      gesture &&
      views
        .current(source)
        ?.bindings.some(
          (binding) => binding.kind === 'host' && binding.slot === gesture.slot && binding.ref === gesture.ref
        )
    ) {
      const result = await views.invoke(source, gesture)
      if (
        result.kind === 'host' &&
        active.current === source &&
        result.request.sourceId === diffSource &&
        !views.current(source)?.failed &&
        views.current(source)?.owner.instance === gesture.instance &&
        views.current(source)?.revision === gesture.revision
      ) {
        if (result.request.type === 'openCommitDialog') {
          openCommit?.(result.request)
          return
        }
        const { scopeId, filePath } = result.request
        openDiffReview({ kind: 'scope', scopeId, filePath })
      }
      return
    }
    // A sidebar badge can retain a source after its overview has switched sessions.
    if (panelId && (await views.navigate(source, gesture, headerContributionId)) && active.current === source)
      openRightPanel(panelId)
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
    versionControl: vcs,
    contributions = []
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
    for (const entry of [badge, summary, header, workspace, vcs?.clone, ...contributions]) {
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
  function artwork(entry: { artwork?: string; icon?: string }) {
    const svg = (entry.artwork && publication.artwork?.[entry.artwork]) || svgIcon
    const fallback = svg ? createPluginIconComponent({ svgIcon: svg }) : Puzzle
    const icon =
      entry.icon && !entry.artwork
        ? (props: PluginIconProps) => <GenUiIcon symbol={entry.icon} fallback={fallback} {...props} />
        : fallback
    return { svgIcon: svg, icon }
  }
  if (vcs) addVersionControls(pluginId, vcs, artwork, id, add)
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
      component: panelId
        ? function PanelBadge({ scope, onSelectSession }) {
            const open = useSurfaceAction(views, scope, panelId)
            return (
              <SurfaceBadge
                scope={scope}
                views={views}
                onActivate={(gesture) => {
                  onSelectSession?.()
                  return open(gesture)
                }}
              />
            )
          }
        : ({ scope }) => <SurfaceBadge scope={scope} views={views} />
    })
  if (summary)
    add(agentSessionDetailsSlot, {
      id: id(summary.id),
      labelKey: summary.labelKey,
      order: summary.order,
      defaultVisible: summary.defaultVisible,
      ...(vcs?.diff ? { replacesSection: 'changes' as const } : undefined),
      ...artwork(summary),
      component: vcs?.diff
        ? function VersionControlSummary({ scope, renderSection, fallback }) {
            const { openDialog, dialog } = useCommitDialog(scope)
            const open = useSurfaceAction(views, scope, panelId, vcs.diff?.id, openDialog)
            return (
              <>
                <SurfaceContent
                  scope={scope}
                  views={views}
                  placement="agent.overview"
                  viewId={summary.viewId ?? summary.id}
                  renderSection={renderSection}
                  open={open}
                  fallback={fallback}
                />
                {dialog}
              </>
            )
          }
        : function Summary({ scope, renderSection, fallback }) {
            const open = useSurfaceAction(views, scope, panelId, vcs?.diff?.id)
            return (
              <SurfaceContent
                scope={scope}
                views={views}
                placement="agent.overview"
                viewId={summary.viewId ?? summary.id}
                renderSection={renderSection}
                open={open}
                fallback={fallback}
              />
            )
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
        const open = useSurfaceAction(views, scope, panelId, vcs?.diff?.id)
        const { t } = useTranslation(getPluginI18nNamespace(pluginId))
        if (!header.route)
          return (
            <SurfaceContent
              scope={scope}
              views={views}
              slot="header"
              placement="agent.header"
              viewId={header.viewId ?? header.id}
              open={open}
            />
          )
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
              tab: {
                subscribe: views.onTab,
                getSnapshot: () =>
                  views.tab({
                    sessionId: scope.sessionId,
                    workspaceId: scope.workspaceId,
                    workspacePath: scope.workspacePath,
                    environmentId: scope.environment?.id ?? null,
                    locale: defaultLanguage
                  })
              },
              readiness: 'ready',
              canMaximize: true
            },
      component: function Panel({ scope, active }) {
        const source = useSurfaceScope(scope, views.pluginId)
        const token = useSyncExternalStore(views.onNavigation, () => views.target(source))
        const headerContributionId = useSyncExternalStore(views.onNavigation, () => views.headerContribution(source))
        const { t } = useTranslation()
        if (!active) return null
        if (token === undefined && summary)
          return (
            <ScrollArea className="h-full" contentProps={{ className: 'p-3' }}>
              <SurfaceContent
                views={views}
                scope={scope}
                placement="agent.overview"
                viewId={summary.viewId ?? summary.id}
                open={async (gesture) => {
                  await views.navigate(source, gesture)
                }}
              />
            </ScrollArea>
          )
        const activeHeader = headerContributionId
          ? contributions.find(
              (entry) => entry.id === headerContributionId && entry.placement === 'agent.header' && entry.route
            )
          : header?.route
            ? header
            : undefined
        if (!token && !activeHeader)
          return <p className="p-3 text-sm text-muted-foreground">{t('sidebar.resource_unavailable')}</p>
        const route = token
          ? { kind: 'selection' as const, scope: source, token }
          : {
              kind: 'header' as const,
              scope: source,
              ...(headerContributionId && { contributionId: headerContributionId })
            }
        return <PluginPage {...identity} route={route} label={token ? panel.titleKey : activeHeader!.labelKey} />
      }
    })
  const settingsContributions = contributions.filter((entry) => entry.placement === 'settings.section')
  for (const entry of contributions) {
    if (entry.placement === 'agent.session.badge') {
      add(agentSessionSidebarBadgeSlot, {
        id: id(entry.id),
        labelKey: entry.labelKey,
        order: entry.order,
        defaultVisible: entry.defaultVisible,
        ...artwork(entry),
        component: panelId
          ? function ContributionBadge({ scope, onSelectSession }) {
              const open = useSurfaceAction(views, scope, panelId)
              return (
                <SurfaceBadge
                  scope={scope}
                  views={views}
                  slot={entry.id}
                  onActivate={(gesture) => {
                    onSelectSession?.()
                    return open(gesture)
                  }}
                />
              )
            }
          : ({ scope }) => <SurfaceBadge scope={scope} views={views} slot={entry.id} />
      })
    } else if (entry.placement === 'agent.overview') {
      add(agentSessionDetailsSlot, {
        id: id(entry.id),
        labelKey: entry.labelKey,
        order: entry.order,
        defaultVisible: entry.defaultVisible,
        ...(entry.replaces ? { replacesSection: entry.replaces } : undefined),
        ...artwork(entry),
        component: vcs?.diff
          ? function VersionControlOverviewContribution({ scope, renderSection, fallback }) {
              const { openDialog, dialog } = useCommitDialog(scope)
              const open = useSurfaceAction(views, scope, panelId, vcs.diff?.id, openDialog)
              return (
                <>
                  <SurfaceContent
                    scope={scope}
                    views={views}
                    slot={entry.id}
                    placement="agent.overview"
                    viewId={entry.viewId ?? entry.id}
                    renderSection={renderSection}
                    open={open}
                    fallback={fallback}
                  />
                  {dialog}
                </>
              )
            }
          : function OverviewContribution({ scope, renderSection, fallback }) {
              const open = useSurfaceAction(views, scope, panelId, vcs?.diff?.id)
              return (
                <SurfaceContent
                  scope={scope}
                  views={views}
                  slot={entry.id}
                  placement="agent.overview"
                  viewId={entry.viewId ?? entry.id}
                  renderSection={renderSection}
                  open={open}
                  fallback={fallback}
                />
              )
            }
      })
    } else if (entry.placement === 'agent.header') {
      const { icon: Icon } = artwork(entry)
      add(agentSessionHeaderSlot, {
        id: id(entry.id),
        labelKey: entry.labelKey,
        order: entry.order,
        defaultVisible: entry.defaultVisible,
        icon: Icon,
        component: function HeaderContribution({ scope }) {
          const open = useSurfaceAction(views, scope, panelId, vcs?.diff?.id)
          const { t } = useTranslation(getPluginI18nNamespace(pluginId))
          if (!entry.route)
            return (
              <SurfaceContent
                scope={scope}
                views={views}
                slot={entry.id}
                placement="agent.header"
                viewId={entry.viewId ?? entry.id}
                open={open}
              />
            )
          if (!scope.workspacePath) return null
          return (
            <Button size="sm" variant="ghost" onClick={() => void open(undefined, entry.id)}>
              <Icon />
              {t(entry.labelKey)}
            </Button>
          )
        }
      })
    }
  }
  const settingsScope = { sessionId: 'settings', workspaceId: null, workspacePath: null, isStreaming: false }
  const settingsComponent = settingsContributions.length
    ? function SettingsContributions({ enabled, settingsRevision }: PluginSettingsComponentProps) {
        const setupContent = useSurfaceSetup(
          pluginId,
          generation,
          enabled === false ? undefined : setup,
          settingsRevision
        ).content
        if (enabled === false) return null
        return (
          <div className="flex flex-col gap-3">
            {vcs?.statusTitleKey && (
              <VcsSettingsCard pluginId={pluginId} enabled={enabled} settingsRevision={settingsRevision} />
            )}
            {setupContent}
            {settingsContributions.map((entry) => (
              <SurfaceContent
                key={entry.id}
                scope={settingsScope}
                views={views}
                slot={entry.id}
                placement="settings.section"
                viewId={entry.viewId ?? entry.id}
                open={async () => {}}
              />
            ))}
          </div>
        )
      }
    : undefined
  const resolvedSettings =
    settings ?? (settingsContributions.length ? { titleKey: settingsContributions[0].labelKey, schema: [] } : undefined)
  return {
    id: pluginId,
    execution: 'declarative' as const,
    svgIcon,
    settings: resolvedSettings && {
      ...resolvedSettings,
      svgIcon,
      ...(settingsComponent
        ? {
            componentTitleKey: setup?.titleKey ?? vcs?.statusTitleKey ?? settingsContributions[0].labelKey,
            componentPlacement: 'top' as const,
            component: settingsComponent
          }
        : {
            ...(vcs?.statusTitleKey && {
              componentTitleKey: vcs.statusTitleKey,
              componentPlacement: 'top' as const,
              component: VcsSettingsCard
            }),
            ...(setup && {
              componentTitleKey: setup.titleKey,
              componentPlacement: 'top' as const,
              component: function Setup({ enabled, settingsRevision }: PluginSettingsComponentProps) {
                return useSurfaceSetup(pluginId, generation, enabled === false ? undefined : setup, settingsRevision)
                  .content
              }
            })
          })
    },
    i18n: { resources: publication.declaration.i18n },
    extensions,
    usesWindowApi: Boolean(vcs?.branch || vcs?.diff || vcs?.statusTitleKey),
    views
  }
}
