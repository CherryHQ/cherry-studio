import { randomUUID } from 'node:crypto'

import { delay, noop } from 'es-toolkit'

import { application } from '@application'
import { resolveContextWindow } from '@main/ai/contextBuild/resolveContextWindow'
import { modelRouterRegistry } from '@main/ai/routing'
import { classifyAiSdkFailure, recoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import { resolveModelTokenDialect } from '@main/ai/tokens/dialect'
import { getTextTokenizer } from '@main/ai/tokens/profiles'
import type { MinutesErrorReason } from '@shared/ai/interpretationMinutes'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isOllamaProvider } from '@shared/utils/provider'

import { isLmStudioProvider, type ResolvedReceiver } from './minutesReceiver'
import type { MinutesRequest } from './minutesRequest'
import { MinutesError, type ModelAnswer, type WriteMinutesRequest } from './writeMinutes'

/** All in tokens. */
const UNKNOWN_WINDOW = 32_000
/** Ollama and LM Studio load a model with about this much if nobody asks for more, and cut off the rest silently. */
const UNKNOWN_LOCAL_WINDOW = 4_000
/** Very long requests lose details. */
const LONGEST_REQUEST = 60_000
const LONGEST_ANSWER = 8_000
/** Counting is an estimate for most models. */
const SAFETY = 0.85

/** Before the second and the third try. */
export const RETRY_PAUSES_MS = [2_000, 10_000]

/** What fits into one request beside the answer. */
export function requestLimit(provider: Provider, model: Model): number {
  const unknown = isOllamaProvider(provider) || isLmStudioProvider(provider) ? UNKNOWN_LOCAL_WINDOW : UNKNOWN_WINDOW
  const window = resolveContextWindow(model.contextWindow) ?? unknown
  const input = resolveContextWindow(model.maxInputTokens) ?? window
  return Math.floor(Math.min(window * SAFETY - Math.min(LONGEST_ANSWER, window / 4), input * SAFETY, LONGEST_REQUEST))
}

const REASONS: Partial<Record<string, MinutesErrorReason>> = {
  auth: 'key_rejected',
  permission: 'key_rejected',
  quota: 'no_credit',
  rate_limit: 'service_busy',
  server: 'service_busy',
  region: 'model_unavailable',
  model: 'model_unavailable',
  deprecated: 'model_unavailable',
  context_length: 'too_long',
  prefill_memory: 'too_long',
  payload: 'too_long',
  network: 'offline',
  proxy: 'offline',
  stream: 'offline',
  invalid_response: 'answer_invalid'
}

/** `passing` failures may be over after a pause. */
function readFailure(error: unknown): { reason: MinutesErrorReason; passing: boolean } {
  const transport = recoverableModelTransportFailure(error)
  if (transport) return { reason: 'offline', passing: transport === 'interrupted' }
  const reason = REASONS[classifyAiSdkFailure(error).reason] ?? 'model_failed'
  return { reason, passing: reason === 'service_busy' || reason === 'offline' }
}

async function askOnce(
  { provider, model }: ResolvedReceiver,
  { system, prompt }: MinutesRequest,
  signal: AbortSignal
): Promise<ModelAnswer> {
  const ai = application.get('AiService')
  const requestId = `interpretation-minutes:${randomUUID()}`
  const aborted = Promise.withResolvers<never>()
  const abort = () => {
    ai.abortRequest(requestId)
    aborted.reject(new MinutesError('cancelled'))
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const answer = ai.runTextStreamRequest(
      requestId,
      {
        uniqueModelId: model.id,
        // A routed model has to reach its router, which picks the real model; a resolved model would skip it.
        resolvedModel: modelRouterRegistry.get(model.id) ? undefined : { provider, model },
        utilityTask: true,
        conversation: { id: requestId },
        system,
        prompt,
        reasoningEffort: 'none',
        disableTools: true,
        // Only 0 keeps the person's fallback models out, which may belong to a service that nobody agreed to.
        requestOptions: { maxRetries: 0 }
      },
      noop
    )
    const { text, finishReason } = await Promise.race([answer, aborted.promise])
    return { text, cutOff: finishReason === 'length' }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** How `writeMinutes` reaches the model of a receiver, and how much fits into one request to it. */
export async function minutesModel(
  receiver: ResolvedReceiver
): Promise<Pick<WriteMinutesRequest, 'generate' | 'limit' | 'countTokens'>> {
  const { provider, model } = receiver
  const tokenizer = await getTextTokenizer(resolveModelTokenDialect(provider, model))
  const generate: WriteMinutesRequest['generate'] = async (request, signal) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await askOnce(receiver, request, signal)
      } catch (error) {
        if (signal.aborted) throw new MinutesError('cancelled')
        const { reason, passing } = readFailure(error)
        // An empty answer is one in the wrong format, which is asked for once more.
        if (reason === 'answer_invalid') return { text: '', cutOff: false }
        const pause = RETRY_PAUSES_MS[attempt]
        if (!passing || pause === undefined) throw new MinutesError(reason)
        await delay(pause, { signal }).catch(() => {
          throw new MinutesError('cancelled')
        })
      }
    }
  }
  return { generate, limit: requestLimit(provider, model), countTokens: (text) => tokenizer.count(text) }
}
