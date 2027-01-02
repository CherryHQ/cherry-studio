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
  ProviderSyncConflict,
  ProviderSyncConflictField,
  ResolveProviderSyncConflictDto
} from '@shared/data/api/schemas/providers'

const conflictPath = '/providers/:providerId/sync-conflict'

const fieldLabels = {
  name: 'settings.sync_conflict.field_name',
  lifecycle: 'settings.sync_conflict.field_lifecycle'
} as const satisfies Record<ProviderSyncConflictField, string>

const lifecycleLabels = {
  edited: 'settings.sync_conflict.action_edited',
  delete: 'settings.sync_conflict.action_delete',
  restore: 'settings.sync_conflict.action_restore',
  purge: 'settings.sync_conflict.action_purge'
} as const

export function ProviderSyncConflictReview({ providerId }: { providerId: string }) {
  const { t } = useTranslation()
  const [review, setReview] = useState<ProviderSyncConflict | null>(null)
  const params = { providerId }
  const query = useQuery(conflictPath, { params, swrOptions: { keepPreviousData: false } })
  const resolveConflict = useMutation('POST', conflictPath, {
    refresh: ['/providers', `/providers/${providerId}`, conflictPath, '/models', '/models/*']
  })
  useDataChange([conflictPath, '/providers/:providerId'], (effects) => {
    if (effects.some(({ entityIds }) => !entityIds || entityIds.includes(providerId))) {
      void query.refetch().catch(() => undefined)
    }
  })

  const current = query.data
  const changed = review !== null && review.version !== current?.version
  const disabled = !review?.canResolve || changed || Boolean(query.error) || resolveConflict.isLoading
  const title = t('settings.sync_conflict.title')
  const localLabel = t('settings.models.sync_conflict.local')
  const remoteLabel = t('settings.models.sync_conflict.remote')
  const valueLabel = (field: ProviderSyncConflictField, value: string | null) => {
    if (field === 'lifecycle' && value && value in lifecycleLabels)
      return t(lifecycleLabels[value as keyof typeof lifecycleLabels])
    return value === null ? t('common.default') : value || t('common.none')
  }

  async function apply(choice: ResolveProviderSyncConflictDto['choice']) {
    if (!review || disabled) return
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
          <span className="text-sm font-medium">{title}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => setReview(current)}>
            {t('library.config.sync_review.title')}
          </Button>
        </div>
      )}
      <Dialog open={Boolean(review)} onOpenChange={(open) => !open && setReview(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {changed
                ? t('settings.sync_conflict.changed')
                : review?.identityConflict
                  ? t('settings.sync_conflict.provider_identity')
                  : review?.canResolve
                    ? t('settings.sync_conflict.description')
                    : t('settings.sync_conflict.blocked')}
            </DialogDescription>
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
            {review?.identityConflict ? (
              <Button type="button" disabled={disabled} onClick={() => void apply('both')}>
                {t('settings.prompts.conflict.keep_both')}
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" disabled={disabled} onClick={() => void apply('local')}>
                  {t('settings.sync_conflict.keep_local')}
                </Button>
                <Button type="button" disabled={disabled} onClick={() => void apply('remote')}>
                  {t('settings.sync_conflict.use_remote')}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
