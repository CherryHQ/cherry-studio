import type { LanguageModelV3StreamPart, SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { hasGeminiSignature, hasGeminiThought } from '@main/ai/messages/geminiTextSignature'

import { isReplayUserMessage } from './routePolicy'
import type { AssistantPart, ReplayBinding, ReplayContract } from './types'

interface ReasoningBlockState {
  hasText: boolean
  hasOpaque: boolean
}

const omitResponsesItemId = <T extends AssistantPart>(part: T, optionsKey: string | undefined): T => {
  if (!optionsKey || !part.providerOptions) return part
  const providerOptions: Record<string, unknown> = { ...part.providerOptions }
  let changed = false
  for (const key of new Set(['openai', 'xai', optionsKey])) {
    const options = providerOptions[key] as Record<string, unknown> | undefined
    if (!options || typeof options !== 'object' || !('itemId' in options)) continue
    const copy: Record<string, unknown> = { ...options }
    if (part.type === 'reasoning' && typeof copy.itemId === 'string') {
      // Keep SDK grouping across split reasoning parts without emitting a provider item id.
      copy.itemId = `cherry-local:${copy.itemId}`
    } else {
      delete copy.itemId
    }
    providerOptions[key] = copy
    changed = true
  }
  return changed ? { ...part, providerOptions } : part
}

/** Create one unified AI SDK replay middleware driven by a resolved `ReplayContract`. */
export function createReplayMiddleware(routeId: string, contract: ReplayContract): LanguageModelMiddleware {
  const stamp = <T extends { type: string }>(
    part: T,
    store: boolean | undefined,
    binding: ReplayBinding,
    capture: boolean
  ): T => {
    if (binding === 'none' && !capture) return part
    const metadata = 'providerMetadata' in part ? (part.providerMetadata as SharedV3ProviderMetadata) : undefined
    return {
      ...part,
      providerMetadata: {
        ...metadata,
        cherry: {
          ...metadata?.cherry,
          replayRouteId: routeId,
          replayBinding: binding,
          ...(store !== undefined && { responsesStore: store })
        }
      }
    }
  }

  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await doGenerate()
      const store = contract.responsesOptionsKey
        ? params.providerOptions?.[contract.responsesOptionsKey]?.store !== false
        : undefined
      return {
        ...result,
        content: result.content.map((part) => {
          const metadata = 'providerMetadata' in part ? (part.providerMetadata as SharedV3ProviderMetadata) : undefined
          const hasOpaque = contract.hasOpaqueState(metadata)
          const binding: ReplayBinding = hasOpaque
            ? 'opaque-state'
            : contract.requiresPlainToolReasoning && part.type === 'reasoning' && part.text.length > 0
              ? 'plain-reasoning'
              : 'none'
          return stamp(part, store, binding, contract.tracksPlainReasoning && part.type === 'reasoning')
        })
      }
    },
    wrapStream: async ({ doStream, params }) => {
      const result = await doStream()
      const store = contract.responsesOptionsKey
        ? params.providerOptions?.[contract.responsesOptionsKey]?.store !== false
        : undefined
      const blocks = new Map<string, ReasoningBlockState>()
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
                const hasOpaque = contract.hasOpaqueState(part.providerMetadata)
                blocks.set(part.id, { hasText: false, hasOpaque })
                controller.enqueue(
                  stamp(part, store, hasOpaque ? 'opaque-state' : 'none', contract.tracksPlainReasoning)
                )
                return
              }
              if (part.type === 'reasoning-delta') {
                const state = blocks.get(part.id) ?? { hasText: false, hasOpaque: false }
                if (part.delta.length > 0) state.hasText = true
                const chunkHasOpaque = contract.hasOpaqueState(part.providerMetadata)
                if (chunkHasOpaque) state.hasOpaque = true
                blocks.set(part.id, state)
                const hasMeta = part.providerMetadata !== undefined
                if (chunkHasOpaque || (hasMeta && (state.hasOpaque || contract.tracksPlainReasoning))) {
                  controller.enqueue(
                    stamp(
                      part,
                      store,
                      state.hasOpaque ? 'opaque-state' : 'none',
                      hasMeta && contract.tracksPlainReasoning
                    )
                  )
                } else {
                  controller.enqueue(part)
                }
                return
              }
              if (part.type === 'reasoning-end') {
                const state = blocks.get(part.id)
                blocks.delete(part.id)
                const isOpaque = (state?.hasOpaque ?? false) || contract.hasOpaqueState(part.providerMetadata)
                const hasText = state?.hasText ?? false
                const hasMeta = part.providerMetadata !== undefined
                if (isOpaque) {
                  controller.enqueue(hasMeta ? stamp(part, store, 'opaque-state', false) : part)
                } else if (contract.requiresPlainToolReasoning && hasText) {
                  controller.enqueue(stamp(part, store, 'plain-reasoning', false))
                } else if (contract.tracksPlainReasoning && hasMeta) {
                  controller.enqueue(stamp(part, store, 'none', false))
                } else {
                  controller.enqueue(part)
                }
                return
              }
              const metadata =
                'providerMetadata' in part ? (part.providerMetadata as SharedV3ProviderMetadata) : undefined
              controller.enqueue(stamp(part, store, contract.hasOpaqueState(metadata) ? 'opaque-state' : 'none', false))
            }
          })
        )
      }
    },
    transformParams: async ({ params }) => {
      const classifyPart = (part: AssistantPart) => {
        const source = part.providerOptions?.cherry?.replayRouteId
        const foreign = typeof source === 'string' ? source !== routeId : contract.isLegacyForeign?.(part)
        const responsesOptionsKey = contract.responsesOptionsKey
        const unstored = responsesOptionsKey !== undefined && part.providerOptions?.cherry?.responsesStore === false
        return { foreign, unstored, responsesOptionsKey }
      }
      const currentTurn = params.prompt.findLastIndex(
        (message) =>
          isReplayUserMessage(message) && message.content.some((part) => part.type !== 'text' || part.text.trim())
      )
      if (currentTurn < 0 && !contract.filterCurrentTurn) return params
      const prompt = params.prompt.map((message, index) => {
        if (message.role !== 'assistant') return message
        if (!contract.filterCurrentTurn && index >= currentTurn) {
          let changed = false
          const content = message.content.map((part) => {
            const { foreign, unstored, responsesOptionsKey } = classifyPart(part)
            if (!foreign && unstored) {
              changed = true
              return omitResponsesItemId(part, responsesOptionsKey)
            }
            return part
          })
          return changed ? { ...message, content } : message
        }
        const content = message.content.flatMap((part) => {
          const { foreign: foreignPart, unstored, responsesOptionsKey } = classifyPart(part)
          // Older previews lack a route stamp. A signed image in the same turn identifies their source.
          const foreign =
            foreignPart ||
            (part.type === 'file' &&
              typeof part.providerOptions?.cherry?.replayRouteId !== 'string' &&
              hasGeminiThought(part.providerOptions) &&
              !hasGeminiSignature(part.providerOptions) &&
              message.content.some(
                (other) =>
                  other.type === 'file' && hasGeminiSignature(other.providerOptions) && classifyPart(other).foreign
              ))
          const unaddressable =
            unstored &&
            responsesOptionsKey !== undefined &&
            params.providerOptions?.[responsesOptionsKey]?.store !== false
          if (!foreign && !unaddressable) {
            return [unstored ? omitResponsesItemId(part, responsesOptionsKey) : part]
          }
          if (part.type === 'reasoning') return []
          if (part.type === 'text' && !part.text.trim()) return []
          return [contract.omitOpaqueState?.(part) ?? part]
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
