import type { FileDiffContentsLoader } from '@pierre/diffs'
import {
  ChevronDown,
  Columns2,
  FileCode2,
  FileDiff,
  FoldVertical,
  PanelLeft,
  RefreshCw,
  Rows2,
  UnfoldVertical,
  WrapText
} from 'lucide-react'
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { createPluginRpcClient, useOptionalPluginUiHostBridge } from '@cherrystudio/plugin-sdk/host'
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
import { PluginSurface } from '@renderer/components/plugins/PluginSurface'
import { DiffFileCache } from '@renderer/services/agentDiff'
import {
  translatePluginNamespaceKey,
  uiPluginRegistry,
  type RegisteredExtension,
  type UiPluginRegistry,
  usePluginsI18nVersion
} from '@renderer/services/plugins/uiPluginRegistry'
import { cn } from '@renderer/utils/style'

import { DiffFileTree } from './DiffFileTree'
import { DiffSkeleton } from './DiffSkeleton'
import { type DiffLineComment, StyledDiffView } from './StyledDiffView'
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
  plugin?: RegisteredExtension<AgentDiffSourceContribution>
  contribution: AgentDiffSourceContribution
}

interface LoadedScopeEntry {
  key: string
  plugin?: RegisteredExtension<AgentDiffSourceContribution>
  source: AgentDiffSourceContribution
  descriptor: DiffScopeDescriptor
}

function makeScopeKey(sourceId: string, scopeId: string): string {
  return `${sourceId}\0${scopeId}`
}

function wrapPluginElement(plugin: LoadedScopeEntry['plugin'], content: ReactNode): ReactNode {
  if (!content) return null
  if (!plugin) return content
  return (
    <ErrorBoundary fallbackComponent={EmptyErrorFallback}>
      <PluginSurface entry={plugin}>{content}</PluginSurface>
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
    (pluginId: string | undefined, signal?: AbortSignal): AgentDiffSourceContext => {
      if (!pluginId) {
        return { scope, signal }
      }
      const invokeRpc = pluginHostBridge?.invokeRpc
      const generation = pluginHostBridge?.getRpcGeneration?.(pluginId)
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
      ...pluginSources.map((plugin) => ({ plugin, contribution: plugin.contribution })),
      { contribution: builtInSource }
    ]
    return merged.sort((a, b) => {
      const orderDiff = (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
      return orderDiff !== 0 ? orderDiff : a.contribution.id.localeCompare(b.contribution.id)
    })
  }, [pluginSources, builtInSource])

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
  const [filesLoading, setFilesLoading] = useState(false)
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [showTree, setShowTree] = useState(true)
  const [narrowTreeOpen, setNarrowTreeOpen] = useState(false)
  const [containerWidth, setContainerWidth] = useState(0)
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  const [overflow, setOverflow] = useState<'scroll' | 'wrap'>('scroll')
  const [expandUnchanged, setExpandUnchanged] = useState(false)
  const [preview, setPreview] = useState<{ key: string; content: DiffFileContent } | null>(null)
  const previewRef = useRef(preview)
  previewRef.current = preview
  const [resolvedFullContents, setResolvedFullContents] = useState<DiffFileFullContents | null | undefined>()
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [fullDiffForKey, setFullDiffForKey] = useState<string | null>(null)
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
  const diffSeqRef = useRef(0)
  const lastScopesBySourceKeyRef = useRef(new Map<string, LoadedScopeEntry[]>())
  const selectedFilePathRef = useRef<string | null>(null)
  selectedFilePathRef.current = selectedFilePath

  const handleRefresh = useCallback(() => {
    for (const load of scopeLoads.values()) load.controller.abort()
    scopeLoads.clear()
    previews.clear()
    contexts.clear()
    setRefreshSeq((prev) => prev + 1)
  }, [scopeLoads, previews, contexts])

  const builtInSubscription = builtInSource.subscribe ? builtInSource : undefined
  // A new session projection must not tear down unrelated plugin subscriptions.
  useEffect(() => {
    if (!active) return
    const unsubscribers: Array<() => void> = []
    const entries = builtInSubscription
      ? [...pluginSources, { pluginId: '', contribution: builtInSubscription }]
      : pluginSources
    for (const entry of entries) {
      if (!entry.contribution.subscribe) continue
      try {
        const unsub = entry.contribution.subscribe(scope, () => {
          const key = makeScopeKey(entry.pluginId, entry.contribution.id)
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
    const sources = orderedSources.map(({ plugin, contribution }) => ({
      plugin,
      contribution,
      key: makeScopeKey(plugin?.pluginId ?? '', contribution.id)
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
          if (pending.has(makeScopeKey(item.plugin?.pluginId ?? '', item.source.id))) return false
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

    async function loadSource({ key, plugin, contribution }: (typeof sources)[number]) {
      let load = scopeLoads.get(key)
      if (load?.source !== contribution) {
        load?.controller.abort()
        const request = new AbortController()
        const result = (async () => {
          try {
            const descriptors = await contribution.listScopes(createSourceContext(plugin?.pluginId, request.signal))
            return descriptors.map((descriptor) => ({
              key: makeScopeKey(contribution.id, descriptor.id),
              plugin,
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
        setPreview(null)
      }
      return
    }

    const seq = ++filesSeqRef.current
    const controller = new AbortController()
    const ctx = createSourceContext(selectedScope.plugin?.pluginId, controller.signal)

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

  const currentFileRequestKey = selectedScope && selectedFile ? `${selectedScope.key}\0${selectedFile.path}` : null
  const diffContent = preview?.key === currentFileRequestKey ? preview.content : null
  const forceFull = currentFileRequestKey !== null && fullDiffForKey === currentFileRequestKey

  // Use the scope that supplied the file, never a new source with an old file descriptor.
  const fileOwner = loadedFiles?.owner
  const contextVersion =
    selectedFile && !fileOwner?.plugin ? (builtInSource.contextVersion?.(selectedFile.path) ?? selectedFile) : undefined
  const lastContext = useRef<object | undefined>(undefined)
  // Load diff content for the active file.
  useEffect(() => {
    if (!active || !fileOwner || !selectedFile) {
      setPreview(null)
      setResolvedFullContents(undefined)
      setExpandUnchanged(false)
      setDiffError(null)
      setDiffLoading(false)
      return
    }

    const recorded = !fileOwner.plugin && !forceFull
    const cached = recorded && previews.get(currentFileRequestKey!, selectedFile)
    const sameContext = lastContext.current === contextVersion
    lastContext.current = contextVersion
    if (
      cached &&
      sameContext &&
      previewRef.current?.key === currentFileRequestKey &&
      previewRef.current.content === cached
    )
      return
    if (cached) {
      setPreview({ key: currentFileRequestKey!, content: cached })
      setDiffLoading(false)
      setDiffError(null)
      setResolvedFullContents(undefined)
      setExpandUnchanged(false)
      return
    }
    const seq = ++diffSeqRef.current
    const controller = new AbortController()

    setDiffLoading(true)
    setResolvedFullContents(undefined)
    setExpandUnchanged(false)
    setDiffError(null)
    void (async () => {
      try {
        const read = (signal: AbortSignal) =>
          fileOwner.source.loadFileDiff(
            createSourceContext(fileOwner.plugin?.pluginId, signal),
            fileOwner.descriptor.id,
            selectedFile,
            { full: forceFull }
          )
        const content = await (recorded
          ? previews.load(currentFileRequestKey!, selectedFile, read)
          : read(controller.signal))
        if (controller.signal.aborted || seq !== diffSeqRef.current) return
        setPreview({ key: currentFileRequestKey!, content })
        setDiffLoading(false)
      } catch (error) {
        if (controller.signal.aborted || seq !== diffSeqRef.current) return
        const message = error instanceof Error ? error.message : String(error)
        logger.warn(`Diff source "${fileOwner.source.id}" loadFileDiff failed`, { error: message })
        setPreview(null)
        setResolvedFullContents(undefined)
        setExpandUnchanged(false)
        setDiffError(message)
        setDiffLoading(false)
      }
    })()

    return () => {
      controller.abort()
    }
  }, [active, fileOwner, selectedFile, createSourceContext, forceFull, currentFileRequestKey, previews, contextVersion])

  // The recorded preview stays visible while optional workspace context is being reconstructed.
  useEffect(() => {
    if (
      !active ||
      !expandUnchanged ||
      diffLoading ||
      diffContent?.format !== 'hunks' ||
      !selectedScope?.source.loadFileContents ||
      !selectedFile ||
      resolvedFullContents !== undefined
    )
      return
    const controller = new AbortController()
    const ctx = createSourceContext(selectedScope.plugin?.pluginId, controller.signal)
    const finish = (contents: DiffFileFullContents | null) => {
      if (controller.signal.aborted) return
      setResolvedFullContents(contents)
      if (!contents) setExpandUnchanged(false)
    }
    const load = selectedScope.source.loadFileContents
    const read = (signal: AbortSignal) => load({ ...ctx, signal }, selectedScope.descriptor.id, selectedFile)
    const request = contextVersion
      ? contexts.load(currentFileRequestKey!, contextVersion, read)
      : read(controller.signal)
    void request.then(finish, () => finish(null))
    return () => controller.abort()
  }, [
    active,
    expandUnchanged,
    diffLoading,
    diffContent,
    selectedScope,
    selectedFile,
    resolvedFullContents,
    contexts,
    contextVersion,
    currentFileRequestKey,
    createSourceContext
  ])

  const loadDiffFiles = useMemo<FileDiffContentsLoader | undefined>(() => {
    const loader = selectedScope?.source.loadFileContents
    if (!loader || !selectedScope || !selectedFile) return undefined
    const activeScope = selectedScope
    const activeFile = selectedFile
    return async () => {
      const fullContents =
        resolvedFullContents ??
        (await loader(createSourceContext(activeScope.plugin?.pluginId), activeScope.descriptor.id, activeFile))
      if (!fullContents) {
        return {
          oldFile: { name: activeFile.previousPath ?? activeFile.path, contents: '' },
          newFile: { name: activeFile.path, contents: '' }
        }
      }
      return {
        oldFile: { name: activeFile.previousPath ?? activeFile.path, contents: fullContents.oldContents },
        newFile: { name: activeFile.path, contents: fullContents.newContents }
      }
    }
  }, [selectedScope, selectedFile, createSourceContext, resolvedFullContents])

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
      setFullDiffForKey(null)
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
      setFullDiffForKey(null)
      setSelectedFilePath(file.path)
      if (!isWide) setNarrowTreeOpen(false)
    },
    [consumePendingTargetRequest, isWide]
  )

  const handleLineComment = useMemo(() => {
    if (!onLineComment || !selectedFile) return undefined
    return (comment: DiffLineComment) => {
      onLineComment(selectedFile.path, comment)
    }
  }, [onLineComment, selectedFile])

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
          selectedScope.plugin,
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
        activeScope.plugin,
        <FileActionsComponent
          scope={scope}
          scopeDescriptor={activeScope.descriptor}
          file={file}
          refresh={handleRefresh}
        />
      )
  }, [selectedScope, scope, handleRefresh])

  const canExpandFullFile = Boolean(
    diffContent &&
    !diffContent.binary &&
    (diffContent.format !== 'hunks' || diffContent.hunks.length > 0) &&
    selectedFile &&
    selectedFile.kind !== 'added' &&
    selectedFile.kind !== 'deleted' &&
    loadDiffFiles !== undefined &&
    resolvedFullContents !== null
  )

  const hasFiles = files.length > 0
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
      {selectedFile ? (
        <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-border py-1 pr-2 pl-3">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs">
            <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={selectedFile.path}>
              {selectedFile.previousPath ? `${selectedFile.previousPath} → ${selectedFile.path}` : selectedFile.path}
            </span>
            {selectedFile.partial ? (
              <span className="text-muted-foreground">{t('agent.diff.partial')}</span>
            ) : !selectedFile.binary ? (
              <span
                title={selectedScope?.plugin ? undefined : t('agent.diff.cumulative')}
                className="flex shrink-0 items-center gap-1 font-code text-[11px] tabular-nums">
                <span className="text-success">+{selectedFile.additions}</span>
                <span className="text-destructive">-{selectedFile.deletions}</span>
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {renderTreeFileActions?.(selectedFile)}
            {resolvedFullContents === null && diffContent ? (
              <Button
                variant="ghost"
                size="sm"
                title={t('agent.diff.baseline_missing')}
                onClick={() => {
                  setResolvedFullContents(undefined)
                  setExpandUnchanged(true)
                }}>
                {t('common.retry')}
              </Button>
            ) : null}
            {canExpandFullFile ? (
              <Tooltip
                content={expandUnchanged ? t('agent.diff.collapse_unchanged') : t('agent.diff.expand_full_file')}
                delay={600}>
                <Button
                  type="button"
                  variant={expandUnchanged ? 'secondary' : 'ghost'}
                  size="icon-sm"
                  className={expandUnchanged ? undefined : TOOLBAR_BUTTON_CLASS}
                  data-testid="diff-expand-full-file-toggle"
                  aria-label={expandUnchanged ? t('agent.diff.collapse_unchanged') : t('agent.diff.expand_full_file')}
                  aria-pressed={expandUnchanged}
                  onClick={() => setExpandUnchanged((prev) => !prev)}>
                  {expandUnchanged ? <FoldVertical size={16} /> : <UnfoldVertical size={16} />}
                </Button>
              </Tooltip>
            ) : null}
            {onOpenFileInEditor && selectedFile.kind !== 'deleted' ? (
              <Tooltip content={t('agent.diff.open_file')} delay={600}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className={TOOLBAR_BUTTON_CLASS}
                  aria-label={t('agent.diff.open_file')}
                  onClick={() => onOpenFileInEditor(selectedFile.path)}>
                  <FileCode2 size={16} />
                </Button>
              </Tooltip>
            ) : null}
          </div>
        </div>
      ) : null}

      {diffContent?.truncated && currentFileRequestKey ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-warning-border bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground">
          <span>{t('agent.diff.truncated_notice')}</span>
          {!forceFull ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setFullDiffForKey(currentFileRequestKey)}>
              {t('agent.diff.load_full_diff')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {diffContent &&
      expandUnchanged &&
      resolvedFullContents &&
      'fromWorkspace' in resolvedFullContents &&
      resolvedFullContents.fromWorkspace === true ? (
        <div className="px-3 py-1 text-xs text-muted-foreground">{t('agent.diff.current_context')}</div>
      ) : null}
      <ScrollArea className="min-h-0 flex-1">
        <div className="p-2">
          {awaitingTarget || (!diffContent && (diffLoading || filesLoading || (selectedFile && !diffError))) ? (
            loadingState
          ) : diffError ? (
            <div className="rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
              {diffError}
              <Button variant="ghost" size="sm" onClick={handleRefresh}>
                {t('common.retry')}
              </Button>
            </div>
          ) : !diffContent ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t('agent.diff.no_file_selected')}</div>
          ) : diffContent.format === 'hunks' && !diffContent.hunks.length && selectedFile?.partial ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t('agent.diff.baseline_missing')}</div>
          ) : diffContent.binary ? (
            <div className="rounded-md border border-border-subtle bg-background-subtle px-3 py-4 text-center text-xs text-muted-foreground">
              {t('agent.diff.binary_file_notice')}
            </div>
          ) : diffContent.format === 'patch' ? (
            <StyledDiffView
              contentVersion={fileOwner?.plugin ? undefined : diffContent}
              source={{
                kind: 'patch',
                filePath: diffContent.path,
                previousPath: diffContent.previousPath,
                patch: diffContent.patch
              }}
              diffStyle={effectiveDiffStyle}
              overflow={overflow}
              disableFileHeader
              expandUnchanged={expandUnchanged}
              loadDiffFiles={loadDiffFiles}
              onLineComment={handleLineComment}
              emptyMessage={t('agent.diff.no_patch_content')}
            />
          ) : resolvedFullContents &&
            expandUnchanged &&
            resolvedFullContents.oldContents === resolvedFullContents.newContents ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t('agent.diff.no_net_changes')}</div>
          ) : resolvedFullContents && expandUnchanged ? (
            <StyledDiffView
              contentVersion={fileOwner?.plugin ? undefined : resolvedFullContents}
              source={{
                kind: 'contents',
                filePath: diffContent.path,
                previousPath: diffContent.previousPath,
                oldContents: resolvedFullContents.oldContents,
                newContents: resolvedFullContents.newContents
              }}
              diffStyle={effectiveDiffStyle}
              overflow={overflow}
              disableFileHeader
              expandUnchanged={expandUnchanged}
              onLineComment={handleLineComment}
              emptyMessage={t('agent.diff.no_patch_content')}
            />
          ) : (
            <StyledDiffView
              contentVersion={fileOwner?.plugin ? undefined : diffContent}
              source={{
                kind: 'hunks',
                filePath: diffContent.path,
                previousPath: diffContent.previousPath,
                hunks: diffContent.hunks
              }}
              diffStyle={effectiveDiffStyle}
              overflow={overflow}
              disableFileHeader
              onLineComment={handleLineComment}
              emptyMessage={t('agent.diff.no_patch_content')}
            />
          )}
        </div>
      </ScrollArea>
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
