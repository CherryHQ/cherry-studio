import { LoaderCircle } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, ScrollArea } from '@cherrystudio/ui'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { useModels } from '@renderer/hooks/useModel'
import type { MultiModelForkBranchStatus, MultiModelForkRunSnapshot } from '@shared/ai/multiModelFork'
import { parseUniqueModelId } from '@shared/data/types/model'

export interface MultiModelForkPanelProps {
  runs: readonly MultiModelForkRunSnapshot[]
  onCancelBranch: (runId: string, index: number) => void | Promise<unknown>
  onCancelRun: (runId: string) => void | Promise<unknown>
  onDismissRun: (runId: string) => void
  onOpenSession?: (sessionId: string, sourceSessionId: string) => void
}

const BRANCH_STATUS_LABEL_KEY: Record<MultiModelForkBranchStatus, string> = {
  queued: 'agent.session.multi_fork.status.queued',
  forking: 'agent.session.multi_fork.status.forking',
  running: 'agent.session.multi_fork.status.running',
  completed: 'agent.session.multi_fork.status.completed',
  error: 'agent.session.multi_fork.status.error',
  aborted: 'agent.session.multi_fork.status.aborted'
}

function getBranchBadgeVariant(status: MultiModelForkBranchStatus): 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'error':
      return 'destructive'
    case 'completed':
      return 'secondary'
    default:
      return 'outline'
  }
}

function isBranchActive(status: MultiModelForkBranchStatus): boolean {
  return status === 'queued' || status === 'forking' || status === 'running'
}

export function MultiModelForkPanel({
  runs,
  onCancelBranch,
  onCancelRun,
  onDismissRun,
  onOpenSession
}: MultiModelForkPanelProps) {
  const { t } = useTranslation()
  const { models } = useModels()

  const modelsById = useMemo(() => new Map(models.map((model) => [model.id, model])), [models])

  if (runs.length === 0) return null

  return (
    <div className="mx-auto mb-2 flex w-full max-w-[var(--chat-content-max-width,48rem)] flex-col gap-2 px-4">
      {runs.map((run) => {
        const isRunActive = run.status === 'running'
        return (
          <section
            key={run.runId}
            aria-label={t('agent.session.multi_fork.title', { count: run.branches.length })}
            className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 text-card-foreground">
            <header className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
              <span className="text-xs font-medium text-foreground">
                {t('agent.session.multi_fork.title', { count: run.branches.length })}
              </span>
              {isRunActive ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => void onCancelRun(run.runId)}>
                  {t('common.stop')}
                </Button>
              ) : (
                <Button type="button" variant="ghost" size="sm" onClick={() => onDismissRun(run.runId)}>
                  {t('common.close')}
                </Button>
              )}
            </header>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {run.branches.map((branch) => {
                const model = modelsById.get(branch.modelId)
                const modelName = model?.name ?? parseUniqueModelId(branch.modelId).modelId
                const active = isBranchActive(branch.status)
                const statusLabel = t(BRANCH_STATUS_LABEL_KEY[branch.status])

                return (
                  <article
                    key={`${run.runId}:${branch.index}`}
                    className="flex flex-col justify-between gap-2 rounded-lg border border-border-subtle bg-background p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {model ? <ModelAvatar model={model} size={16} className="shrink-0" /> : null}
                        <span className="truncate text-xs font-medium text-foreground" title={modelName}>
                          {modelName}
                        </span>
                      </div>
                      <Badge variant={getBranchBadgeVariant(branch.status)} className="shrink-0 gap-1">
                        {branch.status === 'forking' || branch.status === 'running' ? (
                          <LoaderCircle className="size-3 animate-spin" aria-hidden />
                        ) : null}
                        <span>{statusLabel}</span>
                      </Badge>
                    </div>

                    <div className="min-h-10 flex-1">
                      {branch.error ? (
                        <div
                          role="alert"
                          className="rounded border border-error-border bg-error-subtle px-2 py-1.5 text-xs break-words text-error-subtle-foreground">
                          {branch.error}
                        </div>
                      ) : branch.replyText ? (
                        <ScrollArea className="max-h-40">
                          <div className="text-xs whitespace-pre-wrap text-foreground">{branch.replyText}</div>
                        </ScrollArea>
                      ) : (
                        <p className="text-xs text-muted-foreground">{statusLabel}</p>
                      )}
                    </div>

                    {active || (branch.sessionId && onOpenSession) ? (
                      <footer className="flex items-center justify-end gap-1.5 border-t border-border-subtle pt-1.5">
                        {active ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => void onCancelBranch(run.runId, branch.index)}>
                            {t('common.stop')}
                          </Button>
                        ) : null}
                        {branch.sessionId && onOpenSession ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => onOpenSession(branch.sessionId!, run.sourceSessionId)}>
                            {t('agent.session.multi_fork.open_session')}
                          </Button>
                        ) : null}
                      </footer>
                    ) : null}
                  </article>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
