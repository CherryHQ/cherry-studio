import { FolderOpen, Globe, Waypoints } from 'lucide-react'
import { memo, type ReactNode, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { agentRightPanelSlot, type AgentRightPanelSlotContribution } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button } from '@cherrystudio/ui'
import { useRightPanelActions, useRightPanelState } from '@renderer/components/chat/panes/Shell'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { type RegisteredExtension, useUiPluginRegistrySnapshot } from '@renderer/services/plugins/uiPluginRegistry'
import { uiPluginRegistry, usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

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
  panelId?: string
  icon: ReactNode
  label: string
  active?: boolean
  onClick?: () => void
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
        'h-7.5 w-full justify-start gap-2 rounded-md px-2 text-[13px] font-normal text-foreground hover:bg-accent',
        active && 'bg-accent font-medium'
      )}>
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-3.5 [&>svg]:stroke-[1.5]">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
    </Button>
  )
}

const PluginQuickNavRow = memo(function PluginQuickNavRow({
  entry,
  active,
  onSelect
}: {
  readonly entry: RegisteredExtension<AgentRightPanelSlotContribution>
  readonly active: boolean
  readonly onSelect: (panelId: string) => void
}) {
  const { t } = usePluginNamespaceTranslation(entry.pluginId)
  const Icon = entry.contribution.icon
  if (!Icon) return null
  const label = entry.contribution.titleKey ? t(entry.contribution.titleKey) : entry.contribution.id
  return (
    <OverviewNavButton
      panelId={entry.contribution.id}
      icon={<Icon className="size-3.5" />}
      label={label}
      active={active}
      onClick={() => onSelect(entry.contribution.id)}
    />
  )
})

/**
 * Compact panel navigation list rendered at the top of the Agent session Overview.
 * Surfaces high-priority plugin inspectors alongside host Files/Browser/Trace panels.
 */
export function AgentOverviewQuickNav({ browserEnabled = true }: { browserEnabled?: boolean }) {
  const { t } = useTranslation()
  const panelState = useRightPanelState()
  const panelActions = useRightPanelActions()
  const details = useAgentSessionDetails()
  const [browserControlEnabled] = usePreference('app.browser.agent_control.enabled')
  const pluginSnapshot = useUiPluginRegistrySnapshot(uiPluginRegistry)

  const topPluginEntries = useMemo(() => {
    void pluginSnapshot.version
    return uiPluginRegistry
      .getExtensions(agentRightPanelSlot)
      .filter(
        (entry) =>
          Boolean(entry.contribution.icon) &&
          (entry.contribution.order ?? 100) < 50 &&
          panelActions.canOpen(entry.contribution.id)
      )
  }, [panelActions, pluginSnapshot.version])

  const showFiles = panelActions.canOpen(FILES_PANE_ID)
  const showBrowser = browserEnabled && browserControlEnabled && panelActions.canOpen(BROWSER_PANE_ID)
  const showTrace = panelActions.canOpen(TRACE_PANE_ID)

  if (topPluginEntries.length === 0 && !showFiles && !showBrowser && !showTrace) {
    return null
  }

  const togglePanel = (panelId: string) => {
    if (panelState.isActive(panelId)) panelActions.close()
    else panelActions.tryOpen(panelId, { userInitiated: true })
    details.dismissPopup()
  }

  return (
    <nav aria-label={t('agent.right_pane.tabs.details')} className="space-y-0.5 px-2 pb-2">
      {topPluginEntries.map((entry) => (
        <PluginQuickNavRow
          key={`${entry.pluginId}:${entry.contribution.id}`}
          entry={entry}
          active={panelState.isActive(entry.contribution.id)}
          onSelect={togglePanel}
        />
      ))}
      {showFiles && (
        <OverviewNavButton
          panelId={FILES_PANE_ID}
          icon={<FolderOpen />}
          label={t('agent.right_pane.tabs.files')}
          active={panelState.isActive(FILES_PANE_ID)}
          onClick={() => togglePanel(FILES_PANE_ID)}
        />
      )}
      {showBrowser && (
        <OverviewNavButton
          panelId={BROWSER_PANE_ID}
          icon={<Globe />}
          label={t('agent.right_pane.tabs.browser')}
          active={panelState.isActive(BROWSER_PANE_ID)}
          onClick={() => togglePanel(BROWSER_PANE_ID)}
        />
      )}
      {showTrace && (
        <OverviewNavButton
          panelId={TRACE_PANE_ID}
          icon={<Waypoints />}
          label={t('trace.label')}
          active={panelState.isActive(TRACE_PANE_ID)}
          onClick={() => togglePanel(TRACE_PANE_ID)}
        />
      )}
    </nav>
  )
}
