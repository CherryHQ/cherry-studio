import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import { PRESET_LABELS } from '@renderer/components/interpretation/captionLabels'
import {
  type CaptionLook,
  type CaptionRange,
  captionStyle,
  LOOK_LIMITS,
  presetLook
} from '@renderer/components/interpretation/captionStyle'
import {
  type CaptionLookControls,
  defaultLook,
  useCaptionLook
} from '@renderer/components/interpretation/useCaptionLook'
import type { InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'
import { captionBoxWidth, minCaptionWidthPercent } from '@shared/utils/interpretationCaption'

import { boxAtSpot, CAPTION_SPOTS, type CaptionSpot, linesOf, spotOf, widenBox } from './captionPlaces'
import { CaptionScreen, type Draft, type Scene } from './CaptionScreen'
import { Setting, SettingPanel, SettingSlider } from './Setting'
import { useCaptionPlace } from './useCaptionPlace'
import { useInterpreterSetup } from './useInterpreterSetup'

const SPOT_LABELS = {
  top_left: 'interpretation.settings.spot.top_left',
  top_center: 'interpretation.settings.spot.top_center',
  top_right: 'interpretation.settings.spot.top_right',
  middle_left: 'interpretation.settings.spot.middle_left',
  middle_center: 'interpretation.settings.spot.middle_center',
  middle_right: 'interpretation.settings.spot.middle_right',
  bottom_left: 'interpretation.settings.spot.bottom_left',
  bottom_center: 'interpretation.settings.spot.bottom_center',
  bottom_right: 'interpretation.settings.spot.bottom_right'
} as const satisfies Record<CaptionSpot, string>

/** Short enough for segments. */
const SHORT_CONTENT_LABELS = {
  bilingual: 'interpretation.settings.content_bilingual',
  translation: 'interpretation.settings.content_translation',
  original: 'interpretation.settings.content_original'
} as const satisfies Record<CaptionLook['content'], string>
const CONTENTS = Object.keys(SHORT_CONTENT_LABELS) as CaptionLook['content'][]

/** How the captions look and where they are, around a small screen that shows both. */
export function CaptionsTopic() {
  const { t } = useTranslation()
  const controls = useCaptionLook()
  const { look } = controls
  const { pair } = useInterpreterSetup()
  const { place, box: savedBox, save } = useCaptionPlace(look)
  const [draft, setDraft] = useState<Draft>()
  const [scene, setScene] = useState<Scene>('light')
  if (!place || !savedBox) return null

  const { workArea } = place
  const { box, width } = draft ?? { box: savedBox, width: place.width }
  const spot = spotOf(box, workArea)
  const placeName = t(spot ? SPOT_LABELS[spot] : 'interpretation.settings.spot.custom')
  // Captions near an edge stay near it, and all others keep their middle.
  const widened = (percent: number | null) =>
    widenBox(savedBox, captionBoxWidth(workArea, percent), workArea, linesOf(savedBox, workArea).column ?? 'center')

  return (
    <div className="space-y-3">
      <section className="grid gap-4 rounded-xl border border-border-subtle p-4 @2xl/settings:grid-cols-[minmax(0,1fr)_11rem]">
        <div className="min-w-0">
          <CaptionScreen
            look={look}
            pair={pair}
            scene={scene}
            place={{ ...place, width }}
            box={box}
            onPreview={setDraft}
            onPlace={(change) => void save(change)}
          />
          <div className="mt-3 flex items-center justify-between gap-3">
            <p aria-live="polite" className="text-xs text-muted-foreground">
              {placeName}
            </p>
            <SegmentedControl
              size="sm"
              aria-label={t('interpretation.settings.scene')}
              value={scene}
              options={[
                { value: 'light', label: t('interpretation.settings.scene_light') },
                { value: 'dark', label: t('interpretation.settings.scene_dark') }
              ]}
              onValueChange={setScene}
            />
          </div>
        </div>
        <Presets {...controls} />
      </section>
      <div className="grid gap-3 @2xl/settings:grid-cols-2">
        <SettingPanel title={t('interpretation.settings.text')}>
          <TextSettings {...controls} />
        </SettingPanel>
        <SettingPanel title={t('interpretation.settings.box')}>
          <LookSlider {...controls} range="backgroundOpacity" unit="%" />
          <Setting
            label={t('interpretation.settings.width')}
            onReset={
              width === null ? undefined : () => void save({ box: place.moved ? widened(null) : null, width: null })
            }>
            <SettingSlider
              label={t('interpretation.settings.width')}
              unit="%"
              min={minCaptionWidthPercent(workArea)}
              max={100}
              value={width ?? Math.round((box.width / workArea.width) * 100)}
              onPreview={(percent) => setDraft({ box: widened(percent), width: percent })}
              onSave={(percent) => {
                setDraft(undefined)
                void save({ box: widened(percent), width: percent })
              }}
            />
          </Setting>
          <Setting
            label={t('interpretation.settings.position')}
            hint={t('interpretation.caption.move_hint')}
            onReset={place.moved ? () => void save({ box: null, width }) : undefined}>
            <SpotPicker spot={spot} onPick={(next) => void save({ box: boxAtSpot(next, box, workArea), width })} />
          </Setting>
        </SettingPanel>
      </div>
    </div>
  )
}

function Presets({ look, save }: CaptionLookControls) {
  const { t } = useTranslation()
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-sm font-medium">{t('interpretation.caption.style.preset')}</legend>
      <div className="grid grid-cols-3 gap-2 @2xl/settings:grid-cols-1">
        {(Object.keys(PRESET_LABELS) as InterpretationCaptionPreset[]).map((preset) => {
          const { color, background, textShadow } = captionStyle({ ...look, ...presetLook(preset) })
          return (
            <label key={preset} className="cursor-pointer">
              <input
                type="radio"
                name="interpreter-caption-preset"
                className="peer sr-only"
                checked={look.preset === preset}
                onChange={() => save(presetLook(preset))}
              />
              <span className="block rounded-lg border border-border-subtle p-1 text-center text-xs text-muted-foreground peer-checked:border-foreground peer-checked:text-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50">
                {/* A picture behind the captions, the same in both themes. */}
                <span
                  aria-hidden
                  className="flex h-10 items-center justify-center rounded-md bg-linear-to-r from-[#7fa19a] via-[#c3cfa0] to-[#8fa9b8]">
                  <span className="rounded px-2 text-sm font-semibold" style={{ color, background, textShadow }}>
                    Aa
                  </span>
                </span>
                <span className="block pt-1 leading-5">{t(PRESET_LABELS[preset])}</span>
              </span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}

function TextSettings(controls: CaptionLookControls) {
  const { t } = useTranslation()
  const { look, save } = controls
  const usual = defaultLook(look.preset)
  const content = t('interpretation.caption.action.content')
  const lines = t('interpretation.caption.style.lines')
  return (
    <>
      <Setting
        label={content}
        onReset={look.content === usual.content ? undefined : () => save({ content: usual.content })}>
        <SegmentedControl<CaptionLook['content']>
          size="sm"
          aria-label={content}
          value={look.content}
          options={CONTENTS.map((value) => ({
            value,
            label: t(SHORT_CONTENT_LABELS[value])
          }))}
          onValueChange={(next) => save({ content: next })}
        />
      </Setting>
      <LookSlider {...controls} range="size" />
      <Setting
        label={lines}
        hint={t('interpretation.settings.lines_hint')}
        onReset={look.lines === usual.lines ? undefined : () => save({ lines: usual.lines })}>
        <SegmentedControl
          size="sm"
          aria-label={lines}
          value={String(look.lines)}
          options={['1', '2', '3', '4'].map((value) => ({ value, label: value }))}
          onValueChange={(next) => save({ lines: Number(next) })}
        />
      </Setting>
      <LookSlider {...controls} range="textOpacity" unit="%" />
    </>
  )
}

const RANGE_LABELS = {
  size: 'interpretation.caption.style.size',
  textOpacity: 'interpretation.caption.style.text_opacity',
  backgroundOpacity: 'interpretation.caption.style.background_opacity'
} as const satisfies Partial<Record<CaptionRange, string>>

interface LookSliderProps extends CaptionLookControls {
  readonly range: keyof typeof RANGE_LABELS
  readonly unit?: string
}

function LookSlider({ look, preview, save, range, unit }: LookSliderProps) {
  const { t } = useTranslation()
  const label = t(RANGE_LABELS[range])
  const usual = defaultLook(look.preset)[range]
  return (
    <Setting label={label} onReset={look[range] === usual ? undefined : () => save({ [range]: usual })}>
      <SettingSlider
        label={label}
        unit={unit}
        {...LOOK_LIMITS[range]}
        value={look[range]}
        onPreview={(value) => preview({ [range]: value })}
        onSave={(value) => save({ [range]: value })}
      />
    </Setting>
  )
}

interface SpotPickerProps {
  /** Absent while the captions are somewhere else. */
  readonly spot?: CaptionSpot
  readonly onPick: (spot: CaptionSpot) => void
}

function SpotPicker({ spot, onPick }: SpotPickerProps) {
  const { t } = useTranslation()
  return (
    <div
      role="radiogroup"
      aria-label={t('interpretation.settings.position')}
      className="grid grid-cols-3 gap-0.5 rounded-lg border border-border-subtle p-1">
      {CAPTION_SPOTS.map((value) => (
        <label key={value} className="cursor-pointer" title={t(SPOT_LABELS[value])}>
          <input
            type="radio"
            name="interpreter-caption-spot"
            className="peer sr-only"
            aria-label={t(SPOT_LABELS[value])}
            checked={spot === value}
            onChange={() => onPick(value)}
          />
          <span className="flex h-5 w-8 items-center justify-center rounded-sm text-border peer-checked:bg-accent peer-checked:text-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50 hover:bg-accent/50">
            <span aria-hidden className="h-1 w-4 rounded-full bg-current" />
          </span>
        </label>
      ))}
    </div>
  )
}
