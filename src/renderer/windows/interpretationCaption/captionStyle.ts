import { clamp } from 'es-toolkit'

import type { InterpretationCaptionContent, InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'

import type { CaptionSide, StageLayout } from './captionStage'

/** What people choose. Opacities are in percent. */
export interface CaptionLook {
  readonly preset: InterpretationCaptionPreset
  readonly content: InterpretationCaptionContent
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
  dark: { color: '#ffffff', sourceColor: '#e0e0e0', background: '17 17 17', outline: '0 0 0', backgroundOpacity: 74 },
  clear: { color: '#ffffff', sourceColor: '#ffffff', background: '17 17 17', outline: '0 0 0', backgroundOpacity: 0 },
  light: {
    color: '#171717',
    sourceColor: '#404040',
    background: '255 255 255',
    outline: '255 255 255',
    backgroundOpacity: 90
  }
} as const satisfies Record<InterpretationCaptionPreset, object>

/** Below this the background no longer separates the text from what is behind it. */
const OUTLINE_BELOW = 35
/** Below this, dimming parts of the text as well would make them less than half opaque. */
const FAINT_BELOW = 72

export interface CaptionStyle {
  readonly color: string
  readonly sourceColor: string
  readonly background: string
  readonly textShadow?: string
  readonly textOpacity: number
  /** Mark uncertain words with a line instead of dimming them, and do not dim finished groups. */
  readonly faint: boolean
}

/** A preset brings its own opacities; size and lines stay as they are. */
export function presetLook(preset: InterpretationCaptionPreset) {
  return { preset, textOpacity: 100, backgroundOpacity: PRESETS[preset].backgroundOpacity }
}

/** Preferences may come from another version or be edited by hand. */
export function limitLook(look: CaptionLook): CaptionLook {
  const within = (range: CaptionRange) => clamp(Math.round(look[range]), LOOK_LIMITS[range].min, LOOK_LIMITS[range].max)
  return {
    ...look,
    size: within('size'),
    lines: within('lines'),
    textOpacity: within('textOpacity'),
    backgroundOpacity: within('backgroundOpacity')
  }
}

export function captionStyle({ preset, textOpacity, backgroundOpacity }: Omit<CaptionLook, 'content'>): CaptionStyle {
  const { color, sourceColor, background, outline } = PRESETS[preset]
  const edge = `rgb(${outline} / 0.92)`
  return {
    color,
    sourceColor,
    background: `rgb(${background} / ${backgroundOpacity / 100})`,
    ...(backgroundOpacity < OUTLINE_BELOW && {
      textShadow: ['1px 0', '-1px 0', '0 1px', '0 -1px', '1px 1px', '-1px 1px', '1px -1px', '-1px -1px']
        .map((offset) => `${offset} 0 ${edge}`)
        .concat(`0 0 5px ${edge}`)
        .join(', ')
    }),
    textOpacity: textOpacity / 100,
    faint: textOpacity < FAINT_BELOW
  }
}

export interface CaptionMetrics extends Omit<StageLayout, 'countLines'> {
  readonly fontSize: Readonly<Record<CaptionSide, number>>
  readonly paddingX: number
  readonly paddingY: number
  readonly labelSize: number
  readonly labelWidth: number
}

/** Room for `lines` groups of one line each, or for one group with `lines` lines, so the height never changes. */
export function captionMetrics(
  { size, lines, content }: Pick<CaptionLook, 'size' | 'lines' | 'content'>,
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
