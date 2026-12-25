/**
 * When a Cherry Cloud Auto attempt may move to the next model, per the Cloud API protocol's fallback table
 * (`docs/protocol/auto-model-policy.md`), and the first-content gate that keeps a started answer on its model.
 */
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { classifyAutoFailure } from '@main/ai/utils/cherryCloudAutoFailure'
import type { CherryCloudAutoPolicy } from '@shared/ipc/schemas/cherryCloud'

export { type AutoFallbackKind, classifyAutoFailure } from '@main/ai/utils/cherryCloudAutoFailure'

/**
 * Whether Auto may try the next model. A rate limit from the same source waits for `Retry-After`
 * instead of switching, whatever the policy lists.
 */
export function shouldAutoFallBack(policy: CherryCloudAutoPolicy, failure: unknown): boolean {
  const kind = classifyAutoFailure(failure)
  return kind !== null && kind !== 'rate_limited' && policy.fallback.retryOnErrors.includes(kind)
}

// The parts ai-retry also treats as content, so both layers lock an attempt at the same point.
const GENERATED_PART_TYPES = new Set<LanguageModelV3StreamPart['type']>([
  'text-delta',
  'reasoning-delta',
  'source',
  'tool-call',
  'tool-result',
  'tool-input-start',
  'tool-input-delta'
])

function isEmptyDelta(part: LanguageModelV3StreamPart): boolean {
  return (part.type === 'text-delta' || part.type === 'reasoning-delta') && part.delta === ''
}

/**
 * Locks an attempt once it has forwarded generated content. Before that, empty deltas are dropped so they
 * do not count as content, and a failing stream rejects so the retry layer can move on. After that, a
 * failing stream ends with an `error` part, which the retry layer forwards instead of re-routing.
 * `onAnswered` runs once, when the attempt forwards its first content or returns a complete result.
 */
export function createAutoFirstContentGate(onAnswered?: () => void): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate()
      onAnswered?.()
      return result
    },
    async wrapStream({ doStream }) {
      const result = await doStream()
      const reader = result.stream.getReader()
      let forwarded = false
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        async pull(controller) {
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) return controller.close()
              if (!forwarded && isEmptyDelta(value)) continue
              if (!forwarded && GENERATED_PART_TYPES.has(value.type)) {
                forwarded = true
                onAnswered?.()
              }
              return controller.enqueue(value)
            }
          } catch (error) {
            if (!forwarded) return controller.error(error)
            controller.enqueue({ type: 'error', error })
            controller.close()
          }
        },
        cancel(reason) {
          return reader.cancel(reason)
        }
      })
      return { ...result, stream }
    }
  }
}
