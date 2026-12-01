import type { FC } from 'react'
import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { type ImageOperation, ImageOperationSchema, resolveImageCapability } from '@cherrystudio/provider-registry'
import { Button, InfoTooltip, InputNumber, Switch } from '@cherrystudio/ui'
import { isSeedream5xTargetModel } from '@shared/ai/seedreamImageContract'

import { type BaseConfigItem, isOptionsConfigItem } from '../form/baseConfigItem'
import { imageGenerationToFields } from '../form/imageGenerationToFields'
import { PaintingFieldRenderer } from '../form/PaintingFieldRenderer'
import { useImageGenerationSupport } from '../hooks/useImageGenerationSupport'
import type { PaintingData } from '../model/types/paintingData'
import { computeImageFieldReset } from '../utils/computeModelFieldReset'
import { supportsImageRequestTimeout } from '../utils/imageGenerationTimeout'
import { paintingOperation } from '../utils/paintingProviderMode'
import PaintingSectionTitle from './PaintingSectionTitle'

const OPERATION_LABELS: Record<ImageOperation, string> = {
  generate: 'paintings.mode.generate',
  remix: 'paintings.mode.remix',
  upscale: 'paintings.mode.upscale'
}

function resolveItemOptions(item: BaseConfigItem, painting: Record<string, unknown>) {
  if (!isOptionsConfigItem(item)) return []
  return typeof item.options === 'function' ? item.options(item, painting) : (item.options ?? [])
}

/** Seconds; the upper bound matches the image-generation job's 30-minute budget. */
const REQUEST_TIMEOUT_MIN_SECONDS = 10
const REQUEST_TIMEOUT_MAX_SECONDS = 30 * 60

function shouldRenderConfigItem(item: BaseConfigItem, painting: Record<string, unknown>) {
  if (item.condition && !item.condition(painting)) {
    return false
  }
  if (item.type === 'sizeChips' && resolveItemOptions(item, painting).length === 0) {
    return false
  }
  return true
}

function normalizeSeedreamSize(params: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...params }
  if (['1K', '1.5K', '2K'].includes(params.imageResolution as string)) {
    delete normalized.customSize_width
    delete normalized.customSize_height
    delete normalized.size
  } else if (params.imageResolution === 'custom') {
    delete normalized.size
  }
  return Object.keys(normalized).length === Object.keys(params).length ? params : normalized
}

export interface PaintingSettingsProps {
  painting: PaintingData
  hasImages?: boolean
  onConfigChange: (updates: Partial<PaintingData>) => void
  onGenerateRandomSeed?: (key: string) => void
}

const PaintingSettings: FC<PaintingSettingsProps> = ({
  painting,
  onConfigChange,
  onGenerateRandomSeed,
  hasImages = Boolean(painting.inputFiles?.length)
}) => {
  const { t } = useTranslation()
  // Only canonical params participate in submission.
  const paintingParams = useMemo(() => painting.params ?? {}, [painting.params])
  const isTarget = isSeedream5xTargetModel(painting.model ?? '')
  const transparentAsset =
    isTarget && paintingParams.background === 'transparent' && paintingParams.outputFormat === 'png'
  useEffect(() => {
    if (!isTarget) return
    const params = normalizeSeedreamSize(paintingParams)
    if (params !== paintingParams) onConfigChange({ params })
  }, [isTarget, paintingParams, onConfigChange])
  const updateParams = (updates: Record<string, unknown>) => {
    const params = {
      ...paintingParams,
      ...updates,
      ...(transparentAsset ? { background: 'transparent', outputFormat: 'png' } : {})
    }
    onConfigChange({ params: isTarget ? normalizeSeedreamSize(params) : params })
  }
  const requestTimeoutSeconds = painting.requestTimeoutMs ? Math.round(painting.requestTimeoutMs / 1000) : null
  // The override only reaches transports that apply it; hide it where the value would be inert.
  const requestTimeoutSupported = supportsImageRequestTimeout(painting.providerId)
  const registrySupport = useImageGenerationSupport(painting.providerId, painting.model)
  const operation = paintingOperation(painting.mode)
  const operations = ImageOperationSchema.options.filter(
    (candidate) => resolveImageCapability(registrySupport, candidate, hasImages).kind === 'supported'
  )
  const configItems = useMemo(
    () =>
      imageGenerationToFields(registrySupport, {
        operation: paintingOperation(painting.mode),
        hasImages
      }),
    [registrySupport, painting.mode, hasImages]
  )

  return (
    <>
      {operations.some((candidate) => candidate !== 'generate') && (
        <div className="flex flex-wrap gap-2">
          {operations.map((candidate) => (
            <Button
              key={candidate}
              type="button"
              size="sm"
              variant={operation === candidate ? 'default' : 'outline'}
              aria-pressed={operation === candidate}
              onClick={() => {
                const fields = imageGenerationToFields(registrySupport, { operation: candidate, hasImages })
                onConfigChange({
                  mode: candidate,
                  params: { ...paintingParams, ...computeImageFieldReset(fields, paintingParams) }
                })
              }}>
              {t(OPERATION_LABELS[candidate])}
            </Button>
          ))}
        </div>
      )}
      {isTarget && (
        <label className="flex items-center justify-between gap-3 text-sm">
          {t('paintings.seedream.transparent_asset')}
          <Switch
            checked={transparentAsset}
            onCheckedChange={(checked) =>
              updateParams({
                background: checked ? 'transparent' : undefined,
                outputFormat: checked ? 'png' : undefined
              })
            }
          />
        </label>
      )}
      {configItems
        .filter(
          (item) =>
            shouldRenderConfigItem(item, paintingParams) &&
            !(transparentAsset && (item.key === 'background' || item.key === 'outputFormat'))
        )
        .map((item) => (
          <div key={item.key ?? `${item.type}-${item.title ?? ''}`}>
            {item.title && (
              <PaintingSectionTitle>
                {t(item.title)}
                {/* range fields (e.g. numImages) interpolate their actual {{min}}-{{max}} */}
                {item.tooltip && (
                  <InfoTooltip
                    content={t(item.tooltip, item.type === 'slider' ? { min: item.min, max: item.max } : undefined)}
                  />
                )}
              </PaintingSectionTitle>
            )}
            <PaintingFieldRenderer
              item={item}
              painting={paintingParams}
              onChange={updateParams}
              onGenerateRandomSeed={onGenerateRandomSeed}
            />
          </div>
        ))}
      {requestTimeoutSupported && (
        <div>
          <PaintingSectionTitle>
            {t('paintings.request_timeout')}
            <InfoTooltip content={t('paintings.request_timeout_tip')} />
          </PaintingSectionTitle>
          <InputNumber
            aria-label={t('paintings.request_timeout')}
            className="w-28"
            min={REQUEST_TIMEOUT_MIN_SECONDS}
            max={REQUEST_TIMEOUT_MAX_SECONDS}
            step={10}
            value={requestTimeoutSeconds}
            onBlur={(value) => onConfigChange({ requestTimeoutMs: value === null ? undefined : value * 1000 })}
          />
        </div>
      )}
    </>
  )
}

export default PaintingSettings
