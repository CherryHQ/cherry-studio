import { Maximize2, Minimize2 } from 'lucide-react'
import type { ComponentProps, ComponentType, MouseEvent, ReactNode } from 'react'
import { Activity, createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { RightPanelHeaderMode, RightPanelReadiness } from '@cherrystudio/protocol/ui/right-panel'
import { Tooltip, TooltipSurface } from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { RightSidebarCollapseIcon } from '@renderer/components/icons/SidebarToggleIcons'
import NavbarIcon from '@renderer/components/NavbarIcon'
import { useCommandHandler } from '@renderer/hooks/command'
import { useIsActiveTab } from '@renderer/hooks/tab'
import { cn } from '@renderer/utils/style'

import { getRightPaneWidthPolicy, type RightPaneWidthPolicy, type RightPaneWidthPreset } from '../../shell/paneLayout'
import {
  type MainRegionSize,
  PersistentRightPaneHost,
  type RightPaneLayoutMode,
  type RightPaneSizingPolicy
} from '../../shell/RightPaneHost'

export type { RightPanelHeaderMode, RightPanelReadiness }

export interface RightPanelComponentProps<TScope> {
  /** Effective presentation state for this concrete instance. */
  active: boolean
  panelId: string
  scope: TScope
}

export interface RightPanelInstance {
  whenHidden?: 'close' | 'keep'
  id: string
  /** Stable semantic identity for both the component and its presentation intent. */
  instanceKey: string
  title: ReactNode
  readiness: RightPanelReadiness
  /** Shell renders the default header unless the panel composes its own header. */
  headerMode?: RightPanelHeaderMode
  /**
   * Whether this panel may enter maximized presentation. Omitted keeps an inherited maximized
   * layout without offering the control; `false` restores the normal layout when the panel opens.
   */
  canMaximize?: boolean
}

/** Resolves one panel slot from domain-owned scope; null means the slot has no identity. */
export interface RightPanelCapability<TScope> {
  component: ComponentType<RightPanelComponentProps<TScope>>
  resolve: (scope: TScope) => RightPanelInstance | null
  /** Which named width policy this panel sizes by; omitted means the inspector preset. */
  widthPreset?: RightPaneWidthPreset
}

/** Shape every right-pane module exposes; apply with `satisfies` to keep component types precise. */
export interface RightPanelComposition {
  Scope: ComponentType<any>
  Viewport: ComponentType<any>
  Shortcuts: ComponentType<any>
}

interface ResolvedRightPanelEntry<TScope = unknown> extends RightPanelInstance {
  component: ComponentType<RightPanelComponentProps<TScope>>
  widthPreset?: RightPaneWidthPreset
}

export interface RightPanelState {
  /** The ready panel selected for presentation; visibility is reported separately. */
  activePanelId?: string
  /** Width policy of the presented panel, so the host sizes it without knowing panel ids. */
  activePaneWidth: RightPaneWidthPolicy
  /** Active entry title, exposed for custom domain headers. */
  activeEntryTitle?: ReactNode
  /** Whether the currently presented panel permits maximization. */
  activeEntryCanMaximize?: boolean
  /** Current active entry instanceKey. */
  activeEntryInstanceKey?: string
  /** First ready entry, then first pending entry, then the first catalog entry. */
  defaultPanelId?: string
  /** Raw maximize intent, retained while environmental presentation is disabled. */
  maximized: boolean
  /** True only when the panel is open and a ready entry is being presented. */
  presentationOpen: boolean
  /** Maximized layout is effective only while a ready panel is presented. */
  presentationMaximized: boolean
  /** Whether the current page environment allows a panel to be presented. */
  presentationEnabled: boolean
  /** True while maximize/minimize layout is moving to its settled mode. */
  layoutAnimationPending: boolean
  /** Host-reported: any full-width phase, including the maximized→closed exit animation. */
  fullWidthActive: boolean
  /** Host-reported: the pane's resize handle is being dragged. */
  paneResizing: boolean
  /** Increments when a user-initiated action opens the panel from closed. */
  userOpenSeq: number
  pdfLayoutPending: boolean
  pdfLayoutRefreshKey: number
  isActive: (panelId: string) => boolean
}

export interface RightPanelOpenOptions {
  /** Marks a direct user action on a panel-open entry point (button/shortcut). */
  userInitiated?: boolean
}

export interface RightPanelEntryIdentity {
  readonly id: string
  readonly instanceKey: string
  readonly readiness: RightPanelReadiness
  readonly canMaximize?: boolean
  readonly title: ReactNode
}

export interface RightPanelActions {
  canOpen: (panelId: string) => boolean
  getEntryIdentity?: (panelId: string) => RightPanelEntryIdentity | null
  /** Opens a currently ready panel and returns whether the request was accepted. */
  tryOpen: (panelId: string, options?: RightPanelOpenOptions) => boolean
  /** Records selection intent for a dynamic entry created in the same React batch. */
  requestOpen: (panelId: string, options?: RightPanelOpenOptions) => void
  close: () => void
  minimize: () => void
  toggleMaximized: () => void
}

interface RightPanelControllerActions extends RightPanelActions {
  completeLayoutAnimation: (mode: RightPaneLayoutMode) => void
  reportFullWidthPhase: (active: boolean) => void
  reportPaneResizing: (active: boolean) => void
}

interface RightPanelRenderContextValue {
  entries: readonly ResolvedRightPanelEntry[]
  mountedInstances: ReadonlyMap<string, string>
  scope: unknown
}

const RightPanelRenderContext = createContext<RightPanelRenderContextValue | null>(null)
const RightPanelStateContext = createContext<RightPanelState | null>(null)
const RightPanelActionsContext = createContext<RightPanelControllerActions | null>(null)
const RightPanelPresentationMaximizedContext = createContext(false)
const RightPanelComposerElevatedContext = createContext(false)

function resolveRightPanelEntries<TScope>(
  capabilities: readonly RightPanelCapability<TScope>[],
  scope: TScope
): readonly ResolvedRightPanelEntry[] {
  const entries: ResolvedRightPanelEntry[] = []
  const panelIds = new Set<string>()

  for (const capability of capabilities) {
    const instance = capability.resolve(scope)
    if (!instance) continue
    if (panelIds.has(instance.id)) throw new Error(`Duplicate right-panel id: ${instance.id}`)
    panelIds.add(instance.id)
    entries.push({
      ...instance,
      component: capability.component as ComponentType<RightPanelComponentProps<unknown>>,
      widthPreset: capability.widthPreset
    })
  }

  return entries
}

function findEntry(entries: readonly ResolvedRightPanelEntry[], panelId?: string): ResolvedRightPanelEntry | undefined {
  return panelId ? entries.find((entry) => entry.id === panelId) : undefined
}

function getDefaultEntry(entries: readonly ResolvedRightPanelEntry[]): ResolvedRightPanelEntry | undefined {
  return (
    entries.find((entry) => entry.readiness === 'ready') ??
    entries.find((entry) => entry.readiness === 'pending') ??
    entries[0]
  )
}

function updateMountedInstances(
  current: ReadonlyMap<string, string>,
  entries: readonly ResolvedRightPanelEntry[],
  activeEntry: ResolvedRightPanelEntry | undefined,
  presentationOpen: boolean
): ReadonlyMap<string, string> {
  const currentEntries = new Map(entries.map((entry) => [entry.id, entry]))
  const next = new Map<string, string>()
  let changed = false

  for (const [panelId, instanceKey] of current) {
    const entry = currentEntries.get(panelId)
    if (entry && entry.instanceKey === instanceKey && entry.readiness !== 'unavailable') {
      next.set(panelId, instanceKey)
    } else {
      changed = true
    }
  }

  if (presentationOpen && activeEntry && next.get(activeEntry.id) !== activeEntry.instanceKey) {
    next.set(activeEntry.id, activeEntry.instanceKey)
    changed = true
  }

  return changed ? next : current
}

export function RightPanelProvider<TScope>({
  capabilities,
  children,
  defaultOpen = false,
  defaultPanelId,
  onOpenChange,
  present = true,
  scope,
  userOpenIntentSeq = 0
}: {
  capabilities: readonly RightPanelCapability<TScope>[]
  children: ReactNode
  defaultOpen?: boolean
  defaultPanelId?: string
  onOpenChange?: (open: boolean) => void
  /** Environmental visibility; false hides presentation while preserving intent and visited instances. */
  present?: boolean
  scope: TScope
  /**
   * Latch for user-driven `defaultOpen` flips (classic rail-header clicks): the page bumps this in the
   * click handler; when the next defaultOpen open lands, it counts as user-initiated for `userOpenSeq`.
   */
  userOpenIntentSeq?: number
}) {
  const entries = useMemo(() => resolveRightPanelEntries(capabilities, scope), [capabilities, scope])
  const [open, setOpen] = useState(defaultOpen)
  const [maximized, setMaximized] = useState(false)
  const [requestedPanel, setRequestedPanel] = useState<{ id?: string; instanceKey?: string }>(() => {
    const preferred = findEntry(entries, defaultPanelId)
    const entry = preferred && preferred.readiness !== 'unavailable' ? preferred : getDefaultEntry(entries)
    return { id: entry?.id, instanceKey: entry?.instanceKey }
  })
  const [layoutAnimationPending, setLayoutAnimationPending] = useState(false)
  const [fullWidthActive, setFullWidthActive] = useState(false)
  const [paneResizing, setPaneResizing] = useState(false)
  const [userOpenSeq, setUserOpenSeq] = useState(0)
  const [pdfLayoutPending, setPdfLayoutPending] = useState(false)
  const [pdfLayoutRefreshKey, setPdfLayoutRefreshKey] = useState(0)
  const [mountedInstances, setMountedInstances] = useState<ReadonlyMap<string, string>>(() => new Map())
  const openRef = useRef(open)
  const entriesRef = useRef(entries)
  const maximizedRef = useRef(maximized)
  const previousDefaultOpenRef = useRef(defaultOpen)
  const onOpenChangeRef = useRef(onOpenChange)
  const consumedUserOpenIntentRef = useRef(userOpenIntentSeq)
  const openRequestPendingRef = useRef(false)

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange
  }, [onOpenChange])

  useEffect(() => {
    openRef.current = open
  }, [open])

  useLayoutEffect(() => {
    entriesRef.current = entries
    maximizedRef.current = maximized
  }, [entries, maximized])

  useEffect(() => {
    if (previousDefaultOpenRef.current === defaultOpen) return
    previousDefaultOpenRef.current = defaultOpen
    const userIntent = consumedUserOpenIntentRef.current !== userOpenIntentSeq
    consumedUserOpenIntentRef.current = userOpenIntentSeq
    if (openRef.current === defaultOpen) return

    openRef.current = defaultOpen
    setOpen(defaultOpen)
    if (defaultOpen) {
      if (userIntent) setUserOpenSeq((seq) => seq + 1)
      setRequestedPanel({ id: defaultPanelId ?? getDefaultEntry(entries)?.id })
      setPdfLayoutPending(true)
    } else {
      setMaximized(false)
      setLayoutAnimationPending(false)
      setPdfLayoutPending(false)
    }
  }, [defaultOpen, defaultPanelId, entries, userOpenIntentSeq])

  const requestedEntry = findEntry(entries, requestedPanel.id)
  const defaultEntry = getDefaultEntry(entries)
  const selectionAvailable =
    requestedEntry &&
    requestedEntry.readiness !== 'unavailable' &&
    (requestedPanel.instanceKey === undefined || requestedPanel.instanceKey === requestedEntry.instanceKey)
  const activeEntry = selectionAvailable && requestedEntry.readiness === 'ready' ? requestedEntry : undefined
  const presentationOpen = present && open && Boolean(activeEntry)
  const presentationMaximized = presentationOpen && maximized
  // The pane keeps covering the centre until its phase ends, so the composer has to stay lifted
  // past the click that started the restore. `fullWidthActive` lands a commit late, hence the union.
  const composerElevated = presentationMaximized || fullWidthActive

  useLayoutEffect(() => {
    setMountedInstances((current) => updateMountedInstances(current, entries, activeEntry, presentationOpen))
  }, [activeEntry, entries, presentationOpen])

  const isActive = useCallback(
    (panelId: string) => presentationOpen && activeEntry?.id === panelId,
    [activeEntry?.id, presentationOpen]
  )
  const canOpen = useCallback((panelId: string) => findEntry(entries, panelId)?.readiness === 'ready', [entries])
  const getEntryIdentity = useCallback(
    (panelId: string): RightPanelEntryIdentity | null => {
      const entry = findEntry(entries, panelId)
      if (!entry) return null
      return {
        id: entry.id,
        instanceKey: entry.instanceKey,
        readiness: entry.readiness,
        canMaximize: entry.canMaximize,
        title: entry.title
      }
    },
    [entries]
  )
  const requestOpen = useCallback((panelId: string, options?: RightPanelOpenOptions) => {
    openRequestPendingRef.current = true
    const wasOpen = openRef.current
    openRef.current = true
    setRequestedPanel({ id: panelId })
    setOpen(true)
    if (maximizedRef.current && findEntry(entriesRef.current, panelId)?.canMaximize === false) {
      setLayoutAnimationPending(true)
      setPdfLayoutPending(false)
      setMaximized(false)
    }
    if (!wasOpen) {
      setPdfLayoutPending(true)
      if (options?.userInitiated) setUserOpenSeq((seq) => seq + 1)
    }
    onOpenChangeRef.current?.(true)
  }, [])
  const tryOpen = useCallback(
    (panelId: string, options?: RightPanelOpenOptions) => {
      if (!canOpen(panelId)) return false
      requestOpen(panelId, options)
      return true
    },
    [canOpen, requestOpen]
  )
  const close = useCallback(() => {
    openRequestPendingRef.current = false
    if (!openRef.current) return
    openRef.current = false
    setOpen(false)
    setMaximized(false)
    setPdfLayoutPending(false)
    onOpenChangeRef.current?.(false)
  }, [])
  useLayoutEffect(() => {
    if (openRequestPendingRef.current) {
      openRequestPendingRef.current = false
      return
    }
    if (!selectionAvailable) {
      close()
    } else if (requestedPanel.instanceKey === undefined) {
      // Dynamic panels can be created in the same batch as requestOpen.
      setRequestedPanel({ id: requestedEntry.id, instanceKey: requestedEntry.instanceKey })
    }
  }, [close, requestedEntry, requestedPanel.instanceKey, selectionAvailable])
  const minimize = useCallback(() => {
    setLayoutAnimationPending(true)
    setPdfLayoutPending(false)
    setMaximized(false)
  }, [])
  const toggleMaximized = useCallback(() => {
    setLayoutAnimationPending(true)
    setPdfLayoutPending(false)
    setMaximized((current) => !current)
  }, [])
  const completeLayoutAnimation = useCallback((mode: RightPaneLayoutMode) => {
    setLayoutAnimationPending(false)
    if (mode === 'closed') return
    setPdfLayoutPending(false)
    setPdfLayoutRefreshKey((key) => key + 1)
  }, [])
  const reportFullWidthPhase = useCallback((active: boolean) => setFullWidthActive(active), [])
  const reportPaneResizing = useCallback((active: boolean) => setPaneResizing(active), [])

  const state = useMemo<RightPanelState>(
    () => ({
      activePanelId: activeEntry?.id,
      activeEntryTitle: activeEntry?.title ?? null,
      activeEntryCanMaximize: Boolean(activeEntry?.canMaximize),
      activeEntryInstanceKey: activeEntry?.instanceKey,
      activePaneWidth: getRightPaneWidthPolicy(activeEntry?.widthPreset),
      defaultPanelId: defaultEntry?.id,
      maximized,
      presentationOpen,
      presentationMaximized,
      presentationEnabled: present,
      layoutAnimationPending,
      fullWidthActive,
      paneResizing,
      userOpenSeq,
      pdfLayoutPending,
      pdfLayoutRefreshKey,
      isActive
    }),
    [
      activeEntry?.canMaximize,
      activeEntry?.id,
      activeEntry?.instanceKey,
      activeEntry?.title,
      activeEntry?.widthPreset,
      defaultEntry?.id,
      fullWidthActive,
      isActive,
      layoutAnimationPending,
      maximized,
      paneResizing,
      pdfLayoutPending,
      pdfLayoutRefreshKey,
      present,
      presentationMaximized,
      presentationOpen,
      userOpenSeq
    ]
  )
  const actions = useMemo<RightPanelControllerActions>(
    () => ({
      canOpen,
      getEntryIdentity,
      tryOpen,
      requestOpen,
      close,
      minimize,
      completeLayoutAnimation,
      toggleMaximized,
      reportFullWidthPhase,
      reportPaneResizing
    }),
    [
      canOpen,
      close,
      completeLayoutAnimation,
      getEntryIdentity,
      minimize,
      reportFullWidthPhase,
      reportPaneResizing,
      requestOpen,
      toggleMaximized,
      tryOpen
    ]
  )
  const renderValue = useMemo<RightPanelRenderContextValue>(
    () => ({ entries, mountedInstances, scope }),
    [entries, mountedInstances, scope]
  )

  return (
    <RightPanelActionsContext value={actions}>
      <RightPanelPresentationMaximizedContext value={presentationMaximized}>
        <RightPanelComposerElevatedContext value={composerElevated}>
          <RightPanelStateContext value={state}>
            <RightPanelRenderContext value={renderValue}>{children}</RightPanelRenderContext>
          </RightPanelStateContext>
        </RightPanelComposerElevatedContext>
      </RightPanelPresentationMaximizedContext>
    </RightPanelActionsContext>
  )
}

/** Keep the conversation in its normal layout even while another maximized tab covers it. */
export function ConversationPanelPresentation({ active, children }: { active: boolean; children: ReactNode }) {
  const maximized = useRightPanelPresentationMaximized()
  const elevated = useRightPanelComposerElevated()
  return (
    <RightPanelPresentationMaximizedContext value={!active && maximized}>
      <RightPanelComposerElevatedContext value={!active && elevated}>{children}</RightPanelComposerElevatedContext>
    </RightPanelPresentationMaximizedContext>
  )
}

/** Effective maximized presentation shared by shell layout and composer consumers. */
export function useRightPanelPresentationMaximized(): boolean {
  return use(RightPanelPresentationMaximizedContext)
}

/** Whether the composer must paint above the pane — true from the click until the pane settles. */
export function useRightPanelComposerElevated(): boolean {
  return use(RightPanelComposerElevatedContext)
}

export function useRightPanelEntries() {
  return use(RightPanelRenderContext)?.entries ?? []
}

export function useRightPanelState(): RightPanelState {
  const state = use(RightPanelStateContext)
  if (!state) throw new Error('useRightPanelState must be used within <RightPanelProvider>')
  return state
}

export function useOptionalRightPanelState(): RightPanelState | undefined {
  return use(RightPanelStateContext) ?? undefined
}

function useRightPanelControllerActions(): RightPanelControllerActions {
  const actions = use(RightPanelActionsContext)
  if (!actions) throw new Error('useRightPanelActions must be used within <RightPanelProvider>')
  return actions
}

export function useRightPanelActions(): RightPanelActions {
  return useRightPanelControllerActions()
}

export function useOptionalRightPanelActions(): RightPanelActions | undefined {
  return use(RightPanelActionsContext) ?? undefined
}

export function RightPanelHeaderControls({
  canMaximize = false,
  onClose
}: {
  canMaximize?: boolean
  onClose?: () => void
}) {
  const state = useRightPanelState()
  const actions = useRightPanelControllerActions()
  const { t } = useTranslation()
  const maximizeLabel = t(state.presentationMaximized ? 'common.minimize' : 'common.maximize')
  const MaximizeIcon = state.presentationMaximized ? Minimize2 : Maximize2
  const closeLabel = t('common.close_sidebar')

  const maximizeButton =
    canMaximize || state.presentationMaximized ? (
      <Tooltip content={maximizeLabel} delay={800}>
        <NavbarIcon
          tone="conversation"
          className="shrink-0 [&>svg]:!size-3.5"
          aria-label={maximizeLabel}
          aria-pressed={state.presentationMaximized}
          onClick={actions.toggleMaximized}>
          <MaximizeIcon />
        </NavbarIcon>
      </Tooltip>
    ) : null

  return (
    <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
      {maximizeButton}
      {/* Closing hides the pane subtree via Activity (display:none), which zeroes the
          trigger's rect; Radix then parks the still-exiting tooltip at the viewport
          origin. Unmounting the tooltip as the panel closes removes that window. */}
      <Tooltip content={closeLabel} delay={800} isDisabled={!state.presentationOpen}>
        <NavbarIcon tone="conversation" aria-label={closeLabel} onClick={onClose ?? actions.close}>
          <RightSidebarCollapseIcon />
        </NavbarIcon>
      </Tooltip>
    </div>
  )
}

function RightPanelHeader({ canMaximize = false, title }: { canMaximize?: boolean; title?: ReactNode }) {
  return (
    <div
      data-testid="shell-tab-list"
      className="flex h-(--navbar-height) shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-border px-2 [-webkit-app-region:no-drag]">
      <div
        data-testid="shell-tab-title"
        className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-foreground select-none">
        {title}
      </div>
      <RightPanelHeaderControls canMaximize={canMaximize} />
    </div>
  )
}

function RightPanelEntry({
  active,
  entry,
  scope
}: {
  active: boolean
  entry: ResolvedRightPanelEntry
  scope: unknown
}) {
  const Panel = entry.component

  return (
    // Hiding through Activity sets display:none, so the fade replays every time the panel is shown.
    <div className="flex h-full min-h-0 flex-col overflow-hidden animate-in fade-in-0 duration-150 motion-reduce:animate-none">
      <div className="min-h-0 flex-1 overflow-hidden">
        <ErrorBoundary>
          <Panel active={active} panelId={entry.id} scope={scope} />
        </ErrorBoundary>
      </div>
    </div>
  )
}

/**
 * Renders every panel that has been presented once. Activity preserves hidden
 * panel state and DOM while pausing its effects; unavailable or identity-replaced
 * instances are removed.
 */
export function RightPanel({ hideHeader = false, panelIds }: { hideHeader?: boolean; panelIds?: readonly string[] }) {
  const context = use(RightPanelRenderContext)
  if (!context) throw new Error('RightPanel must be used within <RightPanelProvider>')
  const state = useRightPanelState()
  const mountedEntries = context.entries.filter(
    (entry) =>
      (!panelIds || panelIds.includes(entry.id)) &&
      context.mountedInstances.get(entry.id) === entry.instanceKey &&
      entry.readiness !== 'unavailable'
  )
  const activeEntry = findEntry(context.entries, state.activePanelId)

  return (
    <div className="flex h-full flex-col gap-0 overflow-hidden text-card-foreground">
      {hideHeader || activeEntry?.headerMode === 'content' ? null : (
        <RightPanelHeader canMaximize={activeEntry?.canMaximize} title={activeEntry?.title} />
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {mountedEntries.map((entry) => {
          const active = state.isActive(entry.id)
          if (!active && entry.whenHidden === 'close') return null
          return (
            <TooltipSurface key={`${entry.id}:${entry.instanceKey}`} active={active}>
              {/* Switching panels hides the previous one via Activity (display:none): a tooltip
                  left open over it parks at the viewport origin, so the surface drops it. */}
              <Activity mode={active ? 'visible' : 'hidden'}>
                <RightPanelEntry active={active} entry={entry} scope={context.scope} />
              </Activity>
            </TooltipSurface>
          )
        })}
      </div>
    </div>
  )
}

function RightPanelKeyboardShortcut() {
  const state = useRightPanelState()
  const actions = useRightPanelActions()
  const isActiveTab = useIsActiveTab()
  const targetPanelId = state.defaultPanelId
  const enabled = state.presentationEnabled && isActiveTab && Boolean(targetPanelId && actions.canOpen(targetPanelId))
  const handleToggle = useCallback(() => {
    if (state.presentationOpen) {
      actions.close()
    } else if (targetPanelId) {
      actions.tryOpen(targetPanelId, { userInitiated: true })
    }
  }, [actions, state.presentationOpen, targetPanelId])

  useCommandHandler('topic.sidebar.toggle', handleToggle, { enabled })
  return null
}

export function RightPanelViewport({
  children = <RightPanel />,
  sizingPolicy,
  dockDragActive = false,
  onMainRegionSizeChange
}: {
  children?: ReactNode
  sizingPolicy?: RightPaneSizingPolicy
  dockDragActive?: boolean
  onMainRegionSizeChange?: (size: MainRegionSize | null) => void
}) {
  const state = useRightPanelState()
  const actions = useRightPanelControllerActions()
  const paneWidth = state.activePaneWidth

  return (
    <>
      <RightPanelKeyboardShortcut />
      <PersistentRightPaneHost
        open={state.presentationOpen}
        maximized={state.presentationMaximized}
        sizingPolicy={sizingPolicy}
        dockDragActive={dockDragActive}
        resizable
        minWidth={paneWidth.minWidth}
        maxWidth={paneWidth.maxWidth}
        cacheKey={paneWidth.cacheKey}
        onMainRegionSizeChange={onMainRegionSizeChange}
        onLayoutAnimationComplete={actions.completeLayoutAnimation}
        onFullWidthPhaseChange={actions.reportFullWidthPhase}
        onResizingChange={actions.reportPaneResizing}
        onDragClose={actions.close}>
        {children}
      </PersistentRightPaneHost>
    </>
  )
}

export function RightPanelShortcut({
  tab,
  label,
  icon,
  disabled = false,
  tooltip,
  className,
  onClick,
  ...buttonProps
}: Omit<ComponentProps<typeof NavbarIcon>, 'active' | 'aria-label' | 'children' | 'onClick' | 'tone'> & {
  tab: string
  label: string
  icon: ReactNode
  tooltip?: ReactNode | false
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const state = useRightPanelState()
  const actions = useRightPanelActions()
  const ready = actions.canOpen(tab)
  const active = state.isActive(tab)
  const tooltipContent = tooltip === false ? false : (tooltip ?? label)
  const handleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      onClick?.(event)
      if (event.defaultPrevented) return
      if (active) {
        actions.close()
        return
      }
      actions.tryOpen(tab, { userInitiated: true })
    },
    [actions, active, onClick, tab]
  )

  if (!ready || state.presentationMaximized) return null

  const button = (
    <NavbarIcon
      {...buttonProps}
      tone="conversation"
      className={cn('shrink-0 [&>svg]:!size-3.5', className)}
      active={active}
      disabled={disabled}
      aria-label={label}
      aria-pressed={active}
      data-shell-tab-shortcut={tab}
      onClick={handleClick}>
      {icon}
    </NavbarIcon>
  )

  if (tooltipContent === false) return button

  return (
    <Tooltip content={tooltipContent} placement="bottom" delay={800}>
      {button}
    </Tooltip>
  )
}
