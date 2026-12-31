import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

export function createProviderErrorBoundaryMiddleware(
  normalizeError: (error: unknown) => unknown
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    async wrapGenerate({ doGenerate }) {
      try {
        return await doGenerate()
      } catch (error) {
        throw normalizeError(error)
      }
    },
    async wrapStream({ doStream }) {
      try {
        const result = await doStream()
        const boundary = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            controller.enqueue(part.type === 'error' ? { ...part, error: normalizeError(part.error) } : part)
          }
        })
        void result.stream
          .pipeTo(boundary.writable, { preventAbort: true })
          .catch((error: unknown) => boundary.writable.abort(normalizeError(error)).catch(() => {}))
        return { ...result, stream: boundary.readable }
      } catch (error) {
        throw normalizeError(error)
      }
    }
  }
}
