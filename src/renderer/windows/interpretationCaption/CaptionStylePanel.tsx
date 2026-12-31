import { clamp } from 'es-toolkit'
import { AArrowDown, AArrowUp, type LucideIcon, RotateCcw, Settings2 } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Slider } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import {
  type CaptionRange,
  captionStyle,
  hasOwnColor,
  LOOK_LIMITS,
  presetLook
} from '@renderer/components/interpretation/captionStyle'
import { type CaptionLookControls, defaultLook } from '@renderer/components/interpretation/useCaptionLook'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import type { InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'

const logger = loggerService.withContext('InterpretationCaption')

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

/** Large enough to see. The slider reaches every size. */
const SIZE_STEP = 4
const SETTINGS_PATH = `/app/marketplace/plugins/${LIVE_INTERPRETER_PLUGIN_ID}/captions`

const resetPlace = () =>
  ipcApi
    .request('ai.interpretation.caption_window.set_place', { box: null, width: null })
    .catch((error: unknown) => logger.error('Failed to reset the place of the captions', error as Error))

export const CaptionStylePanel: FC<CaptionLookControls> = ({ look, preview, save }) => {
  const { t } = useTranslation()

  return (
    <div className="space-y-4 text-xs">
      <fieldset>
        <legend className="mb-2 font-medium">{t('interpretation.caption.style.preset')}</legend>
        <div className="grid grid-cols-3 gap-2">
          {PRESETS.map(({ value, labelKey }) => {
            const { background, text } = captionStyle({ ...look, ...presetLook(value) })
            return (
              <label key={value} className="cursor-pointer text-center">
                <input
                  type="radio"
                  name="caption-preset"
                  className="peer sr-only"
                  // With a colour of one's own none is chosen, so that each of them leads back.
                  checked={look.preset === value && !hasOwnColor(look)}
                  onChange={() => save(presetLook(value))}
                />
                <span
                  aria-hidden="true"
                  className="mb-1 flex h-10 items-center justify-center rounded-md border border-border text-base font-semibold peer-checked:border-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50"
                  style={{ background, ...text.translation }}>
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
          <div className="flex items-center gap-2">
            {range === 'size' && <SizeStep icon={AArrowDown} by={-SIZE_STEP} look={look} save={save} />}
            <Slider
              size="sm"
              {...LOOK_LIMITS[range]}
              value={[look[range]]}
              getThumbAriaLabel={() => t(labelKey)}
              getThumbAriaValueText={(value) => `${value}${unit}`}
              onValueChange={([value]) => preview({ [range]: value })}
              onValueCommit={([value]) => save({ [range]: value })}
            />
            {range === 'size' && <SizeStep icon={AArrowUp} by={SIZE_STEP} look={look} save={save} />}
          </div>
        </div>
      ))}
      <div className="-mx-2 -mb-2 flex flex-wrap justify-between">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => {
            // Which text is shown is chosen in another menu, so it stays.
            save({ ...defaultLook(), content: look.content })
            void resetPlace()
          }}>
          <RotateCcw aria-hidden="true" className="size-3.5" />
          {t('interpretation.caption.style.reset')}
        </Button>
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => openRoute(SETTINGS_PATH)}>
          <Settings2 aria-hidden="true" className="size-3.5" />
          {t('interpretation.caption.style.more')}
        </Button>
      </div>
    </div>
  )
}

const SizeStep: FC<Pick<CaptionLookControls, 'look' | 'save'> & { icon: LucideIcon; by: number }> = ({
  icon: Icon,
  by,
  look,
  save
}) => {
  const { t } = useTranslation()
  const size = clamp(look.size + by, LOOK_LIMITS.size.min, LOOK_LIMITS.size.max)
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      // Taller than the slider, without moving the rows apart.
      className="-my-2.5 text-muted-foreground"
      aria-label={t(by < 0 ? 'interpretation.caption.style.smaller' : 'interpretation.caption.style.larger')}
      disabled={size === look.size}
      onClick={() => save({ size })}>
      <Icon aria-hidden="true" />
    </Button>
  )
}
