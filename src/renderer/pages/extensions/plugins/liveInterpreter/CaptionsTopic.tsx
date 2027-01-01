import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SegmentedControl } from '@cherrystudio/ui'
import { PRESET_LABELS } from '@renderer/components/interpretation/captionLabels'
import {
  type CaptionLook,
  captionMetrics,
  type CaptionRange,
  captionStyle,
  hasOwnColor,
  LOOK_LIMITS,
  presetLook
} from '@renderer/components/interpretation/captionStyle'
import {
  type CaptionLookControls,
  defaultLook,
  useCaptionLook
} from '@renderer/components/interpretation/useCaptionLook'
import { useMissingCaptionFonts } from '@renderer/components/interpretation/useMissingCaptionFonts'
import type { InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'
import { captionBoxWidth, minCaptionWidthPercent, widenCaptionBox } from '@shared/utils/interpretationCaption'

import { boxAtSpot, CAPTION_SPOTS, type CaptionSpot, linesOf, spotOf } from './captionPlaces'
import { CaptionScreen, type Draft, type Scene } from './CaptionScreen'
import { ColorChoice, type OfferedColor } from './ColorChoice'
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

const FONT_LABELS = {
  sans: 'interpretation.settings.font_sans',
  serif: 'interpretation.settings.font_serif',
  rounded: 'interpretation.settings.font_rounded',
  kai: 'interpretation.settings.font_kai'
} as const satisfies Record<CaptionLook['font'], string>
const FONTS = Object.keys(FONT_LABELS) as CaptionLook['font'][]

const EDGE_LABELS = {
  none: 'interpretation.settings.edge_none',
  outline: 'interpretation.settings.edge_outline',
  shadow: 'interpretation.settings.edge_shadow'
} as const satisfies Record<CaptionLook['edge'], string>
const EDGES = Object.keys(EDGE_LABELS) as CaptionLook['edge'][]

const COLOR_LABELS = {
  translationColor: 'interpretation.settings.translation_color',
  originalColor: 'interpretation.settings.original_color',
  backgroundColor: 'interpretation.settings.background_color'
} as const satisfies Partial<Record<keyof CaptionLook, string>>
type ColorPart = keyof typeof COLOR_LABELS
const OFFERED_COLORS: Readonly<Record<ColorPart, readonly OfferedColor[]>> = {
  translationColor: ['#ffffff', '#ffe45c', '#9ff0c0', '#111111'],
  originalColor: ['#ffffff', '#bfe3ff', '#404040'],
  backgroundColor: ['#111111', '#ffffff', '#12324a', '#3a2317']
}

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
    widenCaptionBox(
      savedBox,
      captionBoxWidth(workArea, percent),
      workArea,
      linesOf(savedBox, workArea).column ?? 'center'
    )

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
          <LookColor {...controls} part="backgroundColor" />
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
          const { background, text } = captionStyle({ ...look, ...presetLook(preset) })
          return (
            <label key={preset} className="cursor-pointer">
              <input
                type="radio"
                name="interpreter-caption-preset"
                className="peer sr-only"
                // With a colour of one's own none is chosen, so that each of them leads back.
                checked={look.preset === preset && !hasOwnColor(look)}
                onChange={() => save(presetLook(preset))}
              />
              <span className="block rounded-lg border border-border-subtle p-1 text-center text-xs text-muted-foreground peer-checked:border-foreground peer-checked:text-foreground peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50">
                {/* A picture behind the captions, the same in both themes. */}
                <span
                  aria-hidden
                  className="flex h-10 items-center justify-center rounded-md bg-linear-to-r from-[#7fa19a] via-[#c3cfa0] to-[#8fa9b8]">
                  <span className="rounded px-2 text-sm font-semibold" style={{ background, ...text.translation }}>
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
  const edge = t('interpretation.settings.edge')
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
      <FontSetting {...controls} />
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
      {look.content !== 'original' && <LookColor {...controls} part="translationColor" />}
      {look.content !== 'translation' && <LookColor {...controls} part="originalColor" />}
      <LookSlider {...controls} range="textOpacity" unit="%" />
      <Setting
        label={edge}
        hint={t('interpretation.settings.edge_hint')}
        onReset={look.edge === usual.edge ? undefined : () => save({ edge: usual.edge })}>
        <SegmentedControl<CaptionLook['edge']>
          size="sm"
          aria-label={edge}
          value={look.edge}
          options={EDGES.map((value) => ({
            value,
            label: (
              <span className="flex items-center gap-1.5">
                <EdgeSample edge={value} />
                {t(EDGE_LABELS[value])}
              </span>
            )
          }))}
          onValueChange={(next) => save({ edge: next })}
        />
      </Setting>
    </>
  )
}

/** Light captions as they are drawn, on a ground where a black edge can still be seen. */
function EdgeSample({ edge }: Pick<CaptionLook, 'edge'>) {
  const { text } = captionStyle({ ...defaultLook('dark'), edge, backgroundOpacity: 100 })
  return (
    <span
      aria-hidden
      className="rounded-sm bg-[#5f6b76] px-1.5 text-sm leading-5 font-semibold"
      style={text.translation}>
      Aa
    </span>
  )
}

function FontSetting({ look, save }: CaptionLookControls) {
  const { t, i18n } = useTranslation()
  const missing = useMissingCaptionFonts()
  const label = t('interpretation.settings.font')
  const usual = defaultLook(look.preset).font
  return (
    <>
      <Setting label={label} onReset={look.font === usual ? undefined : () => save({ font: usual })}>
        <SegmentedControl<CaptionLook['font']>
          size="sm"
          aria-label={label}
          value={look.font}
          options={FONTS.map((value) => ({
            value,
            disabled: missing.has(value),
            label: (
              <span style={{ fontFamily: captionMetrics({ ...look, font: value }).fontFamily }}>
                {t(FONT_LABELS[value])}
              </span>
            )
          }))}
          onValueChange={(next) => save({ font: next })}
        />
      </Setting>
      {missing.size > 0 && (
        <p className="pt-0.5 pb-1 text-right text-xs text-muted-foreground">
          {t('interpretation.settings.font_missing', {
            fonts: new Intl.ListFormat(i18n.language, { type: 'unit' }).format(
              [...missing].map((font) => t(FONT_LABELS[font]))
            )
          })}
        </p>
      )}
    </>
  )
}

function LookColor({ look, preview, save, part }: CaptionLookControls & { readonly part: ColorPart }) {
  const { t } = useTranslation()
  const label = t(COLOR_LABELS[part])
  // What is drawn without a colour of one's own. Solid, because a swatch shows no opacity.
  const { text, background } = captionStyle({ ...look, [part]: '', backgroundOpacity: 100 })
  const usual = {
    translationColor: text.translation.color,
    originalColor: text.source.color,
    backgroundColor: background
  }
  return (
    <Setting label={label} onReset={look[part] === '' ? undefined : () => save({ [part]: '' })}>
      <ColorChoice
        label={label}
        presetColor={usual[part]}
        value={look[part]}
        offered={OFFERED_COLORS[part]}
        onPreview={(color) => preview({ [part]: color })}
        onSave={(color) => save({ [part]: color })}
      />
    </Setting>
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
