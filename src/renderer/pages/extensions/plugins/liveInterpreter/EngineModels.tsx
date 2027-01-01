import { Check, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { LocalModelDownloadProgress } from '@renderer/components/LocalModelDownloadProgress'
import { useLocalModel } from '@renderer/hooks/useLocalModel'
import { useLocalModelCatalog } from '@renderer/hooks/useLocalModelCatalog'
import { formatFileSize } from '@renderer/utils/file'
import type { InterpretationModelChoice } from '@shared/ai/interpretation'
import type { LocalModelErrorCode } from '@shared/data/presets/localModel'

import { useLanguageList } from './LanguagePairPicker'
import { RadioDot } from './RadioDot'

const logger = loggerService.withContext('LiveInterpreterSettings')

const ERROR_LABELS = {
  download_failed: 'settings.dependencies.localModels.notice.short.downloadFailed',
  incomplete_cache: 'settings.dependencies.localModels.notice.short.incompleteCache',
  insufficient_disk: 'settings.dependencies.localModels.notice.short.insufficientDisk'
} as const satisfies Record<LocalModelErrorCode, string>

/** The models that this computer can use, side by side for the two steps of the engine. */
export function EngineModels({ models }: { readonly models: readonly InterpretationModelChoice[] }) {
  const { t } = useTranslation()
  const [, chooseRecognition] = usePreference('feature.interpretation.local.recognition_model')
  const [, chooseTranslation] = usePreference('feature.interpretation.local.translation_model')
  const roles = [
    { role: 'recognition', label: t('interpretation.settings.model_recognition'), choose: chooseRecognition },
    { role: 'translation', label: t('interpretation.settings.model_translation'), choose: chooseTranslation }
  ] as const

  return (
    <div className="mt-4 grid gap-3 @2xl/settings:grid-cols-2">
      {roles.map(({ role, label, choose }) => {
        const offered = models.filter((model) => model.role === role)
        return (
          <div key={role} role="group" aria-label={label} className="min-w-0">
            <h3 className="mb-1.5 text-xs text-muted-foreground">{label}</h3>
            {offered.map((model) => (
              <ModelRow
                key={model.modelId}
                model={model}
                // A single model that is already in use leaves nothing to choose.
                onChoose={
                  offered.length > 1 || !model.selected
                    ? () =>
                        void choose(model.modelId).catch((error: unknown) =>
                          logger.error('Failed to save the interpretation model', error as Error)
                        )
                    : undefined
                }
              />
            ))}
          </div>
        )
      })}
    </div>
  )
}

interface RowProps {
  readonly model: InterpretationModelChoice
  readonly onChoose?: () => void
}

function ModelRow({ model, onChoose }: RowProps) {
  const { t } = useTranslation()
  const listLanguages = useLanguageList()
  const { status, percent } = useLocalModel(model.bundleId)
  const { data: catalog } = useLocalModelCatalog()
  const { weightBytes, display } = catalog?.models.find(({ id }) => id === model.bundleId) ?? {}
  // Models have no release numbers. A branch name such as `main` would not say which files these are.
  const version = display?.revision?.match(/^[0-9a-f]{7}(?=[0-9a-f]{33}$)/)?.[0]
  const Row = onChoose ? 'label' : 'div'
  return (
    <Row className="group relative block rounded-lg px-3 py-2 has-checked:bg-accent has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50 [&:not(label)]:bg-accent/50 [label&]:cursor-pointer">
      <span className="flex items-center gap-3">
        {onChoose && (
          <>
            <input
              type="radio"
              name={`interpreter-model-${model.role}`}
              className="sr-only"
              aria-label={model.name}
              checked={model.selected}
              onChange={onChoose}
            />
            <RadioDot />
          </>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm leading-6">{model.name}</span>
          <span className="block text-xs leading-5 text-muted-foreground tabular-nums">
            {listLanguages(model.languages)}
            {weightBytes && (
              <>
                {' · '}
                <Tooltip content={version && t('interpretation.settings.model_version', { version })} asChild>
                  <span>{formatFileSize(weightBytes)}</span>
                </Tooltip>
              </>
            )}
          </span>
        </span>
        <ModelState model={model} />
      </span>
      {status === 'downloading' && <LocalModelDownloadProgress percent={Math.round(percent)} className="mt-2" />}
    </Row>
  )
}

function ModelState({ model: { bundleId } }: { readonly model: InterpretationModelChoice }) {
  const { t } = useTranslation()
  const { status, errorCode, keptBytes, isStatusResolved } = useLocalModel(bundleId)
  if (!isStatusResolved) return null

  const className = 'flex shrink-0 items-center gap-1.5 text-xs tabular-nums'
  if (status === 'ready')
    return (
      <span className={className}>
        <Check aria-hidden className="size-3.5 text-success" />
        {t('interpretation.settings.model_installed')}
      </span>
    )
  if (status === 'error')
    return (
      <span className={className}>
        <TriangleAlert aria-hidden className="size-3.5 text-warning" />
        {t(ERROR_LABELS[errorCode ?? 'download_failed'])}
      </span>
    )
  if (status !== 'not_downloaded' || !keptBytes) return null
  return (
    <span className={className}>
      {t('settings.dependencies.localModels.notice.short.partial', { size: formatFileSize(keptBytes) })}
    </span>
  )
}
