import Color from 'color'
import { clamp } from 'es-toolkit'

import { isHexColor } from '@renderer/utils/color'
import type {
  InterpretationCaptionContent,
  InterpretationCaptionEdge,
  InterpretationCaptionFont,
  InterpretationCaptionPreset
} from '@shared/data/preference/preferenceTypes'

import type { CaptionSide, StageLayout } from './captionStage'

/** What people choose. Opacities are in percent. */
export interface CaptionLook {
  readonly preset: InterpretationCaptionPreset
  readonly content: InterpretationCaptionContent
  readonly font: InterpretationCaptionFont
  /** Own colours. Empty where the preset decides. */
  readonly translationColor: string
  readonly originalColor: string
  readonly backgroundColor: string
  readonly edge: InterpretationCaptionEdge
  /** Of the translation, in pixels. The original above it is smaller. */
  readonly size: number
  readonly lines: number
  readonly textOpacity: number
  readonly backgroundOpacity: number
}

export type CaptionRange = 'size' | 'lines' | 'textOpacity' | 'backgroundOpacity'

/** Within these limits captions stay readable on any background. */
export const LOOK_LIMITS: Readonly<Record<CaptionRange, { readonly min: number; readonly max: number }>> = {
  size: { min: 16, max: 72 },
  lines: { min: 1, max: 4 },
  textOpacity: { min: 50, max: 100 },
  backgroundOpacity: { min: 0, max: 100 }
}

/**
 * The user picks these colours against whatever is behind the window, so unlike the rest of the interface they
 * follow neither the theme nor the design tokens.
 */
const PRESETS = {
  dark: { translation: '#ffffff', original: '#e0e0e0', background: '#111111', backgroundOpacity: 74 },
  clear: { translation: '#ffffff', original: '#ffffff', background: '#111111', backgroundOpacity: 0 },
  light: { translation: '#171717', original: '#404040', background: '#ffffff', backgroundOpacity: 90 }
} as const satisfies Record<InterpretationCaptionPreset, object>

/**
 * Fonts that come with the systems or are free, and have Chinese characters. Each has every name a system lists it
 * by, because Windows lists them by their Chinese ones. `sans` is the font of the application.
 */
const FAMILIES: Readonly<Record<InterpretationCaptionFont, readonly string[]>> = {
  sans: [],
  serif: ['Songti SC', 'Noto Serif SC', 'Noto Serif CJK SC', 'Source Han Serif SC', '思源宋体', 'SimSun', '宋体'],
  rounded: ['Yuanti SC', 'YouYuan', '幼圆'],
  kai: ['Kaiti SC', 'KaiTi', '楷体', 'STKaiti', '华文楷体', 'LXGW WenKai', '霞鹜文楷']
}

/** Shown when none of them is installed. */
const SIMILAR: Readonly<Record<Exclude<InterpretationCaptionFont, 'sans'>, string>> = {
  serif: 'serif',
  rounded: '"Hiragino Maru Gothic ProN", "PingFang SC", sans-serif',
  kai: 'serif'
}

const EDGES: Readonly<Record<InterpretationCaptionEdge, readonly string[]>> = {
  none: [],
  outline: [
    '1px 0 0',
    '-1px 0 0',
    '0 1px 0',
    '0 -1px 0',
    '1px 1px 0',
    '-1px 1px 0',
    '1px -1px 0',
    '-1px -1px 0',
    '0 0 5px'
  ],
  shadow: ['0 1px 2px', '0 2px 8px']
}

/** Below this opacity the background no longer separates the text from what is behind it. */
const OUTLINE_BELOW = 35
/** Below this contrast the background is too similar to the text. */
const MIN_CONTRAST = 3
/** Text lighter than this gets a black edge. */
const LIGHT_TEXT = 0.35
/** Below this, dimming parts of the text as well would make them less than half opaque. */
const FAINT_BELOW = 72

export interface CaptionStyle {
  readonly background: string
  readonly text: Readonly<Record<CaptionSide, { readonly color: string; readonly textShadow?: string }>>
  readonly textOpacity: number
  /** Mark uncertain words with a line instead of dimming them, and do not dim finished groups. */
  readonly faint: boolean
}

/** A preset brings its own colours and opacities; everything else stays as it is. */
export function presetLook(preset: InterpretationCaptionPreset) {
  return {
    preset,
    translationColor: '',
    originalColor: '',
    backgroundColor: '',
    textOpacity: 100,
    backgroundOpacity: PRESETS[preset].backgroundOpacity
  }
}

export const hasOwnColor = ({ translationColor, originalColor, backgroundColor }: CaptionLook): boolean =>
  Boolean(translationColor || originalColor || backgroundColor)

/** The fonts that a system with these font families does not have. None if the families could not be listed. */
export function missingFonts(installed: readonly string[]): ReadonlySet<InterpretationCaptionFont> {
  const names = new Set(installed.map((name) => name.toLowerCase()))
  const isInstalled = (family: string) => names.has(family.toLowerCase())
  const fonts = Object.keys(FAMILIES) as InterpretationCaptionFont[]
  return new Set(names.size ? fonts.filter((font) => font !== 'sans' && !FAMILIES[font].some(isInstalled)) : [])
}

/** Preferences may come from another version or be edited by hand. */
export function limitLook(look: CaptionLook): CaptionLook {
  const within = (range: CaptionRange) => clamp(Math.round(look[range]), LOOK_LIMITS[range].min, LOOK_LIMITS[range].max)
  const known = <T extends string>(options: Readonly<Record<T, unknown>>, value: T, fallback: T) =>
    Object.hasOwn(options, value) ? value : fallback
  const color = (value: string) => (isHexColor(value) ? value : '')
  return {
    ...look,
    preset: known(PRESETS, look.preset, 'dark'),
    font: known(FAMILIES, look.font, 'sans'),
    edge: known(EDGES, look.edge, 'none'),
    translationColor: color(look.translationColor),
    originalColor: color(look.originalColor),
    backgroundColor: color(look.backgroundColor),
    size: within('size'),
    lines: within('lines'),
    textOpacity: within('textOpacity'),
    backgroundOpacity: within('backgroundOpacity')
  }
}

export function captionStyle(look: CaptionLook): CaptionStyle {
  const { textOpacity, backgroundOpacity } = look
  const preset = PRESETS[look.preset]
  const background = Color(look.backgroundColor || preset.background)
  const translation = look.translationColor || preset.translation
  // The original takes the place of the translation when it stands alone.
  const original = look.originalColor || (look.content === 'original' ? translation : preset.original)
  const textStyle = (color: string) => {
    const text = Color(color)
    const blends = backgroundOpacity < OUTLINE_BELOW || text.contrast(background) < MIN_CONTRAST
    const edge = EDGES[look.edge === 'none' && blends ? 'outline' : look.edge]
    const edgeColor = text.luminosity() > LIGHT_TEXT ? 'rgb(0 0 0 / 0.92)' : 'rgb(255 255 255 / 0.92)'
    return { color, ...(edge.length > 0 && { textShadow: edge.map((shape) => `${shape} ${edgeColor}`).join(', ') }) }
  }
  return {
    background: background.alpha(backgroundOpacity / 100).string(),
    text: { source: textStyle(original), translation: textStyle(translation) },
    textOpacity: textOpacity / 100,
    faint: textOpacity < FAINT_BELOW
  }
}

const fontFamily = (font: InterpretationCaptionFont): string | undefined =>
  font === 'sans' ? undefined : [...FAMILIES[font].map((family) => `"${family}"`), SIMILAR[font]].join(', ')

export interface CaptionMetrics extends Omit<StageLayout, 'countLines'> {
  readonly fontFamily?: string
  readonly fontSize: Readonly<Record<CaptionSide, number>>
  readonly paddingX: number
  readonly paddingY: number
  readonly labelSize: number
  readonly labelWidth: number
}

/** Room for `lines` groups of one line each, or for one group with `lines` lines, so the height never changes. */
export function captionMetrics(
  { font, size, lines, content }: Pick<CaptionLook, 'font' | 'size' | 'lines' | 'content'>,
  maxCaptionHeight = Infinity
): CaptionMetrics {
  const large = { font: size, line: Math.round(size * 1.36) }
  const smallFont = Math.max(11, Math.round(size * 0.62))
  const source = content === 'original' ? large : { font: smallFont, line: Math.round(smallFont * 1.45) }
  const lineHeight = {
    source: content === 'translation' ? 0 : source.line,
    translation: content === 'original' ? 0 : large.line
  }
  const gap = Math.max(6, Math.round(size * 0.42))
  const paddingY = Math.round(clamp(size * 0.38, 6, 18))
  const heightFor = (count: number) => count * (lineHeight.translation + lineHeight.source) + (count - 1) * gap
  let maxLines = lines
  while (maxLines > 1 && heightFor(maxLines) + 2 * paddingY > maxCaptionHeight) maxLines--
  const labelSize = clamp(Math.round(smallFont * 0.86), 11, 22)
  return {
    fontFamily: fontFamily(font),
    fontSize: { source: source.font, translation: large.font },
    lineHeight,
    gap,
    maxLines,
    height: heightFor(maxLines),
    paddingX: Math.round(clamp(size * 0.62, 9, 28)),
    paddingY,
    labelSize,
    labelWidth: Math.round(labelSize * 5.9) + 8
  }
}
