import useSWR from 'swr'

import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { SpokenTranslationProblem } from '@shared/ai/interpretation'

const GET_STATE = 'ai.interpretation.spoken.get_state'

/** In a few words. The page for spoken translation says what helps. */
export const SPOKEN_PROBLEMS = {
  'voice-unavailable': 'interpretation.settings.spoken.attention_voice',
  'voice-failed': 'interpretation.settings.spoken.attention_voice',
  'output-unavailable': 'interpretation.settings.spoken.output_missing',
  'not-played': 'interpretation.settings.spoken.attention_silent',
  'hears-own-sound': 'interpretation.settings.spoken.attention_silent'
} as const satisfies Record<SpokenTranslationProblem['reason'], string>

/** Which translation is being read aloud, and why none is. */
export function useSpokenState() {
  const { data, mutate } = useSWR(GET_STATE, () => ipcApi.request(GET_STATE))
  useIpcOn('ai.interpretation.spoken.state_changed', (state) => void mutate(state, { revalidate: false }))
  return data
}
