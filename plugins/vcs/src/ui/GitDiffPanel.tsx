import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  FileCheck2,
  GitCommitHorizontal,
  History,
  Loader2,
  RefreshCw,
  Rows3,
  WrapText
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  PluginDiffView,
  usePluginEvent,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  EmptyState,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'

import { VCS_TURN_SNAPSHOTS_UPDATED_EVENT, type VcsTurnSnapshotsUpdatedPayload } from '../events'
import type {
  GitRefItem,
  VcsChangedFileDto,
  VcsCommitDto,
  VcsFileDiffDto,
  VcsRpcContract,
  VcsTurnSnapshotDto
} from '../server/rpcContract'
import {
  type DiffPanelSelection,
  dropLoadingDiffEntries,
  formatCommitShortAge,
  isCompleteTurnSnapshot,
  pickInitialDiffSelection,
  pickLatestTurn,
  prepareDiffCacheForScope,
  selectionCacheKey,
  selectionToVcsScope,
  turnToSelection
} from './diffPanelModel'
import { GitRefPickerPopover } from './GitRefPickerPopover'
import { formatRefDisplayName } from './groupGitRefs'

export const VCS_CHANGES_PANEL_ID = 'vcs-changes'

const AUTO_EXPAND_FILE_THRESHOLD = 3
const MAX_CONCURRENT_DIFF_LOADS = 4

const KIND_LETTER: Record<VcsChangedFileDto['kind'], { readonly letter: string; readonly className: string }> = {
  added: { letter: 'A', className: 'text-success' },
  untracked: { letter: 'U', className: 'text-success' },
  modified: { letter: 'M', className: 'text-info' },
  'type-changed': { letter: 'T', className: 'text-info' },
  deleted: { letter: 'D', className: 'text-error' },
  renamed: { letter: 'R', className: 'text-warning' },
  copied: { letter: 'C', className: 'text-warning' }
}

interface DiffLoadEntry {
  readonly loading: boolean
  readonly data?: VcsFileDiffDto
  readonly error?: string
}

function splitPath(filePath: string): { readonly dir: string; readonly name: string } {
  const index = filePath.lastIndexOf('/')
  return index < 0
    ? { dir: '', name: filePath }
    : { dir: filePath.slice(0, index + 1), name: filePath.slice(index + 1) }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function DiffStat({ additions, deletions }: { readonly additions: number; readonly deletions: number }) {
  return (
    <span className="shrink-0 font-mono text-[11px] tabular-nums">
      <span className="text-success">+{additions}</span> <span className="text-error">−{deletions}</span>
    </span>
  )
}

function CenteredHint({ children }: { readonly children: React.ReactNode }) {
  return <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">{children}</div>
}

/**
 * Right-panel Git Diff reviewer supporting branch-vs-base comparison, working-tree
 * changes, staged changes, commit inspection, unified/split layout, and line wrapping.
 */
export function GitDiffPanel({
  active,
  scope
}: {
  readonly active: boolean
  readonly panelId: string
  readonly scope: AgentSessionScope
}) {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const notify = useCallback(
    (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
      try {
        windowApi?.notify(input)
      } catch {
        /* ignore when deactivating */
      }
    },
    [windowApi]
  )
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const workspacePath = scope.workspacePath

  const [readyWorkspace, setReadyWorkspace] = useState<string | null>(null)
  const [targetBranch, setTargetBranch] = useState<string | null>(null)
  const [currentBranch, setCurrentBranch] = useState<string | null>(null)
  const [selection, setSelection] = useState<DiffPanelSelection>({ mode: 'working' })
  const [commits, setCommits] = useState<readonly VcsCommitDto[]>([])
  const [turns, setTurns] = useState<readonly VcsTurnSnapshotDto[]>([])
  const [files, setFiles] = useState<readonly VcsChangedFileDto[] | null>(null)
  const [filesScopeKey, setFilesScopeKey] = useState('')
  const [listError, setListError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => new Set())
  const [fileDiffs, setFileDiffs] = useState<Record<string, DiffLoadEntry>>({})
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  const [wrapLines, setWrapLines] = useState(true)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [turnsNonce, setTurnsNonce] = useState(0)

  const summarySeqRef = useRef(0)
  const inFlightKeysRef = useRef<Map<string, number>>(new Map())
  const fileDiffsRef = useRef(fileDiffs)
  fileDiffsRef.current = fileDiffs
  const scopeAbortRef = useRef<AbortController | null>(null)
  const scopeGenRef = useRef(0)
  const prevStreamingRef = useRef(scope.isStreaming)
  const selectionRef = useRef(selection)
  selectionRef.current = selection

  const updateFileDiffs = useCallback(
    (updater: (prev: Record<string, DiffLoadEntry>) => Record<string, DiffLoadEntry>) => {
      const next = updater(fileDiffsRef.current)
      if (next === fileDiffsRef.current) return
      fileDiffsRef.current = next
      setFileDiffs(next)
    },
    []
  )
  const latestScopeRef = useRef({ workspacePath, sessionId: scope.sessionId })
  latestScopeRef.current = { workspacePath, sessionId: scope.sessionId }
  const confirmedTargetRef = useRef<string | null>(null)
  const targetSaveSeqRef = useRef(0)
  const targetSaveQueueRef = useRef<Promise<void>>(Promise.resolve())

  // Initialize target branch, current branch, and initial scope whenever the workspace changes.
  useEffect(() => {
    if (!active || !workspacePath) return
    const controller = new AbortController()

    setReadyWorkspace(null)
    setFiles(null)
    setFilesScopeKey('')
    setListError(null)
    setCommits([])
    setTurns([])
    setTargetBranch(null)
    setCurrentBranch(null)
    setExpandedPaths(new Set())
    confirmedTargetRef.current = null
    targetSaveSeqRef.current += 1

    void Promise.all([
      rpc.changes
        .resolveTargetBranch({ workspacePath, sessionId: scope.sessionId }, { signal: controller.signal })
        .catch(() => ({ branch: null })),
      rpc.worktree.getCurrentBranch({ workspacePath }, { signal: controller.signal }).catch(() => ({ branch: null }))
    ]).then(([targetRes, currentRes]) => {
      if (controller.signal.aborted) return
      const resolvedTarget = targetRes.branch
      const resolvedCurrent = currentRes.branch
      confirmedTargetRef.current = resolvedTarget
      setTargetBranch(resolvedTarget)
      setCurrentBranch(resolvedCurrent)
      setSelection(
        pickInitialDiffSelection({
          currentBranch: resolvedCurrent,
          targetBranch: resolvedTarget,
          hasSelectedWorkingFile: false
        })
      )
      setReadyWorkspace(workspacePath)
    })

    return () => controller.abort()
  }, [active, rpc, scope.sessionId, workspacePath])

  // Load commits list for the Commits submenu when workspace & target branch are known.
  const loadCommits = useCallback(
    async (base: string | null, branchNow: string | null, signal?: AbortSignal) => {
      if (!workspacePath) return
      try {
        const sameAsCurrent = Boolean(base && branchNow && (base === branchNow || base === `refs/heads/${branchNow}`))
        const useBaseRange = Boolean(base && branchNow && !sameAsCurrent)
        let next = await rpc.changes.commits(
          { workspacePath, ...(useBaseRange && base ? { baseRef: base } : {}), limit: 50 },
          { signal }
        )
        if (next.length === 0 && useBaseRange) {
          next = await rpc.changes.commits({ workspacePath, limit: 30 }, { signal })
        }
        if (!signal?.aborted) setCommits(next)
      } catch {
        if (!signal?.aborted) setCommits([])
      }
    },
    [rpc, workspacePath]
  )

  useEffect(() => {
    if (!active || !workspacePath || readyWorkspace !== workspacePath) return
    const controller = new AbortController()
    void loadCommits(targetBranch, currentBranch, controller.signal)
    return () => controller.abort()
  }, [active, currentBranch, loadCommits, readyWorkspace, targetBranch, workspacePath, refreshNonce])

  // Load captured Agent turns for the active workspace and session.
  const loadTurns = useCallback(
    async (signal?: AbortSignal) => {
      if (!workspacePath) return
      try {
        const next = await rpc.changes.turns({ workspacePath, sessionId: scope.sessionId, limit: 30 }, { signal })
        if (!signal?.aborted) setTurns(next)
      } catch {
        if (!signal?.aborted) setTurns([])
      }
    },
    [rpc, scope.sessionId, workspacePath]
  )

  useEffect(() => {
    if (!active || !workspacePath || readyWorkspace !== workspacePath) return
    const controller = new AbortController()
    void loadTurns(controller.signal)
    return () => controller.abort()
  }, [active, loadTurns, readyWorkspace, workspacePath, refreshNonce, turnsNonce])

  const handleTurnSnapshotsUpdated = useCallback(
    (payload: VcsTurnSnapshotsUpdatedPayload, eventScope?: Readonly<Record<string, string>>) => {
      const eventSessionId = eventScope?.sessionId ?? payload.sessionId
      if (scope.sessionId && eventSessionId !== scope.sessionId) return
      if (!scope.sessionId && workspacePath && payload.workspacePath !== workspacePath) return
      setTurnsNonce((n) => n + 1)
    },
    [scope.sessionId, workspacePath]
  )
  usePluginEvent<VcsTurnSnapshotsUpdatedPayload>(VCS_TURN_SNAPSHOTS_UPDATED_EVENT, handleTurnSnapshotsUpdated)

  // Refresh turn snapshots and working diffs once a streaming Agent turn settles.
  useEffect(() => {
    const wasStreaming = prevStreamingRef.current
    prevStreamingRef.current = scope.isStreaming
    if (wasStreaming && !scope.isStreaming && active && workspacePath && readyWorkspace === workspacePath) {
      fileDiffsRef.current = {}
      setFileDiffs({})
      inFlightKeysRef.current.clear()
      setRefreshNonce((n) => n + 1)
    }
  }, [active, readyWorkspace, scope.isStreaming, workspacePath])

  // Load file list summary for the active scope.
  const scopeKey = workspacePath ? selectionCacheKey(workspacePath, selection) : ''
  const loadSummary = useCallback(
    async (signal?: AbortSignal) => {
      if (!workspacePath || readyWorkspace !== workspacePath) return
      const seq = ++summarySeqRef.current
      setRefreshing(true)
      try {
        const nextFiles = await rpc.changes.summary(
          { workspacePath, scope: selectionToVcsScope(selection) },
          { signal }
        )
        if (signal?.aborted || seq !== summarySeqRef.current) return
        setFiles(nextFiles)
        setFilesScopeKey(scopeKey)
        setListError(null)
        setExpandedPaths((prev) => {
          const valid = new Set(nextFiles.map((f) => f.path))
          const kept = new Set([...prev].filter((p) => valid.has(p)))
          if (kept.size === 0 && nextFiles.length > 0 && nextFiles.length <= AUTO_EXPAND_FILE_THRESHOLD) {
            return new Set(nextFiles.map((f) => f.path))
          }
          return kept
        })
      } catch (err) {
        if (signal?.aborted || seq !== summarySeqRef.current) return
        setListError(errorMessage(err))
      } finally {
        if (!signal?.aborted && seq === summarySeqRef.current) setRefreshing(false)
      }
    },
    [readyWorkspace, rpc, scopeKey, selection, workspacePath]
  )

  useEffect(() => {
    if (!active || !workspacePath || readyWorkspace !== workspacePath) return
    const controller = new AbortController()
    void loadSummary(controller.signal)
    return () => controller.abort()
  }, [active, loadSummary, readyWorkspace, workspacePath, refreshNonce])

  // Scope lifecycle controller: aborts stale requests, clears unfinished loading entries,
  // and invalidates mutable scope caches while preserving completed immutable diffs.
  useEffect(() => {
    const inFlight = inFlightKeysRef.current
    scopeGenRef.current += 1
    scopeAbortRef.current?.abort()
    scopeAbortRef.current = new AbortController()
    inFlight.clear()
    if (scopeKey) {
      updateFileDiffs((prev) => prepareDiffCacheForScope(prev, scopeKey, selectionRef.current))
    }
    return () => {
      scopeGenRef.current += 1
      scopeAbortRef.current?.abort()
      inFlight.clear()
      updateFileDiffs(dropLoadingDiffEntries)
    }
  }, [workspacePath, scopeKey, refreshNonce, updateFileDiffs])

  // Lazily fetch file diffs for expanded files with bounded concurrency.
  useEffect(() => {
    if (
      !active ||
      !workspacePath ||
      !files ||
      filesScopeKey !== scopeKey ||
      expandedPaths.size === 0 ||
      readyWorkspace !== workspacePath
    )
      return
    const gen = scopeGenRef.current
    const signal = scopeAbortRef.current?.signal
    const vcsScope = selectionToVcsScope(selection)
    const pendingPaths = files
      .map((f) => f.path)
      .filter((filePath) => {
        if (!expandedPaths.has(filePath)) return false
        const key = `${scopeKey}::${filePath}`
        const cached = fileDiffsRef.current[key]
        return (!cached || cached.loading) && !inFlightKeysRef.current.has(key)
      })

    if (pendingPaths.length === 0) return

    for (const filePath of pendingPaths) {
      inFlightKeysRef.current.set(`${scopeKey}::${filePath}`, gen)
    }
    updateFileDiffs((prev) => {
      const next = { ...prev }
      for (const filePath of pendingPaths) {
        const key = `${scopeKey}::${filePath}`
        if (!next[key] || next[key].loading) next[key] = { loading: true }
      }
      return next
    })

    let cursor = 0
    const worker = async () => {
      while (!signal?.aborted && scopeGenRef.current === gen && cursor < pendingPaths.length) {
        const filePath = pendingPaths[cursor++]
        const key = `${scopeKey}::${filePath}`
        try {
          const data = await rpc.changes.fileDiff({ workspacePath, scope: vcsScope, filePath }, { signal })
          if (!signal?.aborted && scopeGenRef.current === gen) {
            updateFileDiffs((prev) => ({ ...prev, [key]: { loading: false, data } }))
          }
        } catch (err) {
          if (!signal?.aborted && scopeGenRef.current === gen) {
            updateFileDiffs((prev) => ({ ...prev, [key]: { loading: false, error: errorMessage(err) } }))
          }
        } finally {
          if (inFlightKeysRef.current.get(key) === gen) {
            inFlightKeysRef.current.delete(key)
          }
        }
      }
    }

    const concurrency = Math.min(MAX_CONCURRENT_DIFF_LOADS, pendingPaths.length)
    void Promise.all(Array.from({ length: concurrency }, () => worker()))
  }, [
    active,
    expandedPaths,
    files,
    filesScopeKey,
    readyWorkspace,
    refreshNonce,
    rpc,
    scopeKey,
    selection,
    updateFileDiffs,
    workspacePath
  ])

  const handleSelectTargetRef = useCallback(
    (item: GitRefItem) => {
      if (!workspacePath) return
      const nextRef = item.ref
      if (!scope.sessionId) {
        confirmedTargetRef.current = nextRef
        setTargetBranch(nextRef)
        setSelection({ mode: 'branch', targetBranch: nextRef })
        return
      }
      const seq = ++targetSaveSeqRef.current
      const targetWorkspace = workspacePath
      const targetSessionId = scope.sessionId
      const prevTarget = confirmedTargetRef.current

      const run = targetSaveQueueRef.current
        .catch(() => {})
        .then(async () => {
          if (targetSaveSeqRef.current !== seq) return
          const res = await rpc.changes.setTargetBranch({
            workspacePath: targetWorkspace,
            sessionId: targetSessionId,
            targetBranch: nextRef
          })
          if (
            latestScopeRef.current.workspacePath !== targetWorkspace ||
            latestScopeRef.current.sessionId !== targetSessionId
          ) {
            return
          }
          confirmedTargetRef.current = res.branch
          if (targetSaveSeqRef.current === seq) {
            setTargetBranch(res.branch)
            setSelection((prev) => (prev.mode === 'branch' ? { mode: 'branch', targetBranch: res.branch } : prev))
          }
        })
        .catch((err) => {
          if (
            latestScopeRef.current.workspacePath !== targetWorkspace ||
            latestScopeRef.current.sessionId !== targetSessionId
          ) {
            return
          }
          if (targetSaveSeqRef.current === seq) {
            const rollbackTarget = confirmedTargetRef.current ?? prevTarget
            setTargetBranch(rollbackTarget)
            if (rollbackTarget) {
              setSelection((prev) => (prev.mode === 'branch' ? { mode: 'branch', targetBranch: rollbackTarget } : prev))
            }
            notify({ level: 'error', title: t('changes.scope.select_base'), description: errorMessage(err) })
          }
        })
      targetSaveQueueRef.current = run
    },
    [notify, rpc, scope.sessionId, t, workspacePath]
  )

  if (!active || !workspacePath) return null

  const totalAdditions = files ? files.reduce((sum, f) => sum + f.additions, 0) : 0
  const totalDeletions = files ? files.reduce((sum, f) => sum + f.deletions, 0) : 0
  const anyExpanded = Boolean(files && files.some((f) => expandedPaths.has(f.path)))
  const latestTurn = pickLatestTurn(turns)
  const latestCompleteTurn = latestTurn && isCompleteTurnSnapshot(latestTurn) ? latestTurn : null

  const handleToggleFile = (filePath: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(filePath)) next.delete(filePath)
      else next.add(filePath)
      return next
    })
  }

  const handleToggleAll = () => {
    if (!files || files.length === 0) return
    if (anyExpanded) {
      setExpandedPaths(new Set())
    } else {
      setExpandedPaths(new Set(files.map((f) => f.path)))
    }
  }

  const handleRefresh = () => {
    fileDiffsRef.current = {}
    setFileDiffs({})
    inFlightKeysRef.current.clear()
    setRefreshNonce((n) => n + 1)
  }

  const scopeTriggerLabel =
    selection.mode === 'branch'
      ? t('changes.scope.branch')
      : selection.mode === 'working'
        ? t('changes.scope.working')
        : selection.mode === 'staged'
          ? t('changes.scope.staged')
          : selection.mode === 'turn'
            ? latestTurn && selection.assistantMessageId === latestTurn.assistantMessageId
              ? t('changes.scope.latest_turn')
              : t('changes.scope.turn_number', { n: selection.turnNumber })
            : `${t('changes.scope.commit')} ${selection.shortSha}`

  const emptyTitle =
    selection.mode === 'branch'
      ? t('changes.empty.branch', { ref: selection.targetBranch })
      : selection.mode === 'staged'
        ? t('changes.empty.staged')
        : selection.mode === 'turn'
          ? t('changes.empty.turn')
          : selection.mode === 'commit'
            ? t('changes.empty.commit')
            : t('changes.empty')

  return (
    <div data-testid="vcs-diff-panel" className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      {/* Toolbar: Scope menu + Base Ref picker + Stats + View toggles */}
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1 border-b border-border-subtle px-2.5 py-1">
        <div className="flex min-w-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="vcs-diff-scope-trigger"
                className="h-6.5 max-w-44 gap-1 rounded-md px-2 text-xs font-medium text-foreground">
                <span className="truncate">{scopeTriggerLabel}</span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuItem
                disabled={!targetBranch}
                onSelect={() => {
                  if (targetBranch) setSelection({ mode: 'branch', targetBranch })
                }}
                className="justify-between text-xs">
                <span>{t('changes.scope.branch')}</span>
                {selection.mode === 'branch' && <Check className="size-3.5 shrink-0 text-foreground" />}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setSelection({ mode: 'working' })} className="justify-between text-xs">
                <span>{t('changes.scope.working')}</span>
                {selection.mode === 'working' && <Check className="size-3.5 shrink-0 text-foreground" />}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setSelection({ mode: 'staged' })} className="justify-between text-xs">
                <span>{t('changes.scope.staged')}</span>
                {selection.mode === 'staged' && <Check className="size-3.5 shrink-0 text-foreground" />}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!latestCompleteTurn}
                data-testid="vcs-diff-scope-latest-turn"
                onSelect={() => {
                  if (latestCompleteTurn) setSelection(turnToSelection(latestCompleteTurn))
                }}
                className="justify-between text-xs">
                <span>{t('changes.scope.latest_turn')}</span>
                {latestTurn && !latestCompleteTurn ? (
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {t('changes.scope.turn_status.incomplete')}
                  </span>
                ) : (
                  selection.mode === 'turn' &&
                  latestCompleteTurn &&
                  selection.assistantMessageId === latestCompleteTurn.assistantMessageId && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )
                )}
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-testid="vcs-diff-scope-turns-sub" className="gap-1.5 text-xs">
                  <History className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>{t('changes.scope.turns')}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 w-72 overflow-y-auto">
                  {turns.length === 0 ? (
                    <DropdownMenuItem disabled className="text-xs text-muted-foreground">
                      {t('changes.scope.no_turns')}
                    </DropdownMenuItem>
                  ) : (
                    turns.map((turn) => {
                      const complete = isCompleteTurnSnapshot(turn)
                      const activeTurn =
                        selection.mode === 'turn' && selection.assistantMessageId === turn.assistantMessageId
                      const age = formatCommitShortAge(turn.completedAt)
                      return (
                        <DropdownMenuItem
                          key={turn.assistantMessageId}
                          disabled={!complete}
                          onSelect={() => {
                            if (complete) setSelection(turnToSelection(turn))
                          }}
                          className="flex items-center gap-2 text-xs">
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                            #{turn.turnNumber}
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {t('changes.scope.turn_number', { n: turn.turnNumber })}
                          </span>
                          {turn.status !== 'completed' && (
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {turn.status === 'failed'
                                ? t('changes.scope.turn_status.failed')
                                : t('changes.scope.turn_status.stopped')}
                            </span>
                          )}
                          {complete ? (
                            <span className="shrink-0 font-mono text-[10px] tabular-nums">
                              <span className="text-success">+{turn.additions}</span>{' '}
                              <span className="text-error">−{turn.deletions}</span>
                            </span>
                          ) : (
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {t('changes.scope.turn_status.incomplete')}
                            </span>
                          )}
                          {age && (
                            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{age}</span>
                          )}
                          {activeTurn && <Check className="size-3.5 shrink-0 text-foreground" />}
                        </DropdownMenuItem>
                      )
                    })
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="gap-1.5 text-xs">
                  <GitCommitHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>{t('changes.scope.commits')}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 w-72 overflow-y-auto">
                  {commits.length === 0 ? (
                    <DropdownMenuItem disabled className="text-xs text-muted-foreground">
                      {t('changes.scope.no_commits')}
                    </DropdownMenuItem>
                  ) : (
                    commits.map((commit) => {
                      const activeCommit = selection.mode === 'commit' && selection.sha === commit.sha
                      const age = formatCommitShortAge(commit.authoredAt)
                      return (
                        <DropdownMenuItem
                          key={commit.sha}
                          onSelect={() =>
                            setSelection({
                              mode: 'commit',
                              sha: commit.sha,
                              shortSha: commit.shortSha,
                              subject: commit.subject
                            })
                          }
                          className="flex items-center gap-2 text-xs">
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                            {commit.shortSha}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
                          {age && (
                            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{age}</span>
                          )}
                          {activeCommit && <Check className="size-3.5 shrink-0 text-foreground" />}
                        </DropdownMenuItem>
                      )
                    })
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>

          {selection.mode === 'branch' && (
            <div className="flex min-w-0 items-center gap-0.5 text-xs text-muted-foreground">
              <span className="shrink-0 text-[11px]">{t('changes.compare_prefix')}</span>
              <GitRefPickerPopover
                compare
                parentPath={workspacePath}
                activeRef={selection.targetBranch}
                triggerText={formatRefDisplayName(selection.targetBranch)}
                triggerTestId="vcs-diff-base-ref-picker"
                triggerClassName="h-6.5 max-w-44 gap-1 rounded-md px-1.5 font-mono text-xs text-muted-foreground hover:text-foreground"
                onSelect={handleSelectTargetRef}
              />
            </div>
          )}

          {selection.mode === 'commit' && (
            <Tooltip content={`${selection.shortSha} ${selection.subject}`} asChild>
              <span className="min-w-0 max-w-44 truncate text-[11px] text-muted-foreground">{selection.subject}</span>
            </Tooltip>
          )}
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-0.5">
          {files && files.length > 0 && (
            <span className="me-1">
              <DiffStat additions={totalAdditions} deletions={totalDeletions} />
            </span>
          )}

          <Tooltip content={t('changes.refresh')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('changes.refresh')}
              disabled={refreshing}
              className="size-6 text-muted-foreground hover:text-foreground"
              onClick={handleRefresh}>
              <RefreshCw className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
            </Button>
          </Tooltip>

          <Tooltip content={anyExpanded ? t('changes.collapse_all') : t('changes.expand_all')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={anyExpanded ? t('changes.collapse_all') : t('changes.expand_all')}
              disabled={!files || files.length === 0}
              className="size-6 text-muted-foreground hover:text-foreground"
              onClick={handleToggleAll}>
              {anyExpanded ? <ChevronsDownUp className="size-3.5" /> : <ChevronsUpDown className="size-3.5" />}
            </Button>
          </Tooltip>

          <div className="mx-0.5 flex items-center rounded-md border border-border-subtle p-0.5">
            <Tooltip content={t('changes.diff.unified')} asChild>
              <button
                type="button"
                aria-label={t('changes.diff.unified')}
                aria-pressed={diffStyle === 'unified'}
                onClick={() => setDiffStyle('unified')}
                className={`rounded-xs p-1 transition-colors ${
                  diffStyle === 'unified'
                    ? 'bg-secondary text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}>
                <Rows3 className="size-3" />
              </button>
            </Tooltip>
            <Tooltip content={t('changes.diff.split')} asChild>
              <button
                type="button"
                aria-label={t('changes.diff.split')}
                aria-pressed={diffStyle === 'split'}
                onClick={() => setDiffStyle('split')}
                className={`rounded-xs p-1 transition-colors ${
                  diffStyle === 'split' ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}>
                <Columns2 className="size-3" />
              </button>
            </Tooltip>
          </div>

          <Tooltip content={t('changes.diff.wrap')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('changes.diff.wrap')}
              aria-pressed={wrapLines}
              className={`size-6 ${wrapLines ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              onClick={() => setWrapLines((w) => !w)}>
              <WrapText className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Body: accordion file list + lazy syntax-highlighted diffs */}
      {listError ? (
        <CenteredHint>
          <span className="text-error">{listError}</span>
        </CenteredHint>
      ) : !files ? (
        <CenteredHint>
          <Loader2 className="size-4 animate-spin" />
        </CenteredHint>
      ) : files.length === 0 ? (
        <EmptyState icon={FileCheck2} compact title={emptyTitle} className="min-h-0 flex-1" />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="divide-y divide-border-subtle">
            {files.map((file) => {
              const { dir, name } = splitPath(file.path)
              const kind = KIND_LETTER[file.kind]
              const expanded = expandedPaths.has(file.path)
              const diffEntry = fileDiffs[`${scopeKey}::${file.path}`]

              return (
                <div key={file.path} className="bg-background">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    title={file.path}
                    onClick={() => handleToggleFile(file.path)}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover focus-visible:outline-none">
                    {expanded ? (
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className={`w-3 shrink-0 text-center font-mono text-[11px] font-medium ${kind.className}`}>
                      {kind.letter}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      {file.previousPath && <span className="me-1 text-muted-foreground">{file.previousPath} →</span>}
                      <span className="font-medium text-foreground">{name}</span>
                      {dir && <span className="ms-1.5 text-muted-foreground">{dir}</span>}
                    </span>
                    {!file.binary && <DiffStat additions={file.additions} deletions={file.deletions} />}
                  </button>

                  {expanded && (
                    <div className="border-t border-border-subtle">
                      {!diffEntry || diffEntry.loading ? (
                        <div className="flex items-center gap-1.5 px-3 py-3 text-xs text-muted-foreground">
                          <Loader2 className="size-3.5 animate-spin" />
                          <span>{t('common.loading')}</span>
                        </div>
                      ) : diffEntry.error ? (
                        <div className="px-3 py-2 text-xs text-error">{diffEntry.error}</div>
                      ) : diffEntry.data?.binary || !diffEntry.data?.patch.trim() ? (
                        <div className="px-3 py-2 text-xs text-muted-foreground">{t('changes.diff.binary')}</div>
                      ) : (
                        <>
                          {diffEntry.data.truncated && (
                            <div className="border-b border-border-subtle bg-muted/40 px-3 py-1 text-[11px] text-muted-foreground">
                              {t('changes.diff.truncated')}
                            </div>
                          )}
                          <PluginDiffView
                            source={{
                              kind: 'patch',
                              filePath: file.path,
                              previousPath: diffEntry.data.previousPath,
                              patch: diffEntry.data.patch
                            }}
                            diffStyle={diffStyle}
                            diffIndicators="bars"
                            lineDiffType="word-alt"
                            overflow={wrapLines ? 'wrap' : 'scroll'}
                            hunkSeparators="line-info"
                            disableFileHeader
                            fontSize={12}
                          />
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  )
}
