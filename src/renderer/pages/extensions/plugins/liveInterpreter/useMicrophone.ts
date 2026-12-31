import { useEffect, useRef, useState } from 'react'
import useSWR from 'swr'

import { loggerService } from '@logger'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  enumerateMicrophones,
  getSystemDefaultMicrophone,
  type MicrophoneDevice,
  subscribeMicrophoneChanges,
  VoiceDomainError,
  voiceService
} from '@renderer/services/voice'
import type { InterpretationListeningState } from '@shared/ai/interpretation'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

const logger = loggerService.withContext('LiveInterpreterSettings')
const GET_STATE = 'ai.interpretation.microphone.get_state'
/** Six seconds, because a level arrives ten times a second. */
export const SHOWN_LEVELS = 60

/** Permission and use of the microphone. Read again when the window gets the focus, as after a visit to the system. */
export function useMicrophoneState() {
  const { data, mutate } = useSWR(GET_STATE, () => ipcApi.request(GET_STATE))
  useIpcOn('ai.interpretation.microphone.state_changed', (state) => void mutate(state, { revalidate: false }))
  return data
}

export interface Microphones {
  readonly devices: readonly MicrophoneDevice[]
  /** The one that the system uses. Without permission it has no name. */
  readonly systemDefault: MicrophoneDevice | null
}

/** Absent until they are known. `revision` says when to look again, because permission brings the names. */
export function useMicrophones(revision?: unknown): Microphones | undefined {
  const [microphones, setMicrophones] = useState<Microphones>()
  useEffect(() => {
    let latest = 0
    const refresh = () => {
      const query = ++latest
      Promise.all([enumerateMicrophones(), getSystemDefaultMicrophone()])
        .then(([devices, systemDefault]) => query === latest && setMicrophones({ devices, systemDefault }))
        .catch((error: unknown) => logger.error('Failed to list the microphones', error as Error))
    }
    refresh()
    const unsubscribe = subscribeMicrophoneChanges(refresh)
    return () => {
      latest = -1
      unsubscribe()
    }
  }, [revision])
  return microphones
}

export interface SoundLevel {
  readonly id: number
  /** From 0 to 1. */
  readonly level: number
  /** What the detector made of it. Absent in a test, which only measures. */
  readonly heard?: InterpretationListeningState
}

/** The latest levels of the microphone, from a session or from a test on this page. */
export function useSoundLevels(deviceId: string | null) {
  const heard = useCaptionSession()?.listening
  const [levels, setLevels] = useState<readonly SoundLevel[]>([])
  const [testing, setTesting] = useState<'starting' | 'running'>()
  const [error, setError] = useState<VoiceErrorReason>()
  const running = useRef<AbortController>(undefined)

  const add = (level: number, kind?: InterpretationListeningState) =>
    setLevels((before) => [
      ...before.slice(1 - SHOWN_LEVELS),
      { id: (before.at(-1)?.id ?? 0) + 1, level, ...(kind && { heard: kind }) }
    ])
  useIpcOn('ai.interpretation.microphone.level', (level) => add(level, heard))

  const stop = () => running.current?.abort()
  // A test measures the microphone it began with, so another choice ends it.
  useEffect(() => stop, [deviceId])

  const start = async () => {
    const test = new AbortController()
    running.current = test
    setTesting('starting')
    setError(undefined)
    setLevels([])
    try {
      await voiceService.testMicrophone(
        test.signal,
        deviceId,
        () => setTesting('running'),
        (percent) => add(percent / 100)
      )
    } catch (failure) {
      if (!test.signal.aborted) setError(failure instanceof VoiceDomainError ? failure.reason : 'recording_failed')
    } finally {
      if (running.current === test) {
        running.current = undefined
        setTesting(undefined)
      }
    }
  }

  return { levels, testing, error, start, stop }
}
