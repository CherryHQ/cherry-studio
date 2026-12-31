import { application } from '@application'
import { loggerService } from '@logger'

import type { InterpretationEngine, InterpretationEngineRequest, InterpretationEngineRun } from '../engineTypes'
import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import { LocalEngineRun } from './LocalEngineRun'
import { localFailureReason } from './localFailure'
import { listLocalModels, localReadiness } from './localModels'

const logger = loggerService.withContext('LocalInterpretationEngine')

/**
 * Measured with X-ASR and a room microphone. The low threshold misses least speech, and the look-back keeps the
 * beginning of sentences that were noticed late.
 */
const DETECTION = { threshold: 0.2, lookbackSeconds: 1 }

async function start(request: InterpretationEngineRequest): Promise<InterpretationEngineRun> {
  const { models } = localReadiness()
  if (!models) throw new InterpretationRuntimeError('unsupported')
  // Both load at once. When one cannot, the service aborts the request and the other one leaves memory too.
  const translation = application.get('TranslationInferenceService').openSession(models.translation, request.signal)
  const run = new LocalEngineRun(
    request,
    (signal) => application.get('AsrInferenceService').recognize(models.recognition, signal, DETECTION),
    translation
  )
  try {
    await Promise.all([run.start(), translation])
    return run
  } catch (error) {
    logger.warn('Local models could not be loaded', { ...models, error })
    throw new InterpretationRuntimeError(localFailureReason(error))
  }
}

/** Recognises with X-ASR and translates with Hy-MT3 on this computer. */
export const localEngine: InterpretationEngine = {
  id: 'local',
  async getInfo() {
    const { status, name, languages } = localReadiness()
    return { kind: 'local', name, languages, status, offline: true, speech: false, hotwords: false, speakers: false }
  },
  listModels: listLocalModels,
  start
}
