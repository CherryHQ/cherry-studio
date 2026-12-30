import type { AnyContractRouter } from '@orpc/contract'
import { Check, ChevronDown, FileDiff, List, ListFilter, RefreshCw } from 'lucide-react'
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type {
  DiffFileSummary,
  DiffReviewTarget,
  DiffScopeDescriptor,
  DiffScopeGroup
} from '@cherrystudio/protocol/ui/diff'
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  type ResizablePanelHandle,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { EmptyState } from '@renderer/components/chat/primitives'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  createPluginRpcClient,
  PluginScopeProvider,
  useOptionalPluginUiHostBridge
} from '@renderer/hooks/plugins/pluginScope'
import {
  type CachedDiffSessionSnapshot,
  clearCachedSession,
  getCachedSessionFiles,
  getRegistryDiffCache,
  saveCachedSessionFiles
} from '@renderer/services/agentDiff'
import {
  translatePluginNamespaceKey,
  uiPluginRegistry,
  type UiPluginRegistry,
  usePluginsI18nVersion
} from '@renderer/services/plugins/uiPluginRegistry'
import type { AgentDiffSourceContext, AgentDiffSourceContribution } from '@renderer/utils/agentPluginSlots'
import { cn } from '@renderer/utils/style'
import type { DiffScopePreference, DiffSessionReviewRecord } from '@shared/data/cache/cacheValueTypes'

import { DiffFetchScheduler } from './diffFetchScheduler'
import { applyDiffFileFilters } from './diffFileFilters'
import { DiffFileSection } from './DiffFileSection'
import { DiffFileTree } from './DiffFileTree'
import { DiffPaneSettingsMenu, DiffPaneSettingsMenuItems, useDiffPaneSettings } from './DiffPaneSettingsMenu'
import { type DiffReviewActions, type DiffReviewContextValue, DiffReviewProvider } from './DiffReviewContext'
import {
  clampDiffTreeWidth,
  DIFF_TREE_MAX_WIDTH_PX,
  DIFF_TREE_MIN_WIDTH_PX,
  getSessionReviewRecord,
  isFileReviewed,
  makeDiffSessionStorageKey,
  sanitizeScopePreference,
  toggleFileReviewedInRecord,
  updateSessionReviewRecord
} from './diffReviewStorage'
import { DiffSkeleton } from './DiffSkeleton'
import type { DiffLineComment } from './StyledDiffView'
import { usePluginDiffSources } from './usePluginDiffSources'

const logger = loggerService.withContext('DiffReviewPanel')

const EMPTY_FILES: readonly DiffFileSummary[] = []
const EMPTY_IGNORED_PATHS: ReadonlySet<string> = new Set()
const SCOPE_GROUPS_ORDER: readonly DiffScopeGroup[] = ['workspace', 'session', 'history', 'external']
const SCOPE_GROUP_LABEL_KEY: Record<
  DiffScopeGroup,
  | 'agent.diff.scope_group.workspace'
  | 'agent.diff.scope_group.session'
  | 'agent.diff.scope_group.history'
  | 'agent.diff.scope_group.external'
> = {
  workspace: 'agent.diff.scope_group.workspace',
  session: 'agent.diff.scope_group.session',
  history: 'agent.diff.scope_group.history',
  external: 'agent.diff.scope_group.external'
}
const SCOPE_INITIAL_SETTLE_GRACE_MS = 150
const SCOPE_SOURCE_TIMEOUT_MS = 5000
const TURN_SCOPE_PREFIX = 'turn:'
const TOOL_CALL_SCOPE_PREFIX = 'tool-call:'
// Aligned with ArtifactPane's SPLIT_MIN_WIDTH_PX.
const DIFF_SPLIT_TREE_MIN_WIDTH_PX = 672
const DIFF_COMPACT_HEADER_WIDTH_PX = 460
const MAX_CONCURRENT_FILE_DIFF_FETCHES = 4
const TOOLBAR_BUTTON_CLASS = 'text-muted-foreground hover:bg-accent hover:text-foreground'
// The built-in session aggregate stays a top-level entry instead of joining the turn submenu.
const SESSION_ALL_SCOPE_ID = 'session:all'

function EmptyErrorFallback() {
  return null
}

export interface DiffReviewTargetRequest {
  seq: number
  target?: DiffReviewTarget
}

export interface DiffReviewPanelProps {
  scope: AgentSessionScope
  builtInSource: AgentDiffSourceContribution & { contextVersion?: (path: string) => object | undefined }
  targetRequest?: DiffReviewTargetRequest | null
  paneActions?: ReactNode
  renderHeaderMenu?: (items: ReactNode) => ReactNode
  onLineComment?: (filePath: string, comment: DiffLineComment) => void
  onOpenFileInEditor?: (filePath: string) => void
  active: boolean
  registry?: UiPluginRegistry
}

interface DiffSourceEntry {
  generation?: number
  pluginId?: string
  contribution: AgentDiffSourceContribution
}

interface LoadedScopeEntry {
  generation?: number
  key: string
  pluginId?: string
  source: AgentDiffSourceContribution
  descriptor: DiffScopeDescriptor
}

function makeScopeKey(sourceId: string, scopeId: string): string {
  return `${sourceId}\0${scopeId}`
}

function makeSourceInstanceKey(pluginId: string | undefined, sourceId: string, generation?: number): string {
  return makeScopeKey(pluginId ?? '', sourceId) + (generation ? `/${generation}` : '')
}

function wrapPluginElement(pluginId: string | undefined, content: ReactNode): ReactNode {
  if (!content) return null
  if (!pluginId) return content
  return (
    <ErrorBoundary fallbackComponent={EmptyErrorFallback}>
      <PluginScopeProvider pluginId={pluginId}>{content}</PluginScopeProvider>
    </ErrorBoundary>
  )
}

function findMatchingFile(files: readonly DiffFileSummary[], targetPath: string | undefined): DiffFileSummary | null {
  if (!files.length) return null
  if (!targetPath) return files[0]
  const exact = files.find((file) => file.path === targetPath)
  if (exact) return exact
  const normalizedTarget = targetPath.replace(/\\/g, '/')
  const matches = files.filter((file) => file.path === normalizedTarget || normalizedTarget.endsWith('/' + file.path))
  // A workspace can contain both tool.ts and src/tool.ts.
  return matches.sort((a, b) => b.path.length - a.path.length)[0] ?? files[0]
}

function resolvePreferredScope(
  flatScopes: readonly LoadedScopeEntry[],
  sessionSelected: DiffSessionReviewRecord['selectedScope'] | undefined,
  globalPref: DiffScopePreference | null
): LoadedScopeEntry | null {
  if (flatScopes.length === 0) return null
  if (sessionSelected) {
    const exactKey = makeScopeKey(sessionSelected.sourceId, sessionSelected.scopeId)
    const exactMatch = flatScopes.find((item) => item.key === exactKey)
    if (exactMatch) return exactMatch
    const sameSourceAndKind = flatScopes.find(
      (item) => item.source.id === sessionSelected.sourceId && item.descriptor.kind === sessionSelected.scopeKind
    )
    if (sameSourceAndKind) return sameSourceAndKind
  }
  if (globalPref) {
    const prefMatch = flatScopes.find(
      (item) =>
        item.source.id === globalPref.sourceId &&
        item.descriptor.kind === globalPref.scopeKind &&
        item.descriptor.group !== 'history'
    )
    if (prefMatch) return prefMatch
  }
  return flatScopes.find((item) => item.descriptor.group !== 'history') ?? flatScopes[0] ?? null
}

function mergeScopedLists(
  primary: readonly LoadedScopeEntry[],
  history: readonly LoadedScopeEntry[]
): LoadedScopeEntry[] {
  if (history.length === 0) return [...primary]
  const seen = new Set(primary.map((item) => item.key))
  const merged = [...primary]
  for (const item of history) {
    if (!seen.has(item.key)) {
      seen.add(item.key)
      merged.push(item)
    }
  }
  return merged
}

function DiffPaneSplit({
  treeOnRight,
  tree,
  diff,
  resizeLabel
}: {
  treeOnRight: boolean
  tree: ReactNode
  diff: ReactNode
  resizeLabel: string
}) {
  const [rawSavedTreeWidth, setSavedTreeWidth] = usePersistCache('ui.agent.diff_pane.tree_width')
  const savedTreeWidth = clampDiffTreeWidth(rawSavedTreeWidth)
  // A Panel re-registers whenever defaultSize changes, so capture the initial width once per mount.
  const [initialTreeWidth] = useState(savedTreeWidth)
  const treePanelRef = useRef<ResizablePanelHandle | null>(null)
  const treePanel = (
    <ResizablePanel
      id="diff-file-tree"
      panelRef={treePanelRef}
      defaultSize={`${initialTreeWidth}px`}
      minSize={`${DIFF_TREE_MIN_WIDTH_PX}px`}
      maxSize={`${DIFF_TREE_MAX_WIDTH_PX}px`}
      groupResizeBehavior="preserve-pixel-size">
      {tree}
    </ResizablePanel>
  )
  const diffPanel = (
    <ResizablePanel id="diff-viewer-column" className="relative flex min-w-0 flex-col">
      {diff}
    </ResizablePanel>
  )
  return (
    <ResizablePanelGroup
      onLayoutChanged={() => {
        const width = treePanelRef.current?.getSize().inPixels
        if (width && Math.abs(width - savedTreeWidth) >= 1) setSavedTreeWidth(clampDiffTreeWidth(width))
      }}>
      {treeOnRight ? diffPanel : treePanel}
      <ResizableHandle aria-label={resizeLabel} />
      {treeOnRight ? treePanel : diffPanel}
    </ResizablePanelGroup>
  )
}

function createDiffSourceContext(
  scope: AgentSessionScope,
  pluginHostBridge: ReturnType<typeof useOptionalPluginUiHostBridge>,
  { pluginId, generation }: Pick<DiffSourceEntry, 'pluginId' | 'generation'>,
  signal?: AbortSignal
): AgentDiffSourceContext {
  if (!pluginId) {
    return { scope, signal }
  }
  const invokeRpc = pluginHostBridge?.invokeRpc
  return {
    scope,
    signal,
    subscribeEvent: pluginHostBridge
      ? (event, onChange) =>
          pluginHostBridge.subscribeEvent(pluginId, event, (_payload, eventScope) => {
            if (!eventScope || eventScope.workspacePath !== scope.workspacePath) return
            if (eventScope.sessionId && eventScope.sessionId !== scope.sessionId) return
            onChange()
          })
      : undefined,
    ...(invokeRpc
      ? {
          createRpcClient: <TContract extends AnyContractRouter>() =>
            createPluginRpcClient<TContract>(pluginId, invokeRpc, generation)
        }
      : undefined),
    t: (key, vars) => translatePluginNamespaceKey(pluginId, key, vars)
  }
}

interface DiffReviewPanelActionDeps {
  readonly active: boolean
  readonly contexts: ReturnType<typeof getRegistryDiffCache>['contexts']
  readonly fetchScheduler: DiffFetchScheduler
  readonly historyLoads: Map<
    string,
    { source: AgentDiffSourceContribution; controller: AbortController; result: Promise<LoadedScopeEntry[]> }
  >
  readonly historySeqRef: React.RefObject<number>
  readonly isWide: boolean
  readonly lastConsumedTargetSeqRef: React.RefObject<number>
  readonly lastHistoryBySourceKeyRef: React.RefObject<Map<string, LoadedScopeEntry[]>>
  readonly latestTargetSeqRef: React.RefObject<number>
  readonly loadedOwner: LoadedScopeEntry | null
  readonly loadedScopes: readonly LoadedScopeEntry[]
  readonly orderedSources: readonly DiffSourceEntry[]
  readonly pendingFilePathRef: React.RefObject<string | null>
  readonly pendingScrollPathRef: React.RefObject<string | null>
  readonly pluginHostBridge: ReturnType<typeof useOptionalPluginUiHostBridge>
  readonly previews: ReturnType<typeof getRegistryDiffCache>['previews']
  readonly registryCache: ReturnType<typeof getRegistryDiffCache>
  readonly scope: AgentSessionScope
  readonly scopeLoads: Map<
    string,
    { source: AgentDiffSourceContribution; controller: AbortController; result: Promise<LoadedScopeEntry[]> }
  >
  readonly sectionRefs: React.RefObject<Map<string, HTMLDivElement>>
  readonly selectedFilePathRef: React.RefObject<string | null>
  readonly sessionCachePrefix: string
  readonly sessionStorageKey: string | null
  readonly setHistoryLoading: React.Dispatch<React.SetStateAction<boolean>>
  readonly setHistoryScopes: React.Dispatch<React.SetStateAction<LoadedScopeEntry[]>>
  readonly setLastScopePref: (value: DiffScopePreference | null) => void
  readonly setNarrowTreeOpen: React.Dispatch<React.SetStateAction<boolean>>
  readonly setPinnedTarget: React.Dispatch<React.SetStateAction<{ scopeKey: string; path: string } | null>>
  readonly setRefreshSeq: React.Dispatch<React.SetStateAction<number>>
  readonly setSearchQuery: React.Dispatch<React.SetStateAction<string>>
  readonly setSelectedFilePath: React.Dispatch<React.SetStateAction<string | null>>
  readonly setSelectedScope: React.Dispatch<React.SetStateAction<LoadedScopeEntry | null>>
  readonly setSessionReviewMap: ReturnType<typeof usePersistCache<'ui.agent.diff_pane.session_review_state'>>[1]
  readonly setSettings: ReturnType<typeof useDiffPaneSettings>[1]
  readonly setUnmatchedTargetScopeId: React.Dispatch<React.SetStateAction<string | null | undefined>>
  readonly setUnpinnedTreeWorkspaces: ReturnType<
    typeof usePersistCache<'ui.agent.diff_pane.unpinned_tree_workspaces'>
  >[1]
  readonly userInteractedRef: React.RefObject<boolean>
  readonly workspacePinKey: string
}

function createDiffReviewPanelActions(depsRef: { readonly current: DiffReviewPanelActionDeps }) {
  const registerSection = (path: string, element: HTMLDivElement | null) => {
    if (element) depsRef.current.sectionRefs.current.set(path, element)
    else depsRef.current.sectionRefs.current.delete(path)
  }

  const getOrCreateSessionSnapshot = (): CachedDiffSessionSnapshot | null => {
    const { registryCache, sessionStorageKey } = depsRef.current
    if (!sessionStorageKey) return null
    let snapshot = registryCache.sessions.get(sessionStorageKey)
    if (!snapshot) {
      snapshot = {
        primaryScopes: [],
        selectedScopeKey: null
      }
      registryCache.sessions.set(sessionStorageKey, snapshot)
    }
    return snapshot
  }

  const handleRefresh = () => {
    const {
      contexts,
      fetchScheduler,
      historyLoads,
      lastHistoryBySourceKeyRef,
      previews,
      registryCache,
      scopeLoads,
      sessionCachePrefix,
      sessionStorageKey,
      setHistoryScopes,
      setRefreshSeq
    } = depsRef.current
    for (const load of scopeLoads.values()) load.controller.abort()
    scopeLoads.clear()
    for (const load of historyLoads.values()) load.controller.abort()
    historyLoads.clear()
    lastHistoryBySourceKeyRef.current.clear()
    setHistoryScopes([])
    fetchScheduler.clear()
    if (sessionStorageKey) clearCachedSession(registryCache, sessionStorageKey)
    previews.clearPrefix(sessionCachePrefix)
    contexts.clearPrefix(sessionCachePrefix)
    setRefreshSeq((prev) => prev + 1)
  }

  const loadDiff: DiffReviewActions['loadDiff'] = async (file, contextVersion, { full, signal }) => {
    const { fetchScheduler, loadedOwner, pluginHostBridge, previews, scope, sessionCachePrefix } = depsRef.current
    if (!loadedOwner) throw new Error('Diff source is not ready')
    const read = (readSignal: AbortSignal) =>
      fetchScheduler.schedule(readSignal, () =>
        loadedOwner.source.loadFileDiff(
          createDiffSourceContext(scope, pluginHostBridge, loadedOwner, readSignal),
          loadedOwner.descriptor.id,
          file,
          { full }
        )
      )
    const version = !full
      ? (file.contentDigest ?? contextVersion ?? (loadedOwner.pluginId ? undefined : file))
      : undefined
    return version
      ? previews.load(`${sessionCachePrefix}${loadedOwner.key}\0${file.path}`, version, read, signal)
      : read(signal)
  }

  const loadFullContents: DiffReviewActions['loadFullContents'] = (file, contextVersion, signal) => {
    const { contexts, loadedOwner, pluginHostBridge, scope, sessionCachePrefix } = depsRef.current
    const load = loadedOwner?.source.loadFileContents
    if (!loadedOwner || !load) return Promise.resolve(null)
    const ctx = createDiffSourceContext(scope, pluginHostBridge, loadedOwner, signal)
    const read = (readSignal: AbortSignal) => load({ ...ctx, signal: readSignal }, loadedOwner.descriptor.id, file)
    const version = file.contentDigest ?? contextVersion
    return version
      ? contexts.load(`${sessionCachePrefix}${loadedOwner.key}\0${file.path}`, version, read, signal)
      : read(signal)
  }

  const readFullContents: DiffReviewActions['readFullContents'] = async (file) => {
    const { loadedOwner, pluginHostBridge, scope } = depsRef.current
    const load = loadedOwner?.source.loadFileContents
    if (!loadedOwner || !load) return null
    return load(createDiffSourceContext(scope, pluginHostBridge, loadedOwner), loadedOwner.descriptor.id, file)
  }

  const handleToggleReviewed: DiffReviewActions['toggleReviewed'] = (file, reviewed) => {
    const { loadedOwner, sessionStorageKey, setPinnedTarget, setSessionReviewMap } = depsRef.current
    if (!loadedOwner || !sessionStorageKey) return
    const digest = file.contentDigest
    if (!digest) return
    if (reviewed) {
      setPinnedTarget((prev) => (prev?.scopeKey === loadedOwner.key && prev.path === file.path ? null : prev))
    }
    setSessionReviewMap((prev) =>
      updateSessionReviewRecord(prev, sessionStorageKey, (current) =>
        toggleFileReviewedInRecord(current, loadedOwner.key, file.path, digest, reviewed)
      )
    )
  }

  const persistSearchQuery = (nextQuery: string) => {
    const { sessionStorageKey, setPinnedTarget, setSearchQuery, setSessionReviewMap } = depsRef.current
    setSearchQuery(nextQuery)
    if (nextQuery.trim()) setPinnedTarget(null)
    if (!sessionStorageKey) return
    setSessionReviewMap((prev) =>
      updateSessionReviewRecord(prev, sessionStorageKey, (current) => ({
        ...(current ?? { updatedAt: Date.now() }),
        searchQuery: nextQuery || undefined
      }))
    )
  }

  const loadDeferredHistoryScopes = async (): Promise<LoadedScopeEntry[]> => {
    const {
      active,
      historyLoads,
      historySeqRef,
      lastHistoryBySourceKeyRef,
      orderedSources,
      pluginHostBridge,
      scope,
      setHistoryLoading,
      setHistoryScopes
    } = depsRef.current
    if (!active) return []
    const historySources = orderedSources.filter((entry) => typeof entry.contribution.listHistoryScopes === 'function')
    if (historySources.length === 0) return []
    const seq = ++historySeqRef.current
    setHistoryLoading(true)
    try {
      const results = await Promise.all(
        historySources.map(async ({ pluginId, generation, contribution }) => {
          const key = makeSourceInstanceKey(pluginId, contribution.id, generation)
          let load = historyLoads.get(key)
          if (load?.source !== contribution) {
            load?.controller.abort()
            const request = new AbortController()
            const result = (async () => {
              try {
                const descriptors = await contribution.listHistoryScopes!(
                  createDiffSourceContext(scope, pluginHostBridge, { pluginId, generation }, request.signal)
                )
                return descriptors.map((descriptor) => ({
                  key: makeScopeKey(contribution.id, descriptor.id),
                  pluginId,
                  generation,
                  source: contribution,
                  descriptor
                }))
              } catch (error) {
                if (!request.signal.aborted) {
                  logger.warn(`Diff source "${contribution.id}" listHistoryScopes failed`, {
                    error: error instanceof Error ? error.message : String(error)
                  })
                }
                return []
              }
            })()
            load = { source: contribution, controller: request, result }
            historyLoads.set(key, load)
          }
          const entries = await load.result
          if (!load.controller.signal.aborted) {
            lastHistoryBySourceKeyRef.current.set(key, entries)
          }
          return entries
        })
      )
      const merged = results.flat()
      if (seq === historySeqRef.current) {
        setHistoryScopes(merged)
      }
      return merged
    } finally {
      if (seq === historySeqRef.current) setHistoryLoading(false)
    }
  }

  const consumePendingTargetRequest = () => {
    const { lastConsumedTargetSeqRef, latestTargetSeqRef, pendingFilePathRef, setUnmatchedTargetScopeId } =
      depsRef.current
    if (latestTargetSeqRef.current >= 0) {
      lastConsumedTargetSeqRef.current = latestTargetSeqRef.current
    }
    pendingFilePathRef.current = null
    setUnmatchedTargetScopeId(null)
  }

  const handleSelectScopeKey = (scopeKey: string) => {
    const {
      loadedScopes,
      sessionStorageKey,
      setLastScopePref,
      setPinnedTarget,
      setSelectedScope,
      setSessionReviewMap,
      userInteractedRef
    } = depsRef.current
    const targetScope = loadedScopes.find((item) => item.key === scopeKey)
    if (!targetScope) return
    userInteractedRef.current = true
    consumePendingTargetRequest()
    setPinnedTarget(null)
    setSelectedScope(targetScope)
    if (sessionStorageKey) {
      setSessionReviewMap((prev) =>
        updateSessionReviewRecord(prev, sessionStorageKey, (current) => ({
          ...(current ?? { updatedAt: Date.now() }),
          selectedScope: {
            sourceId: targetScope.source.id,
            scopeId: targetScope.descriptor.id,
            scopeKind: targetScope.descriptor.kind
          }
        }))
      )
    }
    if (targetScope.descriptor.group !== 'history') {
      setLastScopePref({
        sourceId: targetScope.source.id,
        scopeKind: targetScope.descriptor.kind
      })
    }
  }

  const handleToggleTree = () => {
    const { isWide, setNarrowTreeOpen, setUnpinnedTreeWorkspaces, workspacePinKey } = depsRef.current
    if (isWide) {
      setUnpinnedTreeWorkspaces((prev) =>
        prev.includes(workspacePinKey) ? prev.filter((item) => item !== workspacePinKey) : [...prev, workspacePinKey]
      )
    } else {
      setNarrowTreeOpen((prev) => !prev)
    }
  }

  const handleSelectFile = (file: DiffFileSummary) => {
    const {
      isWide,
      pendingScrollPathRef,
      selectedFilePathRef,
      setNarrowTreeOpen,
      setPinnedTarget,
      setSelectedFilePath,
      userInteractedRef
    } = depsRef.current
    userInteractedRef.current = true
    consumePendingTargetRequest()
    setPinnedTarget(null)
    selectedFilePathRef.current = file.path
    pendingScrollPathRef.current = file.path
    setSelectedFilePath(file.path)
    if (!isWide) setNarrowTreeOpen(false)
  }

  const handleResetFilters = () => {
    const { setPinnedTarget, setSettings } = depsRef.current
    setPinnedTarget(null)
    persistSearchQuery('')
    void setSettings({
      hideTests: false,
      hideIgnored: false,
      hideGenerated: false,
      hideReviewed: false
    })
  }

  return {
    consumePendingTargetRequest,
    getOrCreateSessionSnapshot,
    handleRefresh,
    handleResetFilters,
    handleSelectFile,
    handleSelectScopeKey,
    handleToggleReviewed,
    handleToggleTree,
    loadDeferredHistoryScopes,
    loadDiff,
    loadFullContents,
    persistSearchQuery,
    readFullContents,
    registerSection
  }
}

export default function DiffReviewPanel(props: DiffReviewPanelProps) {
  const { sessionId, workspaceId, workspacePath } = props.scope
  return <SessionDiffReviewPanel key={JSON.stringify([sessionId, workspaceId, workspacePath])} {...props} />
}

function SessionDiffReviewPanel({
  scope,
  builtInSource,
  targetRequest,
  paneActions,
  renderHeaderMenu,
  onLineComment,
  onOpenFileInEditor,
  active,
  registry = uiPluginRegistry
}: DiffReviewPanelProps) {
  const { t } = useTranslation()
  const pluginSources = usePluginDiffSources(registry)
  const pluginHostBridge = useOptionalPluginUiHostBridge()
  const pluginIds = useMemo(() => pluginSources.map((entry) => entry.pluginId), [pluginSources])
  const pluginI18nVersion = usePluginsI18nVersion(pluginIds)

  const [settings, setSettings] = useDiffPaneSettings()
  const [unpinnedTreeWorkspaces, setUnpinnedTreeWorkspaces] = usePersistCache(
    'ui.agent.diff_pane.unpinned_tree_workspaces'
  )
  const [rawLastScopePref, setLastScopePref] = usePersistCache('ui.agent.diff_pane.last_scope_preference')
  const [sessionReviewMap, setSessionReviewMap] = usePersistCache('ui.agent.diff_pane.session_review_state')

  const sessionStorageKey = useMemo(
    () => makeDiffSessionStorageKey({ sessionId: scope.sessionId, workspacePath: scope.workspacePath }),
    [scope.sessionId, scope.workspacePath]
  )
  const sessionRecord = useMemo(
    () => getSessionReviewRecord(sessionReviewMap, sessionStorageKey),
    [sessionReviewMap, sessionStorageKey]
  )
  const lastScopePref = useMemo(() => sanitizeScopePreference(rawLastScopePref), [rawLastScopePref])

  const sessionRecordRef = useRef(sessionRecord)
  sessionRecordRef.current = sessionRecord
  const lastScopePrefRef = useRef(lastScopePref)
  lastScopePrefRef.current = lastScopePref

  const orderedSources = useMemo<DiffSourceEntry[]>(() => {
    const merged: DiffSourceEntry[] = [
      ...pluginSources.map((entry) => ({
        pluginId: entry.pluginId,
        generation: pluginHostBridge?.getBarrier?.(entry.pluginId).generation || undefined,
        contribution: entry.contribution
      })),
      { contribution: builtInSource }
    ]
    return merged.sort((a, b) => {
      const orderDiff = (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
      return orderDiff !== 0 ? orderDiff : a.contribution.id.localeCompare(b.contribution.id)
    })
  }, [pluginSources, builtInSource, pluginHostBridge])

  const [registryCache] = useState(() => getRegistryDiffCache(registry))
  const { previews, contexts } = registryCache
  const sessionCachePrefix = `${sessionStorageKey ?? scope.workspacePath ?? scope.sessionId ?? '__default__'}\0`
  const [fetchScheduler] = useState(() => new DiffFetchScheduler(MAX_CONCURRENT_FILE_DIFF_FETCHES))
  useEffect(
    () => () => {
      fetchScheduler.clear()
    },
    [fetchScheduler]
  )
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [scopeLoads] = useState(() => {
    // Requests live across updates to other sources, including while a slow plugin is pending.
    return new Map<
      string,
      { source: AgentDiffSourceContribution; controller: AbortController; result: Promise<LoadedScopeEntry[]> }
    >()
  })
  const [historyLoads] = useState(() => {
    return new Map<
      string,
      { source: AgentDiffSourceContribution; controller: AbortController; result: Promise<LoadedScopeEntry[]> }
    >()
  })
  useEffect(
    () => () => {
      for (const load of scopeLoads.values()) load.controller.abort()
      scopeLoads.clear()
      for (const load of historyLoads.values()) load.controller.abort()
      historyLoads.clear()
    },
    [active, scopeLoads, historyLoads, pluginHostBridge, scope, pluginI18nVersion]
  )

  // Synchronously hydrate cached scopes and file lists so switching pages back to an open diff panel paints immediately.
  const [initialHydration] = useState(() => {
    const cached = sessionStorageKey ? registryCache.sessions.get(sessionStorageKey) : undefined
    if (!cached) {
      return {
        primaryScopes: [] as LoadedScopeEntry[],
        selectedScope: null as LoadedScopeEntry | null,
        loadedFiles: null as { scopeKey: string; owner: LoadedScopeEntry; files: readonly DiffFileSummary[] } | null,
        selectedFilePath: null as string | null
      }
    }
    const sourceByKey = new Map(orderedSources.map((s) => [makeScopeKey(s.pluginId ?? '', s.contribution.id), s]))
    const primary: LoadedScopeEntry[] = []
    for (const record of cached.primaryScopes) {
      const liveSource = sourceByKey.get(makeScopeKey(record.pluginId ?? '', record.sourceId))
      if (!liveSource) continue
      primary.push({
        key: record.key,
        pluginId: liveSource.pluginId,
        generation: liveSource.generation,
        source: liveSource.contribution,
        descriptor: record.descriptor
      })
    }
    const initialScope =
      !targetRequest?.target && cached.selectedScopeKey
        ? (primary.find((entry) => entry.key === cached.selectedScopeKey) ?? null)
        : null
    const cachedFilesEntry =
      initialScope && sessionStorageKey
        ? getCachedSessionFiles(registryCache, sessionStorageKey, initialScope.key)
        : undefined
    const cachedFiles = cachedFilesEntry?.files
    const initialLoadedFiles =
      initialScope && cachedFiles ? { scopeKey: initialScope.key, owner: initialScope, files: cachedFiles } : null
    const initialSelectedFile =
      initialScope && cachedFiles ? (cachedFilesEntry?.selectedFilePath ?? cachedFiles[0]?.path ?? null) : null
    return {
      primaryScopes: primary,
      selectedScope: initialScope,
      loadedFiles: initialLoadedFiles,
      selectedFilePath: initialSelectedFile
    }
  })

  const [primaryScopes, setPrimaryScopes] = useState<LoadedScopeEntry[]>(() => initialHydration.primaryScopes)
  const [historyScopes, setHistoryScopes] = useState<LoadedScopeEntry[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const loadedScopes = useMemo(() => mergeScopedLists(primaryScopes, historyScopes), [primaryScopes, historyScopes])
  const [scopesLoaded, setScopesLoaded] = useState(() => initialHydration.primaryScopes.length > 0)
  const [selectedScope, setSelectedScope] = useState<LoadedScopeEntry | null>(() => initialHydration.selectedScope)
  const [loadedFiles, setLoadedFiles] = useState<{
    scopeKey: string
    owner: LoadedScopeEntry
    files: readonly DiffFileSummary[]
  } | null>(() => initialHydration.loadedFiles)
  const loadedFilesRef = useRef(loadedFiles)
  loadedFilesRef.current = loadedFiles
  const files = loadedFiles && loadedFiles.scopeKey === selectedScope?.key ? loadedFiles.files : EMPTY_FILES
  const hasAnyFiles = files.length > 0
  const [filesLoading, setFilesLoading] = useState(false)
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(() => initialHydration.selectedFilePath)
  const [pinnedTarget, setPinnedTarget] = useState<{ scopeKey: string; path: string } | null>(null)
  const [searchQuery, setSearchQuery] = useState(() => sessionRecord?.searchQuery ?? '')
  const searchQueryRef = useRef(searchQuery)
  searchQueryRef.current = searchQuery
  const [narrowTreeOpen, setNarrowTreeOpen] = useState(false)
  const [containerWidth, setContainerWidth] = useState(0)
  const [ignoredPaths, setIgnoredPaths] = useState<ReadonlySet<string>>(EMPTY_IGNORED_PATHS)
  // Undefined while looking up a target, null after selection, or the missing scope ID for retry.
  const [unmatchedTargetScopeId, setUnmatchedTargetScopeId] = useState<string | null | undefined>(null)
  const [startedTargetSeq, setStartedTargetSeq] = useState(-1)

  const rootRef = useRef<HTMLDivElement>(null)
  const userInteractedRef = useRef(false)
  const lastConsumedTargetSeqRef = useRef(-1)
  const latestTargetSeqRef = useRef(-1)
  latestTargetSeqRef.current = targetRequest?.seq ?? -1
  const toolCallScopeLabelRef = useRef('')
  toolCallScopeLabelRef.current = t('agent.diff.tool_call_scope_label')

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const updateWidth = (width: number) => {
      if (width > 0) setContainerWidth((prev) => (Math.abs(prev - width) < 1 ? prev : width))
    }
    updateWidth(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) updateWidth(entry.contentRect.width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const isWide = containerWidth === 0 || containerWidth >= DIFF_SPLIT_TREE_MIN_WIDTH_PX
  const hasMeasuredWide = containerWidth >= DIFF_SPLIT_TREE_MIN_WIDTH_PX
  const isCompactHeader = containerWidth > 0 && containerWidth < DIFF_COMPACT_HEADER_WIDTH_PX
  const workspacePinKey = scope.workspacePath ?? '__default__'
  const treePinned = !unpinnedTreeWorkspaces.includes(workspacePinKey)
  const effectiveShowTree = isWide ? treePinned : narrowTreeOpen
  const effectiveDiffStyle = isCompactHeader ? 'unified' : settings.diffStyle
  const overflow = settings.wordWrap ? 'wrap' : 'scroll'
  const treeOnRight = isWide && settings.treePosition === 'right'
  const [rawSavedTreeWidth] = usePersistCache('ui.agent.diff_pane.tree_width')
  const savedTreeWidth = clampDiffTreeWidth(rawSavedTreeWidth)

  // Invalidate dehydrated placeholder heights when diff layout geometry changes.
  const widthBucket = Math.round(containerWidth / 40)
  const layoutVersionRef = useRef(0)
  const prevLayoutKeyRef = useRef(`${effectiveDiffStyle}:${overflow}:${widthBucket}`)
  const currentLayoutKey = `${effectiveDiffStyle}:${overflow}:${widthBucket}`
  if (prevLayoutKeyRef.current !== currentLayoutKey) {
    prevLayoutKeyRef.current = currentLayoutKey
    layoutVersionRef.current += 1
  }
  const layoutVersion = layoutVersionRef.current

  const pendingFilePathRef = useRef<string | null>(null)
  const scopesSeqRef = useRef(0)
  const historySeqRef = useRef(0)
  const filesSeqRef = useRef(0)
  const lastScopesBySourceKeyRef = useRef<Map<string, LoadedScopeEntry[]> | null>(null)
  if (!lastScopesBySourceKeyRef.current) {
    // Seed per-source cache from warm hydration so 150ms grace publishes preserve pending VCS scopes during SWR.
    const seeded = new Map<string, LoadedScopeEntry[]>()
    for (const entry of initialHydration.primaryScopes) {
      const sourceKey = makeSourceInstanceKey(entry.pluginId, entry.source.id, entry.generation)
      const list = seeded.get(sourceKey) ?? []
      list.push(entry)
      seeded.set(sourceKey, list)
    }
    lastScopesBySourceKeyRef.current = seeded
  }
  const lastHistoryBySourceKeyRef = useRef(new Map<string, LoadedScopeEntry[]>())
  const selectedFilePathRef = useRef<string | null>(null)
  selectedFilePathRef.current = selectedFilePath
  const sectionRefs = useRef(new Map<string, HTMLDivElement>())
  const pendingScrollPathRef = useRef<string | null>(null)
  const [scrollHost, setScrollHost] = useState<HTMLDivElement | null>(null)

  const loadedOwner = loadedFiles?.owner ?? null

  const [depsRef] = useState<{ current: DiffReviewPanelActionDeps }>(() => ({
    current: {
      active,
      contexts,
      fetchScheduler,
      historyLoads,
      historySeqRef,
      isWide,
      lastConsumedTargetSeqRef,
      lastHistoryBySourceKeyRef,
      latestTargetSeqRef,
      loadedOwner,
      loadedScopes,
      orderedSources,
      pendingFilePathRef,
      pendingScrollPathRef,
      pluginHostBridge,
      previews,
      registryCache,
      scope,
      scopeLoads,
      sectionRefs,
      selectedFilePathRef,
      sessionCachePrefix,
      sessionStorageKey,
      setHistoryLoading,
      setHistoryScopes,
      setLastScopePref,
      setNarrowTreeOpen,
      setPinnedTarget,
      setRefreshSeq,
      setSearchQuery,
      setSelectedFilePath,
      setSelectedScope,
      setSessionReviewMap,
      setSettings,
      setUnmatchedTargetScopeId,
      setUnpinnedTreeWorkspaces,
      userInteractedRef,
      workspacePinKey
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      active,
      contexts,
      fetchScheduler,
      historyLoads,
      historySeqRef,
      isWide,
      lastConsumedTargetSeqRef,
      lastHistoryBySourceKeyRef,
      latestTargetSeqRef,
      loadedOwner,
      loadedScopes,
      orderedSources,
      pendingFilePathRef,
      pendingScrollPathRef,
      pluginHostBridge,
      previews,
      registryCache,
      scope,
      scopeLoads,
      sectionRefs,
      selectedFilePathRef,
      sessionCachePrefix,
      sessionStorageKey,
      setHistoryLoading,
      setHistoryScopes,
      setLastScopePref,
      setNarrowTreeOpen,
      setPinnedTarget,
      setRefreshSeq,
      setSearchQuery,
      setSelectedFilePath,
      setSelectedScope,
      setSessionReviewMap,
      setSettings,
      setUnmatchedTargetScopeId,
      setUnpinnedTreeWorkspaces,
      userInteractedRef,
      workspacePinKey
    }
  }, [
    depsRef,
    active,
    contexts,
    fetchScheduler,
    historyLoads,
    isWide,
    loadedOwner,
    loadedScopes,
    orderedSources,
    pluginHostBridge,
    previews,
    registryCache,
    scope,
    scopeLoads,
    sessionCachePrefix,
    sessionStorageKey,
    setLastScopePref,
    setSessionReviewMap,
    setSettings,
    setUnpinnedTreeWorkspaces,
    workspacePinKey
  ])
  const [actions] = useState(() => createDiffReviewPanelActions(depsRef))
  const {
    getOrCreateSessionSnapshot,
    handleRefresh,
    handleResetFilters,
    handleSelectFile,
    handleSelectScopeKey,
    handleToggleReviewed,
    handleToggleTree,
    loadDeferredHistoryScopes,
    loadDiff,
    loadFullContents,
    persistSearchQuery,
    readFullContents,
    registerSection
  } = actions

  // Called synchronously during render by DiffFileSection, so close over the current render's owner.
  const peekDiff = useCallback<DiffReviewActions['peekDiff']>(
    (file, contextVersion, full) => {
      if (!loadedOwner || full) return undefined
      const version = file.contentDigest ?? contextVersion ?? (loadedOwner.pluginId ? undefined : file)
      if (!version) return undefined
      return previews.get(`${sessionCachePrefix}${loadedOwner.key}\0${file.path}`, version)
    },
    [loadedOwner, previews, sessionCachePrefix]
  )

  const builtInSubscription = builtInSource.subscribe ? builtInSource : undefined
  // A new session projection must not tear down unrelated plugin subscriptions.
  useEffect(() => {
    if (!active) return
    const unsubscribers: Array<() => void> = []
    const entries: DiffSourceEntry[] = pluginSources.map((entry) => ({
      pluginId: entry.pluginId,
      generation: pluginHostBridge?.getBarrier?.(entry.pluginId).generation || undefined,
      contribution: entry.contribution
    }))
    if (builtInSubscription) entries.push({ contribution: builtInSubscription })
    for (const entry of entries) {
      if (!entry.contribution.subscribe) continue
      try {
        const unsub = entry.contribution.subscribe(createDiffSourceContext(scope, pluginHostBridge, entry), () => {
          const key = makeSourceInstanceKey(entry.pluginId, entry.contribution.id, entry.generation)
          scopeLoads.get(key)?.controller.abort()
          scopeLoads.delete(key)
          historyLoads.get(key)?.controller.abort()
          historyLoads.delete(key)
          lastHistoryBySourceKeyRef.current.delete(key)
          setRefreshSeq((prev) => prev + 1)
        })
        if (typeof unsub === 'function') unsubscribers.push(unsub)
      } catch (error) {
        logger.warn(`Diff source "${entry.contribution.id}" subscribe threw`, {
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    return () => {
      for (const unsub of unsubscribers) {
        try {
          unsub()
        } catch (error) {
          logger.warn('Diff source unsubscribe threw', {
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }
  }, [active, pluginSources, pluginHostBridge, builtInSubscription, scope, scopeLoads, historyLoads])

  // Load primary scopes across built-in and plugin diff sources with deterministic precedence.
  useEffect(() => {
    if (!active) return
    const seq = ++scopesSeqRef.current
    const controller = new AbortController()

    const target = targetRequest?.target
    setStartedTargetSeq(targetRequest?.seq ?? -1)
    if (target && target.kind !== 'tool-call' && targetRequest.seq !== lastConsumedTargetSeqRef.current) {
      setUnmatchedTargetScopeId(undefined)
      pendingFilePathRef.current = null
    } else {
      setUnmatchedTargetScopeId(null)
    }
    const cache = lastScopesBySourceKeyRef.current!
    const sources = orderedSources.map(({ pluginId, contribution, generation }) => ({
      pluginId,
      generation,
      contribution,
      key: makeSourceInstanceKey(pluginId, contribution.id, generation)
    }))
    const pending = new Set(sources.map((source) => source.key))
    for (const [key, load] of scopeLoads) {
      if (!pending.has(key)) {
        load.controller.abort()
        scopeLoads.delete(key)
      }
    }
    const builtInSourceKey = makeScopeKey('', builtInSource.id)
    let removedSource = false
    for (const key of cache.keys()) {
      if (!pending.has(key)) {
        cache.delete(key)
        removedSource = true
      }
    }

    let graceElapsed = removedSource
    let timedOut = false
    let historyFallbackStarted = false
    const stale = () => controller.signal.aborted || seq !== scopesSeqRef.current

    function publish(extraHistory: readonly LoadedScopeEntry[] = []) {
      if (stale()) return
      const complete = pending.size === 0
      if (complete) {
        clearTimeout(graceTimer)
        clearTimeout(timeoutTimer)
      }
      const request = targetRequest && targetRequest.seq !== lastConsumedTargetSeqRef.current ? targetRequest : null
      const reqTarget = request?.target
      const flatPrimary = sources.flatMap(({ key }) => cache.get(key) ?? [])
      const cachedHistory = sources.flatMap(({ key }) => lastHistoryBySourceKeyRef.current.get(key) ?? [])
      const allAvailable = mergeScopedLists(flatPrimary, extraHistory.length ? extraHistory : cachedHistory)
      let matched: LoadedScopeEntry | undefined
      if (reqTarget?.kind === 'tool-call') {
        const id = TOOL_CALL_SCOPE_PREFIX + reqTarget.toolCallId
        matched = {
          key: makeScopeKey(builtInSource.id, id),
          source: builtInSource,
          descriptor: { id, kind: 'tool-call', group: 'session', label: toolCallScopeLabelRef.current }
        }
      } else if (reqTarget) {
        // Cached scopes keep an existing selection visible, but cannot confirm a new target.
        matched = allAvailable.find((item) => {
          if (pending.has(makeSourceInstanceKey(item.pluginId, item.source.id, item.generation))) return false
          return reqTarget.kind === 'turn'
            ? item.source === builtInSource && item.descriptor.id === TURN_SCOPE_PREFIX + reqTarget.turnId
            : item.descriptor.id === reqTarget.scopeId
        })
      }

      if (!complete && !graceElapsed && !matched) return
      setPrimaryScopes(flatPrimary)
      setScopesLoaded(complete || timedOut || flatPrimary.length > 0)
      if (complete) {
        const snapshot = getOrCreateSessionSnapshot()
        if (snapshot) {
          snapshot.primaryScopes = flatPrimary.map((entry) => ({
            key: entry.key,
            pluginId: entry.pluginId,
            sourceId: entry.source.id,
            descriptor: entry.descriptor
          }))
        }
      }
      if (request && matched) {
        userInteractedRef.current = true
        lastConsumedTargetSeqRef.current = request.seq
        setUnmatchedTargetScopeId(null)
        pendingFilePathRef.current = reqTarget?.filePath ?? null
        setSelectedFilePath(null)
        setFilesLoading(true)
        setSelectedScope(matched)
        return
      }
      if (request) {
        pendingFilePathRef.current = null
        if (reqTarget) {
          const targetPending = reqTarget.kind === 'turn' ? pending.has(builtInSourceKey) : !complete
          if (targetPending) return
          if (
            reqTarget.kind === 'scope' &&
            !historyFallbackStarted &&
            sources.some(({ contribution }) => typeof contribution.listHistoryScopes === 'function')
          ) {
            historyFallbackStarted = true
            void loadDeferredHistoryScopes().then((loadedHistory) => {
              if (!stale()) publish(loadedHistory)
            })
            return
          }
          setUnmatchedTargetScopeId(reqTarget.kind === 'scope' ? reqTarget.scopeId : null)
        } else {
          lastConsumedTargetSeqRef.current = request.seq
        }
      }

      const remembered = sessionRecordRef.current?.selectedScope
      // If the session remembered a deferred history scope, hydrate history once automatically.
      if (
        complete &&
        !userInteractedRef.current &&
        remembered &&
        !allAvailable.some((item) => item.key === makeScopeKey(remembered.sourceId, remembered.scopeId)) &&
        !historyFallbackStarted &&
        sources.some(({ contribution }) => typeof contribution.listHistoryScopes === 'function')
      ) {
        historyFallbackStarted = true
        void loadDeferredHistoryScopes().then((loadedHistory) => {
          if (!stale()) publish(loadedHistory)
        })
      }

      setSelectedScope((current) => {
        if (current?.descriptor.kind === 'tool-call' && current.source.id === builtInSource.id) {
          return current.source === builtInSource ? current : { ...current, source: builtInSource }
        }
        // Once the user explicitly chose a scope, keep it as long as it remains available.
        if (userInteractedRef.current && current) {
          const preserved = allAvailable.find((item) => item.key === current.key)
          if (preserved) return preserved
        }
        // Before user interaction, always resolve deterministically so fast low-priority sources never lock out VCS.
        return resolvePreferredScope(allAvailable, remembered, lastScopePrefRef.current)
      })
    }

    const graceTimer = setTimeout(() => {
      if (stale()) return
      graceElapsed = true
      publish()
    }, SCOPE_INITIAL_SETTLE_GRACE_MS)
    const timeoutTimer = setTimeout(() => {
      if (stale()) return
      timedOut = true
      graceElapsed = true
      for (const { key, contribution } of sources) {
        if (pending.has(key)) logger.warn(`Diff source "${contribution.id}" listScopes still pending`)
      }
      publish()
    }, SCOPE_SOURCE_TIMEOUT_MS)

    async function loadSource({ key, pluginId, generation, contribution }: (typeof sources)[number]) {
      let load = scopeLoads.get(key)
      if (load?.source !== contribution) {
        load?.controller.abort()
        const request = new AbortController()
        const result = (async () => {
          try {
            const descriptors = await contribution.listScopes(
              createDiffSourceContext(scope, pluginHostBridge, { pluginId, generation }, request.signal)
            )
            return descriptors.map((descriptor) => ({
              key: makeScopeKey(contribution.id, descriptor.id),
              pluginId,
              generation,
              source: contribution,
              descriptor
            }))
          } catch (error) {
            if (!request.signal.aborted)
              logger.warn(`Diff source "${contribution.id}" listScopes failed`, {
                error: error instanceof Error ? error.message : String(error)
              })
            return []
          }
        })()
        load = { source: contribution, controller: request, result }
        scopeLoads.set(key, load)
      }
      const scopes = await load.result
      if (stale() || load.controller.signal.aborted) return
      cache.set(key, scopes)
      pending.delete(key)
      publish()
    }

    if (removedSource || targetRequest?.target?.kind === 'tool-call') publish()
    for (const source of sources) void loadSource(source)

    return () => {
      clearTimeout(graceTimer)
      clearTimeout(timeoutTimer)
      controller.abort()
    }
  }, [
    active,
    orderedSources,
    pluginHostBridge,
    scope,
    scopeLoads,
    historyLoads,
    pluginI18nVersion,
    refreshSeq,
    targetRequest,
    builtInSource,
    loadDeferredHistoryScopes,
    getOrCreateSessionSnapshot,
    registryCache,
    sessionStorageKey
  ])

  // Keep an open tree interactive, but suspend its preview from the first render of a new request.
  const target = targetRequest?.target
  const awaitingTarget = Boolean(
    target &&
    target.kind !== 'tool-call' &&
    (targetRequest.seq !== startedTargetSeq || unmatchedTargetScopeId === undefined)
  )

  // Load files for the selected scope.
  useEffect(() => {
    if (!active || awaitingTarget || !selectedScope) {
      if (!selectedScope) {
        setLoadedFiles(null)
        setSelectedFilePath(null)
      }
      return
    }

    const seq = ++filesSeqRef.current
    const controller = new AbortController()
    const ctx = createDiffSourceContext(scope, pluginHostBridge, selectedScope, controller.signal)
    const snapshot = getOrCreateSessionSnapshot()
    if (snapshot) snapshot.selectedScopeKey = selectedScope.key

    // Keep cached files visible during background SWR revalidation instead of flashing a skeleton.
    if (loadedFilesRef.current?.scopeKey !== selectedScope.key) {
      setFilesLoading(true)
    }
    void (async () => {
      try {
        const nextFiles = await selectedScope.source.listFiles(ctx, selectedScope.descriptor.id)
        if (controller.signal.aborted || seq !== filesSeqRef.current) return
        setLoadedFiles({ scopeKey: selectedScope.key, owner: selectedScope, files: nextFiles })
        setFilesLoading(false)

        const pendingTargetPath = pendingFilePathRef.current
        pendingFilePathRef.current = null
        const targetCandidate = pendingTargetPath ?? selectedFilePathRef.current ?? undefined
        const resolved = findMatchingFile(nextFiles, targetCandidate)
        if (pendingTargetPath && resolved) {
          pendingScrollPathRef.current = resolved.path
          setPinnedTarget({ scopeKey: selectedScope.key, path: resolved.path })
          const activeQuery = searchQueryRef.current.trim().toLowerCase()
          if (
            activeQuery &&
            !resolved.path.toLowerCase().includes(activeQuery) &&
            !(resolved.previousPath?.toLowerCase().includes(activeQuery) ?? false)
          ) {
            persistSearchQuery('')
          }
        }
        setSelectedFilePath(resolved?.path ?? null)
        if (sessionStorageKey) {
          saveCachedSessionFiles(registryCache, sessionStorageKey, selectedScope.key, nextFiles, resolved?.path ?? null)
        }
      } catch (error) {
        if (controller.signal.aborted || seq !== filesSeqRef.current) return
        logger.warn(`Diff source "${selectedScope.source.id}" listFiles failed`, {
          error: error instanceof Error ? error.message : String(error)
        })
        setLoadedFiles(null)
        setSelectedFilePath(null)
        setFilesLoading(false)
      }
    })()

    return () => {
      controller.abort()
    }
  }, [
    active,
    awaitingTarget,
    selectedScope,
    pluginHostBridge,
    scope,
    refreshSeq,
    getOrCreateSessionSnapshot,
    persistSearchQuery,
    registryCache,
    sessionStorageKey
  ])

  // Classify workspace-ignored files for built-in session/turn scopes when `hideIgnored` is enabled.
  const isBuiltInScope = Boolean(selectedScope && !selectedScope.pluginId)
  const ignoreClassifiers = useMemo<DiffSourceEntry[]>(() => {
    const pluginClassifiers = orderedSources.filter(
      (entry) => Boolean(entry.pluginId) && typeof entry.contribution.classifyIgnoredPaths === 'function'
    )
    if (pluginClassifiers.length > 0) return pluginClassifiers
    return typeof builtInSource.classifyIgnoredPaths === 'function' ? [{ contribution: builtInSource }] : []
  }, [orderedSources, builtInSource])
  const canHideIgnored = isBuiltInScope && ignoreClassifiers.length > 0

  useEffect(() => {
    if (!active || !canHideIgnored || !settings.hideIgnored || files.length === 0) {
      setIgnoredPaths(EMPTY_IGNORED_PATHS)
      return
    }
    const controller = new AbortController()
    const filePaths = files.map((file) => file.path)
    void (async () => {
      const merged = new Set<string>()
      await Promise.all(
        ignoreClassifiers.map(async (entry) => {
          try {
            const ignored = await entry.contribution.classifyIgnoredPaths!(
              createDiffSourceContext(scope, pluginHostBridge, entry, controller.signal),
              filePaths
            )
            for (const p of ignored) merged.add(p)
          } catch {
            /* ignore classifier failures; non-Git workspaces stay unaffected */
          }
        })
      )
      if (!controller.signal.aborted) {
        setIgnoredPaths(merged.size > 0 ? merged : EMPTY_IGNORED_PATHS)
      }
    })()
    return () => controller.abort()
  }, [active, canHideIgnored, settings.hideIgnored, files, ignoreClassifiers, pluginHostBridge, scope])

  const reviewedFilesForScope = selectedScope ? sessionRecord?.reviewedByScope?.[selectedScope.key] : undefined

  const reviewedPaths = useMemo(() => {
    if (!reviewedFilesForScope || files.length === 0) return new Set<string>()
    const set = new Set<string>()
    for (const file of files) {
      if (isFileReviewed(reviewedFilesForScope, file.path, file.contentDigest)) {
        set.add(file.path)
      }
    }
    return set
  }, [reviewedFilesForScope, files])

  const pinnedPaths = useMemo(
    () => (pinnedTarget && pinnedTarget.scopeKey === selectedScope?.key ? new Set([pinnedTarget.path]) : undefined),
    [pinnedTarget, selectedScope?.key]
  )

  const filterResult = useMemo(
    () =>
      applyDiffFileFilters(files, {
        query: searchQuery,
        hideTests: settings.hideTests,
        hideIgnored: canHideIgnored && settings.hideIgnored,
        hideGenerated: settings.hideGenerated,
        hideReviewed: settings.hideReviewed,
        ignoredPaths: canHideIgnored ? ignoredPaths : undefined,
        reviewedFiles: reviewedFilesForScope,
        pinnedPaths
      }),
    [
      files,
      searchQuery,
      settings.hideTests,
      settings.hideIgnored,
      settings.hideGenerated,
      settings.hideReviewed,
      canHideIgnored,
      ignoredPaths,
      reviewedFilesForScope,
      pinnedPaths
    ]
  )
  const visibleFiles = filterResult.visibleFiles
  const hasVisibleFiles = visibleFiles.length > 0

  const selectedFile = useMemo(
    () => (awaitingTarget ? null : (visibleFiles.find((file) => file.path === selectedFilePath) ?? null)),
    [awaitingTarget, visibleFiles, selectedFilePath]
  )

  // Scroll to the file picked from the tree or a direct target request once its section exists.
  useEffect(() => {
    const path = pendingScrollPathRef.current
    if (!path || !visibleFiles.some((file) => file.path === path)) return
    pendingScrollPathRef.current = null
    sectionRefs.current.get(path)?.scrollIntoView?.({ block: 'start' })
  }, [visibleFiles, selectedFilePath, narrowTreeOpen])

  // Keep the tree highlight in sync with the topmost visible section via IntersectionObserver,
  // plus a single O(1) scroll-bottom check for short trailing sections.
  useEffect(() => {
    if (!hasVisibleFiles || awaitingTarget || !scrollHost) return
    const viewport = scrollHost.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (!viewport) return

    let observer: IntersectionObserver | undefined
    if (typeof IntersectionObserver !== 'undefined') {
      const intersecting = new Set<string>()
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const filePath = (entry.target as HTMLElement).dataset.file
            if (!filePath) continue
            if (entry.isIntersecting) intersecting.add(filePath)
            else intersecting.delete(filePath)
          }
          for (const file of visibleFiles) {
            if (intersecting.has(file.path)) {
              setSelectedFilePath((prev) => (prev === file.path ? prev : file.path))
              break
            }
          }
        },
        { root: viewport, rootMargin: '-40px 0px -70% 0px', threshold: 0 }
      )
      for (const file of visibleFiles) {
        const element = sectionRefs.current.get(file.path)
        if (element) observer.observe(element)
      }
    }

    let frame = 0
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1) {
          const lastPath = visibleFiles[visibleFiles.length - 1]?.path ?? null
          if (lastPath) setSelectedFilePath((prev) => (prev === lastPath ? prev : lastPath))
        }
      })
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      observer?.disconnect()
      viewport.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [hasVisibleFiles, visibleFiles, scrollHost, awaitingTarget])

  const scopeMenu = useMemo(() => {
    const groups = new Map<DiffScopeGroup, LoadedScopeEntry[]>()
    const turnEntries: LoadedScopeEntry[] = []
    const commitEntries: LoadedScopeEntry[] = []
    for (const entry of loadedScopes) {
      const { descriptor } = entry
      if (descriptor.kind === 'turn' && descriptor.id !== SESSION_ALL_SCOPE_ID) {
        turnEntries.push(entry)
        continue
      }
      if (descriptor.kind === 'snapshot') {
        commitEntries.push(entry)
        continue
      }
      const groupName: DiffScopeGroup = descriptor.group ?? 'workspace'
      const list = groups.get(groupName) ?? []
      list.push(entry)
      groups.set(groupName, list)
    }
    const hasDeferredHistorySources = orderedSources.some(
      (entry) => typeof entry.contribution.listHistoryScopes === 'function'
    )
    const sections: Array<{ group: DiffScopeGroup; entries: LoadedScopeEntry[] }> = []
    for (const groupName of SCOPE_GROUPS_ORDER) {
      const entries = groups.get(groupName) ?? []
      if (groupName === 'history') {
        if (
          entries.length ||
          turnEntries.length ||
          commitEntries.length ||
          (historyLoading && hasDeferredHistorySources)
        ) {
          sections.push({ group: groupName, entries })
        }
      } else if (entries.length) {
        sections.push({ group: groupName, entries })
      }
    }
    return {
      sections,
      turnEntries,
      commitEntries,
      // Sources list turn scopes newest-first, so the first turn is the latest shortcut.
      latestTurn: turnEntries[0] ?? null
    }
  }, [loadedScopes, orderedSources, historyLoading])

  const renderScopeRadioItem = (entry: LoadedScopeEntry) => (
    <DropdownMenuRadioItem key={entry.key} value={entry.key} className="gap-2 text-xs">
      <span className="min-w-0 flex-1 wrap-anywhere">{entry.descriptor.label}</span>
      {entry.descriptor.badge ? (
        <span className="font-code shrink-0 text-[11px] text-muted-foreground">{entry.descriptor.badge}</span>
      ) : null}
    </DropdownMenuRadioItem>
  )

  const ScopeAdornmentComponent = selectedScope?.source.scopeAdornment
  const scopeAdornmentNode =
    ScopeAdornmentComponent && selectedScope
      ? wrapPluginElement(
          selectedScope.pluginId,
          <ScopeAdornmentComponent
            scope={scope}
            scopeDescriptor={selectedScope.descriptor}
            files={files}
            selectedFile={selectedFile}
            refresh={handleRefresh}
          />
        )
      : null

  const HeaderActionsComponent = selectedScope?.source.headerActions
  const headerActionsNode =
    HeaderActionsComponent && selectedScope
      ? wrapPluginElement(
          selectedScope.pluginId,
          <HeaderActionsComponent
            scope={scope}
            scopeDescriptor={selectedScope.descriptor}
            files={files}
            selectedFile={selectedFile}
            refresh={handleRefresh}
          />
        )
      : null

  const renderTreeFileActions = useMemo(() => {
    const FileActionsComponent = selectedScope?.source.fileActions
    if (!FileActionsComponent || !selectedScope) return undefined
    const activeScope = selectedScope
    return (file: DiffFileSummary) =>
      wrapPluginElement(
        activeScope.pluginId,
        <FileActionsComponent
          scope={scope}
          scopeDescriptor={activeScope.descriptor}
          file={file}
          refresh={handleRefresh}
        />
      )
  }, [selectedScope, scope, handleRefresh])

  const supportsFullContents = Boolean(loadedFiles?.owner.source.loadFileContents)
  const reviewContext = useMemo<DiffReviewContextValue>(
    () => ({
      state: {
        panelActive: active,
        supportsFullContents,
        diffStyle: effectiveDiffStyle,
        overflow,
        autoCollapseReviewed: settings.autoCollapseReviewed,
        refreshSeq,
        layoutVersion
      },
      actions: {
        peekDiff,
        loadDiff,
        loadFullContents,
        readFullContents,
        toggleReviewed: handleToggleReviewed,
        refresh: handleRefresh,
        comment: onLineComment,
        openFileInEditor: onOpenFileInEditor
      },
      meta: {
        registerSection,
        renderFileActions: renderTreeFileActions
      }
    }),
    [
      active,
      supportsFullContents,
      effectiveDiffStyle,
      overflow,
      settings.autoCollapseReviewed,
      refreshSeq,
      layoutVersion,
      peekDiff,
      loadDiff,
      loadFullContents,
      readFullContents,
      handleToggleReviewed,
      handleRefresh,
      onLineComment,
      onOpenFileInEditor,
      registerSection,
      renderTreeFileActions
    ]
  )

  const loadingFilePath = awaitingTarget || (filesLoading && !selectedFilePath) ? target?.filePath : null
  const loadingState = <DiffSkeleton split={effectiveDiffStyle === 'split'} path={loadingFilePath} />
  const treeContent = (
    <DiffFileTree
      files={visibleFiles}
      preFiltered
      reviewedPaths={reviewedPaths}
      selectedFilePath={selectedFilePath}
      onSelectFile={handleSelectFile}
      searchQuery={searchQuery}
      onSearchQueryChange={persistSearchQuery}
      renderFileActions={renderTreeFileActions}
      emptyMessage={
        hasAnyFiles && !hasVisibleFiles
          ? t('agent.diff.filters.all_hidden_description', { count: files.length })
          : selectedScope?.descriptor.emptyMessage
      }
    />
  )

  const diffViewerColumn = (
    <div
      className={
        isWide
          ? 'flex min-w-0 flex-1 flex-col overflow-hidden bg-chat-message-well-solid text-card-foreground'
          : 'flex w-full min-w-0 flex-1 flex-col overflow-hidden bg-chat-message-well-solid text-card-foreground'
      }>
      <div ref={setScrollHost} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ScrollArea className="min-h-0 flex-1">
          {awaitingTarget || !loadedFiles || (filesLoading && !selectedFilePath) ? (
            <div className="p-2">{loadingState}</div>
          ) : hasAnyFiles && !hasVisibleFiles ? (
            <div
              data-testid="diff-filtered-empty-state"
              className="flex min-h-48 flex-col items-center justify-center gap-3 p-6 text-center">
              <EmptyState
                icon={ListFilter}
                title={t('agent.diff.filters.all_hidden_title')}
                description={t('agent.diff.filters.all_hidden_description', { count: files.length })}
              />
              <Button type="button" variant="outline" size="sm" onClick={handleResetFilters}>
                {t('agent.diff.filters.reset')}
              </Button>
            </div>
          ) : (
            <DiffReviewProvider value={reviewContext}>
              {visibleFiles.map((file) => (
                <DiffFileSection
                  key={`${selectedScope?.key ?? ''}\0${file.path}`}
                  ownerKey={loadedFiles.owner.key}
                  pluginId={loadedFiles.owner.pluginId}
                  file={file}
                  contextVersion={loadedFiles.owner.pluginId ? undefined : builtInSource.contextVersion?.(file.path)}
                  selected={file.path === selectedFilePath}
                  reviewed={reviewedPaths.has(file.path)}
                  canReview={Boolean(sessionStorageKey && file.contentDigest)}
                />
              ))}
            </DiffReviewProvider>
          )}
        </ScrollArea>
      </div>
    </div>
  )

  const treeToggleButton = hasAnyFiles ? (
    <Tooltip content={effectiveShowTree ? t('agent.diff.hide_file_tree') : t('agent.diff.show_file_tree')} delay={600}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="diff-tree-toggle"
        className={cn(
          TOOLBAR_BUTTON_CLASS,
          'shrink-0',
          effectiveShowTree && 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
        )}
        aria-label={effectiveShowTree ? t('agent.diff.hide_file_tree') : t('agent.diff.show_file_tree')}
        aria-pressed={effectiveShowTree}
        onClick={handleToggleTree}>
        <List size={16} />
      </Button>
    </Tooltip>
  ) : null

  const activeFilterBadgeCount =
    (settings.hideTests ? 1 : 0) +
    (canHideIgnored && settings.hideIgnored ? 1 : 0) +
    (settings.hideGenerated ? 1 : 0) +
    (settings.hideReviewed ? 1 : 0)

  const filterMenuButton = (
    <DropdownMenu>
      <Tooltip content={t('agent.diff.filters.title')} delay={600}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant={activeFilterBadgeCount > 0 ? 'secondary' : 'ghost'}
            size="icon-sm"
            data-testid="diff-filter-menu-trigger"
            className={cn('relative shrink-0', activeFilterBadgeCount === 0 && TOOLBAR_BUTTON_CLASS)}
            aria-label={t('agent.diff.filters.title')}>
            <ListFilter size={16} />
            {activeFilterBadgeCount > 0 ? (
              <span
                data-testid="diff-filter-active-count"
                className="font-code pointer-events-none absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] text-primary-foreground">
                {activeFilterBadgeCount}
              </span>
            ) : null}
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-[11px] text-muted-foreground">
          {t('agent.diff.filters.title')}
        </DropdownMenuLabel>
        <DropdownMenuCheckboxItem
          checked={settings.hideTests}
          onCheckedChange={(checked) => {
            setPinnedTarget(null)
            void setSettings({ hideTests: checked === true })
          }}
          onSelect={(event) => event.preventDefault()}>
          {t('agent.diff.filters.hide_tests')}
        </DropdownMenuCheckboxItem>
        {canHideIgnored ? (
          <DropdownMenuCheckboxItem
            checked={settings.hideIgnored}
            onCheckedChange={(checked) => {
              setPinnedTarget(null)
              void setSettings({ hideIgnored: checked === true })
            }}
            onSelect={(event) => event.preventDefault()}>
            {t('agent.diff.filters.hide_ignored')}
          </DropdownMenuCheckboxItem>
        ) : null}
        <DropdownMenuCheckboxItem
          checked={settings.hideGenerated}
          onCheckedChange={(checked) => {
            setPinnedTarget(null)
            void setSettings({ hideGenerated: checked === true })
          }}
          onSelect={(event) => event.preventDefault()}>
          {t('agent.diff.filters.hide_generated')}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={settings.hideReviewed}
          onCheckedChange={(checked) => {
            setPinnedTarget(null)
            void setSettings({ hideReviewed: checked === true })
          }}
          onSelect={(event) => event.preventDefault()}>
          {t('agent.diff.filters.hide_reviewed')}
        </DropdownMenuCheckboxItem>
        {filterResult.hasActiveFilters ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem inset onSelect={handleResetFilters}>
              {t('agent.diff.filters.reset')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const reviewedCount = reviewedPaths.size
  const hasHistorySources = orderedSources.some((entry) => typeof entry.contribution.listHistoryScopes === 'function')

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col overflow-hidden text-card-foreground">
      {renderHeaderMenu?.(<DiffPaneSettingsMenuItems compactHeader={isCompactHeader} />)}
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-border py-1 pr-2 pl-3">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {treeOnRight ? null : treeToggleButton}

          {selectedScope || loadedScopes.length > 0 || (scopesLoaded && hasHistorySources) ? (
            <DropdownMenu
              onOpenChange={(open) => {
                if (open) void loadDeferredHistoryScopes()
              }}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="diff-scope-picker"
                  className="max-w-full min-w-0 shrink gap-1 overflow-hidden px-1.5 text-sm text-foreground hover:bg-accent">
                  <span className="min-w-0 truncate">
                    {selectedScope?.descriptor.triggerLabel ??
                      selectedScope?.descriptor.label ??
                      t('agent.right_pane.tabs.changes')}
                  </span>
                  {!isCompactHeader && selectedScope?.descriptor.badge ? (
                    <span className="font-code shrink-0 text-[11px] text-muted-foreground">
                      {selectedScope.descriptor.badge}
                    </span>
                  ) : null}
                  <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
                {scopeMenu.sections.length === 0 && !historyLoading ? (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">{t('agent.diff.empty.title')}</div>
                ) : null}
                {scopeMenu.sections.map((section, sectionIndex) => (
                  <Fragment key={section.group}>
                    {sectionIndex > 0 && <DropdownMenuSeparator />}
                    <DropdownMenuLabel className="text-[11px] text-muted-foreground">
                      {t(SCOPE_GROUP_LABEL_KEY[section.group])}
                    </DropdownMenuLabel>
                    {section.group === 'history' ? (
                      <>
                        {section.entries.length > 0 ? (
                          <DropdownMenuRadioGroup value={selectedScope?.key ?? ''} onValueChange={handleSelectScopeKey}>
                            {section.entries.map(renderScopeRadioItem)}
                          </DropdownMenuRadioGroup>
                        ) : null}
                        {scopeMenu.latestTurn ? (
                          <DropdownMenuRadioGroup value={selectedScope?.key ?? ''} onValueChange={handleSelectScopeKey}>
                            <DropdownMenuRadioItem
                              value={scopeMenu.latestTurn.key}
                              data-testid="diff-scope-latest-turn"
                              className="gap-2 text-xs">
                              <span className="min-w-0 flex-1 truncate">{t('agent.diff.scope_latest_turn')}</span>
                            </DropdownMenuRadioItem>
                          </DropdownMenuRadioGroup>
                        ) : null}
                        {scopeMenu.turnEntries.length > 0 ? (
                          <DropdownMenuSub>
                            <DropdownMenuSubTrigger
                              inset
                              className="gap-2 text-xs"
                              data-testid="diff-scope-turns-trigger">
                              <span className="flex-1">{t('agent.diff.scope_submenu.turn')}</span>
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent className="max-h-72 w-72 overflow-y-auto">
                              <DropdownMenuRadioGroup
                                value={selectedScope?.key ?? ''}
                                onValueChange={handleSelectScopeKey}>
                                {scopeMenu.turnEntries.map(renderScopeRadioItem)}
                              </DropdownMenuRadioGroup>
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        ) : null}
                        {scopeMenu.commitEntries.length > 0 ? (
                          <DropdownMenuSub>
                            <DropdownMenuSubTrigger
                              inset
                              className="gap-2 text-xs"
                              data-testid="diff-scope-commits-trigger">
                              <span className="flex-1">{t('agent.diff.scope_submenu.commits')}</span>
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent className="max-h-72 w-72 overflow-y-auto">
                              <DropdownMenuRadioGroup
                                value={selectedScope?.key ?? ''}
                                onValueChange={handleSelectScopeKey}>
                                {scopeMenu.commitEntries.map(renderScopeRadioItem)}
                              </DropdownMenuRadioGroup>
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        ) : null}
                        {historyLoading &&
                        section.entries.length === 0 &&
                        scopeMenu.turnEntries.length === 0 &&
                        scopeMenu.commitEntries.length === 0 ? (
                          <div className="px-2 py-1.5 text-xs text-muted-foreground">{t('common.loading')}</div>
                        ) : null}
                      </>
                    ) : (
                      <DropdownMenuRadioGroup value={selectedScope?.key ?? ''} onValueChange={handleSelectScopeKey}>
                        {section.entries.map(renderScopeRadioItem)}
                      </DropdownMenuRadioGroup>
                    )}
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className="truncate px-1 text-sm text-foreground">{t('agent.right_pane.tabs.changes')}</span>
          )}

          {scopeAdornmentNode}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!isCompactHeader && hasAnyFiles && reviewedCount > 0 ? (
            <span
              data-testid="diff-reviewed-progress"
              className="font-code flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground tabular-nums">
              <Check size={11} className="text-success" aria-hidden />
              {reviewedCount}/{files.length}
            </span>
          ) : null}
          {headerActionsNode}
          {filterMenuButton}
          <Tooltip content={t('agent.diff.refresh')} delay={600}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={TOOLBAR_BUTTON_CLASS}
              aria-label={t('agent.diff.refresh')}
              onClick={handleRefresh}>
              <RefreshCw size={16} />
            </Button>
          </Tooltip>
          {treeOnRight ? treeToggleButton : null}
          {!renderHeaderMenu ? (
            <DiffPaneSettingsMenu buttonClassName={TOOLBAR_BUTTON_CLASS} compactHeader={isCompactHeader} />
          ) : null}
          {paneActions}
        </div>
      </div>

      {unmatchedTargetScopeId && !awaitingTarget ? (
        <div
          data-testid="diff-scope-unavailable-notice"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-warning-border bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground">
          <span>{t('agent.diff.scope_unavailable')}</span>
          <Button type="button" variant="outline" size="sm" onClick={handleRefresh}>
            {t('agent.diff.refresh')}
          </Button>
        </div>
      ) : null}

      {!hasAnyFiles && (awaitingTarget || (!scopesLoaded && !selectedScope) || (selectedScope && filesLoading)) ? (
        <div className="flex min-h-0 flex-1 items-start">{loadingState}</div>
      ) : !selectedScope || !hasAnyFiles ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
          <EmptyState
            icon={FileDiff}
            title={t('agent.diff.empty.title')}
            description={selectedScope?.descriptor.emptyMessage ?? t('agent.diff.empty.description')}
          />
        </div>
      ) : isWide ? (
        effectiveShowTree ? (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {hasMeasuredWide ? (
              <DiffPaneSplit
                key={settings.treePosition}
                treeOnRight={treeOnRight}
                tree={
                  <div
                    className={cn(
                      'flex h-full w-full flex-col overflow-hidden',
                      treeOnRight ? 'border-l-[0.5px] border-border' : 'border-r-[0.5px] border-border'
                    )}>
                    {treeContent}
                  </div>
                }
                diff={diffViewerColumn}
                resizeLabel={t('agent.preview_pane.resize_tree')}
              />
            ) : (
              <>
                {!treeOnRight ? (
                  <div
                    style={{ width: `${savedTreeWidth}px` }}
                    className="flex shrink-0 flex-col border-r-[0.5px] border-border">
                    {treeContent}
                  </div>
                ) : null}
                {diffViewerColumn}
                {treeOnRight ? (
                  <div
                    style={{ width: `${savedTreeWidth}px` }}
                    className="flex shrink-0 flex-col border-l-[0.5px] border-border">
                    {treeContent}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 overflow-hidden">{diffViewerColumn}</div>
        )
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {narrowTreeOpen ? (
            <div className="flex w-full min-w-0 flex-1 flex-col text-card-foreground">{treeContent}</div>
          ) : (
            diffViewerColumn
          )}
        </div>
      )}
    </div>
  )
}
