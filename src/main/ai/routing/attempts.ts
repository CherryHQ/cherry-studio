import type { UIMessageChunk } from 'ai'

import { resolveSnapshotProviderName } from '@main/ai/messages/modelSnapshot'
import type { CreateRetryableWrapOptions, RetryPolicy } from '@main/ai/runtime/aiSdk'
import { modelService } from '@main/data/services/ModelService'
import type { ModelSnapshot } from '@shared/data/types/message'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import type { ModelTurnRoute } from './types'

/** Replaces the user's fallback models with the turn's later attempts; same-model retries keep the user's setting. */
export function routeRetryPolicy(policy: RetryPolicy, route: ModelTurnRoute): RetryPolicy {
  return {
    ...policy,
    enabled: true,
    maxAttempts: policy.enabled ? policy.maxAttempts : 0,
    fallbackModelIds: route.fallbackModelIds
  }
}

/** Retry options that switch models only under the route's policy and gate every attempt, primary included. */
export function routeRetryOptions(
  route: ModelTurnRoute,
  primaryUniqueModelId: UniqueModelId
): Pick<CreateRetryableWrapOptions, 'shouldRetryError' | 'attemptPolicy'> {
  return {
    // An error the policy moves on from goes straight to the next model instead of retrying this one.
    shouldRetryError: (error) => !route.shouldSwitchModel(error),
    attemptPolicy: {
      canSwitchModel: route.shouldSwitchModel,
      wrapAttempt: (model, fallback) => route.wrapAttempt(model, fallback?.uniqueModelId ?? primaryUniqueModelId),
      stickyModelId: () => {
        const answered = route.answeredModelId()
        return answered && answered !== primaryUniqueModelId ? answered : undefined
      }
    }
  }
}

/** The snapshot of the model a routed turn answered on, named from the catalog. */
export function answeredModelSnapshot(uniqueModelId: UniqueModelId): ModelSnapshot {
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  let name = modelId
  try {
    name = modelService.getByKey(providerId, modelId).name || modelId
  } catch {
    // A model that left the catalog keeps its id as its name.
  }
  // The header names the provider that produced the reply, so the snapshot carries that label too.
  const providerName = resolveSnapshotProviderName(providerId)
  return { id: modelId, name, provider: providerId, ...(providerName ? { providerName } : {}) }
}

/** Reports the model a routed turn answered on in the reply's metadata, once its first content arrives. */
export function withAnsweredModelMetadata(
  stream: ReadableStream<UIMessageChunk>,
  route: Pick<ModelTurnRoute, 'answeredModelId'>
): ReadableStream<UIMessageChunk> {
  let reported = false
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        controller.enqueue(chunk)
        const answered = reported ? null : route.answeredModelId()
        if (!answered) return
        reported = true
        controller.enqueue({
          type: 'message-metadata',
          messageMetadata: { answeredModel: answeredModelSnapshot(answered) }
        })
      }
    })
  )
}

const ROUTED_ANSWER_CHUNK_TYPES: ReadonlySet<UIMessageChunk['type']> = new Set([
  'source-url',
  'source-document',
  'file',
  'tool-input-start',
  'tool-input-delta',
  'tool-input-available',
  'tool-input-error',
  'finish'
])

/**
 * Whether a chunk carries generated content, which locks a routed attempt to its model. Stricter than
 * `isStartupCommitChunk`: start and end markers and empty deltas arrive before any content is generated.
 */
export function isRoutedAnswerChunk(chunk: UIMessageChunk): boolean {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.delta !== ''
  return ROUTED_ANSWER_CHUNK_TYPES.has(chunk.type)
}

/** The failure a routed attempt reports when the upstream goes idle before any content. */
export function routedIdleTimeoutError(): Error {
  return Object.assign(new Error('Upstream idle timeout exceeded'), { name: 'TimeoutError' })
}
