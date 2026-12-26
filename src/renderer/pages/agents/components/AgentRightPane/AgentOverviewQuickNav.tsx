import { FolderOpen, Globe, Waypoints } from 'lucide-react'
import { type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { agentRightPanelSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button } from '@cherrystudio/ui'
import { useRightPanelActions, useRightPanelState } from '@renderer/components/chat/panes/Shell'
import { OverviewPluginIcon } from '@renderer/components/plugins/AgentOverviewSlots'
import { usePreference } from '@renderer/data/hooks/usePreference'
import {
  uiPluginRegistry,
  useUiPluginRegistrySnapshot,
  usePluginsI18nVersion,
  translatePluginNamespaceKey
} from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

import { useAgentWorkbench } from './AgentWorkbenchContext'
import { useAgentSessionDetails } from './useAgentSessionDetails'

const FILES_PANE_ID = 'files'
const BROWSER_PANE_ID = 'browser'
const TRACE_PANE_ID = 'trace'

function OverviewNavButton({
  panelId,
  icon,
  label,
  active,
  onClick
}: {
  panelId: string
  icon: ReactNode
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-shell-tab-shortcut={panelId}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'h-7 w-full justify-start gap-2 rounded-md px-1 text-[13px] font-normal text-foreground hover:bg-accent',
        active && 'bg-accent font-medium'
      )}>
      <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-3.5 [&>svg]:stroke-[1.5]">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
    </Button>
  )
}

export function useOverviewNavigation(browserEnabled = true) {
  const { t } = useTranslation()
  const { gridTools } = useAgentWorkbench()
  const panelState = useRightPanelState()
  const panelActions = useRightPanelActions()
  const details = useAgentSessionDetails()
  const [browserControlEnabled] = usePreference('app.browser.agent_control.enabled')
  useUiPluginRegistrySnapshot(uiPluginRegistry)
  const plugins = uiPluginRegistry.getExtensions(agentRightPanelSlot)
  usePluginsI18nVersion(plugins.map((entry) => entry.pluginId))

  function shortcut(panelId: string, label: string, icon: ReactNode, id = 'nav:' + panelId, visible = true) {
    if (!panelActions.canOpen(panelId) || gridTools.some((tool) => tool.id === panelId)) return null
    const active = panelState.isActive(panelId)
    return {
      id,
      label,
      icon,
      visible,
      content: (
        <OverviewNavButton
          panelId={panelId}
          icon={icon}
          label={label}
          active={active}
          onClick={() => {
            details.triggerRef.current?.focus({ preventScroll: true })
            if (active) panelActions.close()
            else panelActions.tryOpen(panelId, { userInitiated: true })
            details.dismissPopup()
          }}
        />
      )
    }
  }

  return [
    ...plugins
      .toSorted((a, b) => (a.contribution.overview?.order ?? 100) - (b.contribution.overview?.order ?? 100))
      .flatMap(({ pluginId, contribution }) => {
        const { overview, icon, svgIcon, titleKey, id } = contribution
        if (!overview) return []
        return [
          shortcut(
            id,
            titleKey ? translatePluginNamespaceKey(pluginId, titleKey) : id,
            <OverviewPluginIcon pluginId={pluginId} icon={icon} svgIcon={svgIcon} />,
            `nav:plugin:${pluginId}:${id}`,
            overview.defaultVisible
          )
        ]
      }),
    shortcut(FILES_PANE_ID, t('agent.right_pane.tabs.files'), <FolderOpen className="size-3.5" />),
    ...(browserEnabled && browserControlEnabled
      ? [shortcut(BROWSER_PANE_ID, t('agent.right_pane.tabs.browser'), <Globe className="size-3.5" />)]
      : []),
    shortcut(TRACE_PANE_ID, t('trace.label'), <Waypoints className="size-3.5" />)
  ].filter((item) => item !== null)
}
