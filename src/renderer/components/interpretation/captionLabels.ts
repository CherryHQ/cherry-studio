import type { TFunction } from 'i18next'

import type { InterpretationGap, InterpretationSoundSource } from '@shared/ai/interpretation'
import type { InterpretationCaptionContent, InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'

/** In the order in which people choose from them. */
export const PRESET_LABELS = {
  dark: 'interpretation.caption.style.preset_dark',
  clear: 'interpretation.caption.style.preset_clear',
  light: 'interpretation.caption.style.preset_light'
} as const satisfies Record<InterpretationCaptionPreset, string>

export const CONTENT_LABELS = {
  bilingual: 'interpretation.caption.content.bilingual',
  translation: 'interpretation.caption.content.translation',
  original: 'interpretation.caption.content.original'
} as const satisfies Record<InterpretationCaptionContent, string>

const GAP_LABELS = {
  'connection-lost': 'interpretation.caption.notice.gap_connection_lost',
  'direction-change': 'interpretation.caption.notice.gap_direction_change',
  'audio-lost': 'interpretation.caption.notice.gap_audio_lost',
  'reading-aloud': 'interpretation.caption.notice.gap_reading_aloud',
  'not-recognized': 'interpretation.caption.notice.gap_not_recognized',
  'not-translated': 'interpretation.caption.notice.gap_not_translated'
} as const satisfies Record<InterpretationGap['reason'], string>

/** While the other source had captions, which one was missing matters more than why. */
const MISSING_LABELS = {
  microphone: 'interpretation.caption.notice.gap_microphone_missing',
  system: 'interpretation.caption.notice.gap_system_sound_missing'
} as const satisfies Record<InterpretationSoundSource, string>

export function gapText(t: TFunction, { fromMs, toMs, reason, missing }: InterpretationGap): string {
  const reasonLabel = Object.hasOwn(GAP_LABELS, reason) ? GAP_LABELS[reason] : 'interpretation.caption.notice.gap_other'
  // Nothing went wrong with the microphone then, so this reason has its own words for what is missing.
  const label = missing && reason !== 'reading-aloud' ? MISSING_LABELS[missing] : reasonLabel
  return t(label, { seconds: Math.round((toMs - fromMs) / 1000) })
}
