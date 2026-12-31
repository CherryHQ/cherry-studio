import { useState } from 'react'
import useSWR from 'swr'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { refusalReason } from '@renderer/components/interpretation/captionErrors'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { directionsOf, pairOf } from '@renderer/components/interpretation/languagePair'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationSessionState } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { chosenEngine, setupProblem } from './interpreterSetup'

const logger = loggerService.withContext('LiveInterpreterSettings')
const ENGINES = 'ai.interpretation.engine.list'

/** The engine and the languages for the next session, and what is wrong with them. */
export function useInterpreterSetup() {
  const { data: engines } = useSWR(ENGINES, () => ipcApi.request(ENGINES))
  const [engineId, saveEngineId] = usePreference('feature.interpretation.engine')
  const [pair, savePair] = usePreference('feature.interpretation.languages')

  return {
    /** Absent until they are known. */
    engines,
    engine: engines && chosenEngine(engines, engineId),
    pair,
    problem: engines && setupProblem(engines, engineId, pair),
    chooseEngine: (id: string) => save(saveEngineId(id)),
    savePair: (next: InterpretationLanguagePair) => save(savePair(next))
  }
}

export type InterpreterSetup = ReturnType<typeof useInterpreterSetup>

function save(saving: Promise<void>) {
  saving.catch((error: unknown) => logger.error('Failed to save an interpretation setting', error as Error))
}

type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' | 'stopped' | 'failed' }>

export function isActive(state: InterpretationSessionState): state is ActiveState {
  return state.phase !== 'idle' && state.phase !== 'stopped' && state.phase !== 'failed'
}

/** The running session and the commands that change it. */
export function useInterpreterSession({ engine, pair, savePair }: InterpreterSetup) {
  const state = useCaptionSession()?.state
  const [refusal, setRefusal] = useState<InterpretationErrorReason>()
  const active = state && isActive(state) ? state : undefined

  const run = async (command: () => Promise<unknown>) => {
    setRefusal(undefined)
    try {
      await command()
    } catch (error) {
      setRefusal(refusalReason(error))
    }
  }

  return {
    active,
    refusal,
    /** During a session the languages are its own, which the caption window can change as well. */
    pair: active ? pairOf(active.directions) : pair,
    start: () =>
      run(async () => {
        if (!engine) return
        await ipcApi.request('ai.interpretation.session.start', { engineId: engine.id, directions: directionsOf(pair) })
      }),
    stop: () =>
      run(async () => {
        if (active) await ipcApi.request('ai.interpretation.session.stop', { sessionId: active.sessionId })
      }),
    /** Saved only once a running session has taken it. */
    changePair: (next: InterpretationLanguagePair) =>
      run(async () => {
        if (active) {
          const input = { sessionId: active.sessionId, directions: directionsOf(next) }
          await ipcApi.request('ai.interpretation.session.set_directions', input)
        }
        savePair(next)
      })
  }
}

export type InterpreterSession = ReturnType<typeof useInterpreterSession>
