import { AlertCircle, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox, NormalTooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { GitChangedFile, GitChangedFileKind } from '@shared/ipc/schemas/gitChanges'

export function getChangedFileKey(file: Pick<GitChangedFile, 'path' | 'oldPath'>): string {
  return `${file.oldPath ?? ''}->${file.path}`
}

const BADGE_LABEL: Record<GitChangedFileKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: '?',
  unmerged: '!'
}

const BADGE_CLASS: Record<GitChangedFileKind, string> = {
  modified: 'text-amber-600 dark:text-amber-400',
  added: 'text-emerald-600 dark:text-emerald-400',
  deleted: 'text-destructive',
  renamed: 'text-sky-600 dark:text-sky-400',
  copied: 'text-sky-600 dark:text-sky-400',
  untracked: 'text-emerald-600 dark:text-emerald-400',
  unmerged: 'text-destructive'
}

export interface GitChangesFileListProps {
  files: GitChangedFile[]
  selectedKey: string | null
  checkedKeys: ReadonlySet<string>
  onSelectFile: (file: GitChangedFile) => void
  onToggleFile: (file: GitChangedFile, checked: boolean) => void
  onToggleAll: (checked: boolean) => void
  onRequestUndo: (file: GitChangedFile) => void
}

export function GitChangesFileList({
  files,
  selectedKey,
  checkedKeys,
  onSelectFile,
  onToggleFile,
  onToggleAll,
  onRequestUndo
}: GitChangesFileListProps) {
  const { t } = useTranslation()
  const checkedCount = files.filter((file) => checkedKeys.has(getChangedFileKey(file))).length
  const allChecked = files.length > 0 && checkedCount === files.length
  const partiallyChecked = checkedCount > 0 && checkedCount < files.length

  return (
    <div className="flex flex-col border-b border-border-subtle">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/50 px-3 py-1.5 text-xs">
        <label className="flex cursor-pointer items-center gap-2 text-muted-foreground">
          <Checkbox
            size="sm"
            checked={partiallyChecked ? 'indeterminate' : allChecked}
            onCheckedChange={(checked) => onToggleAll(checked === true)}
          />
          <span>
            {t('agent.git.changes.selected_count', {
              selected: checkedCount,
              total: files.length
            })}
          </span>
        </label>
      </div>

      <ul role="listbox" aria-label={t('agent.git.changes.file_list_label')} className="max-h-56 overflow-y-auto py-1">
        {files.map((file) => {
          const key = getChangedFileKey(file)
          const isSelected = key === selectedKey
          const isChecked = checkedKeys.has(key)
          const displayPath = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path

          return (
            <li
              key={key}
              data-testid="agent-git-file-row"
              className={cn(
                'group flex items-center gap-2 px-3 py-1.5 text-xs transition-colors hover:bg-accent/50',
                isSelected && 'bg-accent text-accent-foreground'
              )}>
              <Checkbox
                size="sm"
                checked={isChecked}
                aria-label={t('agent.git.changes.select_file', { path: file.path })}
                onCheckedChange={(checked) => onToggleFile(file, checked === true)}
              />
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => onSelectFile(file)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <span
                  className={cn(
                    'w-3 shrink-0 text-center font-mono text-[11px] font-semibold',
                    BADGE_CLASS[file.kind]
                  )}>
                  {BADGE_LABEL[file.kind]}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={displayPath}>
                  {displayPath}
                </span>
              </button>
              {file.hasMixedChanges && (
                <NormalTooltip content={t('agent.git.changes.mixed_hint')} delayDuration={200}>
                  <AlertCircle size={12} aria-hidden className="shrink-0 text-amber-500" />
                </NormalTooltip>
              )}
              <NormalTooltip content={t('agent.git.undo.trigger')} delayDuration={300}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('agent.git.undo.file_action', { path: file.path })}
                  className="size-6 shrink-0 text-muted-foreground opacity-70 transition-opacity hover:text-destructive group-hover:opacity-100"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRequestUndo(file)
                  }}>
                  <RotateCcw size={12} aria-hidden />
                </Button>
              </NormalTooltip>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
