import type { InterpretationMicrophoneSensitivity } from '@shared/data/preference/preferenceTypes'

/** In the order in which people choose from them. */
export const SENSITIVITY_LABELS = {
  sensitive: 'interpretation.settings.sensitivity_sensitive',
  medium: 'interpretation.settings.sensitivity_medium',
  'noise-resistant': 'interpretation.settings.sensitivity_noise_resistant'
} as const satisfies Record<InterpretationMicrophoneSensitivity, string>
