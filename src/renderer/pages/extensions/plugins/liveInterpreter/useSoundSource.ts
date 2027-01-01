import { useRef, useState } from 'react'
import useSWR from 'swr'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { refusalReason } from '@renderer/components/interpretation/captionErrors'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { checkSystemSound } from '@renderer/services/voice'
import type { InterpretationSystemSoundState } from '@shared/ai/interpretation'
import type { InterpretationAudioSource } from '@shared/data/preference/preferenceTypes'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { isActive } from './interpreterSetup'

const logger = loggerService.withContext('LiveInterpreterSettings')
const GET_STATE = 'ai.interpretation.system_sound.get_state'

/** What the next session listens to. Without an answer about the computer's sound, only the microphone counts. */
export function useSoundSource() {
  const [chosen] = usePreference('feature.interpretation.audio_source')
  const {
    data: system,
    isLoading,
    mutate
  } = useSWR(GET_STATE, () => ipcApi.request(GET_STATE), { shouldRetryOnError: false })
  const update = (state: InterpretationSystemSoundState) => void mutate(state, { revalidate: false })
  useIpcOn('ai.interpretation.system_sound.state_changed', update)
  const source = system ? chosen : 'microphone'
  return {
    isLoading,
    system,
    update,
    source,
    usesMicrophone: source !== 'system',
    usesSystem: source !== 'microphone'
  }
}

export type SoundSource = ReturnType<typeof useSoundSource>

/** Changes the source, and finds out whether the system allows the computer's sound. */
export function useSystemSoundCheck({ system, source, update }: SoundSource, endTest: () => Promise<void>) {
  const [, saveSource] = usePreference('feature.interpretation.audio_source')
  const state = useCaptionSession()?.state
  const active = state !== undefined && isActive(state)
  const running = useRef(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<InterpretationErrorReason>()

  const check = async () => {
    // macOS can leave its question open for a minute, and a second check would only be refused.
    if (running.current) return
    running.current = true
    setChecking(true)
    setError(undefined)
    try {
      await endTest()
      update(await checkSystemSound())
    } catch (failure) {
      logger.warn('Failed to check the sound of the computer', failure as Error)
      setError(refusalReason(failure))
    } finally {
      running.current = false
      setChecking(false)
    }
  }

  const choose = (next: InterpretationAudioSource) => {
    saveSource(next).catch((failure: unknown) => logger.error('Failed to save the sound source', failure as Error))
    const known = system?.permission === 'granted' && system.ownSound !== 'unknown'
    // A session keeps its sources and the audio to itself, and the next one checks when it starts.
    if (source === 'microphone' && next !== 'microphone' && !known && !active) void check()
  }

  return { active, checking, error, check, choose }
}
