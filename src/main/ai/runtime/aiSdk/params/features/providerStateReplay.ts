import type { LanguageModelV3Message, LanguageModelV3StreamPart, SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { isReplayUserMessage } from '../../../../provider/replayRoute'

export type AssistantPart = Extract<LanguageModelV3Message, { role: 'assistant' }>['content'][number]

interface ProviderStateReplay {
  routeId: string
  hasState: (metadata: SharedV3ProviderMetadata | undefined) => boolean
  omitState?: (part: Exclude<AssistantPart, { type: 'reasoning' }>) => AssistantPart
  isLegacyForeign?: (part: AssistantPart) => boolean
  capturePlainReasoning?: boolean
  requirePlainReasoning?: boolean
  responsesOptionsKey?: string
  filterCurrentTurn?: boolean
}

export function createProviderStateReplayMiddleware({
  routeId,
  hasState,
  omitState,
  isLegacyForeign,
  capturePlainReasoning,
  requirePlainReasoning,
  responsesOptionsKey,
  filterCurrentTurn
}: ProviderStateReplay): LanguageModelMiddleware {
  const stamp = <T extends { type: string }>(
    part: T,
    store?: boolean,
    plainRequired = false,
    capturePlain = false
  ): T => {
    const metadata = 'providerMetadata' in part ? (part.providerMetadata as SharedV3ProviderMetadata) : undefined
    const bound = hasState(metadata)
    if (!bound && !capturePlain && !plainRequired) return part
    return {
      ...part,
      providerMetadata: {
        ...metadata,
        cherry: {
          ...metadata?.cherry,
          replayRouteId: routeId,
          replayRequiresRoute: bound || plainRequired,
          ...(plainRequired && !bound && { replayPlainReasoning: true }),
          ...(store !== undefined && { responsesStore: store })
        }
      }
    }
  }

  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await doGenerate()
      const store = responsesOptionsKey ? params.providerOptions?.[responsesOptionsKey]?.store !== false : undefined
      return {
        ...result,
        content: result.content.map((part) => {
          const capturePlain = capturePlainReasoning === true && part.type === 'reasoning'
          const plainRequired = requirePlainReasoning === true && part.type === 'reasoning' && part.text.length > 0
          return stamp(part, store, plainRequired, capturePlain)
        })
      }
    },
    wrapStream: async ({ doStream, params }) => {
      const result = await doStream()
      const store = responsesOptionsKey ? params.providerOptions?.[responsesOptionsKey]?.store !== false : undefined
      const nonEmptyReasoning = new Set<string>()
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(part, controller) {
              if (part.type === 'finish') {
                controller.enqueue(part)
                return
              }
              if (part.type === 'reasoning-start') {
                controller.enqueue(stamp(part, store, false, capturePlainReasoning === true))
                return
              }
              if (part.type === 'reasoning-delta' || part.type === 'reasoning-end') {
                if (part.type === 'reasoning-delta' && part.delta.length > 0) nonEmptyReasoning.add(part.id)
                const plainRequired = requirePlainReasoning === true && nonEmptyReasoning.has(part.id)
                const hasMeta = 'providerMetadata' in part && part.providerMetadata !== undefined
                if (part.type === 'reasoning-end') nonEmptyReasoning.delete(part.id)
                controller.enqueue(stamp(part, store, plainRequired, capturePlainReasoning === true && hasMeta))
                return
              }
              controller.enqueue(stamp(part, store))
            }
          })
        )
      }
    },
    transformParams: async ({ params }) => {
      const currentTurn = params.prompt.findLastIndex(
        (message) =>
          isReplayUserMessage(message) && message.content.some((part) => part.type !== 'text' || part.text.trim())
      )
      if (currentTurn < 0 && !filterCurrentTurn) return params
      const prompt = params.prompt.map((message, index) => {
        if (message.role !== 'assistant' || (!filterCurrentTurn && index >= currentTurn)) return message
        const content = message.content.flatMap((part) => {
          const source = part.providerOptions?.cherry?.replayRouteId
          const foreign = typeof source === 'string' ? source !== routeId : isLegacyForeign?.(part)
          const unaddressable =
            responsesOptionsKey &&
            part.providerOptions?.cherry?.responsesStore === false &&
            params.providerOptions?.[responsesOptionsKey]?.store !== false
          if (!foreign && !unaddressable) return [part]
          if (part.type === 'reasoning') return []
          if (part.type === 'text' && !part.text.trim()) return []
          return [omitState?.(part) ?? part]
        })
        // Preserve a valid assistant turn when its only content was opaque state.
        return content.length
          ? { ...message, content }
          : { ...message, content: [{ type: 'text' as const, text: '...' }] }
      })
      return { ...params, prompt }
    }
  }
}
