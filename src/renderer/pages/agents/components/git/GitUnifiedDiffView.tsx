import { FileWarning, Loader2 } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'
import type { GitDiffSummaryReason, GitFileDiff } from '@shared/ipc/schemas/gitChanges'

const SUMMARY_REASON_KEYS: Record<GitDiffSummaryReason, string> = {
  binary: 'agent.git.diff.summary_reason.binary',
  deleted_binary: 'agent.git.diff.summary_reason.deleted_binary',
  missing: 'agent.git.diff.summary_reason.missing',
  too_large: 'agent.git.diff.summary_reason.too_large',
  too_many_lines: 'agent.git.diff.summary_reason.too_many_lines'
}

export interface GitUnifiedDiffViewProps {
  diff: GitFileDiff | null
  loading: boolean
  error: string | null
  selectedPath: string | null
}

function classifyDiffLine(line: string): 'add' | 'del' | 'hunk' | 'meta' | 'context' {
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return 'meta'
  }
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

export function GitUnifiedDiffView({ diff, loading, error, selectedPath }: GitUnifiedDiffViewProps) {
  const { t } = useTranslation()

  const patchLines = useMemo(() => {
    if (!diff?.patch) return []
    const lines = diff.patch.split(/\r?\n/u)
    if (lines.at(-1) === '') lines.pop()
    return lines
  }, [diff?.patch])

  if (!selectedPath) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
        {t('agent.git.diff.select_prompt')}
      </div>
    )
  }

  if (loading && !diff) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <Loader2 size={14} className="animate-spin" />
        <span>{t('common.loading')}</span>
      </div>
    )
  }

  if (error) {
    return (
      <div className="m-3 rounded border border-error-border bg-error-subtle p-3 text-xs text-error-subtle-foreground">
        {error}
      </div>
    )
  }

  if (!diff) return null

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="agent-git-diff-view">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/40 px-3 py-1.5 text-xs">
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium">
          {diff.oldPath ? `${diff.oldPath} → ${diff.path}` : diff.path}
        </span>
        {!diff.summaryOnly && (
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
            <span className="text-emerald-600 dark:text-emerald-400">+{diff.additions}</span>
            <span className="text-destructive">-{diff.deletions}</span>
          </span>
        )}
      </div>

      {diff.summaryOnly ? (
        <div
          data-testid="agent-git-diff-summary"
          className="m-3 flex items-start gap-2 rounded-md border border-border-subtle bg-background-subtle p-3 text-xs text-muted-foreground">
          <FileWarning size={15} aria-hidden className="mt-0.5 shrink-0 text-amber-500" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">{t(SUMMARY_REASON_KEYS[diff.summaryReason ?? 'binary'])}</p>
            {typeof diff.fileSizeBytes === 'number' && (
              <p className="text-[11px] text-muted-foreground">
                {t('agent.git.diff.file_size', { kb: Math.max(1, Math.round(diff.fileSizeBytes / 1024)) })}
              </p>
            )}
            {typeof diff.lineCount === 'number' && (
              <p className="text-[11px] text-muted-foreground">
                {t('agent.git.diff.line_count', { count: diff.lineCount })}
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-5">
          {patchLines.map((line, index) => {
            const kind = classifyDiffLine(line)
            return (
              <div
                key={`${index}-${line.slice(0, 16)}`}
                className={cn(
                  'whitespace-pre px-3',
                  kind === 'add' && 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                  kind === 'del' && 'bg-destructive/10 text-destructive',
                  kind === 'hunk' && 'bg-primary/8 text-primary',
                  kind === 'meta' && 'text-muted-foreground/75',
                  kind === 'context' && 'text-foreground/85'
                )}>
                {line || ' '}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
