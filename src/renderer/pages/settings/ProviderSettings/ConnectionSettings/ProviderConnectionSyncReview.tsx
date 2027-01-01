import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog } from '@cherrystudio/ui'
import { useDataChange, useMutation, useQuery } from '@data/hooks/useDataApi'
import { toast } from '@renderer/services/toast'
import type { ProviderEndpointReview, ProviderSettingReview } from '@shared/data/api/schemas/providers'

import ProviderField from '../primitives/ProviderField'

type ConnectionReview = ProviderEndpointReview | ProviderSettingReview

function reviewKey(value: ConnectionReview) {
  return 'endpoint' in value ? value.endpoint : value.setting
}

export function ProviderConnectionSyncReview({ providerId }: { providerId: string }) {
  const { t } = useTranslation()
  const [review, setReview] = useState<ConnectionReview | null>(null)
  const endpointPath = '/providers/:providerId/endpoint-review'
  const settingsPath = '/providers/:providerId/settings-review'
  const params = { providerId }
  const endpoints = useQuery(endpointPath, { params, swrOptions: { keepPreviousData: false } })
  const settings = useQuery(settingsPath, { params, swrOptions: { keepPreviousData: false } })
  const refresh = [
    '/providers',
    `/providers/${providerId}`,
    `/providers/${providerId}/*`,
    '/models',
    '/models/*'
  ] as const
  const applyEndpoint = useMutation('POST', endpointPath, { refresh: [...refresh] })
  const applySetting = useMutation('POST', settingsPath, { refresh: [...refresh] })
  useDataChange(
    [endpointPath, settingsPath, '/providers/:providerId', '/providers/:providerId/api-keys'],
    (effects) => {
      if (effects.some(({ entityIds }) => !entityIds || entityIds.includes(providerId))) {
        void endpoints.refetch().catch(() => undefined)
        void settings.refetch().catch(() => undefined)
      }
    }
  )
  const addresses = Array.isArray(endpoints.data) ? endpoints.data : []
  const settingCandidates = Array.isArray(settings.data) ? settings.data : []
  const isAddress = review !== null && 'endpoint' in review
  const query = isAddress ? endpoints : settings
  const candidates = isAddress ? addresses : settingCandidates
  const current = review ? candidates.find((candidate) => reviewKey(candidate) === reviewKey(review)) : undefined
  const changed =
    review !== null &&
    (!current || review.revision !== current.revision || review.localUpdatedAt !== current.localUpdatedAt)
  const canApply = Boolean(review?.canApply && current?.canApply && !changed && !query.error)

  function settingLabel(candidate: ProviderSettingReview) {
    return candidate.setting === 'enabled'
      ? t('settings.provider.settings_review.activation')
      : t('settings.provider.settings_review.default_endpoint')
  }

  async function apply() {
    if (!review || !canApply || applyEndpoint.isLoading || applySetting.isLoading) return false
    const { revision, localUpdatedAt } = review
    try {
      if ('endpoint' in review) {
        await applyEndpoint.trigger({ params, body: { endpoint: review.endpoint, revision, localUpdatedAt } })
      } else {
        await applySetting.trigger({ params, body: { setting: review.setting, revision, localUpdatedAt } })
      }
      return true
    } catch {
      toast.error(t('library.config.sync_review.failed'))
      void query.refetch().catch(() => undefined)
      return false
    }
  }

  if (!addresses.length && !settingCandidates.length && !review) return null

  const title = isAddress ? t('settings.provider.endpoint_review.title') : t('settings.provider.settings_review.title')
  let description = t('settings.provider.settings_review.local')
  if (changed) description = t('settings.provider.endpoint_review.changed')
  else if (!canApply) {
    description = t(
      isAddress ? 'settings.provider.endpoint_review.blocked' : 'settings.provider.settings_review.blocked'
    )
  } else if (isAddress) {
    description = t('settings.provider.endpoint_review.disables')
  } else if (review && 'setting' in review && review.setting === 'default-endpoint') {
    description = t('settings.provider.settings_review.disables')
  }

  return (
    <>
      {addresses.length > 0 && (
        <ProviderField title={t('settings.provider.endpoint_review.title')}>
          <ul className="flex flex-col gap-2">
            {addresses.map((candidate) => (
              <li key={candidate.endpoint} className="flex flex-wrap items-center justify-between gap-2">
                <code className="text-xs break-all text-muted-foreground">{candidate.endpoint}</code>
                <Button variant="outline" size="sm" onClick={() => setReview(candidate)}>
                  {t('library.config.sync_review.title')}
                </Button>
              </li>
            ))}
          </ul>
        </ProviderField>
      )}
      {settingCandidates.length > 0 && (
        <ProviderField title={t('settings.provider.settings_review.title')}>
          <ul className="flex flex-col gap-2">
            {settingCandidates.map((candidate) => (
              <li key={candidate.setting} className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm text-muted-foreground">{settingLabel(candidate)}</span>
                <Button variant="outline" size="sm" onClick={() => setReview(candidate)}>
                  {t('library.config.sync_review.title')}
                </Button>
              </li>
            ))}
          </ul>
        </ProviderField>
      )}
      <ConfirmDialog
        open={review !== null}
        onOpenChange={(open) => !open && setReview(null)}
        title={title}
        description={description}
        cancelText={t('common.cancel')}
        confirmText={t('library.config.sync_review.apply')}
        confirmDisabled={!canApply}
        onConfirm={apply}
        content={
          review && (
            <div className="space-y-2 text-sm">
              {'endpoint' in review ? (
                <>
                  <p className="break-all text-muted-foreground">{review.endpoint}</p>
                  <code className="block rounded-md border p-3 break-all">
                    {review.baseUrl ?? t('settings.provider.endpoint_review.remove')}
                  </code>
                </>
              ) : (
                <>
                  <p className="text-muted-foreground">{settingLabel(review)}</p>
                  <p className="break-all">
                    {review.setting === 'enabled'
                      ? t(review.value ? 'common.enabled' : 'common.disabled')
                      : (review.value ?? t('common.default'))}
                  </p>
                </>
              )}
            </div>
          )
        }
      />
    </>
  )
}
