/**
 * When a Cherry Cloud Auto attempt may move to the next model, per the Cloud API protocol's fallback table
 * (`docs/protocol/auto-model-policy.md`), and the first-content gate that keeps a started answer on its model.
 */
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { APICallError, type LanguageModelMiddleware } from 'ai'

import { getTerminalModelError } from '@main/ai/utils/retryError'
import type { CherryCloudAutoPolicy } from '@shared/ipc/schemas/cherryCloud'

export type AutoFallbackKind =
  | 'upstream_unavailable'
  | 'timeout'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'model_unavailable'

const KIND_BY_CODE: Readonly<Record<string, AutoFallbackKind>> = {
  UPSTREAM_UNAVAILABLE: 'upstream_unavailable',
  CLOUD_SERVICE_UNAVAILABLE: 'upstream_unavailable',
  UPSTREAM_TIMEOUT: 'timeout',
  RATE_LIMITED: 'rate_limited',
  CONCURRENCY_LIMITED: 'rate_limited',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  MODEL_UNAVAILABLE: 'model_unavailable'
}

// Request, sign-in, permission, conflict and upgrade failures stop Auto whatever code they carry.
const TERMINAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 409, 426])

function cherryErrorCode(error: APICallError): string | undefined {
  const header = Object.entries(error.responseHeaders ?? {}).find(
    ([name]) => name.toLowerCase() === 'cherry-error-code'
  )?.[1]
  if (header) return header
  if (!error.responseBody) return undefined
  try {
    const body = JSON.parse(error.responseBody) as { code?: unknown; error?: { code?: unknown } }
    const code = body.error?.code ?? body.code
    return typeof code === 'string' ? code : undefined
  } catch {
    return undefined
  }
}

/**
 * The fallback kind of a failed attempt, or null when the failure must stop Auto: a request, sign-in,
 * permission, replay, idempotency or upgrade error, a cancel, or an unknown Cherry error code.
 */
export function classifyAutoFailure(failure: unknown): AutoFallbackKind | null {
  const error = getTerminalModelError(failure)
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  if (!APICallError.isInstance(error)) return null
  if (error.statusCode !== undefined && TERMINAL_STATUSES.has(error.statusCode)) return null
  // A Cherry code decides next; upstream status codes count only when the response carries none.
  const code = cherryErrorCode(error)
  if (code !== undefined) return Object.hasOwn(KIND_BY_CODE, code) ? KIND_BY_CODE[code] : null
  switch (error.statusCode) {
    case 500:
    case 502:
    case 503:
    case 529: // Anthropic's `overloaded_error`, which the SDK reports without a Cherry code
      return 'upstream_unavailable'
    case 408:
    case 504:
      return 'timeout'
    case 429:
      return 'rate_limited'
    default:
      return null
  }
}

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
