import Color from 'color'
import { debounce } from 'es-toolkit'
import { Pipette } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import {
  ColorPicker,
  ColorPickerEyeDropper,
  ColorPickerHue,
  ColorPickerSelection,
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

/** Only for captions, which follow neither the theme nor the design tokens. */
const COLORS = {
  '#ffffff': 'interpretation.settings.color.white',
  '#ffe45c': 'interpretation.settings.color.yellow',
  '#9ff0c0': 'interpretation.settings.color.green',
  '#bfe3ff': 'interpretation.settings.color.blue',
  '#404040': 'interpretation.settings.color.gray',
  '#111111': 'interpretation.settings.color.black',
  '#12324a': 'interpretation.settings.color.navy',
  '#3a2317': 'interpretation.settings.color.brown'
} as const
export type OfferedColor = keyof typeof COLORS

/** Closer to the preset's own colour than this in red, green and blue, a colour would only repeat it. */
const MIN_DIFFERENCE = 16
/** While someone drags in the picker, colours arrive many times a second. */
const SAVE_DELAY_MS = 200

interface Props {
  readonly label: string
  /** What the preset uses. */
  readonly presetColor: string
  /** Empty while the preset decides. */
  readonly value: string
  readonly offered: readonly OfferedColor[]
  readonly onPreview: (color: string) => void
  readonly onSave: (color: string) => void
}

const SWATCH =
  'flex size-6 items-center justify-center rounded-full border border-border ring-offset-2 ring-offset-background'

export function ColorChoice({ label, presetColor, value, offered, onPreview, onSave }: Props) {
  const { t } = useTranslation()
  const colors = offered.filter((color) => differs(color, presetColor))
  const isOwn = value !== '' && !colors.some((color) => color === value.toLowerCase())
  const pick = useDelayedSave(onSave)

  return (
    <div role="group" aria-label={label} className="flex items-center gap-2">
      {[
        { color: '', name: t('interpretation.settings.color.preset') },
        ...colors.map((color) => ({ color, name: t(COLORS[color]) }))
      ].map(({ color, name }) => (
        <label key={color} title={name} className="cursor-pointer">
          <input
            type="radio"
            name={`interpreter-color-${label}`}
            className="peer sr-only"
            aria-label={name}
            checked={value.toLowerCase() === color}
            onChange={() => onSave(color)}
          />
          <span
            aria-hidden
            className={cn(
              SWATCH,
              'peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring'
            )}
            style={{ background: color || presetColor }}
          />
        </label>
      ))}
      <Popover onOpenChange={(open) => !open && pick.flush()}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t('interpretation.settings.color.custom', { name: label })}
            title={t('interpretation.settings.color.custom', { name: label })}
            aria-pressed={isOwn}
            className={cn(SWATCH, 'cursor-pointer text-muted-foreground', isOwn && 'ring-2 ring-foreground')}
            style={isOwn ? { background: value, color: Color(value).isLight() ? '#111111' : '#ffffff' } : undefined}>
            <Pipette aria-hidden className="size-3" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-60 p-3">
          <ColorPicker
            value={value || presetColor}
            className="gap-3"
            onChange={([red, green, blue]) => {
              const color = Color.rgb(red, green, blue).hex().toLowerCase()
              onPreview(color)
              pick(color)
            }}>
            <ColorPickerSelection
              aria-label={t('settings.theme.color_picker.selection')}
              className="h-32 w-full rounded-lg"
            />
            <div className="flex items-center gap-2">
              <ColorPickerEyeDropper aria-label={t('settings.theme.color_picker.eyedropper')} size="icon-sm" />
              <ColorPickerHue aria-label={t('settings.theme.color_picker.hue')} className="flex-1" />
            </div>
          </ColorPicker>
        </PopoverContent>
      </Popover>
    </div>
  )
}

function differs(one: string, other: string): boolean {
  const channels = Color(other).rgb().array()
  return Color(one)
    .rgb()
    .array()
    .some((channel, index) => Math.abs(channel - channels[index]) > MIN_DIFFERENCE)
}

/** Saves the last colour once the picker rests, and at the latest when it closes. */
function useDelayedSave(onSave: (color: string) => void) {
  const latest = useRef(onSave)
  useEffect(() => {
    latest.current = onSave
  })
  const pick = useMemo(() => debounce((color: string) => latest.current(color), SAVE_DELAY_MS), [])
  useEffect(() => () => pick.flush(), [pick])
  return pick
}
