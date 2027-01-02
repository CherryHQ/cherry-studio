import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import { useSharedCacheSelector } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import type { InterpretationModelChoice } from '@shared/ai/interpretation'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import { Setting } from './Setting'

const logger = loggerService.withContext('LiveInterpreterSettings')

export function EngineModels({ models }: { readonly models: readonly InterpretationModelChoice[] }) {
  const { t } = useTranslation()
  const [recognition, chooseRecognition] = usePreference('feature.interpretation.local.recognition_model')
  const [translation, chooseTranslation] = usePreference('feature.interpretation.local.translation_model')
  const compatible = models.filter(({ unusable }) => !unusable)
  const bundles = [...new Set(compatible.map(({ bundleId }) => bundleId))]
  const { isLoading } = useSWR(
    bundles.length ? (['local_model.get_status', bundles] as const) : null,
    ([route, ids]) => Promise.all(ids.map((id) => ipcApi.request(route, { id }))),
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
      onError: (error) => logger.warn('Failed to check interpretation model status', error)
    }
  )
  const statuses = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([entries]) => entries)
  const available = compatible.filter(({ bundleId }) => statuses?.[bundleId]?.status === 'ready')
  const roles = [
    {
      role: 'recognition',
      label: t('interpretation.settings.model_recognition'),
      value: recognition,
      save: chooseRecognition
    },
    {
      role: 'translation',
      label: t('interpretation.settings.model_translation'),
      value: translation,
      save: chooseTranslation
    }
  ] as const

  return (
    <>
      {roles.map(({ role, label, value, save }) => {
        const choices = available.filter((model) => model.role === role)
        const selected = choices.find(({ modelId }) => modelId === value)
        return (
          <Setting key={role} label={label}>
            {choices.length ? (
              <Select
                value={selected?.modelId ?? ''}
                onValueChange={(id) => {
                  if (choices.some(({ modelId }) => id === modelId)) {
                    void save(id).catch((error: unknown) =>
                      logger.error('Failed to save the interpretation model', error as Error)
                    )
                  }
                }}>
                <SelectTrigger size="sm" aria-label={label}>
                  <SelectValue placeholder={t('settings.models.empty')} />
                </SelectTrigger>
                <SelectContent>
                  {choices.map(({ modelId, name }) => (
                    <SelectItem key={modelId} value={modelId}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="text-sm text-muted-foreground">{t(isLoading ? 'common.loading' : 'common.none')}</span>
            )}
          </Setting>
        )
      })}
      <div className="flex justify-end pt-1">
        <Button variant="outline" size="sm" onClick={() => openSettingsTab('/settings/local-models')}>
          {t('interpretation.settings.manage_models')}
        </Button>
      </div>
    </>
  )
}
