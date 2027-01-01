import type { FC } from 'react'
import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { InfoTooltip, InputNumber, Switch } from '@cherrystudio/ui'
import { isNanoBanana3Upscale8kTier } from '@shared/ai/nanoBanana3Upscale'
import { isSeedream5xTargetModel } from '@shared/ai/seedreamImageContract'

import { type BaseConfigItem, isOptionsConfigItem } from '../form/baseConfigItem'
import { imageGenerationToFields } from '../form/imageGenerationToFields'
import { PaintingFieldRenderer } from '../form/PaintingFieldRenderer'
import { useImageGenerationSupport } from '../hooks/useImageGenerationSupport'
import type { PaintingData } from '../model/types/paintingData'
import { supportsImageRequestTimeout } from '../utils/imageGenerationTimeout'
import { tabToImageGenerationMode } from '../utils/paintingProviderMode'
import PaintingSectionTitle from './PaintingSectionTitle'

function resolveItemOptions(item: BaseConfigItem, painting: Record<string, unknown>) {
  if (!isOptionsConfigItem(item)) return []
  return typeof item.options === 'function' ? item.options(item, painting) : (item.options ?? [])
}

/** Seconds; the upper bound matches the image-generation job's 30-minute budget. */
const REQUEST_TIMEOUT_MIN_SECONDS = 10
const EMPTY_PARAMS: NonNullable<PaintingData['params']> = {}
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
  inputImageCount?: number
  upscale8kDisabled?: boolean
  onConfigChange: (updates: Partial<PaintingData>) => void
  onGenerateRandomSeed?: (key: string) => void
}

const PaintingSettings: FC<PaintingSettingsProps> = ({
  painting,
  inputImageCount = 0,
  upscale8kDisabled = false,
  onConfigChange,
  onGenerateRandomSeed
}) => {
  const { t } = useTranslation()
  // The form's reads/writes target `painting.params` — the canonical-name bag
  // that `canonicalGenerate` partitions into AI SDK args vs provider bag at
  // request time. Top-level PaintingData fields are not visible to the wire.
  const paintingParams = painting.params ?? EMPTY_PARAMS
  const isTarget = isSeedream5xTargetModel(painting.model ?? '')
  const transparentAsset =
    isTarget && paintingParams.background === 'transparent' && paintingParams.outputFormat === 'png'
  useEffect(() => {
    if (!isTarget) return
    const params = normalizeSeedreamSize(paintingParams)
    if (params !== paintingParams) onConfigChange({ params })
  }, [isTarget, paintingParams, onConfigChange])
  // Transparency needs PNG or WebP: the wire drops JPEG for that pair, so the form must not keep
  // showing an encoding the provider never receives.
  const transparentFormatMismatch =
    paintingParams.background === 'transparent' && paintingParams.outputFormat === 'jpeg'
  useEffect(() => {
    if (!transparentFormatMismatch) return
    onConfigChange({ params: { ...paintingParams, outputFormat: 'png' } })
  }, [transparentFormatMismatch, paintingParams, onConfigChange])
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
  const configItems = useMemo(
    () =>
      imageGenerationToFields(registrySupport, {
        mode: tabToImageGenerationMode(painting.mode, inputImageCount)
      }),
    [registrySupport, painting.mode, inputImageCount]
  )

  const outputFormatItem = configItems.find((item) => item.key === 'outputFormat')
  // A transparent background cannot be encoded as JPEG, so the picker drops that option. The note
  // reads the same decision, otherwise it would advertise a format the control no longer offers.
  const hidesJpegOutputFormat =
    paintingParams.background === 'transparent' &&
    outputFormatItem !== undefined &&
    (outputFormatItem.type === 'select' || outputFormatItem.type === 'sizeChips') &&
    Array.isArray(outputFormatItem.options) &&
    outputFormatItem.options.some((option) => option.value === 'png')
  // `auto` is a selection mode rather than an encoding, so it never appears in the list of formats.
  // Transparent Asset locks Seedream to transparent PNG and hides the format controls, so the note
  // narrows to PNG instead of listing formats the preset cannot produce.
  const outputFormats = transparentAsset
    ? 'PNG'
    : outputFormatItem && outputFormatItem.outputFormatKind !== 'delivery'
      ? resolveItemOptions(outputFormatItem, paintingParams)
          .map((option) => String(option.value))
          .filter((value) => value.toLowerCase() !== 'auto')
          .filter((value) => !(hidesJpegOutputFormat && value === 'jpeg'))
          .map((value) => value.toUpperCase())
          .join(', ')
      : ''

  return (
    <>
      {registrySupport && (
        <p className="text-muted-foreground text-xs leading-relaxed" data-testid="painting-output-format-note">
          {outputFormats
            ? t('paintings.output_format_selectable', { formats: outputFormats })
            : outputFormatItem?.outputFormatKind === 'delivery'
              ? t('paintings.output_format_delivery')
              : t('paintings.output_format_fixed')}{' '}
          {t('paintings.output_format_transform_exception')}
        </p>
      )}
      {isTarget && (
        <label className="flex items-center justify-between gap-3 text-sm">
          {t('paintings.seedream.transparent_asset')}
          <Switch
            aria-label={t('paintings.seedream.transparent_asset')}
            checked={transparentAsset}
            onCheckedChange={(active) =>
              onConfigChange({
                params: { ...paintingParams, background: active ? 'transparent' : 'auto', outputFormat: 'png' }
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
        .map((item) => {
          let field = item
          // The 8K notice belongs to the resolution restriction alone: a replacement field from any
          // other rule (the JPEG filter) must not read as an upscale limitation.
          let restrictedUpscale = false
          if (
            item.key === 'outputFormat' &&
            hidesJpegOutputFormat &&
            (item.type === 'select' || item.type === 'sizeChips') &&
            Array.isArray(item.options)
          ) {
            field = { ...item, options: item.options.filter((option) => option.value !== 'jpeg') }
          }
          if (
            upscale8kDisabled &&
            item.key === 'imageResolution' &&
            item.type === 'sizeChips' &&
            Array.isArray(item.options) &&
            item.options.some((option) => isNanoBanana3Upscale8kTier(option.value))
          ) {
            field = {
              ...item,
              options: item.options.map((option) =>
                isNanoBanana3Upscale8kTier(option.value) ? { ...option, disabled: true } : option
              )
            }
            restrictedUpscale = true
          }
          return (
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
                item={field}
                painting={paintingParams}
                onChange={updateParams}
                onGenerateRandomSeed={onGenerateRandomSeed}
              />
              {restrictedUpscale && (
                <p className="mt-1.5 text-xs leading-snug text-muted-foreground">
                  {t('paintings.upscale.requires_2k_for_8k')}
                </p>
              )}
            </div>
          )
        })}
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
