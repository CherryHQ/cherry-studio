import { useState } from 'react'
import useSWR from 'swr'

import { useSharedCacheSelector } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { refusalReason } from '@renderer/components/interpretation/captionErrors'
import { useCaptionSession } from '@renderer/components/interpretation/captionSession'
import { useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import { chosenEngine, directionsOf, pairOf } from '@shared/utils/interpretationSetup'

import { isActive, setupProblem } from './interpreterSetup'

const logger = loggerService.withContext('LiveInterpreterSettings')
const ENGINES = 'ai.interpretation.engine.list'
const MODELS = 'ai.interpretation.engine.list_models'

/** Neither list sends an event, so both are read again when a choice, an installation or a key could change them. */
function useEngines() {
  const [recognition] = usePreference('feature.interpretation.local.recognition_model')
  const [translation] = usePreference('feature.interpretation.local.translation_model')
  const { data: models } = useSWR([MODELS, recognition, translation], () => ipcApi.request(MODELS), {
    keepPreviousData: true
  })
  const chosen = models?.filter(({ selected }) => selected).map(({ bundleId }) => bundleId) ?? []
  const installed = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([statuses]) =>
    chosen.map((id) => statuses?.[id]?.status).join()
  )
  // Cloud engines use the address and key of a provider.
  const { providers } = useProviders()
  // Some of them have the text translated by the model that translates everywhere in Cherry.
  const [translator] = usePreference('feature.translate.model_id')
  const {
    data: engines,
    isValidating,
    error,
    mutate
  } = useSWR([ENGINES, recognition, translation, installed, providers, translator], () => ipcApi.request(ENGINES), {
    keepPreviousData: true
  })
  const refreshEngines = () => {
    void mutate().catch((error: unknown) => logger.warn('Failed to refresh interpretation engines', error as Error))
  }
  return {
    engines,
    enginesReady: engines !== undefined && !isValidating && !error,
    enginesFailed: Boolean(error),
    refreshEngines,
    models
  }
}

/** The engine and the languages for the next session, and what is wrong with them. */
export function useInterpreterSetup() {
  const { engines, enginesReady, enginesFailed, refreshEngines, models } = useEngines()
  const [engineId, saveEngineId] = usePreference('feature.interpretation.engine')
  const [pair, savePair] = usePreference('feature.interpretation.languages')
  const engine = engines && chosenEngine(engines, engineId)

  return {
    /** Absent until they are known. */
    engines,
    enginesReady,
    enginesFailed,
    refreshEngines,
    engine,
    /** The models that the engine can use on this computer, installed or not. */
    models: models?.filter(({ engineId: owner, unusable }) => owner === engine?.id && !unusable) ?? [],
    /** Every model of an engine, also those that it cannot use on this computer. */
    modelsOf: (id: string | undefined) => models?.filter(({ engineId: owner }) => owner === id) ?? [],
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
    hasSnapshot: state !== undefined,
    refusal,
    /** Why the last session broke off. It stays until the next one starts. */
    failure: state?.phase === 'failed' ? state.reason : undefined,
    /** The engine of that session. Another one may be chosen by now. */
    failedEngine: state?.phase === 'failed' ? state.engine : undefined,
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
