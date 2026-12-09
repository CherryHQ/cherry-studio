import { type FileDiffOptions, registerCustomTheme } from '@pierre/diffs'
import { PatchDiff } from '@pierre/diffs/react'
import { ArrowLeft, FileCheck2, Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, EmptyState, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { CHERRY_CODE_THEME, cherryCodeTheme } from '@cherrystudio/ui/code-highlight'

import type { VcsChangedFileDto, VcsFileDiffDto, VcsRpcContract } from '../server/rpcContract'
import { getSelectedDiff, type SelectedDiff, setSelectedDiff, subscribeSelectedDiff } from './events'

registerCustomTheme(CHERRY_CODE_THEME, () => Promise.resolve(cherryCodeTheme), 'zed')

const WORKING_SCOPE = { kind: 'working' } as const

const DIFF_VIEW_CSS = `
[data-diffs] {
  font-size: 12px !important;
  --diffs-bg: var(--background);
}
:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  height: 24px !important;
  margin-block: 0 !important;
  --diffs-bg-separator: var(--background-subtle);
}
:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-separator-content] {
  color: var(--muted-foreground) !important;
  font-family: var(--font-sans) !important;
  font-size: 11px !important;
}
`

const KIND_LETTER: Record<VcsChangedFileDto['kind'], { readonly letter: string; readonly className: string }> = {
  added: { letter: 'A', className: 'text-success' },
  untracked: { letter: 'U', className: 'text-success' },
  modified: { letter: 'M', className: 'text-info' },
  'type-changed': { letter: 'T', className: 'text-info' },
  deleted: { letter: 'D', className: 'text-error' },
  renamed: { letter: 'R', className: 'text-warning' },
  copied: { letter: 'C', className: 'text-warning' }
}

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const index = path.lastIndexOf('/')
  return index < 0 ? { dir: '', name: path } : { dir: path.slice(0, index + 1), name: path.slice(index + 1) }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState(() => document.documentElement.classList.contains('dark'))
  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setIsDark(root.classList.contains('dark')))
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])
  return isDark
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
 * Right-panel review of the workspace's uncommitted changes: a file list that
 * drills into a syntax-highlighted diff of the picked file.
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
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const workspacePath = scope.workspacePath
  const [selected, setSelected] = useState<SelectedDiff | null>(() => getSelectedDiff())
  const [files, setFiles] = useState<readonly VcsChangedFileDto[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => subscribeSelectedDiff(setSelected), [])

  const loadFiles = useCallback(async () => {
    if (!workspacePath) return
    setRefreshing(true)
    try {
      setFiles(await rpc.changes.summary({ workspacePath, scope: WORKING_SCOPE }))
      setListError(null)
    } catch (err) {
      setListError(errorMessage(err))
    } finally {
      setRefreshing(false)
    }
  }, [rpc, workspacePath])

  useEffect(() => {
    if (active) void loadFiles()
  }, [active, loadFiles])

  if (!active || !workspacePath) return null

  const selectedPath = selected?.workspacePath === workspacePath ? selected.path : null
  const selectedFile = selectedPath ? (files?.find((file) => file.path === selectedPath) ?? null) : null

  if (selectedPath) {
    return (
      <FileDiffView
        workspacePath={workspacePath}
        path={selectedPath}
        file={selectedFile}
        onBack={() => setSelectedDiff(null)}
      />
    )
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
        {files && files.length > 0 && (
          <span className="text-xs text-muted-foreground">{t('changes.file_count', { count: files.length })}</span>
        )}
        {files && files.length > 0 && (
          <DiffStat
            additions={files.reduce((sum, file) => sum + file.additions, 0)}
            deletions={files.reduce((sum, file) => sum + file.deletions, 0)}
          />
        )}
        <Tooltip content={t('changes.refresh')} asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('changes.refresh')}
            className="ms-auto size-6 text-muted-foreground"
            disabled={refreshing}
            onClick={() => void loadFiles()}>
            <RefreshCw className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
          </Button>
        </Tooltip>
      </div>
      {listError ? (
        <CenteredHint>
          <span className="text-error">{listError}</span>
        </CenteredHint>
      ) : !files ? (
        <CenteredHint>
          <Loader2 className="size-4 animate-spin" />
        </CenteredHint>
      ) : files.length === 0 ? (
        <EmptyState icon={FileCheck2} compact title={t('changes.empty')} className="min-h-0 flex-1" />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <ul className="p-1.5">
            {files.map((file) => {
              const { dir, name } = splitPath(file.path)
              const kind = KIND_LETTER[file.kind]
              return (
                <li key={file.path}>
                  <button
                    type="button"
                    title={file.path}
                    className="flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover focus-visible:outline-none"
                    onClick={() => setSelectedDiff({ workspacePath, path: file.path })}>
                    <span className={`w-3 shrink-0 text-center font-mono text-[11px] font-medium ${kind.className}`}>
                      {kind.letter}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      <span className="text-foreground">{name}</span>
                      {dir && <span className="ms-1.5 text-muted-foreground">{dir}</span>}
                    </span>
                    {!file.binary && <DiffStat additions={file.additions} deletions={file.deletions} />}
                  </button>
                </li>
              )
            })}
          </ul>
        </ScrollArea>
      )}
    </div>
  )
}

function FileDiffView({
  workspacePath,
  path,
  file,
  onBack
}: {
  readonly workspacePath: string
  readonly path: string
  readonly file: VcsChangedFileDto | null
  readonly onBack: () => void
}) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const isDark = useDocumentDarkMode()
  const [diff, setDiff] = useState<VcsFileDiffDto | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setDiff(null)
    setError(null)
    rpc.changes
      .fileDiff({ workspacePath, scope: WORKING_SCOPE, filePath: path })
      .then((next) => {
        if (!cancelled) setDiff(next)
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [path, rpc, workspacePath])

  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: CHERRY_CODE_THEME,
      themeType: isDark ? 'dark' : 'light',
      preferredHighlighter: 'highlights',
      diffStyle: 'unified',
      diffIndicators: 'bars',
      lineDiffType: 'word-alt',
      overflow: 'wrap',
      hunkSeparators: 'line-info',
      disableFileHeader: true,
      unsafeCSS: DIFF_VIEW_CSS
    }),
    [isDark]
  )

  const { dir, name } = splitPath(path)

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border-subtle pe-3 ps-1.5">
        <Tooltip content={t('changes.back_to_list')} asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('changes.back_to_list')}
            className="size-6 text-muted-foreground"
            onClick={onBack}>
            <ArrowLeft className="size-3.5" />
          </Button>
        </Tooltip>
        <span className="min-w-0 flex-1 truncate text-xs" title={path}>
          <span className="font-medium text-foreground">{name}</span>
          {dir && <span className="ms-1.5 text-muted-foreground">{dir}</span>}
        </span>
        {diff?.truncated && (
          <span className="shrink-0 text-[11px] text-muted-foreground">{t('changes.diff.truncated')}</span>
        )}
        {file && !file.binary && <DiffStat additions={file.additions} deletions={file.deletions} />}
      </div>
      {error ? (
        <CenteredHint>
          <span className="text-error">{error}</span>
        </CenteredHint>
      ) : !diff ? (
        <CenteredHint>
          <Loader2 className="size-4 animate-spin" />
        </CenteredHint>
      ) : diff.binary || !diff.patch.trim() ? (
        <CenteredHint>{t('changes.diff.binary')}</CenteredHint>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <PatchDiff patch={diff.patch} options={options} />
        </ScrollArea>
      )}
    </div>
  )
}
