import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Slider } from '@cherrystudio/ui'
import type { InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'

import { type CaptionRange, captionStyle, LOOK_LIMITS, presetLook } from './captionStyle'
import type { CaptionLookControls } from './useCaptionLook'

const PRESETS: readonly { readonly value: InterpretationCaptionPreset; readonly labelKey: string }[] = [
  { value: 'dark', labelKey: 'interpretation.caption.style.preset_dark' },
  { value: 'clear', labelKey: 'interpretation.caption.style.preset_clear' },
  { value: 'light', labelKey: 'interpretation.caption.style.preset_light' }
]
const RANGES: readonly { readonly range: CaptionRange; readonly labelKey: string; readonly unit: string }[] = [
  { range: 'size', labelKey: 'interpretation.caption.style.size', unit: '' },
  { range: 'lines', labelKey: 'interpretation.caption.style.lines', unit: '' },
  { range: 'textOpacity', labelKey: 'interpretation.caption.style.text_opacity', unit: '%' },
  { range: 'backgroundOpacity', labelKey: 'interpretation.caption.style.background_opacity', unit: '%' }
]

export const CaptionStylePanel: FC<CaptionLookControls> = ({ look, preview, save }) => {
  const { t } = useTranslation()

  return (
    <div className="space-y-4 text-xs">
      <fieldset>
        <legend className="mb-2 font-medium">{t('interpretation.caption.style.preset')}</legend>
        <div className="grid grid-cols-3 gap-2">
          {PRESETS.map(({ value, labelKey }) => {
            const { color, background, textShadow } = captionStyle({ ...look, ...presetLook(value) })
            return (
              <label key={value} className="cursor-pointer text-center">
                <input
                  type="radio"
                  name="caption-preset"
                  className="peer sr-only"
                  checked={look.preset === value}
                  onChange={() => save(presetLook(value))}
                />
                <span
                  aria-hidden="true"
                  className="mb-1 flex h-10 items-center justify-center rounded-md border border-border text-base font-semibold peer-checked:border-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50"
                  style={{ color, background, textShadow }}>
                  Aa
                </span>
                <span className="text-muted-foreground">{t(labelKey)}</span>
              </label>
            )
          })}
        </div>
      </fieldset>
      {RANGES.map(({ range, labelKey, unit }) => (
        <div key={range}>
          <div className="mb-2 flex justify-between">
            <span aria-hidden="true">{t(labelKey)}</span>
            <span className="text-muted-foreground tabular-nums">{`${look[range]}${unit}`}</span>
          </div>
          <Slider
            size="sm"
            {...LOOK_LIMITS[range]}
            value={[look[range]]}
            getThumbAriaLabel={() => t(labelKey)}
            getThumbAriaValueText={(value) => `${value}${unit}`}
            onValueChange={([value]) => preview({ [range]: value })}
            onValueCommit={([value]) => save({ [range]: value })}
          />
        </div>
      ))}
    </div>
  )
}
