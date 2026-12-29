import { ChevronDown, Columns2, FileDiff, PanelLeft, RefreshCw, Rows2, WrapText } from 'lucide-react'
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  createPluginRpcClient,
  PluginScopeProvider,
  useOptionalPluginUiHostBridge
} from '@cherrystudio/plugin-sdk/host'
import type { AnyContractRouter } from '@cherrystudio/plugin-sdk/ui'
import type {
  AgentDiffSourceContext,
  AgentDiffSourceContribution,
  AgentSessionScope,
  DiffFileContent,
  DiffFileFullContents,
  DiffFileSummary,
  DiffReviewTarget,
  DiffScopeDescriptor,
  DiffScopeGroup
} from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { EmptyState } from '@renderer/components/chat/primitives'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { DiffFileCache } from '@renderer/services/agentDiff'
import {
  translatePluginNamespaceKey,
  uiPluginRegistry,
  type UiPluginRegistry,
  usePluginsI18nVersion
} from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

import { DiffFileSection } from './DiffFileSection'
import { DiffFileTree } from './DiffFileTree'
import { type DiffReviewActions, type DiffReviewContextValue, DiffReviewProvider } from './DiffReviewContext'
import { DiffSkeleton } from './DiffSkeleton'
import type { DiffLineComment } from './StyledDiffView'
import { usePluginDiffSources } from './usePluginDiffSources'

const logger = loggerService.withContext('DiffReviewPanel')

const EMPTY_FILES: readonly DiffFileSummary[] = []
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
const DIFF_SPLIT_TREE_MIN_WIDTH_PX = 540
const DIFF_COMPACT_HEADER_WIDTH_PX = 460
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

export default function DiffReviewPanel(props: DiffReviewPanelProps) {
  const { sessionId, workspaceId, workspacePath } = props.scope
  return <SessionDiffReviewPanel key={JSON.stringify([sessionId, workspaceId, workspacePath])} {...props} />
}

function SessionDiffReviewPanel({
  scope,
  builtInSource,
  targetRequest,
  paneActions,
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

  const createSourceContext = useCallback(
    (
      { pluginId, generation }: Pick<DiffSourceEntry, 'pluginId' | 'generation'>,
      signal?: AbortSignal
    ): AgentDiffSourceContext => {
      if (!pluginId) {
        return { scope, signal }
      }
      const invokeRpc = pluginHostBridge?.invokeRpc
      return {
        scope,
        signal,
        ...(invokeRpc
          ? {
              createRpcClient: <TContract extends AnyContractRouter>() =>
                createPluginRpcClient<TContract>(pluginId, invokeRpc, generation)
            }
          : undefined),
        t: (key, vars) => translatePluginNamespaceKey(pluginId, key, vars)
      }
    },
    [pluginHostBridge, scope]
  )

  const orderedSources = useMemo<DiffSourceEntry[]>(() => {
    const merged: DiffSourceEntry[] = [
      ...pluginSources.map((entry) => ({
        pluginId: entry.pluginId,
        generation: pluginHostBridge?.getGeneration?.(entry.pluginId),
        contribution: entry.contribution
      })),
      { contribution: builtInSource }
    ]
    return merged.sort((a, b) => {
      const orderDiff = (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
      return orderDiff !== 0 ? orderDiff : a.contribution.id.localeCompare(b.contribution.id)
    })
  }, [pluginSources, builtInSource, pluginHostBridge])

  const [previews] = useState(() => new DiffFileCache<DiffFileContent>())
  const [contexts] = useState(() => new DiffFileCache<DiffFileFullContents | null>())
  useEffect(
    () => () => {
      previews.clear()
      contexts.clear()
    },
    [previews, contexts]
  )
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [scopeLoads] = useState(() => {
    // Requests live across updates to other sources, including while a slow plugin is pending.
    return new Map<
      string,
      { source: AgentDiffSourceContribution; controller: AbortController; result: Promise<LoadedScopeEntry[]> }
    >()
  })
  useEffect(
    () => () => {
      for (const load of scopeLoads.values()) load.controller.abort()
      scopeLoads.clear()
    },
    [active, scopeLoads, createSourceContext, pluginI18nVersion]
  )
  const [loadedScopes, setLoadedScopes] = useState<LoadedScopeEntry[]>([])
  const [scopesLoaded, setScopesLoaded] = useState(false)
  const [selectedScope, setSelectedScope] = useState<LoadedScopeEntry | null>(null)
  const [loadedFiles, setLoadedFiles] = useState<{
    scopeKey: string
    owner: LoadedScopeEntry
    files: readonly DiffFileSummary[]
  } | null>(null)
  const files = loadedFiles && loadedFiles.scopeKey === selectedScope?.key ? loadedFiles.files : EMPTY_FILES
  const hasFiles = files.length > 0
  const [filesLoading, setFilesLoading] = useState(false)
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [showTree, setShowTree] = useState(true)
  const [narrowTreeOpen, setNarrowTreeOpen] = useState(false)
  const [containerWidth, setContainerWidth] = useState(0)
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  const [overflow, setOverflow] = useState<'scroll' | 'wrap'>('scroll')
  // Undefined while looking up a target, null after selection, or the missing scope ID for retry.
  const [unmatchedTargetScopeId, setUnmatchedTargetScopeId] = useState<string | null | undefined>(null)
  const [startedTargetSeq, setStartedTargetSeq] = useState(-1)

  const rootRef = useRef<HTMLDivElement>(null)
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
  const isCompactHeader = containerWidth > 0 && containerWidth < DIFF_COMPACT_HEADER_WIDTH_PX
  const effectiveShowTree = isWide ? showTree : narrowTreeOpen
  const effectiveDiffStyle = isCompactHeader ? 'unified' : diffStyle
  const pendingFilePathRef = useRef<string | null>(null)
  const scopesSeqRef = useRef(0)
  const filesSeqRef = useRef(0)
  const lastScopesBySourceKeyRef = useRef(new Map<string, LoadedScopeEntry[]>())
  const selectedFilePathRef = useRef<string | null>(null)
  selectedFilePathRef.current = selectedFilePath
  const sectionRefs = useRef(new Map<string, HTMLDivElement>())
  const pendingScrollPathRef = useRef<string | null>(null)
  const scrollHostRef = useRef<HTMLDivElement | null>(null)
  const registerSection = useCallback((path: string, element: HTMLDivElement | null) => {
    if (element) sectionRefs.current.set(path, element)
    else sectionRefs.current.delete(path)
  }, [])

  const handleRefresh = useCallback(() => {
    for (const load of scopeLoads.values()) load.controller.abort()
    scopeLoads.clear()
    previews.clear()
    contexts.clear()
    setRefreshSeq((prev) => prev + 1)
  }, [scopeLoads, previews, contexts])

  const ownerRef = useRef<LoadedScopeEntry | null>(null)
  useLayoutEffect(() => {
    ownerRef.current = loadedFiles?.owner ?? null
  }, [loadedFiles])

  const peekDiff = useCallback<DiffReviewActions['peekDiff']>(
    (file, contextVersion, full) => {
      const owner = ownerRef.current
      if (!owner || owner.pluginId || full) return undefined
      // The summary object (plugin sources) or the timeline entry (built-in) is the cache version.
      return previews.get(`${owner.key}\0${file.path}`, contextVersion ?? file)
    },
    [previews]
  )

  const loadDiff = useCallback<DiffReviewActions['loadDiff']>(
    async (file, contextVersion, { full, signal }) => {
      const owner = ownerRef.current
      if (!owner) throw new Error('Diff source is not ready')
      const read = (readSignal: AbortSignal) =>
        owner.source.loadFileDiff(createSourceContext(owner, readSignal), owner.descriptor.id, file, { full })
      return !owner.pluginId && !full
        ? previews.load(`${owner.key}\0${file.path}`, contextVersion ?? file, read)
        : read(signal)
    },
    [createSourceContext, previews]
  )

  const loadFullContents = useCallback<DiffReviewActions['loadFullContents']>(
    (file, contextVersion, signal) => {
      const owner = ownerRef.current
      const load = owner?.source.loadFileContents
      if (!owner || !load) return Promise.resolve(null)
      const ctx = createSourceContext(owner, signal)
      const read = (readSignal: AbortSignal) => load({ ...ctx, signal: readSignal }, owner.descriptor.id, file)
      return contextVersion ? contexts.load(`${owner.key}\0${file.path}`, contextVersion, read) : read(signal)
    },
    [createSourceContext, contexts]
  )

  const readFullContents = useCallback<DiffReviewActions['readFullContents']>(
    async (file) => {
      const owner = ownerRef.current
      const load = owner?.source.loadFileContents
      if (!owner || !load) return null
      return load(createSourceContext(owner), owner.descriptor.id, file)
    },
    [createSourceContext]
  )

  const builtInSubscription = builtInSource.subscribe ? builtInSource : undefined
  // A new session projection must not tear down unrelated plugin subscriptions.
  useEffect(() => {
    if (!active) return
    const unsubscribers: Array<() => void> = []
    const entries: DiffSourceEntry[] = [...pluginSources]
    if (builtInSubscription) entries.push({ contribution: builtInSubscription })
    for (const entry of entries) {
      if (!entry.contribution.subscribe) continue
      try {
        const unsub = entry.contribution.subscribe(scope, () => {
          const key = makeScopeKey(entry.pluginId ?? '', entry.contribution.id)
          scopeLoads.get(key)?.controller.abort()
          scopeLoads.delete(key)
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
  }, [active, pluginSources, builtInSubscription, scope, scopeLoads])

  // Load scopes across built-in and plugin diff sources.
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
    const cache = lastScopesBySourceKeyRef.current
    const sources = orderedSources.map(({ pluginId, contribution, generation }) => ({
      pluginId,
      generation,
      contribution,
      key: makeScopeKey(pluginId ?? '', contribution.id) + (generation ? '/' + generation : '')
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
    const stale = () => controller.signal.aborted || seq !== scopesSeqRef.current

    function publish() {
      if (stale()) return
      const complete = pending.size === 0
      if (complete) {
        clearTimeout(graceTimer)
        clearTimeout(timeoutTimer)
      }
      const request = targetRequest && targetRequest.seq !== lastConsumedTargetSeqRef.current ? targetRequest : null
      const target = request?.target
      const flatScopes = sources.flatMap(({ key }) => cache.get(key) ?? [])
      let matched: LoadedScopeEntry | undefined
      if (target?.kind === 'tool-call') {
        const id = TOOL_CALL_SCOPE_PREFIX + target.toolCallId
        matched = {
          key: makeScopeKey(builtInSource.id, id),
          source: builtInSource,
          descriptor: { id, kind: 'tool-call', group: 'session', label: toolCallScopeLabelRef.current }
        }
      } else if (target) {
        // Cached scopes keep an existing selection visible, but cannot confirm a new target.
        matched = flatScopes.find((item) => {
          if (pending.has(makeScopeKey(item.pluginId ?? '', item.source.id))) return false
          return target.kind === 'turn'
            ? item.source === builtInSource && item.descriptor.id === TURN_SCOPE_PREFIX + target.turnId
            : item.descriptor.id === target.scopeId
        })
      }

      if (!complete && !graceElapsed && !matched) return
      setLoadedScopes(flatScopes)
      setScopesLoaded(complete || timedOut || flatScopes.length > 0)
      if (request && matched) {
        lastConsumedTargetSeqRef.current = request.seq
        setUnmatchedTargetScopeId(null)
        pendingFilePathRef.current = target?.filePath ?? null
        setSelectedFilePath(null)
        setFilesLoading(true)
        setSelectedScope(matched)
        return
      }
      if (request) {
        pendingFilePathRef.current = null
        if (target) {
          // The soft timeout only ends the default wait. A pending source can still satisfy a direct request.
          const targetPending = target.kind === 'turn' ? pending.has(builtInSourceKey) : !complete
          if (targetPending) return
          setUnmatchedTargetScopeId(target.kind === 'scope' ? target.scopeId : null)
        } else {
          lastConsumedTargetSeqRef.current = request.seq
        }
      }

      setSelectedScope((current) => {
        if (current?.descriptor.kind === 'tool-call' && current.source.id === builtInSource.id) {
          return current.source === builtInSource ? current : { ...current, source: builtInSource }
        }
        return (
          flatScopes.find((item) => item.key === current?.key) ??
          flatScopes.find((item) => item.descriptor.group !== 'history') ??
          flatScopes[0] ??
          null
        )
      })
    }

    // Let fast sources choose the default in registry order without loading two diffs.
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
              createSourceContext({ pluginId, generation }, request.signal)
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
    createSourceContext,
    scopeLoads,
    pluginI18nVersion,
    refreshSeq,
    targetRequest,
    builtInSource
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
    const ctx = createSourceContext(selectedScope, controller.signal)

    setFilesLoading(true)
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
        if (pendingTargetPath && resolved) pendingScrollPathRef.current = resolved.path
        setSelectedFilePath(resolved?.path ?? null)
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
  }, [active, awaitingTarget, selectedScope, createSourceContext])

  const selectedFile = useMemo(
    () => (awaitingTarget ? null : (files.find((file) => file.path === selectedFilePath) ?? null)),
    [awaitingTarget, files, selectedFilePath]
  )

  // Scroll to the file picked from the tree or a direct target request once its section exists.
  useEffect(() => {
    const path = pendingScrollPathRef.current
    if (!path || !files.some((file) => file.path === path)) return
    pendingScrollPathRef.current = null
    sectionRefs.current.get(path)?.scrollIntoView?.({ block: 'start' })
  }, [files, selectedFilePath, narrowTreeOpen])

  // Keep the tree highlight in sync with the file the reader scrolled to.
  const syncSelectionToScroll = useEffectEvent(() => {
    if (awaitingTarget) return
    const viewport = scrollHostRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (!viewport) return
    const atEnd = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1
    let nextPath: string | null = null
    if (atEnd) {
      nextPath = files[files.length - 1]?.path ?? null
    } else {
      const threshold = viewport.getBoundingClientRect().top + 72
      for (const file of files) {
        const element = sectionRefs.current.get(file.path)
        if (!element) continue
        if (element.getBoundingClientRect().top > threshold) break
        nextPath = file.path
      }
    }
    if (!nextPath) return
    setSelectedFilePath((prev) => (prev === nextPath ? prev : nextPath))
  })
  useEffect(() => {
    if (!hasFiles) return
    const viewport = scrollHostRef.current?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (!viewport) return
    let frame = 0
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        syncSelectionToScroll()
      })
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      viewport.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [hasFiles, isWide, narrowTreeOpen, awaitingTarget])

  const consumePendingTargetRequest = useCallback(() => {
    if (latestTargetSeqRef.current >= 0) {
      lastConsumedTargetSeqRef.current = latestTargetSeqRef.current
    }
    pendingFilePathRef.current = null
    setUnmatchedTargetScopeId(null)
  }, [])

  const handleSelectScopeKey = useCallback(
    (scopeKey: string) => {
      const targetScope = loadedScopes.find((item) => item.key === scopeKey)
      if (!targetScope) return
      consumePendingTargetRequest()
      setSelectedScope(targetScope)
    },
    [consumePendingTargetRequest, loadedScopes]
  )

  const handleToggleTree = useCallback(() => {
    if (isWide) {
      setShowTree((prev) => !prev)
    } else {
      setNarrowTreeOpen((prev) => !prev)
    }
  }, [isWide])

  const handleSelectFile = useCallback(
    (file: DiffFileSummary) => {
      consumePendingTargetRequest()
      selectedFilePathRef.current = file.path
      pendingScrollPathRef.current = file.path
      setSelectedFilePath(file.path)
      if (!isWide) setNarrowTreeOpen(false)
    },
    [consumePendingTargetRequest, isWide]
  )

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
    const sections: Array<{ group: DiffScopeGroup; entries: LoadedScopeEntry[] }> = []
    for (const groupName of SCOPE_GROUPS_ORDER) {
      const entries = groups.get(groupName) ?? []
      if (groupName === 'history') {
        if (entries.length || turnEntries.length || commitEntries.length) sections.push({ group: groupName, entries })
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
  }, [loadedScopes])

  const renderScopeRadioItem = (entry: LoadedScopeEntry) => (
    <DropdownMenuRadioItem key={entry.key} value={entry.key} className="gap-2 text-xs">
      <span className="min-w-0 flex-1 wrap-anywhere">{entry.descriptor.label}</span>
      {entry.descriptor.badge ? (
        <span className="shrink-0 font-code text-[11px] text-muted-foreground">{entry.descriptor.badge}</span>
      ) : null}
    </DropdownMenuRadioItem>
  )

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
        refreshSeq
      },
      actions: {
        peekDiff,
        loadDiff,
        loadFullContents,
        readFullContents,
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
      refreshSeq,
      peekDiff,
      loadDiff,
      loadFullContents,
      readFullContents,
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
      files={files}
      selectedFilePath={selectedFilePath}
      onSelectFile={handleSelectFile}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      renderFileActions={renderTreeFileActions}
      emptyMessage={selectedScope?.descriptor.emptyMessage}
    />
  )
  const diffViewerColumn = (
    <div
      className={
        isWide
          ? 'flex min-w-0 flex-1 flex-col overflow-hidden bg-chat-message-well-solid text-card-foreground'
          : 'flex w-full min-w-0 flex-1 flex-col overflow-hidden bg-chat-message-well-solid text-card-foreground'
      }>
      <div ref={scrollHostRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ScrollArea className="min-h-0 flex-1">
          {awaitingTarget || !loadedFiles || (filesLoading && !selectedFilePath) ? (
            <div className="p-2">{loadingState}</div>
          ) : (
            <DiffReviewProvider value={reviewContext}>
              {files.map((file) => (
                <DiffFileSection
                  key={`${selectedScope?.key ?? ''}\0${file.path}`}
                  ownerKey={loadedFiles.owner.key}
                  pluginId={loadedFiles.owner.pluginId}
                  file={file}
                  contextVersion={loadedFiles.owner.pluginId ? undefined : builtInSource.contextVersion?.(file.path)}
                  selected={file.path === selectedFilePath}
                />
              ))}
            </DiffReviewProvider>
          )}
        </ScrollArea>
      </div>
    </div>
  )

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col overflow-hidden text-card-foreground">
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-border py-1 pr-2 pl-3">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {hasFiles ? (
            <Tooltip
              content={effectiveShowTree ? t('agent.diff.hide_file_tree') : t('agent.diff.show_file_tree')}
              delay={600}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={cn(
                  TOOLBAR_BUTTON_CLASS,
                  'shrink-0',
                  effectiveShowTree && 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
                )}
                aria-label={effectiveShowTree ? t('agent.diff.hide_file_tree') : t('agent.diff.show_file_tree')}
                aria-pressed={effectiveShowTree}
                onClick={handleToggleTree}>
                <PanelLeft size={16} />
              </Button>
            </Tooltip>
          ) : null}

          {selectedScope || loadedScopes.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="diff-scope-picker"
                  className="min-w-0 max-w-full shrink gap-1 overflow-hidden px-1.5 text-sm text-foreground hover:bg-accent">
                  <span className="min-w-0 truncate">
                    {selectedScope?.descriptor.label ?? t('agent.right_pane.tabs.changes')}
                  </span>
                  {!isCompactHeader && selectedScope?.descriptor.badge ? (
                    <span className="shrink-0 font-code text-[11px] text-muted-foreground">
                      {selectedScope.descriptor.badge}
                    </span>
                  ) : null}
                  <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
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
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {headerActionsNode}
          {!isCompactHeader ? (
            <Tooltip
              content={diffStyle === 'unified' ? t('agent.diff.switch_to_split') : t('agent.diff.switch_to_unified')}
              delay={600}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={
                  diffStyle === 'unified' ? t('agent.diff.switch_to_split') : t('agent.diff.switch_to_unified')
                }
                className={TOOLBAR_BUTTON_CLASS}
                onClick={() => setDiffStyle((prev) => (prev === 'unified' ? 'split' : 'unified'))}>
                {diffStyle === 'unified' ? <Columns2 size={16} /> : <Rows2 size={16} />}
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip
            content={overflow === 'wrap' ? t('agent.diff.unwrap_lines') : t('agent.diff.wrap_lines')}
            delay={600}>
            <Button
              type="button"
              variant={overflow === 'wrap' ? 'secondary' : 'ghost'}
              size="icon-sm"
              className={overflow === 'wrap' ? undefined : TOOLBAR_BUTTON_CLASS}
              data-testid="diff-wrap-toggle"
              aria-label={overflow === 'wrap' ? t('agent.diff.unwrap_lines') : t('agent.diff.wrap_lines')}
              aria-pressed={overflow === 'wrap'}
              onClick={() => setOverflow((prev) => (prev === 'wrap' ? 'scroll' : 'wrap'))}>
              <WrapText size={16} />
            </Button>
          </Tooltip>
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

      {!hasFiles && (awaitingTarget || (!scopesLoaded && !selectedScope) || (selectedScope && filesLoading)) ? (
        <div className="flex min-h-0 flex-1 items-start">{loadingState}</div>
      ) : !selectedScope || !hasFiles ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
          <EmptyState
            icon={FileDiff}
            title={t('agent.diff.empty.title')}
            description={selectedScope?.descriptor.emptyMessage ?? t('agent.diff.empty.description')}
          />
        </div>
      ) : isWide ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {effectiveShowTree ? (
            <div className="flex w-64 shrink-0 flex-col border-r-[0.5px] border-border">{treeContent}</div>
          ) : null}
          {diffViewerColumn}
        </div>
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
