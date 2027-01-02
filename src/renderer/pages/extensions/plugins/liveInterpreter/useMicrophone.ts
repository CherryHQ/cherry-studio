import { useEffect, useRef, useState } from 'react'
import useSWR from 'swr'

import { loggerService } from '@logger'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { testInterpretationMicrophone } from '@renderer/services/interpretation'
import {
  enumerateMicrophones,
  getSystemDefaultMicrophone,
  type MicrophoneDevice,
  subscribeMicrophoneChanges,
  VoiceDomainError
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
export function useMicrophones(revision?: unknown, enabled = true): Microphones | undefined {
  const [microphones, setMicrophones] = useState<Microphones>()
  useEffect(() => {
    if (!enabled) return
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
  }, [revision, enabled])
  return enabled ? microphones : undefined
}

export interface SoundLevel {
  readonly id: number
  /** From 0 to 1. */
  readonly level: number
  /** What the speech detector made of it. Absent where there is none. */
  readonly heard?: InterpretationListeningState
}

interface LevelSources {
  readonly deviceId: string | null
  readonly usesMicrophone: boolean
  /** Whether a session hears the computer's sound now. */
  readonly systemOn: boolean
}

/**
 * The latest levels, from a session or from a test of the microphone on this page. `levels` is what the detector
 * hears: the louder one of two sources.
 */
export function useSoundLevels({ deviceId, usesMicrophone, systemOn }: LevelSources) {
  const heard = useCaptionSession()?.listening
  const microphoneOn = useMicrophoneState()?.capture === 'on'
  const [levels, setLevels] = useState<readonly SoundLevel[]>([])
  const [microphone, setMicrophone] = useState(0)
  const [system, setSystem] = useState(0)
  const [testing, setTesting] = useState<'starting' | 'running'>()
  const [error, setError] = useState<VoiceErrorReason>()
  const running = useRef<{ readonly control: AbortController; readonly ended: Promise<void> }>(undefined)

  const add = (level: number, kind?: InterpretationListeningState) =>
    setLevels((before) => [
      ...before.slice(1 - SHOWN_LEVELS),
      { id: (before.at(-1)?.id ?? 0) + 1, level, ...(kind && { heard: kind }) }
    ])
  useIpcOn('ai.interpretation.microphone.level', (level) => {
    setMicrophone(level)
    add(systemOn ? Math.max(level, system) : level, heard)
  })
  useIpcOn('ai.interpretation.system_sound.level', (level) => {
    setSystem(level)
    // While both are on, each level of the microphone brings the other one along.
    if (!microphoneOn) add(level, heard)
  })

  /** Resolves once the microphone is free again. */
  const stop = async () => {
    running.current?.control.abort()
    await running.current?.ended
  }
  // A test measures the microphone it began with, so another choice ends it.
  useEffect(() => () => void stop(), [deviceId, usesMicrophone])

  const test = async ({ signal }: AbortController) => {
    setTesting('starting')
    setError(undefined)
    setLevels([])
    try {
      await testInterpretationMicrophone(
        signal,
        deviceId,
        () => setTesting('running'),
        ({ level, listening }) => {
          setMicrophone(level)
          add(level, listening)
        }
      )
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof VoiceDomainError ? failure.reason : 'recording_failed')
    } finally {
      if (running.current?.control.signal === signal) {
        running.current = undefined
        setTesting(undefined)
      }
    }
  }
  const start = () => {
    const control = new AbortController()
    running.current = { control, ended: test(control) }
  }

  return { levels, microphone, system, testing, error, start, stop }
}
