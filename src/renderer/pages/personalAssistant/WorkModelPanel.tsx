import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog } from '@cherrystudio/ui'
import { DefaultModelSelector } from '@renderer/components/DefaultModelSelector'
import { useSharedCache } from '@renderer/data/hooks/useCache'
import { useDataChange, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useModelById } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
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
  const { providers } = useProviders()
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
      <p role="status" className="text-sm text-muted-foreground">
        {t(error ? 'personal_assistant.model.unavailable' : 'common.loading')}
      </p>
    )
  return (
    <section
      className="flex min-w-0 flex-col gap-2 border-t pt-4 text-sm"
      aria-label={t('personal_assistant.model.execution')}>
      <h3 className="font-medium">{t('personal_assistant.model.execution')}</h3>
      {data.recordedModel ? <span className="break-all">{data.recordedModel}</span> : null}
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-muted-foreground">{t('personal_assistant.model.next')}</span>
        {data.version ? (
          <DefaultModelSelector
            model={model}
            providers={providers}
            filter={filter}
            includeAgentOnlyModels
            placeholder={t(data.model ? 'personal_assistant.model.unavailable' : 'personal_assistant.select_model')}
            onSelect={(next) => {
              if (next) select(next)
            }}
          />
        ) : (
          <span className="break-all">{model?.name ?? data.model ?? t('personal_assistant.model.external')}</span>
        )}
      </div>
      {data.overridden ? (
        data.canReset ? (
          <Button variant="outline" size="sm" className="self-start" disabled={saving} onClick={() => select(null)}>
            {t('personal_assistant.model.default')}
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">{t('personal_assistant.model.no_default')}</p>
        )
      ) : null}
      <p className="text-xs text-muted-foreground">
        {t(
          data.source === 'worker'
            ? 'personal_assistant.model.future'
            : data.source === 'ordinary'
              ? 'personal_assistant.model.ordinary'
              : data.source === 'coordinator'
                ? 'personal_assistant.model.all'
                : 'personal_assistant.model.external'
        )}
      </p>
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
