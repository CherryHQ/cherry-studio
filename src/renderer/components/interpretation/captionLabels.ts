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
