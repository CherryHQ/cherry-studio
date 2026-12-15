import { Icon } from '@iconify/react'
import { Bot, FolderOpen, Globe, LayoutGrid, LoaderCircle, Plus, TerminalSquare, TriangleAlert } from 'lucide-react'
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import {
  getArtifactPaneSelectionPath,
  type ArtifactPaneFileSelection
} from '@renderer/components/chat/panes/ArtifactPane'
import { getPathBasename } from '@renderer/components/chat/panes/artifactPanePath'
import {
  RightPanelHeaderControls,
  useRightPanelActions,
  useRightPanelState
} from '@renderer/components/chat/panes/Shell'
import { useArtifactPaneMenus } from '@renderer/components/chat/panes/useArtifactPaneMenus'
import { buildTabCloseMenuItems, RightPaneTabs, type RightPaneTab } from '@renderer/components/RightPaneTabs'
import { useTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import { useSessionBrowserTabMenu } from '@renderer/components/useSessionBrowserTabMenu'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { ipcApi } from '@renderer/ipc'
import { agentBrowserRuntimeService as browser } from '@renderer/services/AgentBrowserRuntimeService'
import { getFileIconName } from '@renderer/utils/fileIconName'
import type { WorkspaceUsageRecord } from '@shared/types/workspaceUsage'

export interface HeaderMoreMenuContribution {
  readonly label?: string
  readonly items: ReactNode
  readonly onCloseAutoFocus?: (event: Event) => void
}

export const HeaderSlotContext = createContext<{
  prefix: string
  element: HTMLDivElement | null
  setElement: (node: HTMLDivElement | null) => void
  registerMoreMenu: (id: string, getter: () => HeaderMoreMenuContribution | null) => void
  unregisterMoreMenu: (id: string) => void
  getActiveMoreMenu: () => HeaderMoreMenuContribution | null
} | null>(null)
export function AgentResourceHeaderProvider({ children }: { children: ReactNode }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const prefix = useId()
  const moreMenusRef = useRef(new Map<string, () => HeaderMoreMenuContribution | null>())
  const activeIdsRef = useRef<string[]>([])
  const [activeMenuId, setActiveMenuId] = useState<string | null>(null)

  const registerMoreMenu = useCallback((id: string, getter: () => HeaderMoreMenuContribution | null) => {
    moreMenusRef.current.set(id, getter)
    if (!activeIdsRef.current.includes(id)) {
      activeIdsRef.current = [...activeIdsRef.current, id]
    }
    setActiveMenuId(activeIdsRef.current.at(-1) ?? null)
  }, [])

  const unregisterMoreMenu = useCallback((id: string) => {
    moreMenusRef.current.delete(id)
    if (activeIdsRef.current.includes(id)) {
      activeIdsRef.current = activeIdsRef.current.filter((item) => item !== id)
    }
    setActiveMenuId(activeIdsRef.current.at(-1) ?? null)
  }, [])

  const getActiveMoreMenu = useCallback(() => {
    if (!activeMenuId) return null
    const direct = moreMenusRef.current.get(activeMenuId)?.()
    if (direct) return direct
    for (let i = activeIdsRef.current.length - 1; i >= 0; i -= 1) {
      const contribution = moreMenusRef.current.get(activeIdsRef.current[i])?.()
      if (contribution) return contribution
    }
    return null
  }, [activeMenuId])

  const value = useMemo(
    () => ({ prefix, element, setElement, registerMoreMenu, unregisterMoreMenu, getActiveMoreMenu }),
    [element, getActiveMoreMenu, prefix, registerMoreMenu, unregisterMoreMenu]
  )

  return <HeaderSlotContext value={value}>{children}</HeaderSlotContext>
}
export function useResourceTabPrefix() {
  const slot = use(HeaderSlotContext)
  const fallback = useId()
  return slot?.prefix ?? fallback
}

export function AgentResourceHeaderControls({
  children,
  panelId,
  active
}: {
  children: ReactNode
  panelId?: 'files' | 'terminal'
  active?: boolean
}) {
  const slot = use(HeaderSlotContext)
  const panel = useRightPanelState()
  const isVisible = active !== undefined ? active : Boolean(panelId && panel.activePanelId === panelId)
  return slot?.element && isVisible ? createPortal(children, slot.element) : null
}

/** Registers active-tab dropdown menu items with the owning group's Workbench More menu. */
export function AgentResourceHeaderMenu({
  active = true,
  label,
  onCloseAutoFocus,
  children
}: {
  readonly active?: boolean
  readonly label?: string
  readonly onCloseAutoFocus?: (event: Event) => void
  readonly children: ReactNode
}) {
  const slot = use(HeaderSlotContext)
  const id = useId()
  const contributionRef = useRef<HeaderMoreMenuContribution | null>(null)

  useLayoutEffect(() => {
    contributionRef.current = active ? { label, items: children, onCloseAutoFocus } : null
  })

  const registerMoreMenu = slot?.registerMoreMenu
  const unregisterMoreMenu = slot?.unregisterMoreMenu

  useEffect(() => {
    if (!active || !registerMoreMenu || !unregisterMoreMenu) return
    registerMoreMenu(id, () => contributionRef.current)
    return () => unregisterMoreMenu(id)
  }, [active, id, registerMoreMenu, unregisterMoreMenu])

  return null
}

type ResourceTab = RightPaneTab &
  (
    | { kind: 'file-browser' }
    | { kind: 'file'; file: ArtifactPaneFileSelection }
    | { kind: 'browser'; id: string }
    | { kind: 'terminal'; id: string }
    | { kind: 'cleanup'; record: WorkspaceUsageRecord }
  )
const fileKey = (file: ArtifactPaneFileSelection) =>
  `file:${JSON.stringify([file.workspacePath, file.filePath, file.previewType ?? 'artifact', Boolean(file.readOnly)])}`

export function AgentResourceTabs({
  files,
  selectedFile,
  dirty,
  activateFile,
  closeFile,
  attachPathToContext,
  workspacePath,
  browserEnabled: browserEnabledProp,
  onOpenAllTools,
  onNotifyToolActivated,
  leadingControls,
  trailingControls
}: {
  workspacePath?: string
  attachPathToContext?: (path: string, kind: 'file' | 'directory', name?: string) => void
  files: ArtifactPaneFileSelection[]
  selectedFile: ArtifactPaneFileSelection | null
  dirty: boolean
  activateFile: (file: ArtifactPaneFileSelection) => void
  closeFile: (file: ArtifactPaneFileSelection) => boolean | Promise<boolean>
  browserEnabled?: boolean
  onOpenAllTools?: () => void
  onNotifyToolActivated?: (toolId: string) => void
  leadingControls?: ReactNode
  trailingControls?: ReactNode
}) {
  const { t } = useTranslation()
  const terminal = useTerminalResources()
  const panel = useRightPanelState()
  const actions = useRightPanelActions()
  const slot = use(HeaderSlotContext)
  const prefix = useResourceTabPrefix()
  const [menuOpen, setMenuOpen] = useState(false)
  const [closingBatch, setClosingBatch] = useState(false)
  const batchRunning = useRef(false)
  const currentSession = useRef<string | null>(terminal.sessionId)
  useEffect(() => {
    currentSession.current = terminal.sessionId
    return () => {
      currentSession.current = null
    }
  }, [terminal.sessionId])
  const [pendingClose, setPendingClose] = useState<{
    key: string
    kind: ResourceTab['kind']
    next: string | null
    keyboard: boolean
  } | null>(null)
  const [browserControlEnabled] = usePreference('app.browser.agent_control.enabled')
  const browserEnabled =
    browserEnabledProp === undefined ? browserControlEnabled : browserEnabledProp && browserControlEnabled
  const pages = useSyncExternalStore(browser.subscribe, () => browser.getPages(terminal.sessionId))
  const page = useSyncExternalStore(browser.subscribe, () => browser.get(terminal.sessionId))
  const cleanup = useSWR(menuOpen ? 'terminal-cleanup-list' : null, () => ipcApi.request('terminal.cleanup.list', {}))
  const warning = terminal.cleanupWarning
  const setTabs = terminal.setTabs
  const filesActive = panel.activePanelId === 'files' && panel.presentationOpen
  useEffect(() => {
    if (closingBatch || !filesActive || files.length) return
    setTabs((current) => (current.fileBrowserOpen ? current : { ...current, fileBrowserOpen: true }))
  }, [filesActive, files.length, terminal.sessionId, setTabs, closingBatch])
  const all: ResourceTab[] = [
    ...(!files.length && terminal.tabs.fileBrowserOpen
      ? [
          {
            kind: 'file-browser',
            key: 'files',
            title: t('agent.right_pane.tabs.files'),
            path: t('agent.right_pane.tabs.files'),
            icon: <FolderOpen className="size-3.5 shrink-0" aria-hidden />
          } satisfies ResourceTab
        ]
      : []),
    ...files.map(
      (file): ResourceTab => ({
        kind: 'file',
        file,
        key: fileKey(file),
        title: file.displayName ?? getPathBasename(file.filePath),
        path: getArtifactPaneSelectionPath(file),
        icon: <Icon icon={getFileIconName(file.filePath)} className="size-3.5 shrink-0" aria-hidden />
      })
    ),
    ...pages.map(
      (item): ResourceTab => ({
        kind: 'browser',
        id: item.pageId,
        key: `browser:${item.pageId}`,
        title: item.title || (item.url === 'about:blank' ? t('agent.resources.new_web_page') : item.url),
        path: item.url,
        icon: item.loading ? (
          <LoaderCircle className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        ) : (
          <Globe className="size-3.5 shrink-0" aria-hidden />
        ),
        status: item.executing ? (
          <Bot className="size-3.5 shrink-0 text-primary" aria-label={t('terminal.agent_active')} />
        ) : undefined
      })
    ),
    ...terminal.tabs.terminals
      .filter((item) => !terminal.tabs.hiddenTerminalIds.includes(item.id))
      .map((item): ResourceTab => {
        const resource = terminal.resources.find((resource) => resource.id === item.id)
        const unconfirmed = resource?.cleanup === 'unconfirmed' || resource?.process.kind === 'lost'
        const agent = resource?.control.kind === 'agent'
        const title =
          (resource?.process.kind === 'running' && resource.shellFacts?.kind === 'program'
            ? resource.shellFacts.command?.replace(/\s+/gu, ' ').trim()
            : null) || item.title
        const closing = terminal.closingIds.includes(item.id)
        return {
          kind: 'terminal',
          id: item.id,
          key: `terminal:${item.id}`,
          title,
          path: title,
          icon: <TerminalSquare className="size-3.5 shrink-0" aria-hidden />,
          status: closing ? (
            <span role="status" className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
              <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
              {t('terminal.closing')}
            </span>
          ) : unconfirmed ? (
            <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-label={t('terminal.cleanup.unconfirmed')} />
          ) : agent ? (
            <span className="flex shrink-0 items-center gap-1 text-xs text-primary">
              <Bot className="size-3" aria-hidden />
              {t(
                resource?.process.kind === 'running' &&
                  (resource.kind === 'pipe' || resource.shellFacts?.kind === 'program')
                  ? 'terminal.agent_active'
                  : 'terminal.agent_control'
              )}
            </span>
          ) : resource?.kind === 'pipe' && resource.process.kind === 'running' ? (
            <span className="text-xs text-muted-foreground">{t('terminal.background')}</span>
          ) : undefined
        }
      }),
    ...terminal.cleanupTabs.map(
      (record): ResourceTab => ({
        kind: 'cleanup',
        record,
        key: `cleanup:${record.id}`,
        title: t('terminal.cleanup.unconfirmed'),
        path: record.cwd,
        icon: <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
      })
    )
  ]
  const tabs = [...all].sort((a, b) => {
    const left = terminal.tabs.order.indexOf(a.key),
      right = terminal.tabs.order.indexOf(b.key)
    return (left < 0 ? Infinity : left) - (right < 0 ? Infinity : right)
  })
  const keys = tabs.map((tab) => tab.key)
  useEffect(() => {
    setTabs((current) =>
      current.order.length === keys.length && current.order.every((key, index) => key === keys[index])
        ? current
        : { ...current, order: keys }
    )
  }, [keys, setTabs])
  const activeKey =
    panel.activePanelId === 'files'
      ? selectedFile
        ? fileKey(selectedFile)
        : 'files'
      : panel.activePanelId === 'browser'
        ? page
          ? `browser:${page.pageId}`
          : null
        : terminal.selectedCleanupId
          ? `cleanup:${terminal.selectedCleanupId}`
          : terminal.tabs.selectedTerminalId
            ? `terminal:${terminal.tabs.selectedTerminalId}`
            : null
  const activate = useCallback(
    (key: string) => {
      setPendingClose(null)
      const tab = tabs.find((item) => item.key === key)
      if (!tab) return
      if (tab.kind === 'file-browser') actions.requestOpen('files', { userInitiated: true })
      else if (tab.kind === 'file') activateFile(tab.file)
      else if (tab.kind === 'browser') {
        browser.activate(terminal.sessionId, tab.id)
        actions.requestOpen('browser', { userInitiated: true })
      } else if (tab.kind === 'terminal') {
        onNotifyToolActivated?.('terminal')
        terminal.show(tab.id, tab.title)
      } else terminal.openCleanup(tab.record)
    },
    [tabs, activateFile, actions, onNotifyToolActivated, terminal]
  )
  useEffect(() => {
    if (closingBatch) return
    if (pendingClose?.kind === 'terminal' && activeKey && activeKey !== pendingClose.key) {
      setPendingClose(null)
      return
    }
    if (!pendingClose || tabs.some((tab) => tab.key === pendingClose.key)) return
    const next =
      pendingClose.next && tabs.some((tab) => tab.key === pendingClose.next) ? pendingClose.next : tabs[0]?.key
    if (next) {
      activate(next)
      if (pendingClose.keyboard) requestAnimationFrame(() => document.getElementById(`${prefix}-${next}`)?.focus())
    }
    setPendingClose(null)
  }, [pendingClose, tabs, activate, prefix, activeKey, closingBatch])
  const closeBrowserPages = (pageIds: readonly string[], keyboard = false) => {
    const removed = new Set(pageIds.map((id) => `browser:${id}`))
    if (activeKey && removed.has(activeKey)) {
      const index = tabs.findIndex((tab) => tab.key === activeKey)
      const next =
        tabs.slice(index + 1).find((tab) => !removed.has(tab.key)) ??
        tabs
          .slice(0, index)
          .reverse()
          .find((tab) => !removed.has(tab.key))
      setPendingClose({ key: activeKey, kind: 'browser', next: next?.key ?? null, keyboard })
      if (!next) actions.close()
    }
    browser.closePages(terminal.sessionId, pageIds)
  }
  const getBrowserMenuItems = useSessionBrowserTabMenu({
    runtime: browser,
    sessionId: terminal.sessionId
  })
  const fileMenus = useArtifactPaneMenus({ workspacePath, onAttachPathToContext: attachPathToContext })
  const close = async (key: string, keyboard: boolean): Promise<boolean> => {
    const index = tabs.findIndex((item) => item.key === key)
    const tab = tabs[index]
    if (!tab) return true
    if (key === activeKey)
      setPendingClose({ key, kind: tab.kind, next: tabs[index + 1]?.key ?? tabs[index - 1]?.key ?? null, keyboard })
    if (tab.kind === 'file-browser') {
      setTabs((current) => ({ ...current, fileBrowserOpen: false }))
      if (key === activeKey && tabs.length === 1) actions.close()
    } else if (tab.kind === 'file') {
      const closed = await closeFile(tab.file)
      if (!closed) setPendingClose((current) => (current?.key === key ? null : current))
      return closed
    } else if (tab.kind === 'browser') closeBrowserPages([tab.id], keyboard)
    else if (tab.kind === 'terminal') {
      const result = await terminal.close(tab.id)
      if (result === 'rejected' || result === 'cancelled')
        setPendingClose((current) => (current?.key === key ? null : current))
      return result === 'closed'
    } else terminal.closeCleanup(tab.record.id)
    return true
  }
  const currentActions = useRef({ tabs, activeKey, close, activate })
  useLayoutEffect(() => {
    currentActions.current = { tabs, activeKey, close, activate }
  })
  const closeMany = async (targets: readonly string[]) => {
    if (batchRunning.current) return
    batchRunning.current = true
    setClosingBatch(true)
    const closed = new Set<string>()
    try {
      for (const key of targets) {
        if (currentSession.current !== terminal.sessionId || !(await currentActions.current.close(key, false))) break
        closed.add(key)
      }
      if (currentSession.current === terminal.sessionId) {
        const remaining = currentActions.current.tabs.filter((tab) => !closed.has(tab.key))
        const next = remaining.find((tab) => tab.key === currentActions.current.activeKey) ?? remaining[0]
        setPendingClose(null)
        if (!remaining.some((tab) => tab.kind === 'file' || tab.kind === 'file-browser'))
          setTabs((current) => ({ ...current, fileBrowserOpen: false }))
        if (next) currentActions.current.activate(next.key)
        else actions.close()
      }
    } finally {
      batchRunning.current = false
      setClosingBatch(false)
    }
  }

  return (
    <div
      className="flex min-h-(--navbar-height) min-w-0 shrink-0 items-center gap-1 border-b-[0.5px] border-border bg-card px-2 [-webkit-app-region:no-drag]"
      data-testid="agent-resource-header">
      {leadingControls && <div className="flex shrink-0 items-center gap-0.5">{leadingControls}</div>}
      <RightPaneTabs
        tabs={tabs}
        activeKey={activeKey}
        label={t('agent.resources.tabs')}
        activeDirty={panel.activePanelId === 'files' && dirty}
        dirtyLabel={t('agent.preview_pane.edit.unsaved')}
        closeLabel={t('common.close')}
        overflowLabel={t('webview.tabs.all')}
        tabIdPrefix={prefix}
        panelId={activeKey?.startsWith('browser:') ? `${prefix}-browser-content` : undefined}
        onActivate={activate}
        onClose={(key, keyboard) => {
          if (!batchRunning.current) void close(key, keyboard)
        }}
        getMenuItems={async (key) => {
          const tab = tabs.find((item) => item.key === key)
          if (!tab) return []
          const extra =
            tab.kind === 'file'
              ? await fileMenus.getTabMenuItems({ selection: tab.file, active: key === activeKey })
              : tab.kind === 'browser'
                ? getBrowserMenuItems(tab.id)
                : []
          return [
            ...extra,
            ...(extra.length ? [{ type: 'separator' as const }] : []),
            ...buildTabCloseMenuItems({
              keys,
              key,
              t,
              enabled: !closingBatch,
              close: () => {
                if (!batchRunning.current) void close(key, false)
              },
              closeMany: (targets) => void closeMany(targets)
            })
          ]
        }}
      />
      <div ref={slot?.setElement} className="flex shrink-0 items-center gap-1" />
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <Tooltip content={t('agent.resources.open_create')}>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('agent.resources.open_create')}
              className="relative shrink-0">
              <Plus className="size-4" />
              {terminal.truncated && (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('terminal.history_limited')}</p>
              )}
              {warning && (
                <span
                  className="absolute end-0 top-0 size-1.5 rounded-full bg-warning"
                  aria-label={t('terminal.cleanup.unconfirmed')}
                />
              )}
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="max-h-96 w-72 overflow-auto">
          <DropdownMenuItem
            disabled={terminal.creating}
            onSelect={() => {
              onNotifyToolActivated?.('terminal')
              void terminal.create()
            }}>
            <TerminalSquare className="size-4" />
            {t('terminal.new_terminal')}
          </DropdownMenuItem>
          {browserEnabled && (
            <DropdownMenuItem
              onSelect={() => {
                browser.openStartPage(terminal.sessionId)
                actions.requestOpen('browser', { userInitiated: true })
              }}>
              <Globe className="size-4" />
              {t('agent.resources.new_web_page')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabled={!actions.canOpen('files')}
            onSelect={() => actions.requestOpen('files', { userInitiated: true })}>
            <FolderOpen className="size-4" />
            {t('agent.right_pane.tabs.files')}
          </DropdownMenuItem>
          {onOpenAllTools && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-testid="agent-resources-all-tools" onSelect={onOpenAllTools}>
                <LayoutGrid className="size-4" />
                {t('agent.workbench.all_tools')}
              </DropdownMenuItem>
            </>
          )}
          {warning && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-warning">{t('terminal.cleanup.unconfirmed')}</DropdownMenuLabel>
              {cleanup.data?.map((record) => (
                <DropdownMenuItem key={record.id} onSelect={() => terminal.openCleanup(record)}>
                  <TriangleAlert className="size-4 shrink-0" />
                  <span className="truncate" title={record.cwd}>
                    {record.cwd}
                  </span>
                </DropdownMenuItem>
              ))}
              {cleanup.error && (
                <p role="alert" className="px-2 py-1.5 text-xs text-warning">
                  {t('terminal.cleanup.protected')}
                </p>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="flex shrink-0 items-center gap-0.5">
        {trailingControls ?? <RightPanelHeaderControls canMaximize />}
      </div>
    </div>
  )
}
