import type { FileDiffContentsLoader } from '@pierre/diffs'
import { FileCode2, FoldVertical, UnfoldVertical } from 'lucide-react'
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffFileContent, DiffFileFullContents, DiffFileSummary } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, Tooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { cn } from '@renderer/utils/style'

import { useDiffReview } from './DiffReviewContext'
import { DiffSkeleton } from './DiffSkeleton'
import { type DiffLineComment, StyledDiffView } from './StyledDiffView'

const logger = loggerService.withContext('DiffFileSection')
// Start fetching a file diff slightly before it scrolls into view so the skeleton rarely shows.
const LAZY_LOAD_ROOT_MARGIN = '240px 0px'
const TOOLBAR_BUTTON_CLASS = 'text-muted-foreground hover:bg-accent hover:text-foreground'

export interface DiffFileSectionProps {
  ownerKey: string
  pluginId?: string
  file: DiffFileSummary
  contextVersion: object | undefined
  selected: boolean
}

export const DiffFileSection = memo(function DiffFileSection({
  ownerKey,
  pluginId,
  file,
  contextVersion,
  selected
}: DiffFileSectionProps) {
  const { t } = useTranslation()
  const { state, actions, meta } = useDiffReview()
  const { registerSection, renderFileActions } = meta
  const sectionRef = useRef<HTMLDivElement | null>(null)
  const setSectionElement = useCallback(
    (element: HTMLDivElement | null) => {
      sectionRef.current = element
      registerSection(file.path, element)
    },
    [file.path, registerSection]
  )
  const [activated, setActivated] = useState(selected)
  // Derive during render so selecting a file loads it in the same commit without a sync effect.
  const isActivated = activated || selected

  useEffect(() => {
    if (!state.panelActive || isActivated) return
    const element = sectionRef.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setActivated(true)
      },
      // The scroll viewport as root lets rootMargin prefetch beyond the visible clip.
      { root: element.closest('[data-slot="scroll-area-viewport"]'), rootMargin: LAZY_LOAD_ROOT_MARGIN }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [state.panelActive, isActivated])

  const [preview, setPreview] = useState<{ key: string; content: DiffFileContent } | null>(null)
  const [resolvedFullContents, setResolvedFullContents] = useState<DiffFileFullContents | null | undefined>()
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [fullDiff, setFullDiff] = useState(false)
  const [expandUnchanged, setExpandUnchanged] = useState(false)
  const seqRef = useRef(0)

  const requestKey = `${ownerKey}\0${file.path}`
  const diffContent = preview?.key === requestKey ? preview.content : null
  const { loadDiff, peekDiff, loadFullContents, readFullContents, refresh, comment, openFileInEditor } = actions

  useEffect(() => {
    if (!state.panelActive || !isActivated) return
    const cached = peekDiff(file, contextVersion, fullDiff)
    if (cached) {
      setPreview((current) =>
        current?.key === requestKey && current.content === cached ? current : { key: requestKey, content: cached }
      )
      setDiffLoading(false)
      setDiffError(null)
      setResolvedFullContents(undefined)
      setExpandUnchanged(false)
      return
    }
    const seq = ++seqRef.current
    const controller = new AbortController()

    setDiffLoading(true)
    setResolvedFullContents(undefined)
    setExpandUnchanged(false)
    setDiffError(null)
    void (async () => {
      try {
        const content = await loadDiff(file, contextVersion, { full: fullDiff, signal: controller.signal })
        if (controller.signal.aborted || seq !== seqRef.current) return
        setPreview({ key: requestKey, content })
        setDiffLoading(false)
      } catch (error) {
        if (controller.signal.aborted || seq !== seqRef.current) return
        const message = error instanceof Error ? error.message : String(error)
        logger.warn(`Diff source "${pluginId ?? 'built-in'}" loadFileDiff failed`, { error: message })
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
  }, [
    state.panelActive,
    state.refreshSeq,
    isActivated,
    file,
    contextVersion,
    fullDiff,
    requestKey,
    pluginId,
    peekDiff,
    loadDiff
  ])

  // The recorded preview stays visible while optional workspace context is being reconstructed.
  useEffect(() => {
    if (
      !state.panelActive ||
      !state.supportsFullContents ||
      !expandUnchanged ||
      diffLoading ||
      diffContent?.format !== 'hunks' ||
      resolvedFullContents !== undefined
    )
      return
    const controller = new AbortController()
    const finish = (contents: DiffFileFullContents | null) => {
      if (controller.signal.aborted) return
      setResolvedFullContents(contents)
      if (!contents) setExpandUnchanged(false)
    }
    const request = loadFullContents(file, contextVersion, controller.signal)
    void request.then(finish, () => finish(null))
    return () => controller.abort()
  }, [
    state.panelActive,
    state.supportsFullContents,
    expandUnchanged,
    diffLoading,
    diffContent,
    file,
    contextVersion,
    resolvedFullContents,
    loadFullContents
  ])

  const loadDiffFiles = useMemo<FileDiffContentsLoader | undefined>(() => {
    if (!state.supportsFullContents) return undefined
    return async () => {
      const fullContents = resolvedFullContents ?? (await readFullContents(file))
      if (!fullContents) {
        return {
          oldFile: { name: file.previousPath ?? file.path, contents: '' },
          newFile: { name: file.path, contents: '' }
        }
      }
      return {
        oldFile: { name: file.previousPath ?? file.path, contents: fullContents.oldContents },
        newFile: { name: file.path, contents: fullContents.newContents }
      }
    }
  }, [state.supportsFullContents, resolvedFullContents, readFullContents, file])

  const handleLineComment = useMemo(() => {
    if (!comment) return undefined
    return (lineComment: DiffLineComment) => comment(file.path, lineComment)
  }, [comment, file.path])

  const canExpandFullFile = Boolean(
    diffContent &&
    !diffContent.binary &&
    (diffContent.format !== 'hunks' || diffContent.hunks.length > 0) &&
    file.kind !== 'added' &&
    file.kind !== 'deleted' &&
    state.supportsFullContents &&
    resolvedFullContents !== null
  )

  let body: ReactNode
  if (!isActivated) {
    body = (
      <div className="flex flex-col gap-2 p-2" aria-hidden="true">
        {['42%', '62%', '28%', '56%', '38%', '21%'].map((width) => (
          <div key={width} className="h-3 rounded-sm bg-muted" style={{ width }} />
        ))}
      </div>
    )
  } else if (diffError) {
    body = (
      <div className="rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
        {diffError}
        <Button variant="ghost" size="sm" onClick={refresh}>
          {t('common.retry')}
        </Button>
      </div>
    )
  } else if (!diffContent) {
    body = <DiffSkeleton split={state.diffStyle === 'split'} />
  } else if (diffContent.format === 'hunks' && !diffContent.hunks.length && file.partial) {
    body = <div className="py-6 text-center text-xs text-muted-foreground">{t('agent.diff.baseline_missing')}</div>
  } else if (diffContent.binary) {
    body = (
      <div className="rounded-md border border-border-subtle bg-background-subtle px-3 py-4 text-center text-xs text-muted-foreground">
        {t('agent.diff.binary_file_notice')}
      </div>
    )
  } else if (diffContent.format === 'patch') {
    body = (
      <StyledDiffView
        contentVersion={pluginId ? undefined : diffContent}
        source={{
          kind: 'patch',
          filePath: diffContent.path,
          previousPath: diffContent.previousPath,
          patch: diffContent.patch
        }}
        diffStyle={state.diffStyle}
        overflow={state.overflow}
        disableFileHeader
        expandUnchanged={expandUnchanged}
        loadDiffFiles={loadDiffFiles}
        onLineComment={handleLineComment}
        emptyMessage={t('agent.diff.no_patch_content')}
      />
    )
  } else if (
    resolvedFullContents &&
    expandUnchanged &&
    resolvedFullContents.oldContents === resolvedFullContents.newContents
  ) {
    body = <div className="py-6 text-center text-xs text-muted-foreground">{t('agent.diff.no_net_changes')}</div>
  } else if (resolvedFullContents && expandUnchanged) {
    body = (
      <StyledDiffView
        contentVersion={pluginId ? undefined : resolvedFullContents}
        source={{
          kind: 'contents',
          filePath: diffContent.path,
          previousPath: diffContent.previousPath,
          oldContents: resolvedFullContents.oldContents,
          newContents: resolvedFullContents.newContents
        }}
        diffStyle={state.diffStyle}
        overflow={state.overflow}
        disableFileHeader
        expandUnchanged={expandUnchanged}
        onLineComment={handleLineComment}
        emptyMessage={t('agent.diff.no_patch_content')}
      />
    )
  } else {
    body = (
      <StyledDiffView
        contentVersion={pluginId ? undefined : diffContent}
        source={{
          kind: 'hunks',
          filePath: diffContent.path,
          previousPath: diffContent.previousPath,
          hunks: diffContent.hunks
        }}
        diffStyle={state.diffStyle}
        overflow={state.overflow}
        disableFileHeader
        onLineComment={handleLineComment}
        emptyMessage={t('agent.diff.no_patch_content')}
      />
    )
  }

  return (
    <div
      ref={setSectionElement}
      data-testid="diff-file-section"
      data-file={file.path}
      className={cn(
        'border-b border-border-subtle last:border-b-0',
        isActivated && '[contain-intrinsic-size:auto_240px] [content-visibility:auto]'
      )}>
      <div className="flex min-h-10 items-center justify-between gap-2 py-1 pr-2 pl-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs">
          <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={file.path}>
            {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
          </span>
          {file.partial ? (
            <span className="text-muted-foreground">{t('agent.diff.partial')}</span>
          ) : !file.binary ? (
            <span
              title={pluginId ? undefined : t('agent.diff.cumulative')}
              className="flex shrink-0 items-center gap-1 font-code text-[11px] tabular-nums">
              <span className="text-success">+{file.additions}</span>
              <span className="text-destructive">-{file.deletions}</span>
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {renderFileActions?.(file)}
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
          {openFileInEditor && file.kind !== 'deleted' ? (
            <Tooltip content={t('agent.diff.open_file')} delay={600}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={TOOLBAR_BUTTON_CLASS}
                aria-label={t('agent.diff.open_file')}
                onClick={() => openFileInEditor(file.path)}>
                <FileCode2 size={16} />
              </Button>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {diffContent?.truncated ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-warning-border bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground">
          <span>{t('agent.diff.truncated_notice')}</span>
          {!fullDiff ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setFullDiff(true)}>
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

      <div className="p-2">{body}</div>
    </div>
  )
})
