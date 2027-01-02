import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ScrollArea
} from '@cherrystudio/ui'
import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import { toast } from '@renderer/services/toast'
import type {
  ModelSyncConflict,
  ModelSyncConflictField,
  ResolveModelSyncConflictDto
} from '@shared/data/api/schemas/models'
import type { UniqueModelId } from '@shared/data/types/model'

const fieldLabels = {
  name: 'settings.models.add.model_name.label',
  capabilities: 'settings.models.add.capabilities.label',
  supportsStreaming: 'settings.models.add.supported_text_delta.label',
  contextWindow: 'settings.models.add.context_window.label',
  maxInputTokens: 'settings.models.add.max_input_tokens.label',
  maxOutputTokens: 'settings.models.add.max_output_tokens.label',
  description: 'common.description',
  group: 'settings.models.add.group_name.label',
  input: 'settings.models.add.input_modalities.label',
  outputModalities: 'settings.models.sync_conflict.output_modalities',
  parameters: 'settings.models.sync_conflict.parameters',
  isHidden: 'settings.models.sync_conflict.hidden',
  lifecycle: 'settings.sync_conflict.field_lifecycle',
  endpointTypes: 'settings.models.add.endpoint_type.label',
  isEnabled: 'common.enabled'
} as const satisfies Record<ModelSyncConflictField, string>

const lifecycleLabels = {
  edited: 'settings.sync_conflict.action_edited',
  delete: 'settings.sync_conflict.action_delete',
  restore: 'settings.sync_conflict.action_restore',
  purge: 'settings.sync_conflict.action_purge'
} as const

const conflictPath = '/model-sync-conflicts/:uniqueModelId*'

export function ModelSyncConflictReview({ id, saving }: { id: UniqueModelId; saving: boolean }) {
  const { t } = useTranslation()
  const [review, setReview] = useState<ModelSyncConflict | null>(null)
  const params = { uniqueModelId: id }
  const query = useQuery(conflictPath, { params, swrOptions: { keepPreviousData: false } })
  const resolveConflict = useMutation('POST', conflictPath, { refresh: ['/models', '/models/*'] })
  useDataChange([conflictPath], (effects) => {
    if (effects.some(({ entityIds }) => !entityIds || entityIds.includes(id))) {
      void query.refetch().catch(() => undefined)
    }
  })

  const current = query.data
  const changed = review !== null && review.version !== current?.version
  const disabled = !review?.canResolve || changed || Boolean(query.error) || saving || resolveConflict.isLoading
  const title = t(
    review?.savedConfiguration
      ? 'settings.models.sync_conflict.saved_configuration'
      : 'settings.models.sync_conflict.title'
  )
  const localLabel = t('settings.models.sync_conflict.local')
  const remoteLabel = t(
    review?.savedConfiguration
      ? 'settings.models.sync_conflict.saved_configuration'
      : 'settings.models.sync_conflict.remote'
  )
  let description = 'settings.models.sync_conflict.description'
  if (changed) description = 'settings.models.sync_conflict.changed'
  else if (!review?.canResolve || review.canUseRemote === false) description = 'settings.models.sync_conflict.blocked'
  else if (review.identityConflict) description = 'settings.models.sync_conflict.identity_description'
  else if (review.savedConfiguration) description = 'settings.models.sync_conflict.saved_description'
  const valueLabel = (field: ModelSyncConflictField, value: string | null) => {
    if (field === 'lifecycle' && value && value in lifecycleLabels)
      return t(lifecycleLabels[value as keyof typeof lifecycleLabels])
    if (field === 'isEnabled') return t(value === 'true' ? 'common.enabled' : 'common.disabled')
    return value === null ? t('common.default') : value || t('common.none')
  }

  async function apply(choice: ResolveModelSyncConflictDto['choice']) {
    if (!review || disabled || (choice === 'remote' && review.canUseRemote === false)) return
    try {
      await resolveConflict.trigger({ params, body: { version: review.version, choice } })
      setReview(null)
    } catch {
      toast.error(t('library.config.sync_review.failed'))
    } finally {
      void query.refetch().catch(() => undefined)
    }
  }

  if (!current && !review) return null
  return (
    <>
      {current && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">
            {current.savedConfiguration
              ? t('settings.models.sync_conflict.saved_configuration')
              : t('settings.models.sync_conflict.title')}
          </span>
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => setReview(current)}>
            {t(
              current.savedConfiguration
                ? 'settings.models.sync_conflict.restore_configuration'
                : 'library.config.sync_review.title'
            )}
          </Button>
        </div>
      )}
      <Dialog open={Boolean(review)} onOpenChange={(open) => !open && setReview(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{t(description)}</DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-[50vh]" contentProps={{ className: 'p-[3px]' }}>
            <ul className="space-y-3 text-sm">
              {review?.changes.map(({ field, local, remote }) => (
                <li key={field} className="space-y-1">
                  <p className="font-medium">{t(fieldLabels[field])}</p>
                  <dl className="grid grid-cols-2 gap-2">
                    {[
                      [localLabel, local],
                      [remoteLabel, remote]
                    ].map(([label, value]) => (
                      <div key={label} className="min-w-0 rounded-md border p-2">
                        <dt className="text-xs text-muted-foreground">{label}</dt>
                        <dd className="break-words whitespace-pre-wrap">{valueLabel(field, value)}</dd>
                      </div>
                    ))}
                  </dl>
                </li>
              ))}
            </ul>
          </ScrollArea>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setReview(null)}>
              {t('common.cancel')}
            </Button>
            {review?.savedConfiguration ? (
              <Button type="button" disabled={disabled} onClick={() => void apply('recover')}>
                {t('settings.models.sync_conflict.restore_configuration')}
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" disabled={disabled} onClick={() => void apply('local')}>
                  {t('settings.models.sync_conflict.keep_local')}
                </Button>
                <Button
                  type="button"
                  disabled={disabled || review?.canUseRemote === false}
                  onClick={() => void apply('remote')}>
                  {t('settings.models.sync_conflict.use_remote')}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
