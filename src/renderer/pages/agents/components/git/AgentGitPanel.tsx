import { CheckCircle2, GitBranch, RefreshCw } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, NormalTooltip, Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { useGitFileDiff } from '@renderer/hooks/agent/useGitChanges'
import { cn } from '@renderer/utils/style'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import type { GitChangedFile, GitChangesStatus } from '@shared/ipc/schemas/gitChanges'

import { GitBranchSelector } from './GitBranchSelector'
import { getChangedFileKey, GitChangesFileList } from './GitChangesFileList'
import { GitCommitComposer } from './GitCommitComposer'
import { GitUndoConfirmDialog } from './GitUndoConfirmDialog'
import { GitUnifiedDiffView } from './GitUnifiedDiffView'

export interface AgentGitPanelProps {
  workspaceId: string
  workspaceType?: AgentWorkspaceType
  modelId?: string
  status: GitChangesStatus | null
  loading: boolean
  error: string | null
  revision: number
  onRefresh: () => Promise<unknown> | void
  headerActions?: ReactNode
  footerSlot?: ReactNode
}

export function AgentGitPanel({
  workspaceId,
  workspaceType,
  modelId,
  status,
  loading,
  error,
  revision,
  onRefresh,
  headerActions,
  footerSlot
}: AgentGitPanelProps) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<'changes' | 'pr'>('changes')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set())
  const knownKeysRef = useRef<Set<string>>(new Set())
  const [undoTarget, setUndoTarget] = useState<GitChangedFile | null>(null)

  const files = useMemo(() => status?.files ?? [], [status?.files])

  // Auto-check newly discovered changed files while preserving explicit unchecks for existing ones.
  useEffect(() => {
    const nextFileKeys = files.map((file) => getChangedFileKey(file))
    const nextFileKeySet = new Set(nextFileKeys)

    setCheckedKeys((prev) => {
      const updated = new Set<string>()
      for (const key of nextFileKeys) {
        const isExisting = knownKeysRef.current.has(key)
        if (!isExisting || prev.has(key)) {
          updated.add(key)
        }
      }
      return updated
    })
    knownKeysRef.current = nextFileKeySet

    setSelectedKey((prev) => {
      if (prev && nextFileKeySet.has(prev)) return prev
      return nextFileKeys[0] ?? null
    })
  }, [files])

  const selectedFile = useMemo(
    () => files.find((file) => getChangedFileKey(file) === selectedKey) ?? null,
    [files, selectedKey]
  )
  const checkedFiles = useMemo(
    () => files.filter((file) => checkedKeys.has(getChangedFileKey(file))),
    [checkedKeys, files]
  )

  const {
    diff,
    loading: diffLoading,
    error: diffError
  } = useGitFileDiff({
    workspaceId,
    selection: selectedFile ? { path: selectedFile.path, oldPath: selectedFile.oldPath } : null,
    revision,
    enabled: Boolean(status?.isGitRepo && status.gitAvailable && activeTab === 'changes')
  })

  const handleToggleFile = (file: GitChangedFile, checked: boolean) => {
    const key = getChangedFileKey(file)
    setCheckedKeys((prev) => {
      const next = new Set(prev)
      if (checked) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const handleToggleAll = (checked: boolean) => {
    setCheckedKeys(checked ? new Set(files.map((file) => getChangedFileKey(file))) : new Set())
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="agent-git-panel">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch size={15} aria-hidden className="shrink-0 text-muted-foreground" />
          <span className="truncate text-sm font-medium">{t('agent.right_pane.tabs.git')}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <NormalTooltip content={t('agent.git.refresh')} delayDuration={400}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('agent.git.refresh')}
              disabled={loading}
              onClick={() => void onRefresh()}>
              <RefreshCw size={14} className={cn(loading && 'animate-spin')} />
            </Button>
          </NormalTooltip>
          {headerActions}
        </div>
      </div>

      {status && status.isGitRepo && status.gitAvailable && (
        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as 'changes' | 'pr')}
          className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2 py-1.5">
            <GitBranchSelector
              workspaceId={workspaceId}
              workspaceType={workspaceType}
              status={status}
              onBranchChanged={() => void onRefresh()}
            />
            <TabsList className="h-7">
              <TabsTrigger value="changes" className="h-6 px-2.5 text-xs">
                {t('agent.git.tabs.changes')}
                {files.length > 0 && (
                  <span className="ml-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {files.length}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="pr" className="h-6 px-2.5 text-xs">
                {t('agent.git.tabs.pr')}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="changes" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
            {error && (
              <div className="m-3 rounded border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
                {error}
              </div>
            )}

            {files.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
                <CheckCircle2 size={24} className="text-muted-foreground/60" />
                <p className="text-sm font-medium text-foreground">{t('agent.git.changes.clean_title')}</p>
                <p className="text-xs text-muted-foreground">{t('agent.git.changes.clean_description')}</p>
              </div>
            ) : (
              <>
                <GitChangesFileList
                  files={files}
                  selectedKey={selectedKey}
                  checkedKeys={checkedKeys}
                  onSelectFile={(file) => setSelectedKey(getChangedFileKey(file))}
                  onToggleFile={handleToggleFile}
                  onToggleAll={handleToggleAll}
                  onRequestUndo={setUndoTarget}
                />
                <GitUnifiedDiffView
                  diff={diff}
                  loading={diffLoading}
                  error={diffError}
                  selectedPath={selectedFile?.path ?? null}
                />
              </>
            )}

            {footerSlot !== undefined ? (
              footerSlot
            ) : (
              <GitCommitComposer
                workspaceId={workspaceId}
                status={status}
                checkedFiles={checkedFiles}
                modelId={modelId}
                onMutationSuccess={onRefresh}
              />
            )}
          </TabsContent>

          <TabsContent value="pr" className="mt-0 flex min-h-0 flex-1 items-center justify-center p-6 text-center">
            <div className="max-w-xs space-y-1.5">
              <p className="text-sm font-medium text-foreground">{t('agent.git.pr.coming_soon_title')}</p>
              <p className="text-xs text-muted-foreground">{t('agent.git.pr.coming_soon_description')}</p>
            </div>
          </TabsContent>
        </Tabs>
      )}

      <GitUndoConfirmDialog
        workspaceId={workspaceId}
        file={undoTarget}
        onOpenChange={(open) => {
          if (!open) setUndoTarget(null)
        }}
        onUndone={() => void onRefresh()}
      />
    </div>
  )
}
