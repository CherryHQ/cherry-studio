import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import type { ResolvedModelRoute } from '../route/resolveRoute'

export type PrivacyMaskerMode = 'fail-open' | 'fail-closed'

export class PrivacyMaskerBlockedError extends Error {
  readonly isPrivacyBlocked = true

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PrivacyMaskerBlockedError'
  }
}

export function isPrivacyMaskerBlockedError(error: unknown): error is PrivacyMaskerBlockedError {
  return (
    error instanceof PrivacyMaskerBlockedError ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as Record<string, unknown>).isPrivacyBlocked === true ||
        (error as Record<string, unknown>).name === 'RedactionBlockedError'))
  )
}

export interface PrivacyMaskerContext {
  readonly route: ResolvedModelRoute
  readonly attemptIndex: number
}

export interface PrivacyMaskerSession {
  maskParams(params: LanguageModelV3CallOptions): Promise<LanguageModelV3CallOptions> | LanguageModelV3CallOptions
  restoreStream?(stream: ReadableStream<LanguageModelV3StreamPart>): ReadableStream<LanguageModelV3StreamPart>
  restoreGenerateResult?<T>(result: T): Promise<T> | T
}

/**
 * Dedicated pre-egress privacy masking contract with explicit fail-open vs fail-closed
 * failure semantics. In `fail-closed` mode, any masking exception aborts the request
 * before network transmission and halts both wire retries and candidate failover.
 */
export interface PrivacyMasker {
  readonly mode: PrivacyMaskerMode
  begin(ctx: PrivacyMaskerContext): Promise<PrivacyMaskerSession | null> | PrivacyMaskerSession | null
  onDegraded?(ctx: PrivacyMaskerContext, error: unknown): void
}

export function createPrivacyMaskerMiddleware(
  masker: PrivacyMasker,
  ctx: PrivacyMaskerContext
): LanguageModelMiddleware {
  let session: PrivacyMaskerSession | null = null

  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      try {
        session = await masker.begin(ctx)
        if (!session) return params
        return await session.maskParams(params)
      } catch (error) {
        if (masker.mode === 'fail-closed' || isPrivacyMaskerBlockedError(error)) {
          throw isPrivacyMaskerBlockedError(error)
            ? error
            : new PrivacyMaskerBlockedError('Privacy redaction blocked outbound request in fail-closed mode', {
                cause: error
              })
        }
        session = null
        masker.onDegraded?.(ctx, error)
        return params
      }
    },
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      if (!session?.restoreGenerateResult) return result
      return session.restoreGenerateResult(result)
    },
    wrapStream: async ({ doStream }) => {
      const result = await doStream()
      if (!session?.restoreStream) return result
      return { ...result, stream: session.restoreStream(result.stream) }
    }
  }
}
