import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button } from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { InputFor } from '@shared/ipc/types'

import { PlanCard } from './PlanCard'
import { useProjectWork } from './useProjectWork'
import { WorkCard, WorkDetails } from './WorkCard'

export type PendingPlanRuns = Map<string, Extract<InputFor<'ai.pa.schedule.change'>, { action: 'run' }>>

function referenceFor<T>(item: T, items: T[], id: (item: T) => string, name: (item: T) => string) {
  const same = items.filter((other) => id(other) !== id(item) && name(other) === name(item))
  if (!same.length) return undefined
  const short = id(item).slice(-8)
  return `#${same.some((other) => id(other).endsWith(short)) ? id(item) : short}`
}

type Props = {
  workspaceId: string
  workRef?: string
  canContinue: boolean
  schedulingEnabled: boolean
  pendingRuns: PendingPlanRuns
  onPreview: (workRef?: string) => void
  onContinue: (work: WorkCardData) => void
}

export function ProjectOverview({
  workspaceId,
  workRef,
  canContinue,
  schedulingEnabled,
  pendingRuns,
  onPreview,
  onContinue
}: Props) {
  const { t } = useTranslation()
  const query = { workspaceId }
  const [plansReady, setPlansReady] = useState(false)
  const swrOptions = { revalidateOnMount: true, keepPreviousData: false, dedupingInterval: 0 }
  const works = useQuery('/pa/works', { query, swrOptions })
  const plans = useQuery('/pa/schedules', {
    enabled: schedulingEnabled,
    query,
    swrOptions: { ...swrOptions, revalidateOnMount: false, onSuccess: () => setPlansReady(true) }
  })
  const { refetch: refetchPlans } = plans
  useEffect(() => {
    if (schedulingEnabled) void refetchPlans()
  }, [refetchPlans, schedulingEnabled])
  useDataChange('/pa/works', () => void works.mutate(undefined, { revalidate: true }))
  useDataChange(schedulingEnabled ? '/pa/schedules' : [], (effects) => {
    if (effects.some((effect) => effect.kind === 'membership')) {
      void plans.mutate(undefined, { revalidate: true })
    } else {
      void refetchPlans()
    }
  })
  const { work, waiting } = useProjectWork(workspaceId, workRef)
  const scopedWork = works.data?.filter((item) => item.workspaceId === workspaceId) ?? []
  const scopedPlans = plans.data?.filter((item) => item.workspaceId === workspaceId) ?? []
  const refreshPlans = async () => {
    await refetchPlans()
  }
  const continuation = work?.continuation
  const authorizedContinuation =
    canContinue &&
    continuation &&
    (continuation.coordinatorWorkspaceId === undefined || continuation.coordinatorWorkspaceId === workspaceId)

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div
        className={
          schedulingEnabled ? 'mx-auto grid max-w-5xl gap-6 px-4 py-5 xl:grid-cols-2' : 'mx-auto max-w-3xl px-4 py-5'
        }>
        <section className="flex min-w-0 flex-col gap-3" aria-label={t('personal_assistant.projects.work')}>
          <h2 className="text-sm font-medium">{t('personal_assistant.projects.work')}</h2>
          {works.error ? (
            <Alert
              type="error"
              message={t('personal_assistant.projects.load_work_error')}
              action={
                <Button size="sm" variant="outline" onClick={() => void works.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            />
          ) : !works.data || works.isRefreshing ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          ) : scopedWork.length ? (
            scopedWork.map((item) => (
              <WorkCard
                key={item.workRef}
                work={item}
                reference={referenceFor(
                  item,
                  scopedWork,
                  (entry) => entry.workRef,
                  (entry) => entry.title
                )}
                artifactScope={workspaceId}
                onPreview={onPreview}
              />
            ))
          ) : (
            <p className="text-sm text-muted-foreground">{t('personal_assistant.projects.no_work')}</p>
          )}
        </section>
        {schedulingEnabled ? (
          <section className="flex min-w-0 flex-col gap-3" aria-label={t('personal_assistant.plan.list')}>
            <h2 className="text-sm font-medium">{t('personal_assistant.plan.list')}</h2>
            {plans.error ? (
              <Alert
                type="error"
                message={t('personal_assistant.plan.load_error')}
                action={
                  <Button size="sm" variant="outline" onClick={() => void refreshPlans()}>
                    {t('common.retry')}
                  </Button>
                }
              />
            ) : !plans.data || !plansReady ? (
              <p role="status" className="text-sm text-muted-foreground">
                {t('common.loading')}
              </p>
            ) : scopedPlans.length ? (
              scopedPlans.map((plan) => (
                <PlanCard
                  key={plan.id}
                  plan={plan}
                  reference={referenceFor(
                    plan,
                    scopedPlans,
                    (entry) => entry.id,
                    (entry) => entry.instruction
                  )}
                  onRefresh={refreshPlans}
                  pendingRuns={pendingRuns}
                />
              ))
            ) : (
              <p className="text-sm text-muted-foreground">{t('personal_assistant.projects.no_plans')}</p>
            )}
          </section>
        ) : null}
      </div>
      {workRef ? (
        <WorkDetails
          key={workRef}
          work={work}
          loading={waiting}
          artifactScope={workspaceId}
          onContinue={authorizedContinuation ? onContinue : undefined}
          onClose={() => onPreview()}
        />
      ) : null}
    </div>
  )
}
