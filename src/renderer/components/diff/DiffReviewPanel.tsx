import type { FileDiffContentsLoader } from '@pierre/diffs'
import { ChevronDown, Columns2, FileCode2, FileDiff, PanelLeft, RefreshCw, Rows2 } from 'lucide-react'
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginScopeProvider, type UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import type {
  AgentDiffSourceContext,
  AgentDiffSourceContribution,
  AgentSessionScope,
  DiffFileContent,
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
  DropdownMenuTrigger,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { EmptyState, LoadingState } from '@renderer/components/chat/primitives'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

import { DiffFileTree } from './DiffFileTree'
import { type DiffLineComment, StyledDiffView } from './StyledDiffView'
import { usePluginDiffSources } from './usePluginDiffSources'

const logger = loggerService.withContext('DiffReviewPanel')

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
const TURN_SCOPE_PREFIX = 'turn:'
const TOOL_CALL_SCOPE_PREFIX = 'tool-call:'

function EmptyErrorFallback() {
  return null
}

export interface DiffReviewTargetRequest {
  seq: number
  target?: DiffReviewTarget
}

export interface DiffReviewPanelProps {
  scope: AgentSessionScope
  builtInSource: AgentDiffSourceContribution
  targetRequest?: DiffReviewTargetRequest | null
  paneActions?: ReactNode
  onLineComment?: (filePath: string, comment: DiffLineComment) => void
  onOpenFileInEditor?: (filePath: string) => void
  active: boolean
  registry?: UiPluginRegistry
}

interface DiffSourceEntry {
  pluginId?: string
  contribution: AgentDiffSourceContribution
}

interface LoadedScopeEntry {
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
  const normalizedMatch = files.find(
    (file) => file.path === normalizedTarget || normalizedTarget.endsWith(`/${file.path}`)
  )
  return normalizedMatch ?? files[0]
}

export default function DiffReviewPanel({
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

  const orderedSources = useMemo<DiffSourceEntry[]>(() => {
    const merged: DiffSourceEntry[] = [
      ...pluginSources.map((entry) => ({ pluginId: entry.pluginId, contribution: entry.contribution })),
      { contribution: builtInSource }
    ]
    return merged.sort((a, b) => {
      const orderDiff = (a.contribution.order ?? 0) - (b.contribution.order ?? 0)
      return orderDiff !== 0 ? orderDiff : a.contribution.id.localeCompare(b.contribution.id)
    })
  }, [pluginSources, builtInSource])

  const [refreshSeq, setRefreshSeq] = useState(0)
  const [loadedScopes, setLoadedScopes] = useState<LoadedScopeEntry[]>([])
  const [scopesLoaded, setScopesLoaded] = useState(false)
  const [selectedScope, setSelectedScope] = useState<LoadedScopeEntry | null>(null)
  const [files, setFiles] = useState<readonly DiffFileSummary[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [showTree, setShowTree] = useState(true)
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  const [diffContent, setDiffContent] = useState<DiffFileContent | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [fullDiffForKey, setFullDiffForKey] = useState<string | null>(null)

  const lastConsumedTargetSeqRef = useRef(-1)
  const pendingFilePathRef = useRef<string | null>(null)
  const scopesSeqRef = useRef(0)
  const filesSeqRef = useRef(0)
  const diffSeqRef = useRef(0)
  const selectedScopeRef = useRef<LoadedScopeEntry | null>(null)
  selectedScopeRef.current = selectedScope
  const selectedFilePathRef = useRef<string | null>(null)
  selectedFilePathRef.current = selectedFilePath

  const handleRefresh = useCallback(() => {
    setRefreshSeq((prev) => prev + 1)
  }, [])

  // Subscribe only while this panel is actively presented.
  useEffect(() => {
    if (!active) return
    const unsubscribers: Array<() => void> = []
    for (const entry of orderedSources) {
      if (!entry.contribution.subscribe) continue
      try {
        const unsub = entry.contribution.subscribe(scope, () => {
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
  }, [active, orderedSources, scope])

  // Load scopes across built-in and plugin diff sources.
  useEffect(() => {
    if (!active) return
    const seq = ++scopesSeqRef.current
    const controller = new AbortController()
    const ctx: AgentDiffSourceContext = {
      scope,
      signal: controller.signal
    }

    void (async () => {
      const results = await Promise.all(
        orderedSources.map(async (entry) => {
          try {
            const descriptors = await entry.contribution.listScopes(ctx)
            return descriptors.map<LoadedScopeEntry>((descriptor) => ({
              key: makeScopeKey(entry.contribution.id, descriptor.id),
              pluginId: entry.pluginId,
              source: entry.contribution,
              descriptor
            }))
          } catch (error) {
            logger.warn(`Diff source "${entry.contribution.id}" listScopes failed`, {
              error: error instanceof Error ? error.message : String(error)
            })
            return []
          }
        })
      )

      if (controller.signal.aborted || seq !== scopesSeqRef.current) return

      const flatScopes = results.flat()
      setLoadedScopes(flatScopes)
      setScopesLoaded(true)

      const unconsumedTarget =
        targetRequest && targetRequest.seq !== lastConsumedTargetSeqRef.current ? targetRequest : null

      if (unconsumedTarget) {
        lastConsumedTargetSeqRef.current = unconsumedTarget.seq
        const target = unconsumedTarget.target
        if (target?.kind === 'turn') {
          pendingFilePathRef.current = target.filePath ?? null
          const scopeId = `${TURN_SCOPE_PREFIX}${target.turnId}`
          const matched = flatScopes.find(
            (item) => item.source.id === builtInSource.id && item.descriptor.id === scopeId
          )
          if (matched) {
            setSelectedScope(matched)
            return
          }
        } else if (target?.kind === 'tool-call') {
          pendingFilePathRef.current = target.filePath ?? null
          const scopeId = `${TOOL_CALL_SCOPE_PREFIX}${target.toolCallId}`
          setSelectedScope({
            key: makeScopeKey(builtInSource.id, scopeId),
            source: builtInSource,
            descriptor: {
              id: scopeId,
              kind: 'tool-call',
              group: 'session',
              label: t('agent.diff.tool_call_scope_label')
            }
          })
          return
        } else if (target?.kind === 'scope') {
          pendingFilePathRef.current = target.filePath ?? null
          const matched = flatScopes.find((item) => item.descriptor.id === target.scopeId)
          if (matched) {
            setSelectedScope(matched)
            return
          }
        } else {
          pendingFilePathRef.current = null
        }
      }

      const current = selectedScopeRef.current
      if (current) {
        const refreshed = flatScopes.find((item) => item.key === current.key)
        if (refreshed) {
          setSelectedScope(refreshed)
          return
        }
        // Keep targeted tool-call scope alive across built-in source model refreshes when files still exist.
        if (current.descriptor.kind === 'tool-call' && current.source.id === builtInSource.id) {
          setSelectedScope({
            ...current,
            source: builtInSource
          })
          return
        }
      }

      setSelectedScope(flatScopes[0] ?? null)
    })()

    return () => {
      controller.abort()
    }
  }, [active, orderedSources, scope, refreshSeq, targetRequest, builtInSource, t])

  // Load files for the selected scope.
  useEffect(() => {
    if (!active || !selectedScope) {
      if (!selectedScope) {
        setFiles([])
        setSelectedFilePath(null)
        setDiffContent(null)
      }
      return
    }

    const seq = ++filesSeqRef.current
    const controller = new AbortController()
    const ctx: AgentDiffSourceContext = {
      scope,
      signal: controller.signal
    }

    setFilesLoading(true)
    void (async () => {
      try {
        const nextFiles = await selectedScope.source.listFiles(ctx, selectedScope.descriptor.id)
        if (controller.signal.aborted || seq !== filesSeqRef.current) return
        setFiles(nextFiles)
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
        setFiles([])
        setSelectedFilePath(null)
        setFilesLoading(false)
      }
    })()

    return () => {
      controller.abort()
    }
  }, [active, selectedScope, scope, refreshSeq])

  const selectedFile = useMemo(
    () => files.find((file) => file.path === selectedFilePath) ?? null,
    [files, selectedFilePath]
  )

  const currentFileRequestKey = selectedScope && selectedFile ? `${selectedScope.key}\0${selectedFile.path}` : null
  const forceFull = currentFileRequestKey !== null && fullDiffForKey === currentFileRequestKey

  // Load diff content for the active file.
  useEffect(() => {
    if (!active || !selectedScope || !selectedFile) {
      setDiffContent(null)
      setDiffError(null)
      setDiffLoading(false)
      return
    }

    const seq = ++diffSeqRef.current
    const controller = new AbortController()
    const ctx: AgentDiffSourceContext = {
      scope,
      signal: controller.signal
    }

    setDiffLoading(true)
    setDiffError(null)
    void (async () => {
      try {
        const content = await selectedScope.source.loadFileDiff(ctx, selectedScope.descriptor.id, selectedFile, {
          full: forceFull
        })
        if (controller.signal.aborted || seq !== diffSeqRef.current) return
        setDiffContent(content)
        setDiffLoading(false)
      } catch (error) {
        if (controller.signal.aborted || seq !== diffSeqRef.current) return
        const message = error instanceof Error ? error.message : String(error)
        logger.warn(`Diff source "${selectedScope.source.id}" loadFileDiff failed`, { error: message })
        setDiffContent(null)
        setDiffError(message)
        setDiffLoading(false)
      }
    })()

    return () => {
      controller.abort()
    }
  }, [active, selectedScope, selectedFile, scope, forceFull, refreshSeq])

  const loadDiffFiles = useMemo<FileDiffContentsLoader | undefined>(() => {
    const loader = selectedScope?.source.loadFileContents
    if (!loader || !selectedScope || !selectedFile) return undefined
    const activeScope = selectedScope
    const activeFile = selectedFile
    return async () => {
      const fullContents = await loader({ scope }, activeScope.descriptor.id, activeFile)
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
  }, [selectedScope, selectedFile, scope])

  const handleSelectScopeKey = useCallback(
    (scopeKey: string) => {
      const targetScope = loadedScopes.find((item) => item.key === scopeKey)
      if (!targetScope) return
      pendingFilePathRef.current = null
      setFullDiffForKey(null)
      setSelectedScope(targetScope)
    },
    [loadedScopes]
  )

  const handleSelectFile = useCallback((file: DiffFileSummary) => {
    setFullDiffForKey(null)
    setSelectedFilePath(file.path)
  }, [])

  const handleLineComment = useMemo(() => {
    if (!onLineComment || !selectedFile) return undefined
    return (comment: DiffLineComment) => {
      onLineComment(selectedFile.path, comment)
    }
  }, [onLineComment, selectedFile])

  const groupedScopes = useMemo(() => {
    const groups = new Map<DiffScopeGroup, LoadedScopeEntry[]>()
    for (const entry of loadedScopes) {
      const groupName: DiffScopeGroup = entry.descriptor.group ?? 'workspace'
      const list = groups.get(groupName) ?? []
      list.push(entry)
      groups.set(groupName, list)
    }
    return SCOPE_GROUPS_ORDER.filter((groupName) => (groups.get(groupName)?.length ?? 0) > 0).map((groupName) => ({
      group: groupName,
      entries: groups.get(groupName)!
    }))
  }, [loadedScopes])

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

  const hasFiles = files.length > 0

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {hasFiles ? (
            <Tooltip content={showTree ? t('agent.diff.hide_file_tree') : t('agent.diff.show_file_tree')} delay={600}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={showTree ? t('agent.diff.hide_file_tree') : t('agent.diff.show_file_tree')}
                aria-pressed={showTree}
                onClick={() => setShowTree((prev) => !prev)}>
                <PanelLeft size={15} />
              </Button>
            </Tooltip>
          ) : null}

          {selectedScope ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="diff-scope-picker"
                  className="max-w-56 gap-1.5 px-2 text-xs font-medium">
                  <span className="truncate">{selectedScope.descriptor.label}</span>
                  {selectedScope.descriptor.badge ? (
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {selectedScope.descriptor.badge}
                    </span>
                  ) : null}
                  <ChevronDown size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-64">
                <DropdownMenuRadioGroup value={selectedScope.key} onValueChange={handleSelectScopeKey}>
                  {groupedScopes.map((section, sectionIndex) => (
                    <Fragment key={section.group}>
                      {sectionIndex > 0 && <DropdownMenuSeparator />}
                      <DropdownMenuLabel className="text-[11px] text-muted-foreground">
                        {t(SCOPE_GROUP_LABEL_KEY[section.group])}
                      </DropdownMenuLabel>
                      {section.entries.map((entry) => (
                        <DropdownMenuRadioItem key={entry.key} value={entry.key} className="gap-2 text-xs">
                          <span className="min-w-0 flex-1 truncate">{entry.descriptor.label}</span>
                          {entry.descriptor.badge ? (
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                              {entry.descriptor.badge}
                            </span>
                          ) : null}
                        </DropdownMenuRadioItem>
                      ))}
                    </Fragment>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className="truncate px-1 text-sm font-medium text-foreground">
              {t('agent.right_pane.tabs.changes')}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {headerActionsNode}
          <Tooltip
            content={diffStyle === 'unified' ? t('agent.diff.switch_to_split') : t('agent.diff.switch_to_unified')}
            delay={600}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={diffStyle === 'unified' ? t('agent.diff.switch_to_split') : t('agent.diff.switch_to_unified')}
              onClick={() => setDiffStyle((prev) => (prev === 'unified' ? 'split' : 'unified'))}>
              {diffStyle === 'unified' ? <Columns2 size={15} /> : <Rows2 size={15} />}
            </Button>
          </Tooltip>
          <Tooltip content={t('agent.diff.refresh')} delay={600}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('agent.diff.refresh')}
              onClick={handleRefresh}>
              <RefreshCw size={14} />
            </Button>
          </Tooltip>
          {paneActions}
        </div>
      </div>

      {!scopesLoaded && loadedScopes.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <LoadingState label={t('agent.diff.loading')} />
        </div>
      ) : !selectedScope || (!filesLoading && !hasFiles) ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
          <EmptyState
            icon={FileDiff}
            title={t('agent.diff.empty.title')}
            description={selectedScope?.descriptor.emptyMessage ?? t('agent.diff.empty.description')}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {showTree ? (
            <div className="flex w-56 shrink-0 flex-col border-r border-border-subtle bg-background-subtle/30">
              <DiffFileTree
                files={files}
                selectedFilePath={selectedFilePath}
                onSelectFile={handleSelectFile}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                renderFileActions={renderTreeFileActions}
                emptyMessage={selectedScope.descriptor.emptyMessage}
              />
            </div>
          ) : null}

          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {selectedFile ? (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/40 px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <span className="truncate font-mono font-medium text-foreground" title={selectedFile.path}>
                    {selectedFile.previousPath
                      ? `${selectedFile.previousPath} → ${selectedFile.path}`
                      : selectedFile.path}
                  </span>
                  {!selectedFile.binary ? (
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                      <span className="text-success">+{selectedFile.additions}</span>
                      <span className="text-destructive">-{selectedFile.deletions}</span>
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {renderTreeFileActions?.(selectedFile)}
                  {onOpenFileInEditor && selectedFile.kind !== 'deleted' ? (
                    <Tooltip content={t('agent.diff.open_file')} delay={600}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('agent.diff.open_file')}
                        onClick={() => onOpenFileInEditor(selectedFile.path)}>
                        <FileCode2 size={14} />
                      </Button>
                    </Tooltip>
                  ) : null}
                </div>
              </div>
            ) : null}

            {diffContent?.truncated && currentFileRequestKey ? (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-warning-border bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground">
                <span>{t('agent.diff.truncated_notice')}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setFullDiffForKey(currentFileRequestKey)}>
                  {t('agent.diff.load_full_diff')}
                </Button>
              </div>
            ) : null}

            <ScrollArea className="min-h-0 flex-1">
              <div className="p-2">
                {diffLoading || filesLoading ? (
                  <div className="py-8">
                    <LoadingState label={t('agent.diff.loading')} />
                  </div>
                ) : diffError ? (
                  <div className="rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
                    {diffError}
                  </div>
                ) : !diffContent ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">
                    {t('agent.diff.no_file_selected')}
                  </div>
                ) : diffContent.binary ? (
                  <div className="rounded-md border border-border-subtle bg-background-subtle px-3 py-4 text-center text-xs text-muted-foreground">
                    {t('agent.diff.binary_file_notice')}
                  </div>
                ) : diffContent.format === 'patch' ? (
                  <StyledDiffView
                    source={{
                      kind: 'patch',
                      filePath: diffContent.path,
                      previousPath: diffContent.previousPath,
                      patch: diffContent.patch
                    }}
                    diffStyle={diffStyle}
                    overflow="scroll"
                    disableFileHeader
                    loadDiffFiles={loadDiffFiles}
                    onLineComment={handleLineComment}
                    emptyMessage={t('agent.diff.no_patch_content')}
                  />
                ) : (
                  <StyledDiffView
                    source={{
                      kind: 'hunks',
                      filePath: diffContent.path,
                      previousPath: diffContent.previousPath,
                      hunks: diffContent.hunks
                    }}
                    diffStyle={diffStyle}
                    overflow="scroll"
                    disableFileHeader
                    onLineComment={handleLineComment}
                    emptyMessage={t('agent.diff.no_patch_content')}
                  />
                )}
              </div>
            </ScrollArea>
          </div>
        </div>
      )}
    </div>
  )
}
