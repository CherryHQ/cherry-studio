import { ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@cherrystudio/ui'
import { CherryCloudModelSelector as ModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { useSharedCache } from '@renderer/data/hooks/useCache'
import { useDataChange, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useModelById } from '@renderer/hooks/useModel'
import { toast } from '@renderer/services/toast'
import type { UpdateWorkModel, WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { Model } from '@shared/data/types/model'

const path = '/pa/works/:id/model'

export function WorkModelPanel({ work, workspaceId }: { work: WorkCardData; workspaceId?: string }) {
  const { t } = useTranslation()
  const params = { id: work.workRef }
  const query = { workspaceId, expectedRevision: work.revision }
  const { data, error, refetch } = useQuery(path, {
    params,
    query,
    swrOptions: { keepPreviousData: false, revalidateOnMount: true, shouldRetryOnError: false }
  })
  const { trigger, isLoading: saving } = useMutation('PUT', path)
  useDataChange([path, '/pa/works/:id', '/pa/scopes', '/agents/:agentId'], () => void refetch())
  const { model } = useModelById(data?.model)
  const filter = useAgentModelFilter('pi-durable')
  const [skipConfirmation] = useSharedCache('agent.model_switch_confirmation.skipped')
  const [pending, setPending] = useState<{ body: UpdateWorkModel; name: string }>()
  const save = async (body: UpdateWorkModel) => {
    try {
      await trigger({ params, body })
    } catch {
      toast.error(t('personal_assistant.model.failed'))
    } finally {
      await refetch()
    }
  }
  const select = (next: Model | null) => {
    if (!data?.version || saving || (next && next.id === data.model)) return
    const body = { ...query, model: next?.id ?? null, expectedVersion: data.version }
    if (skipConfirmation) void save(body)
    else setPending({ body, name: next?.name ?? t('personal_assistant.model.default') })
  }
  if (error || !data)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t(error ? 'personal_assistant.model.unavailable' : 'common.loading')}
      </p>
    )
  const showRecordedModel = Boolean(data.recordedModel && data.recordedModel !== data.model)
  const showSecondaryRow = showRecordedModel || data.overridden
  const scopeHint = t(
    data.source === 'worker'
      ? 'personal_assistant.model.future'
      : data.source === 'ordinary'
        ? 'personal_assistant.model.ordinary'
        : data.source === 'coordinator'
          ? 'personal_assistant.model.all'
          : 'personal_assistant.model.external'
  )
  return (
    <section
      className="flex min-w-0 flex-col gap-1.5 text-xs"
      aria-label={t('personal_assistant.model.execution')}
      title={scopeHint}>
      <div className="flex min-w-0 items-center justify-between gap-2 text-muted-foreground">
        <span className="shrink-0">{t('personal_assistant.model.execution')}</span>
        {data.version ? (
          <ModelSelector
            multiple={false}
            value={model}
            filter={filter}
            includeAgentOnlyModels
            onSelect={(next) => {
              if (next) select(next)
            }}
            trigger={
              <button
                type="button"
                disabled={saving}
                className="inline-flex min-w-0 items-center gap-1 rounded-sm font-medium text-foreground hover:underline focus-visible:underline focus-visible:outline-hidden disabled:opacity-50">
                <span className="truncate">
                  {model?.name ??
                    t(data.model ? 'personal_assistant.model.unavailable' : 'personal_assistant.select_model')}
                </span>
                <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            }
          />
        ) : (
          <span className="truncate text-foreground">
            {model?.name ?? data.model ?? t('personal_assistant.model.external')}
          </span>
        )}
      </div>
      {showSecondaryRow ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          {showRecordedModel ? <span className="font-mono break-all">{data.recordedModel}</span> : <span />}
          {data.overridden ? (
            data.canReset ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => select(null)}
                className="shrink-0 rounded-sm text-muted-foreground underline decoration-border underline-offset-4 hover:text-foreground">
                {t('personal_assistant.model.default')}
              </button>
            ) : (
              <span>{t('personal_assistant.model.no_default')}</span>
            )
          ) : null}
        </div>
      ) : null}
      <ConfirmDialog
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) setPending(undefined)
        }}
        title={t('agent.session.model_switch_confirm.title', { model: pending?.name ?? '' })}
        description={t('agent.session.model_switch_confirm.description')}
        confirmText={t('agent.session.model_switch_confirm.confirm')}
        cancelText={t('common.cancel')}
        onConfirm={async () => {
          if (pending) await save(pending.body)
        }}
      />
    </section>
  )
}
