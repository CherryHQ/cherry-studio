import { useNavigate, useSearch } from '@tanstack/react-router'
import {
  ArrowUpRight,
  CheckCircle2,
  CircleAlert,
  Download,
  Ellipsis,
  GripVertical,
  Loader2,
  MessageSquare,
  MoreVertical,
  Plus,
  PlugZap,
  RefreshCw,
  Settings2,
  SquareTerminal,
  Search,
  Trash2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { gt, valid } from 'semver'

import {
  Badge,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ReorderableList,
  Button,
  ScrollArea,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Tooltip,
  Switch
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { CommandContextMenu, type MenuAction, CommandPopupMenu } from '@renderer/components/command'
import {} from '@renderer/components/icons/CliIcon'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { AgentUpgradeControl } from '@renderer/components/localAgent/AgentUpgradeControl'
import { LocalAgentModelList } from '@renderer/components/localAgent/LocalAgentModelList'
import { modelSettingsDetailClasses } from '@renderer/components/modelSettingsStyles'
import { OverflowTooltip } from '@renderer/components/OverflowTooltip'
import { workspaceToolClassName } from '@renderer/components/workspaceLayoutStyles'
import { useDataChange, useInvalidateCache, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useLocalAgentModelCatalog } from '@renderer/hooks/agent/useLocalAgentModelCatalog'
import { useLocalAgentModelSelection } from '@renderer/hooks/agent/useLocalAgentModelSelection'
import { useLocalAgentVersion } from '@renderer/hooks/agent/useLocalAgentVersion'
import { useCloseConversationTabs, useCurrentTabId, useOptionalTabsContext } from '@renderer/hooks/tab'
import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { createAgentAndRefresh } from '@renderer/services/createAgent'
import { loggerService } from '@renderer/services/LoggerService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { openExternalWebsiteFromLink } from '@renderer/services/website'
import { classifyLocalAgentError } from '@renderer/utils/agent/localAgentError'
import { resolveAgentEntrySessionIdForAgent } from '@renderer/utils/conversationEntry'
import { findConversationTab } from '@renderer/utils/conversationNavigation'
import { formatErrorMessage, getErrorMessage } from '@renderer/utils/error'
import { getSidebarApp, tabBelongsToApp } from '@renderer/utils/sidebar'
import { isBaseLocalAgent, resolveBaseLocalRuntimeAgent } from '@shared/ai/localAgent'
import {
  getLocalAgentCliToolId,
  getLocalAgentProtocol,
  isAcpLocalAgentProtocol,
  LOCAL_AGENT_PRESETS,
  LocalAgentConfigurationSchema,
  LocalAgentLaunchSettingsSchema,
  type LocalAgentAccount,
  type LocalAgentConfiguration,
  type LocalAgentCheckResult,
  type LocalAgentDetection,
  type LocalAgentInstallResult,
  type LocalAgentUninstallResult,
  type LocalAgentPreset
} from '@shared/ai/localAgent'
import { AGENTS_MAX_LIMIT, type AgentEntity } from '@shared/data/api/schemas/agents'
import { CODE_CLI_TOOL_PRESETS } from '@shared/data/presets/codeCliTools'
import { CodeCli } from '@shared/types/codeCli'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { LOCAL_AGENT_WEB_UI_IDS } from '@shared/types/managedTool'

import { useRuntimeProvenance } from '../hooks/useRuntimeProvenance'
import { LocalAgentAdvancedSettings } from './LocalAgentAdvancedSettings'
import {
  DEFAULT_SELECTED_AGENT_ID,
  fallbackSelectedId,
  initialSelectedId,
  selectionExists
} from './localAgentDirectorySelection'
import { LocalAgentLogin } from './LocalAgentLogin'
import { LocalAgentTerminalDialog } from './LocalAgentTerminalDialog'
import { LocalAgentWebUiActions } from './LocalAgentWebUiActions'
import { RuntimeProvenanceDetails } from './RuntimeProvenanceDetails'

const installErrorKeys = {
  registry: 'local_agents.install_error.registry',
  unsupported: 'local_agents.install_error.unsupported',
  missing_runtime: 'local_agents.install_error.missing_runtime',
  managed_runtime: 'local_agents.install_error.managed_runtime',
  incompatible_runtime: 'local_agents.install_error.incompatible_runtime',
  package_resolution: 'local_agents.install_error.package_resolution',
  failed: 'local_agents.install_error.failed',
  not_detected: 'local_agents.install_error.not_detected',
  stopping: 'local_agents.install_error.stopping'
} as const satisfies Record<Extract<LocalAgentInstallResult, { ok: false }>['reason'], string>

const uninstallErrorKeys = {
  busy: 'local_agents.uninstall_error.busy',
  changed: 'local_agents.uninstall_error.changed',
  failed: 'local_agents.uninstall_error.failed',
  partial: 'local_agents.uninstall_error.partial',
  unsupported: 'local_agents.uninstall_error.unsupported'
} as const satisfies Record<Extract<LocalAgentUninstallResult, { ok: false }>['reason'], string>

const DEFAULT_AGENT_ORDER = new Map(
  [
    'claude',
    'codex',
    'cursor',
    'opencode',
    'copilot',
    'openclaw',
    'deepseek-harness',
    'pi-acp',
    'hermes',
    'kimi',
    'qwen',
    'cline',
    'kilo',
    'mimocode',
    'omp',
    'minimax',
    'antigravity-acp',
    'codebuddy-code',
    'qoder',
    'trae',
    'goose',
    'kiro',
    'mistral-vibe',
    'factory-droid',
    'auggie',
    'junie',
    'devin',
    'grok-build',
    'amp-acp',
    'deepagents',
    'cortex-code',
    'poolside',
    'snow',
    'zcode',
    'glm-acp-agent'
  ].map((id, index) => [id, index])
)

const LOCAL_AGENTS_FEEDBACK_ISSUE_URL = 'https://github.com/CherryHQ/cherry-studio/issues/24976'

const logger = loggerService.withContext('LocalAgentDirectory')

function presetDisplayName(preset: LocalAgentPreset, savedName?: string) {
  if ((preset.id === 'qoder' || preset.id === 'qoder-global') && (savedName === 'Qoder' || savedName === 'Qoder CN'))
    return preset.name
  if (preset.id === 'codebuddy-code' && (savedName === 'Codebuddy Code' || savedName === 'CodeBuddy Code'))
    return preset.name
  return savedName ?? preset.name
}

function missingChatExecutable(detection?: LocalAgentDetection, config?: LocalAgentConfiguration) {
  if (config?.executableOverride || Object.keys(config?.env ?? {}).some((key) => key.toUpperCase() === 'PATH'))
    return undefined
  return detection?.missingChatExecutable
}

export function LocalAgentDirectory({
  routePath = '/settings/local-agents',
  renderCliConfig,
  renderDetails = (props) => <LocalAgentDetails key={props.preset?.id ?? props.agent?.id ?? 'custom-new'} {...props} />,
  getRowMenuItems
}: {
  routePath?: '/app/local-agents' | '/settings/local-agents'
  getRowMenuItems?: (id: string, tool: CodeCli | undefined, name: string) => readonly MenuAction[]
  renderCliConfig?: (tool: string, onDirtyChange: (dirty: boolean) => void) => ReactNode
  renderDetails?: (props: ComponentProps<typeof LocalAgentDetails>) => ReactNode
}) {
  const { t } = useTranslation()
  const closeConversationTabs = useCloseConversationTabs()
  const [agentOrder, setAgentOrder] = usePreference('feature.code_cli.agent_order')
  const [lastSelectedId, setLastSelectedId] = usePreference('feature.code_cli.selected_agent')
  const [autoUpdate, setAutoUpdate] = usePreference('feature.code_cli.auto_update')
  const sharedInstallingAgents = useSharedCacheValue('feature.local_agent.installing')
  const { agents, refetch, isLoading: agentsLoading } = useAgents({ includeDisabledLocal: true })
  const {
    data: archivedAgents,
    isLoading: archivedAgentsLoading,
    refetch: refetchArchivedAgents
  } = useQuery('/agents', {
    query: { inTrash: true, limit: AGENTS_MAX_LIMIT }
  })
  useDataChange('/agents', () => void refetchArchivedAgents())
  const [{ detections, confirmed }, setInventory] = useState(() => ({
    detections: new Map<string, LocalAgentDetection>(),
    confirmed: new Set<string>()
  }))
  const [detecting, setDetecting] = useState(false)
  const [initialDetectionSettled, setInitialDetectionSettled] = useState(false)
  const [query, setQuery] = useState('')
  const search: { id?: string; tool?: CodeCli } = useSearch({ strict: false })
  const navigate = useNavigate()
  const requestedId =
    (search.id === 'cli:deepseek-harness' || search.id === 'cli:openclaw' ? search.id.slice(4) : search.id) ??
    (search.tool &&
      (LOCAL_AGENT_PRESETS.find((preset) => getLocalAgentCliToolId(preset.id) === search.tool)?.id ??
        `cli:${search.tool}`))
  const [committedSelection, setSelected] = useState(requestedId)
  const [advancedDirty, setAdvancedDirty] = useState(false)
  const [cliConfigDirty, setCliConfigDirty] = useState(false)
  // The followed value is frozen while an unsaved draft is open in either editor, the Advanced Settings
  // form or the CLI configuration editor: a selection made in another window is navigation for this
  // page, not a silent switch that would unmount the editor and discard the draft without confirmation.
  const draftDirty = advancedDirty || cliConfigDirty
  const followedSelection = useRef(lastSelectedId)
  const selected = initialSelectedId(committedSelection, draftDirty ? followedSelection.current : lastSelectedId)
  const selectedAgentPrefReady = preferenceService.isCached('feature.code_cli.selected_agent')
  const agentOrderReady = preferenceService.isCached('feature.code_cli.agent_order')
  const [pendingSelection, setPendingSelection] = useState<string>()
  useEffect(() => {
    if (!draftDirty) {
      followedSelection.current = lastSelectedId
      return
    }
    if (lastSelectedId && lastSelectedId !== followedSelection.current) setPendingSelection(lastSelectedId)
  }, [lastSelectedId, draftDirty])
  const [openMenuId, setOpenMenuId] = useState<string>()
  const archivingAgent = useRef(false)
  const [installingAgents, setInstallingAgents] = useState<Map<string, string | undefined>>(() => new Map())
  const installAgent = useCallback(async (presetId: string, targetVersion?: string, systemOnly?: boolean) => {
    setInstallingAgents((current) => new Map(current).set(presetId, targetVersion))
    try {
      return await ipcApi.request('ai.local_agents.install', { presetId, targetVersion, systemOnly })
    } finally {
      setInstallingAgents((current) => {
        const next = new Map(current)
        next.delete(presetId)
        return next
      })
    }
  }, [])
  const navigateToSelection = useCallback(() => {
    if (pendingSelection) {
      setSelected(pendingSelection)
      void navigate({ to: routePath, search: { id: pendingSelection }, replace: true })
    }
    setPendingSelection(undefined)
  }, [navigate, pendingSelection, routePath])
  const cancelNavigation = useCallback(() => {
    setPendingSelection(undefined)
    void navigate({ to: routePath, search: { id: selected }, replace: true })
  }, [navigate, routePath, selected])
  const detectionRequest = useRef(0)
  const refresh = useCallback(async (manual = false) => {
    const request = ++detectionRequest.current
    setDetecting(true)
    try {
      const localDetections = await ipcApi.request('ai.local_agents.detect', {})
      if (request !== detectionRequest.current) return
      setInventory(({ detections }) => {
        const next = new Map(detections)
        const confirmed = new Set<string>()
        for (const detection of localDetections) {
          if (!detection.uncertain) confirmed.add(detection.presetId)
          if (
            !detection.uncertain ||
            (detection.path && !detection.missingChatExecutable) ||
            !next.has(detection.presetId)
          )
            next.set(detection.presetId, detection)
        }
        return { detections: next, confirmed }
      })
    } catch (error) {
      logger.warn('Failed to refresh local agent installations', error as Error)
      if (request === detectionRequest.current) {
        setInventory(({ detections }) => ({ detections, confirmed: new Set<string>() }))
        if (manual) toast.error(getErrorMessage(error))
      }
    } finally {
      if (request === detectionRequest.current) {
        setDetecting(false)
        setInitialDetectionSettled(true)
      }
    }
  }, [])
  const invalidateDetections = useCallback(() => {
    detectionRequest.current++
  }, [])
  useEffect(() => {
    void refresh()
    return invalidateDetections
  }, [refresh, invalidateDetections])
  useIpcOn('binary.availability_changed', () => void refresh())
  useIpcOn('ai.claude_code.binary.changed', ({ phase }) => {
    if (phase === 'ready') void refresh()
  })
  const allAgents = [
    ...agents,
    ...(archivedAgents?.items ?? []).filter((a) => a.deletedAt && !agents.some((agent) => agent.id === a.id))
  ]
  const localAgents = allAgents.filter((a) => isBaseLocalAgent(a))
  const getPriority = (entry: { id: string; agent?: AgentEntity; preset?: LocalAgentPreset }) =>
    !entry.agent?.deletedAt && entry.agent?.localRuntime?.enabled
      ? 2
      : Number(
          entry.preset?.protocol === 'cursor' ||
            !!detections.get(entry.id)?.path ||
            !!entry.agent?.localRuntime?.executableOverride
        )
  const orderIndex = new Map(
    agentOrder.map((id, index) => [id === 'cli:deepseek-harness' || id === 'cli:openclaw' ? id.slice(4) : id, index])
  )
  const entries = [
    ...LOCAL_AGENT_PRESETS.filter((preset) => !preset.retired).map((preset) => {
      const agent = localAgents.find((a) => a.localRuntime?.presetId === preset.id)
      return { id: preset.id, name: presetDisplayName(preset, agent?.name), preset, agent }
    }),
    ...localAgents
      .filter((a) => !a.localRuntime?.presetId)
      .map((agent) => ({ id: agent.id, name: agent.name, preset: undefined, agent }))
  ].sort(
    (a, b) =>
      getPriority(b) - getPriority(a) ||
      (orderIndex.get(a.id) ?? agentOrder.length) - (orderIndex.get(b.id) ?? agentOrder.length) ||
      (DEFAULT_AGENT_ORDER.get(a.id) ?? DEFAULT_AGENT_ORDER.size) -
        (DEFAULT_AGENT_ORDER.get(b.id) ?? DEFAULT_AGENT_ORDER.size)
  )
  const listedEntries = entries.filter(({ preset, agent }) => preset || !agent?.deletedAt)
  const dragName = (id: string | number) => entries.find((entry) => entry.id === id)?.name ?? String(id)
  const selectedAgent = allAgents.find((a) => a.id === selected)
  const baseOwner =
    selectedAgent && !isBaseLocalAgent(selectedAgent)
      ? resolveBaseLocalRuntimeAgent(localAgents, selectedAgent.localRuntime)
      : undefined
  const effectiveSelected = baseOwner?.localRuntime?.presetId ?? baseOwner?.id ?? selected
  const entry = entries.find((e) => e.id === effectiveSelected || e.agent?.id === effectiveSelected)
  const sharedInstallEntry =
    entry?.preset && entry.preset.protocol !== 'cursor' && !entry.agent?.localRuntime?.executableOverride
      ? sharedInstallingAgents?.[entry.preset.id]
      : undefined
  const cliTool = entry?.preset ? getLocalAgentCliToolId(entry.preset.id) : undefined
  const syncRequestedSelection = useEffectEvent((id: string) => {
    if (id === selected || id === entry?.id || id === entry?.agent?.id) {
      // This route is explicit even if it matches the provisional or restored row.
      if (!committedSelection) setSelected(id)
      return
    }
    setPendingSelection(id)
  })
  useEffect(() => {
    if (requestedId) syncRequestedSelection(requestedId)
  }, [requestedId])
  // Restore from the live preference until the page commits a selection. Never write a
  // restored (possibly stale) cache value back to the preference queue on mount.
  const committedEntryId = committedSelection ? entry?.id : undefined
  const persistSelection = useEffectEvent((id: string) => {
    // The cache can still hold an older write while a different choice is queued.
    void setLastSelectedId(id).catch((error) => logger.warn('Failed to save selected local agent', error as Error))
  })
  useEffect(() => {
    if (selectedAgentPrefReady && committedEntryId) persistSelection(committedEntryId)
  }, [selectedAgentPrefReady, committedEntryId])
  // The persisted selection can outlive its entry (e.g. a custom agent deleted outside
  // this page); fall back to the user's top listed entry rather than render a blank
  // detail pane. Existence is judged against the listed entries, not the broad ones: an
  // archived custom agent is still resolvable by an explicit deep link (that path returns
  // above), but a stale persisted id must not keep the pane on it after it left the list.
  useEffect(() => {
    // A route-requested entry may load late; the page waits for it, so never reset it.
    // Archived agents resolve through their own query, so wait for both before concluding
    // a selection is stale.
    if (
      requestedId ||
      !selectedAgentPrefReady ||
      !agentOrderReady ||
      !initialDetectionSettled ||
      agentsLoading ||
      archivedAgentsLoading ||
      // Never swap the pane out from under an unsaved draft: an archive that arrives while the
      // editor is open would otherwise destroy the draft without the discard confirmation.
      draftDirty ||
      selected === 'custom-new'
    )
      return
    if (selectionExists(selected, listedEntries)) return
    const fallback = fallbackSelectedId(listedEntries)
    if (fallback) setSelected(fallback)
  }, [
    requestedId,
    selectedAgentPrefReady,
    agentOrderReady,
    initialDetectionSettled,
    agentsLoading,
    archivedAgentsLoading,
    draftDirty,
    entries,
    listedEntries,
    selected
  ])
  const currentEntryId = entry?.id
  const pendingEntryExists =
    pendingSelection !== undefined && (pendingSelection === 'custom-new' || selectionExists(pendingSelection, entries))
  useEffect(() => {
    // When no details are mounted there is no draft or busy state to guard,
    // and no child that can commit a valid row or route selection for us.
    if (
      pendingSelection &&
      (currentEntryId?.startsWith('cli:') || (!currentEntryId && selected !== 'custom-new' && pendingEntryExists))
    )
      navigateToSelection()
  }, [pendingSelection, currentEntryId, selected, pendingEntryExists, navigateToSelection])

  const archiveAgent = async (agent: AgentEntity) => {
    if (archivingAgent.current) return
    archivingAgent.current = true
    try {
      const confirmed = await popup.confirm({
        title: t('local_agents.disable_archive.title', { name: agent.name }),
        okText: t('common.archive')
      })
      if (!confirmed) return
      const result = await ipcApi.request('ai.agent.delete', { agentId: agent.id, deleteSessions: true })
      if (!result.deleted) {
        toast.error(t('common.error'))
        return
      }
      closeConversationTabs('agents', result.deletedSessionIds ?? [])
      if (entry?.id === agent.id) {
        setSelected(DEFAULT_SELECTED_AGENT_ID)
        setPendingSelection(undefined)
        void navigate({ to: routePath, search: { id: DEFAULT_SELECTED_AGENT_ID }, replace: true })
      }
      await Promise.allSettled([refetch(), refetchArchivedAgents()])
      toast.success(t('common.archived', { name: agent.name }))
    } catch (error) {
      toast.error(formatErrorMessage(error))
    } finally {
      archivingAgent.current = false
    }
  }

  return (
    <div data-ui="code.view" className="flex h-full min-h-0 w-full">
      <aside
        data-ui="code.navigation"
        className="flex h-full w-(--settings-width) min-w-(--settings-width) shrink-0 flex-col border-r-[0.5px] border-border">
        <div className="flex h-(--navbar-height) shrink-0 items-center px-2">
          <InputGroup className="h-8 rounded-lg bg-background shadow-none">
            <InputGroupAddon className="pl-2.5">
              <Search className="lucide-custom size-3.5 text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label={t('common.search')}
              placeholder={t('common.search')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="h-full min-w-0 px-1.5 text-[13px] md:text-[13px]"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setQuery('')
                }
              }}
            />
            <InputGroupAddon align="inline-end" className="gap-0">
              {query && (
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t('common.clear')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuery('')}>
                  <X className="lucide-custom size-3 text-muted-foreground" />
                </InputGroupButton>
              )}
              <DropdownMenu modal={false}>
                <Tooltip content={t('common.more')} asChild>
                  <DropdownMenuTrigger asChild>
                    <InputGroupButton size="icon-xs" className={workspaceToolClassName} aria-label={t('common.more')}>
                      <Ellipsis className="size-4" />
                    </InputGroupButton>
                  </DropdownMenuTrigger>
                </Tooltip>
                <DropdownMenuContent align="end" sideOffset={8} className="min-w-40">
                  <DropdownMenuItem
                    className="gap-2.5"
                    disabled={detecting}
                    aria-busy={detecting}
                    onSelect={() => void refresh(true)}>
                    <RefreshCw className={cn(detecting && 'animate-spin')} />
                    {t('local_agents.detect')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem
                    checked={autoUpdate}
                    aria-description={t('local_agents.auto_update_hint')}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(checked) => {
                      void setAutoUpdate(checked).catch((error) => {
                        toast.error(formatErrorMessage(error))
                      })
                    }}>
                    {t('local_agents.auto_update')}
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </InputGroupAddon>
          </InputGroup>
        </div>
        <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'space-y-1 px-1.5 pb-2' }}>
          {[2, 1, 0].map((priority) => {
            const items = listedEntries.filter((entry) => getPriority(entry) === priority)
            const visibleItems = items.filter((entry) => entry.name.toLowerCase().includes(query.toLowerCase()))
            if (!visibleItems.length) return null
            return (
              <ReorderableList
                key={priority}
                items={items}
                visibleItems={visibleItems}
                getId={(entry) => entry.id}
                dragHandle
                disabled={!!query || detecting}
                gap="0.25rem"
                restrictions={{ scrollableAncestor: true }}
                accessibility={{
                  screenReaderInstructions: { draggable: t('local_agents.drag.instructions') },
                  announcements: {
                    onDragStart: ({ activeId }) => t('local_agents.drag.picked_up', { name: dragName(activeId) }),
                    onDragOver: ({ activeId, overId }) =>
                      overId !== null
                        ? t('local_agents.drag.over', {
                            name: dragName(activeId),
                            over: dragName(overId)
                          })
                        : undefined,
                    onDragEnd: ({ activeId }) => t('local_agents.drag.dropped', { name: dragName(activeId) }),
                    onDragCancel: ({ activeId }) => t('local_agents.drag.cancelled', { name: dragName(activeId) })
                  }
                }}
                onReorder={async (nextItems) => {
                  const groupIds = new Set(items.map((item) => item.id))
                  let nextIndex = 0
                  const reordered = entries.map((entry) => (groupIds.has(entry.id) ? nextItems[nextIndex++] : entry))
                  await setAgentOrder(reordered.map((entry) => entry.id))
                }}
                onReorderError={() => toast.error(t('common.error'))}
                renderItem={(e, _index, { dragging, dragHandleProps }) => {
                  const enabled = !e.agent?.deletedAt && e.agent?.localRuntime?.enabled
                  const detection = detections.get(e.id)
                  const executableOverride = e.agent?.localRuntime?.executableOverride
                  const sdk = e.preset?.protocol === 'cursor'
                  const unavailable =
                    !sdk &&
                    !!detection &&
                    (confirmed.has(e.id) || !!detection.incompatiblePath) &&
                    (!detection.path || !!missingChatExecutable(detection, e.agent?.localRuntime)) &&
                    !executableOverride
                  const status = unavailable
                    ? t(detection.incompatiblePath ? 'local_agents.incompatible' : 'local_agents.not_installed')
                    : enabled
                      ? t('local_agents.enabled')
                      : executableOverride
                        ? t('settings.provider.not_checked')
                        : sdk
                          ? t('settings.dependencies.source.bundled')
                          : detection?.path
                            ? detection.source === 'bundled'
                              ? t('settings.dependencies.source.bundled')
                              : t('local_agents.detected')
                            : confirmed.has(e.id)
                              ? t('local_agents.not_installed')
                              : t('settings.provider.not_checked')
                  const tool = e.preset
                    ? getLocalAgentCliToolId(e.preset.id)
                    : CODE_CLI_TOOL_PRESETS.find((tool) => e.id === `cli:${tool.id}`)?.id
                  const menuItems = [...(getRowMenuItems?.(e.id, tool, e.name) ?? [])]
                  const agent = e.agent
                  if (!e.preset && agent && !agent.deletedAt) {
                    menuItems.push({
                      type: 'command',
                      id: `local-agent.delete.${agent.id}`,
                      label: t('common.delete'),
                      icon: <Trash2 size={14} />,
                      destructive: true,
                      run: () => void archiveAgent(agent)
                    })
                  }
                  const hasMenu = menuItems.length > 0
                  const menuOpen = openMenuId === e.id
                  const row = (
                    <div className={cn('group/row relative', dragging && 'opacity-65')}>
                      <Button
                        variant="ghost"
                        className={cn(
                          'h-8 w-full justify-between gap-0 rounded-lg border-0 py-0 pr-2.5 pl-3 text-left font-normal text-foreground shadow-none hover:bg-resource-list-row-hover hover:text-foreground focus-visible:bg-resource-list-row-hover aria-pressed:bg-resource-list-row-selected aria-pressed:font-medium aria-pressed:text-resource-list-row-selected-foreground',
                          hasMenu && 'pr-8'
                        )}
                        aria-pressed={entry?.id === e.id}
                        aria-label={e.id.startsWith('cli:') ? e.name : `${e.name} · ${status}`}
                        onClick={() => setPendingSelection(e.id)}>
                        <span className="flex min-w-0 flex-1 items-center gap-2.5">
                          <LocalAgentIcon
                            presetId={e.preset?.id}
                            cliId={e.id.startsWith('cli:') ? e.id.slice(4) : undefined}
                            size={26}
                            variant="card"
                          />
                          <span className="min-w-0 truncate text-[13px] leading-5">{e.name}</span>
                        </span>
                        {unavailable ? (
                          <OverflowTooltip content={status} asChild>
                            <span className="ml-1 max-w-[45%] shrink-0 truncate text-xs font-normal text-foreground-tertiary">
                              {status}
                            </span>
                          </OverflowTooltip>
                        ) : (
                          enabled &&
                          !hasMenu && (
                            <span aria-hidden className="mr-0.5 ml-1 size-1.5 shrink-0 rounded-full bg-success" />
                          )
                        )}
                      </Button>
                      {dragHandleProps && (
                        <Button
                          ref={dragHandleProps.ref}
                          variant="ghost"
                          size="icon-sm"
                          data-dragging={dragging ? 'true' : undefined}
                          className="absolute top-0 left-[3px] h-8 w-2.5 cursor-grab p-0 opacity-0 transition-opacity duration-150 group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:bg-transparent focus-visible:bg-muted focus-visible:opacity-100 focus-visible:ring-0 data-[dragging=true]:opacity-100"
                          aria-label={t('local_agents.drag.handle', { name: e.name })}>
                          <GripVertical className="lucide-custom size-4 w-2.5 text-muted-foreground" />
                        </Button>
                      )}
                      {hasMenu && (
                        <div className="absolute top-1/2 right-[7px] size-5 -translate-y-1/2">
                          {enabled && !unavailable && !menuOpen && (
                            <span
                              aria-hidden
                              className="pointer-events-none absolute top-1/2 right-1.5 size-1.5 -translate-y-1/2 rounded-full bg-success transition-opacity group-focus-within/row:opacity-0 group-hover/row:opacity-0"
                            />
                          )}
                          <CommandPopupMenu
                            location="resource.context"
                            target={{ resourceId: e.id }}
                            contributions={menuItems}
                            open={menuOpen}
                            onOpenChange={(open) =>
                              setOpenMenuId((current) => (open ? e.id : current === e.id ? undefined : current))
                            }
                            align="end"
                            contentClassName="w-fit min-w-32">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`${e.name} · ${t('common.more')}`}
                              aria-haspopup="menu"
                              aria-expanded={menuOpen}
                              className="size-5 rounded-md p-0 text-muted-foreground opacity-0 transition-[color,opacity,background-color] group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:bg-accent/40 hover:text-foreground focus-visible:bg-accent/40 focus-visible:text-foreground focus-visible:opacity-100 focus-visible:ring-0 aria-expanded:opacity-100">
                              <MoreVertical className="size-3.5" />
                            </Button>
                          </CommandPopupMenu>
                        </div>
                      )}
                    </div>
                  )
                  return hasMenu ? (
                    <CommandContextMenu
                      location="resource.context"
                      target={{ resourceId: e.id }}
                      contributions={menuItems}>
                      {row}
                    </CommandContextMenu>
                  ) : (
                    row
                  )
                }}
              />
            )
          })}
          {!listedEntries.some((e) => e.name.toLowerCase().includes(query.toLowerCase())) && (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">{t('common.no_results')}</p>
          )}
        </ScrollArea>
        <div className="shrink-0 border-t-[0.5px] border-border p-2">
          <Button
            variant="outline"
            size="sm"
            className="h-8 w-full gap-1.5 text-xs shadow-none"
            onClick={() => setPendingSelection('custom-new')}>
            <Plus className="size-3.5" />
            {t('local_agents.custom')}
          </Button>
        </div>
      </aside>
      <main data-ui="code.content" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {entry || selected === 'custom-new'
          ? renderDetails({
              installing: installingAgents.has(entry?.preset?.id ?? '') || sharedInstallEntry !== undefined,
              upgradeTargetVersion: installingAgents.get(entry?.preset?.id ?? '') ?? sharedInstallEntry?.targetVersion,
              onInstall: installAgent,
              cliConfigEntry: renderCliConfig?.(cliTool ?? entry?.preset?.id ?? '', setCliConfigDirty),
              pendingSelection:
                pendingSelection &&
                pendingSelection !== selected &&
                pendingSelection !== entry?.id &&
                pendingSelection !== entry?.agent?.id
                  ? pendingSelection
                  : undefined,
              onNavigate: navigateToSelection,
              onCancelNavigation: cancelNavigation,
              onAdvancedDirtyChange: setAdvancedDirty,
              draftDirty,
              preset: entry?.preset,
              agent: entry?.agent,
              detection: entry?.preset && detections.get(entry.preset.id),
              detectionStatus: entry?.preset
                ? detecting
                  ? 'loading'
                  : confirmed.has(entry.preset.id)
                    ? undefined
                    : 'unknown'
                : undefined,
              onRetryDetection: () => void refresh(true),
              onSaved: async (id, refreshInstallations = true) => {
                await Promise.all([refetch(), refetchArchivedAgents()])
                setPendingSelection(undefined)
                setSelected(id)
                void navigate({ to: routePath, search: { id }, replace: true })
                if (refreshInstallations) await refresh()
              }
            })
          : null}
      </main>
    </div>
  )
}

export function LocalAgentDetails({
  installing,
  upgradeTargetVersion,
  onInstall,
  cliConfigEntry,
  pendingSelection,
  onNavigate,
  onCancelNavigation,
  onAdvancedDirtyChange,
  draftDirty,
  preset,
  agent,
  detection,
  detectionStatus,
  onRetryDetection,
  onSaved,
  modelList,
  renderActions,
  children
}: {
  installing: boolean
  upgradeTargetVersion?: string
  onInstall: (presetId: string, targetVersion?: string, systemOnly?: boolean) => Promise<LocalAgentInstallResult>
  cliConfigEntry?: ReactNode
  pendingSelection?: string
  onNavigate: () => void
  onCancelNavigation: () => void
  onAdvancedDirtyChange?: (dirty: boolean) => void
  /** Any editor in this pane holds an unsaved draft: Advanced Settings or the CLI configuration. */
  draftDirty?: boolean
  preset?: LocalAgentPreset
  agent?: AgentEntity
  detection?: LocalAgentDetection
  detectionStatus?: 'loading' | 'unknown'
  onRetryDetection?: () => void
  onSaved: (id: string, refreshInstallations?: boolean) => Promise<void>
  modelList?: Omit<ComponentProps<typeof LocalAgentModelList>, 'scrollElement' | 'presetId'>
  renderActions?: (config: LocalAgentConfiguration, disabled: boolean) => ReactNode
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
  const invalidate = useInvalidateCache()
  const closeConversationTabs = useCloseConversationTabs()
  const tabs = useOptionalTabsContext()
  const currentTabId = useCurrentTabId()
  const isDetached = useWindowFrame().mode === 'window'
  const archived = !!agent?.deletedAt
  const displayName = preset ? presetDisplayName(preset, agent?.name) : (agent?.name ?? t('local_agents.custom'))
  const initial: LocalAgentConfiguration = agent?.localRuntime
    ? {
        ...LocalAgentConfigurationSchema.strip().parse(agent.localRuntime),
        enabled: !archived && agent.localRuntime.enabled
      }
    : { presetId: preset?.id, enabled: false, args: [], env: {} }
  const [busyAction, setBusyAction] = useState<
    'save' | 'check' | 'toggle' | 'uninstall' | 'confirm-uninstall' | 'model' | 'terminal'
  >()
  const missing = missingChatExecutable(detection, initial)
  const isAcp = isAcpLocalAgentProtocol(initial.presetId)
  const sdk = getLocalAgentProtocol(initial.presetId) === 'cursor'
  const available = sdk || (!!(detection?.path || initial.executableOverride) && !missing)
  const incompatiblePath = initial.executableOverride ? undefined : detection?.incompatiblePath
  const detectedPath = detection?.path ?? incompatiblePath
  const {
    catalog,
    freshCatalog,
    loading: modelsLoading,
    refreshError: modelsRefreshError,
    refresh: refreshModels,
    clearFresh: clearFreshCatalog
  } = useLocalAgentModelCatalog(
    preset?.id ?? agent?.id ?? 'custom-new',
    initial,
    !modelList && available && initial.enabled,
    agent
  )
  const modelSelection = useLocalAgentModelSelection(initial, catalog?.models ?? [], undefined, {
    profileEnv: agent?.configuration?.env_vars
  })
  const version = useLocalAgentVersion(sdk || initial.executableOverride ? undefined : preset?.id, detectedPath, {
    autoUpgrade: true
  })
  const provenanceTool =
    preset?.id === 'deepseek-harness' ? CodeCli.DEEPSEEK_HARNESS : preset?.id === 'hermes' ? CodeCli.HERMES : undefined
  const provenance = useRuntimeProvenance(provenanceTool, `${detection?.path ?? ''}|${version?.current ?? ''}`)
  const currentVersion = valid(version?.current)
  const latestVersion = valid(version?.latest)
  const updateVersion =
    upgradeTargetVersion ??
    (currentVersion && latestVersion && gt(latestVersion, currentVersion) ? latestVersion : undefined)
  const [openingChat, setOpeningChat] = useState(false)
  const installationUnknown = Boolean(preset && !sdk && !initial.executableOverride && (!detection || detectionStatus))
  const busy = installing || busyAction !== undefined || openingChat
  const chatDisabledReason = busy
    ? t('local_agents.chat_busy')
    : !agent || !initial.enabled
      ? t('local_agents.chat_requires_enabled')
      : undefined
  const modelSavingClass =
    busyAction === 'model' ? '[&_button:disabled]:pointer-events-auto [&_button:disabled]:opacity-100' : undefined
  const [result, setResult] = useState<{
    message?: string
    ok: boolean
    modelRefreshFailed?: boolean
    installRetry?: { targetVersion?: string; systemOnly?: boolean }
  }>({ ok: false })
  const clearResult = () => setResult(({ ok }) => ({ ok }))
  const showError = (message: string) => setResult({ ok: false, message })
  const [connection, setConnection] = useState<{ status: LocalAgentCheckResult['status']; peerVersion?: string }>()
  const [programHovered, setProgramHovered] = useState(false)
  const feedbackTimer = useRef({ connection, remaining: 4000 })
  useEffect(() => {
    if (feedbackTimer.current.connection !== connection) feedbackTimer.current = { connection, remaining: 4000 }
    if (connection?.status !== 'ready' || programHovered) return
    const started = Date.now()
    const timer = setTimeout(() => setConnection(undefined), feedbackTimer.current.remaining)
    return () => {
      clearTimeout(timer)
      feedbackTimer.current.remaining = Math.max(0, feedbackTimer.current.remaining - (Date.now() - started))
    }
  }, [connection, programHovered])
  const [editing, setEditing] = useState(!preset && !agent)
  const [terminalOpen, setTerminalOpen] = useState(false)
  useEffect(() => {
    // Advanced Settings shows the confirmation inside its own dialog. The CLI configuration editor
    // has no dialog in this pane, so hold the navigation and let the banner below ask instead.
    if (pendingSelection && !editing && !draftDirty && (!busy || installing)) onNavigate()
  }, [pendingSelection, editing, draftDirty, busy, installing, onNavigate])
  const openTerminal = async (options: { directory: string; terminal?: string }) => {
    if (busy) return false
    setBusyAction('terminal')
    try {
      if (preset?.terminalCli) {
        const detected = await ipcApi.request('ai.local_agents.detect', {})
        if (!detected.find((entry) => entry.presetId === preset.id)?.terminalPath) {
          if (
            !(await popup.confirm({
              title: `${preset.name} · ${t('code.terminal')}`,
              content: `${preset.terminalCli.executable}: ${t('code.not_installed')}`,
              okText: t('code.install')
            }))
          )
            return false
          const installed = await onInstall(preset.id)
          if (!installed.ok) {
            toast.error(
              [t(installErrorKeys[installed.reason], { manager: installed.manager ?? '' }), installed.detail]
                .filter(Boolean)
                .join('\n')
            )
            return false
          }
        }
      }
      const response = await ipcApi.request('ai.local_agents.open_terminal', {
        ...initial,
        ...options,
        ...(agent && { agentId: agent.id }),
        directory: AbsoluteFilePathSchema.parse(options.directory)
      })
      if (!response.success) toast.error(response.message ?? t('common.error'))
      return response.success
    } catch (error) {
      toast.error(getErrorMessage(error))
      return false
    } finally {
      setBusyAction(undefined)
    }
  }
  const terminalButton = preset?.terminalArgs && (
    <Tooltip content={t('local_agents.open_terminal')}>
      <Button
        variant="outline"
        size="sm"
        className="h-8 shrink-0 rounded-lg border-border-subtle text-xs shadow-none"
        aria-label={t('local_agents.open_terminal')}
        disabled={busy || (!available && !detection?.terminalPath)}
        onClick={() => setTerminalOpen(true)}>
        {busyAction === 'terminal' ? (
          <Loader2 className="lucide-custom size-3.5 animate-spin text-muted-foreground" />
        ) : (
          <SquareTerminal className="lucide-custom size-3.5 text-muted-foreground" />
        )}
        {t('code.terminal')}
      </Button>
    </Tooltip>
  )
  const openEditor = () => {
    if (archived && preset) return
    setConnection(undefined)
    clearResult()
    setEditing(true)
  }
  const closeEditor = () => {
    setEditing(false)
    clearResult()
    if (pendingSelection) onNavigate()
  }
  const persistLocalRuntime = (
    localRuntime: Partial<LocalAgentConfiguration> & { account?: LocalAgentAccount },
    name?: string
  ) =>
    agent
      ? ipcApi.request('ai.local_agents.update_settings', {
          agentId: agent.id,
          name,
          settings: localRuntime
        })
      : createAgentAndRefresh(
          {
            type: 'local',
            name: name ?? preset?.name ?? '',
            model: null,
            localRuntime: { ...initial, ...localRuntime }
          },
          async () => {}
        )
  const goToChat = async () => {
    if (busy || !agent || !initial.enabled) return
    if (!tabs || !currentTabId) {
      openRoute('/app/agents', { agentId: agent.id })
      return
    }
    setOpeningChat(true)
    try {
      const sessionId = await resolveAgentEntrySessionIdForAgent(agent.id)
      const app = getSidebarApp('agents')!
      const url = sessionId
        ? app.conversationRoute!.urlForKey(sessionId)
        : `/app/agents?agentId=${encodeURIComponent(agent.id)}`
      const keepDirectory = tabs.tabs.some((tab) => tab.id === currentTabId && tab.isPinned)
      if (keepDirectory && isDetached) {
        openRoute(url)
        return
      }
      const target =
        (sessionId && findConversationTab(tabs.tabs, { conversationType: 'agent', conversationId: sessionId })) ||
        tabs.tabs
          .filter((tab) => !tab.isPinned && tab.type === 'route' && tabBelongsToApp(app, tab.url))
          .sort((a, b) => (b.lastAccessTime ?? 0) - (a.lastAccessTime ?? 0))[0]
      if (target) {
        if (!target.isPinned && target.url !== url) tabs.updateTab(target.id, { url, title: agent.name })
        if (!keepDirectory) tabs.closeTabs([currentTabId], target.id)
        tabs.setActiveTab(target.id)
      } else if (keepDirectory) {
        tabs.openTab(url, { title: agent.name })
      } else {
        tabs.updateTab(currentTabId, { url, title: agent.name })
      }
    } catch (error) {
      toast.error(getErrorMessage(error))
    } finally {
      setOpeningChat(false)
    }
  }
  const checkError = (response: LocalAgentCheckResult) =>
    response.status === 'not-installed'
      ? t('local_agents.install_required')
      : [
          response.status === 'authentication-required'
            ? t('local_agents.login_required')
            : response.status === 'incompatible'
              ? t('local_agents.incompatible')
              : t('common.error'),
          response.error
        ]
          .filter(Boolean)
          .join('\n')
  const loadModels = async () => {
    if (busy) return
    clearResult()
    try {
      await refreshModels()
    } catch (error) {
      setResult({ ok: false, message: getErrorMessage(error), modelRefreshFailed: true })
    }
  }
  const selectModel = async (nativeModel?: string) => {
    if (busy || archived) return false
    setBusyAction('model')
    clearResult()
    try {
      const target = agent ?? (await persistLocalRuntime(initial))
      const updated = target && (await modelSelection.select(target, nativeModel))
      if (updated) await onSaved(updated.id, false)
      return !!updated
    } catch (error) {
      showError(getErrorMessage(error))
      return false
    } finally {
      setBusyAction(undefined)
    }
  }
  const install = async (targetVersion?: string, systemOnly?: boolean) => {
    if (!preset || busy) return
    clearResult()
    try {
      const response = await onInstall(preset.id, targetVersion, systemOnly)
      if (response.ok) setConnection(undefined)
      setResult({
        ok: response.ok,
        installRetry: response.ok ? undefined : { targetVersion, systemOnly },
        message: response.ok
          ? `${t(targetVersion ? 'code.upgrade_success' : 'local_agents.install_success')}\n${response.path}`
          : [t(installErrorKeys[response.reason], { manager: response.manager ?? '' }), response.detail]
              .filter(Boolean)
              .join('\n')
      })
    } catch (error) {
      showError(getErrorMessage(error))
    }
  }
  const uninstall = async () => {
    if (!preset || !detection?.path || busy) return
    const expectedPath = detection.path
    setBusyAction('confirm-uninstall')
    try {
      const components = await ipcApi.request('ai.local_agents.uninstall_components', {
        presetId: preset.id,
        expectedPath
      })
      if (!components.length) throw new Error(t('local_agents.uninstall_error.changed'))
      if (
        !(await popup.confirm({
          title: t('local_agents.uninstall_title', { name: preset.name }),
          content: (
            <div className="space-y-3">
              <p>{t('local_agents.uninstall_confirm')}</p>
              {components.map(({ executable, path }) => (
                <p key={executable} className="text-xs break-all text-muted-foreground">
                  <span className="font-medium">{executable}</span> · {path}
                </p>
              ))}
            </div>
          ),
          okText: t('local_agents.uninstall'),
          okButtonProps: { danger: true }
        }))
      )
        return
      clearResult()
      setBusyAction('uninstall')
      const response = await ipcApi.request('ai.local_agents.uninstall', {
        presetId: preset.id,
        expectedPath,
        expectedComponents: components
      })
      setResult({
        ok: response.ok,
        installRetry: response.ok ? undefined : result.installRetry,
        message: response.ok
          ? t('local_agents.uninstall_success')
          : [
              t(uninstallErrorKeys[response.reason]),
              response.removed?.length &&
                t('local_agents.uninstall_removed', { components: response.removed.join(', ') }),
              response.remaining?.length &&
                t('local_agents.uninstall_remaining', { components: response.remaining.join(', ') }),
              response.detail
            ]
              .filter(Boolean)
              .join('\n')
      })
    } catch (error) {
      setResult({ ok: false, message: getErrorMessage(error), installRetry: result.installRetry })
    } finally {
      setBusyAction(undefined)
    }
  }
  const check = async () => {
    if (busy) return
    setBusyAction('check')
    setConnection(undefined)
    clearResult()
    try {
      const response = await ipcApi.request('ai.local_agents.check', {
        ...initial,
        ...(agent && { agentId: agent.id })
      })
      setConnection({ status: response.status, peerVersion: response.protocolInfo?.agent?.version })
      setResult({ ok: response.ok, message: response.ok ? undefined : checkError(response) })
    } catch (error) {
      setConnection({ status: 'failed' })
      showError(getErrorMessage(error))
    } finally {
      setBusyAction(undefined)
    }
  }
  const save = async (localRuntime: Partial<LocalAgentConfiguration>, savedName: string, action: 'save' | 'toggle') => {
    if (busy) return false
    setBusyAction(action)
    clearResult()
    try {
      if (!savedName) throw new Error(t('local_agents.name_required'))
      const configuration = { ...initial, ...localRuntime }
      if (initial.enabled && !configuration.enabled && agent) {
        if (
          !(await popup.confirm({
            title: t('local_agents.disable_archive.title', { name: displayName }),
            content: t('local_agents.disable_archive.description'),
            okText: t('local_agents.disable_archive.confirm')
          }))
        )
          return false
        const response = await ipcApi.request('ai.agent.delete', { agentId: agent.id, deleteSessions: true })
        closeConversationTabs('agents', response.deletedSessionIds ?? [])
        const refreshResults = await Promise.allSettled([
          invalidate([
            '/agents',
            `/agents/${agent.id}`,
            '/agent-sessions',
            '/agent-workspaces',
            '/agent-channels',
            '/pins'
          ]),
          onSaved(agent.id, false)
        ])
        for (const result of refreshResults) {
          if (result.status === 'rejected')
            logger.warn('Failed to refresh archived Agent', { agentId: agent.id, error: result.reason })
        }
        try {
          const webUiId = LOCAL_AGENT_WEB_UI_IDS.find((id) => id === configuration.presetId)
          if (webUiId) await ipcApi.request('ai.local_agents.web_stop', { presetId: webUiId })
          else if (configuration.presetId === 'codebuddy-code') await ipcApi.request('ai.codebuddy_web.stop')
          else if (configuration.presetId === 'hermes') {
            const stopped = await ipcApi.request('hermes_dashboard.stop')
            if (!stopped.success) throw new Error(stopped.message)
          } else if (configuration.presetId === 'openclaw') {
            const stopped = await ipcApi.request('openclaw.stop_gateway')
            if (!stopped.success) throw new Error(stopped.message)
          } else if (configuration.presetId === 'deepseek-harness') {
            const stopped = await ipcApi.request('deepseek_harness.stop')
            if (!stopped.success) throw new Error(stopped.message)
          }
        } catch (error) {
          logger.warn('Failed to stop disabled Agent WebUI', { presetId: configuration.presetId, error })
          showError(t('code.web_ui.stop_failed'))
          return false
        }
        toast.success(t('common.archived', { name: displayName }))
        return true
      }
      if (configuration.enabled || (!preset && !agent)) {
        const response = await ipcApi.request('ai.local_agents.check', {
          ...configuration,
          ...(agent && { agentId: agent.id })
        })
        if (!response.ok) {
          setConnection({ status: response.status })
          showError(checkError(response))
          return false
        }
      }
      const restored =
        archived && configuration.enabled && agent
          ? await ipcApi.request('ai.agent.restore', {
              agentId: agent.id,
              ...(action === 'save'
                ? {
                    launchSettings: LocalAgentLaunchSettingsSchema.parse({
                      executableOverride: configuration.executableOverride,
                      args: configuration.args,
                      env: configuration.env
                    })
                  }
                : {})
            })
          : undefined
      const updated = restored?.localRuntime?.enabled ? restored : await persistLocalRuntime(localRuntime, savedName)
      if (updated) {
        await onSaved(updated.id)
        toast.success(t('common.saved'))
      }
      return !!updated
    } catch (error) {
      showError(formatErrorMessage(error))
      return false
    } finally {
      setBusyAction(undefined)
    }
  }
  const feedbackMessage = result.message
  const classifiedError = feedbackMessage ? classifyLocalAgentError(feedbackMessage) : undefined
  const executablePath = initial.executableOverride ?? detectedPath ?? preset?.executable ?? ''
  const splitIndex = Math.max(0, executablePath.lastIndexOf('/'), executablePath.lastIndexOf('\\'))
  const needsAuthentication = !result.ok && classifiedError?.kind === 'authentication'
  const installRetry = result.installRetry
  const feedback = feedbackMessage && (
    <div
      role="status"
      className={cn(
        'flex items-start gap-2 rounded-lg border p-3 text-xs',
        result.ok
          ? 'border-success-border bg-success-subtle text-success-subtle-foreground'
          : needsAuthentication
            ? 'border-border-subtle bg-background-subtle text-muted-foreground'
            : 'border-error-border bg-error-subtle text-error-subtle-foreground'
      )}>
      {result.ok ? <CheckCircle2 className="size-4 shrink-0" /> : <CircleAlert className="size-4 shrink-0" />}
      <p className="min-w-0 break-words whitespace-pre-wrap">
        {result.modelRefreshFailed && !needsAuthentication && (
          <span className="block">{t('settings.models.manage.sync_pull_failed')}</span>
        )}
        {classifiedError?.kind === 'authentication'
          ? t('local_agents.sign_in_required')
          : classifiedError?.kind === 'region'
            ? t('local_agents.auth_region_unavailable')
            : classifiedError?.message}
      </p>
      {(available || incompatiblePath) && installRetry && (
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void install(installRetry.targetVersion, installRetry.systemOnly)}>
            {t('common.retry')}
          </Button>
          {detection?.path && detection.source !== 'bundled' && !initial.executableOverride && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void uninstall()}>
              {t('local_agents.uninstall')}
            </Button>
          )}
        </div>
      )}
      {!result.ok &&
        !installRetry &&
        !initial.executableOverride &&
        detection?.source === 'mise' &&
        (connection?.status === 'incompatible' ||
          (connection?.status === 'failed' && classifiedError?.kind === 'unknown')) && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void install(undefined, true)}>
            {t('code.install')}
          </Button>
        )}
    </div>
  )
  const displayVersion = initial.executableOverride ? connection?.peerVersion : (version?.current ?? detection?.version)
  return (
    <>
      {preset?.terminalArgs && (
        <LocalAgentTerminalDialog
          open={terminalOpen}
          preset={preset}
          name={displayName}
          onClose={() => setTerminalOpen(false)}
          onLaunch={openTerminal}
        />
      )}
      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden', modelSavingClass)}>
        {pendingSelection && !editing && draftDirty && (
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2" role="alert">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t('agent.preview_pane.edit.leave.title')}</p>
            <Button variant="outline" size="sm" onClick={onCancelNavigation}>
              {t('common.cancel')}
            </Button>
            <Button variant="destructive" size="sm" onClick={onNavigate}>
              {t('agent.preview_pane.edit.discard')}
            </Button>
          </div>
        )}
        <div className={modelSettingsDetailClasses.headerPad}>
          <div className={cn(modelSettingsDetailClasses.headerContentMaxWidth, 'flex min-h-7 items-center gap-3')}>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <LocalAgentIcon presetId={preset?.id} size={26} variant="card" />
              <h1 className="truncate text-sm leading-5 font-medium text-foreground">
                {preset ? (
                  <a
                    className="text-inherit no-underline focus-visible:underline focus-visible:outline-hidden"
                    href={preset.helpUrl}
                    onClick={openExternalWebsiteFromLink}
                    onAuxClick={openExternalWebsiteFromLink}>
                    {displayName}
                  </a>
                ) : (
                  displayName
                )}
              </h1>
              <div className="flex min-w-0 items-center gap-1.5">
                {displayVersion && (
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {displayVersion.startsWith('v') ? displayVersion : `v${displayVersion}`}
                  </span>
                )}
                {updateVersion && (
                  <AgentUpgradeControl
                    latestVersion={updateVersion}
                    upgrading={upgradeTargetVersion !== undefined}
                    disabled={busy}
                    upgradeHint={version?.upgradeHint}
                    onUpgrade={
                      version?.canUpgrade || upgradeTargetVersion !== undefined
                        ? () => void install(version?.latest)
                        : undefined
                    }
                  />
                )}
              </div>
              <div className="flex max-w-full flex-wrap items-center gap-1.5">
                {cliConfigEntry}
                <Tooltip content={t('common.advanced_settings')} asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={workspaceToolClassName}
                    aria-label={t('common.advanced_settings')}
                    disabled={busy || (archived && !!preset)}
                    onClick={openEditor}>
                    <Settings2 className="size-3.5" aria-hidden />
                  </Button>
                </Tooltip>
                <Button
                  asChild
                  variant="link"
                  size="sm"
                  className="px-1 text-muted-foreground hover:text-foreground focus-visible:text-foreground">
                  <a
                    href={LOCAL_AGENTS_FEEDBACK_ISSUE_URL}
                    onClick={openExternalWebsiteFromLink}
                    onAuxClick={openExternalWebsiteFromLink}>
                    {t('settings.about.feedback.button')}
                    <ArrowUpRight className="size-3" aria-hidden />
                  </a>
                </Button>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {busyAction === 'toggle' && (
                <Loader2 className="lucide-custom size-3.5 animate-spin text-muted-foreground" />
              )}
              <Switch
                aria-label={t('local_agents.enable')}
                checked={initial.enabled}
                disabled={busy || (!preset && !agent) || (!initial.enabled && !available)}
                onCheckedChange={(enabled) => void save({ enabled }, agent?.name ?? preset?.name ?? '', 'toggle')}
              />
            </div>
          </div>
        </div>
        <ScrollArea
          className="min-h-0 flex-1"
          contentProps={{
            className: cn(modelSettingsDetailClasses.scrollViewport, 'flex min-h-full flex-col gap-2.5 pb-2.5')
          }}
          viewportProps={{ ref: setScrollElement }}>
          <div className={cn(modelSettingsDetailClasses.sectionStack, 'min-h-0 shrink-0')}>
            {provenance && available && <RuntimeProvenanceDetails provenance={provenance} />}
            <div className="flex flex-wrap items-center gap-2">
              {(sdk || initial.executableOverride || detectedPath || preset?.executable) && (
                <InputGroup
                  aria-label={sdk ? undefined : t('local_agents.installation_location')}
                  onMouseEnter={() => setProgramHovered(true)}
                  onMouseLeave={() => setProgramHovered(false)}
                  className={cn(
                    'h-8 min-w-[min(100%,12rem)] flex-1 rounded-lg border-border-subtle bg-muted/30 shadow-none transition-colors motion-reduce:transition-none',
                    connection?.status === 'ready' && 'border-success-border bg-success-subtle',
                    connection?.status === 'authentication-required' && 'border-warning-border bg-warning-subtle',
                    connection &&
                      !['ready', 'authentication-required'].includes(connection.status) &&
                      'border-error-border bg-error-subtle'
                  )}>
                  {sdk ? (
                    <span className="min-w-0 flex-1 truncate px-2.5 font-mono text-xs">@cursor/sdk</span>
                  ) : (
                    <Tooltip content={executablePath} asChild>
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={openEditor}
                        aria-label={t('local_agents.installation_location')}
                        className="h-full min-w-0 flex-1 justify-start rounded-lg px-2.5 text-left font-normal hover:bg-transparent">
                        <span dir="ltr" className="flex min-w-0 font-mono text-xs text-foreground">
                          <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">
                            {executablePath.slice(0, splitIndex)}
                          </span>
                          <span className="max-w-full shrink-0 overflow-hidden text-ellipsis whitespace-pre">
                            {executablePath.slice(splitIndex)}
                          </span>
                        </span>
                      </Button>
                    </Tooltip>
                  )}
                  <InputGroupAddon align="inline-end" className="shrink-0 gap-1 py-0 pr-1">
                    <span
                      role="status"
                      aria-live="polite"
                      className="flex items-center gap-1 text-xs whitespace-nowrap">
                      {connection ? (
                        <span
                          className={cn(
                            'flex items-center gap-1',
                            connection.status === 'ready'
                              ? 'text-success-subtle-foreground'
                              : connection.status === 'authentication-required'
                                ? 'text-warning-subtle-foreground'
                                : 'text-error-subtle-foreground'
                          )}>
                          {connection.status === 'ready' ? (
                            <CheckCircle2 className="lucide-custom size-3" />
                          ) : (
                            <CircleAlert className="lucide-custom size-3" />
                          )}
                          {connection.status === 'ready'
                            ? t('agent.channels.connected')
                            : connection.status === 'authentication-required'
                              ? t('local_agents.login_required')
                              : t('local_agents.check_failed')}
                          {connection.status === 'ready' &&
                            connection.peerVersion &&
                            ` · ${/^\d/.test(connection.peerVersion) ? `v${connection.peerVersion}` : connection.peerVersion}`}
                        </span>
                      ) : (
                        <Badge variant="secondary" className="px-1.5 py-0 text-xs text-muted-foreground">
                          {initial.executableOverride
                            ? t('settings.provider.not_checked')
                            : installationUnknown && detectionStatus
                              ? t(detectionStatus === 'loading' ? 'common.loading' : 'common.unknown')
                              : missing
                                ? `${missing} · ${t('local_agents.not_installed')}`
                                : sdk
                                  ? t('settings.dependencies.source.bundled')
                                  : detection?.path
                                    ? detection.source === 'bundled'
                                      ? t('settings.dependencies.source.bundled')
                                      : t('local_agents.detected')
                                    : incompatiblePath
                                      ? t('local_agents.incompatible')
                                      : installationUnknown
                                        ? t('settings.provider.not_checked')
                                        : t('local_agents.not_installed')}
                        </Badge>
                      )}
                    </span>
                    {available && (
                      <Tooltip content={t('local_agents.check')}>
                        <InputGroupButton
                          size="icon-xs"
                          aria-label={t('local_agents.check')}
                          disabled={busy || (!preset && !agent)}
                          onClick={() => void check()}>
                          {busyAction === 'check' ? (
                            <Loader2 className="lucide-custom size-3.5 animate-spin text-muted-foreground" />
                          ) : (
                            <PlugZap className="lucide-custom size-3.5 text-muted-foreground" />
                          )}
                        </InputGroupButton>
                      </Tooltip>
                    )}
                  </InputGroupAddon>
                </InputGroup>
              )}
              <div className="flex flex-wrap items-center gap-2 empty:hidden">
                {installationUnknown && detectionStatus === 'unknown' && onRetryDetection && (
                  <Button type="button" variant="outline" size="sm" onClick={onRetryDetection}>
                    {t('common.retry')}
                  </Button>
                )}
                {!available && detection?.terminalPath && terminalButton}
                {available ? (
                  <>
                    {preset?.credentialScope !== 'provider' && (sdk || isAcp || preset?.loginArgs) && (
                      <LocalAgentLogin
                        config={initial}
                        agent={agent}
                        authMethods={isAcp ? (freshCatalog?.authMethods ?? catalog?.authMethods) : []}
                        modelsLoading={modelsLoading}
                        freshCatalog={freshCatalog}
                        authenticationError={modelsRefreshError ?? (freshCatalog ? undefined : result.message)}
                        onRefresh={refreshModels}
                        available={available}
                        autoProbe={initial.enabled}
                        disabled={busy || archived}
                        helpUrl={preset?.helpUrl}
                        onConfigureCredentials={preset?.credentialEnvironment?.length ? openEditor : undefined}
                        canLogout={isAcp ? Boolean(freshCatalog?.logout ?? catalog?.logout) : false}
                        onLogout={
                          isAcp
                            ? async () => {
                                await ipcApi.request('ai.local_agents.logout', {
                                  ...initial,
                                  ...(agent && { agentId: agent.id })
                                })
                                setConnection(undefined)
                                clearResult()
                                clearFreshCatalog()
                                if (agent) await onSaved(agent.id)
                                toast.success(t('local_agents.signed_out'))
                              }
                            : undefined
                        }
                        onTerminalMethodLogin={
                          isAcp
                            ? async (methodId) => {
                                const response = await ipcApi.request('ai.local_agents.open_terminal', {
                                  ...initial,
                                  ...(agent && { agentId: agent.id }),
                                  login: { kind: 'terminal-method', methodId }
                                })
                                if (!response.success) throw new Error(response.message ?? t('common.error'))
                              }
                            : undefined
                        }
                        onTerminalLogin={
                          preset?.loginArgs || preset?.cliLogin?.some((option) => option.kind === 'terminal')
                            ? async (target) => {
                                const response = await ipcApi.request('ai.local_agents.open_terminal', {
                                  ...initial,
                                  ...(agent && { agentId: agent.id }),
                                  login:
                                    typeof target === 'object'
                                      ? { kind: 'cli-option', optionId: target.optionId }
                                      : target
                                        ? { kind: 'provider', provider: target }
                                        : { kind: 'default' }
                                })
                                if (!response.success) throw new Error(response.message ?? t('common.error'))
                              }
                            : undefined
                        }
                        onAuthenticated={async (localRuntime, account) => {
                          setConnection(undefined)
                          clearResult()
                          if (agent) {
                            await onSaved(agent.id)
                            void loadModels()
                          } else if (account || JSON.stringify(localRuntime.env) !== JSON.stringify(initial.env)) {
                            const updated = await persistLocalRuntime({ env: localRuntime.env, account })
                            if (!updated) throw new Error(t('common.error'))
                            await onSaved(updated.id)
                          } else void loadModels()
                          toast.success(t('local_agents.signed_in'))
                        }}
                      />
                    )}
                    {renderActions?.(initial, busy)}
                    <LocalAgentWebUiActions config={initial} agentId={agent?.id} disabled={busy || !available} />
                    {terminalButton}
                    <Tooltip content={chatDisabledReason} asChild>
                      <span className="inline-flex" tabIndex={chatDisabledReason ? 0 : undefined}>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 shrink-0 rounded-lg border-border-subtle text-xs shadow-none"
                          disabled={!!chatDisabledReason}
                          onClick={() => void goToChat()}>
                          <MessageSquare className="lucide-custom size-3.5 text-muted-foreground" />
                          {t('title.chat')}
                        </Button>
                      </span>
                    </Tooltip>
                  </>
                ) : incompatiblePath ? null : preset && !installationUnknown ? (
                  <Button
                    size="sm"
                    className="h-8 shrink-0 rounded-lg border border-transparent text-xs shadow-none"
                    disabled={busy}
                    onClick={() => void install()}>
                    {installing ? (
                      <Loader2 className="lucide-custom size-3.5 animate-spin text-muted-foreground" />
                    ) : (
                      <Download className="size-3.5" />
                    )}
                    {t(installing ? 'local_agents.installing' : 'code.install')}
                  </Button>
                ) : !agent ? (
                  <Button size="sm" onClick={openEditor}>
                    {t('common.settings')}
                  </Button>
                ) : null}
              </div>
            </div>
            {!editing && feedback}
            {modelList ? (
              <LocalAgentModelList
                {...modelList}
                presetId={preset?.id}
                scrollElement={scrollElement}
                disabled={busy || archived || modelList.disabled}
              />
            ) : (
              (preset || agent) && (
                <LocalAgentModelList
                  models={modelSelection.models}
                  followCliLabel={modelSelection.followCliLabel}
                  sourceRestrictions={modelSelection.sourceRestrictions}
                  presetId={preset?.id}
                  scrollElement={scrollElement}
                  value={modelSelection.value}
                  disabled={busy || archived}
                  loading={modelsLoading}
                  loaded={!!catalog}
                  loadDisabled={!available}
                  onLoad={loadModels}
                  onSelect={selectModel}
                />
              )
            )}
          </div>
        </ScrollArea>
      </div>
      {children}
      {editing && (
        <LocalAgentAdvancedSettings
          config={initial}
          name={preset ? displayName : (agent?.name ?? '')}
          preset={preset}
          detection={detection}
          hasAgent={!!agent}
          restoring={archived}
          busyAction={installing ? 'install' : busyAction}
          pendingSelection={pendingSelection}
          onDirtyChange={onAdvancedDirtyChange}
          feedback={feedback}
          onClose={closeEditor}
          onCancelNavigation={onCancelNavigation}
          onChange={clearResult}
          onError={showError}
          onUninstall={uninstall}
          onSave={(localRuntime, name) =>
            save(archived ? { ...localRuntime, enabled: true } : localRuntime, name, 'save')
          }
        />
      )}
    </>
  )
}
