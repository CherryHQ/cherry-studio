import { clamp } from 'es-toolkit'

import type { StageLayout } from './captionStage'

/**
 * How the captions look. The user chooses it against whatever is behind the window, so unlike the rest of the
 * interface its colours follow neither the theme nor the design tokens.
 */
export interface CaptionStyle {
  /** Of the translation, in pixels. The original is smaller. */
  readonly size: number
  readonly lines: number
  readonly color: string
  readonly sourceColor: string
  readonly background: string
}

export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  size: 28,
  lines: 2,
  color: '#ffffff',
  sourceColor: '#e0e0e0',
  background: 'rgb(17 17 17 / 0.74)'
}

export interface CaptionMetrics extends Omit<StageLayout, 'countLines'> {
  readonly fontSize: StageLayout['lineHeight']
  readonly paddingX: number
  readonly paddingY: number
  readonly labelSize: number
  readonly labelWidth: number
}

/** Room for `lines` groups of one line each, or for one group with `lines` lines, so the height never changes. */
export function captionMetrics(style: CaptionStyle, maxCaptionHeight = Infinity): CaptionMetrics {
  const fontSize = { translation: style.size, source: Math.max(11, Math.round(style.size * 0.62)) }
  const lineHeight = {
    translation: Math.round(fontSize.translation * 1.36),
    source: Math.round(fontSize.source * 1.45)
  }
  const gap = Math.max(6, Math.round(style.size * 0.42))
  const paddingY = Math.round(clamp(style.size * 0.38, 6, 18))
  const heightFor = (lines: number) => lines * (lineHeight.translation + lineHeight.source) + (lines - 1) * gap
  let maxLines = style.lines
  while (maxLines > 1 && heightFor(maxLines) + 2 * paddingY > maxCaptionHeight) maxLines--
  const labelSize = clamp(Math.round(fontSize.source * 0.86), 11, 22)
  return {
    fontSize,
    lineHeight,
    gap,
    maxLines,
    height: heightFor(maxLines),
    paddingX: Math.round(clamp(style.size * 0.62, 9, 28)),
    paddingY,
    labelSize,
    labelWidth: Math.round(labelSize * 5.9) + 8
  }
}
