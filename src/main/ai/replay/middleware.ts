import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { type ResponsesStoreObserver, runWithResponsesStoreObserver } from '../utils/responsesSseNormalizer'
import { isReplayUserMessage } from './routePolicy'
import type { AssistantPart, ReplayBinding, ReplayContract } from './types'

interface ReasoningBlockState {
  hasText: boolean
  hasOpaque: boolean
}

const RESPONSES_ITEM_NOT_FOUND_PATTERN = /\bitem with id ['"][^'"]+['"] not found\b/i

function readResponseBodyStore(body: unknown): boolean | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const store = (body as { store?: unknown }).store
  return typeof store === 'boolean' ? store : undefined
}

function isResponsesItemReferenceNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { statusCode?: unknown; message?: unknown; responseBody?: unknown }
  if (candidate.statusCode !== 404) return false
  return (
    (typeof candidate.message === 'string' && RESPONSES_ITEM_NOT_FOUND_PATTERN.test(candidate.message)) ||
    (typeof candidate.responseBody === 'string' && RESPONSES_ITEM_NOT_FOUND_PATTERN.test(candidate.responseBody))
  )
}

function hasProviderResponsesItemId(part: AssistantPart, optionsKey: string): boolean {
  if (!part.providerOptions) return false
  for (const key of new Set(['openai', 'xai', optionsKey])) {
    const options = part.providerOptions[key] as Record<string, unknown> | undefined
    if (!options || typeof options !== 'object') continue
    if (typeof options.itemId === 'string' && !options.itemId.startsWith('cherry-local:')) return true
  }
  return false
}

function stripResponsesItemIdsFromPrompt(
  prompt: LanguageModelV3Prompt,
  optionsKey: string
): { prompt: LanguageModelV3Prompt; stripped: boolean } {
  let stripped = false
  const next = prompt.map((message) => {
    if (message.role !== 'assistant') return message
    let messageChanged = false
    const content = message.content.map((part) => {
      if (!hasProviderResponsesItemId(part, optionsKey)) return part
      messageChanged = true
      stripped = true
      return omitResponsesItemId(part, optionsKey)
    })
    return messageChanged ? { ...message, content } : message
  })
  return { prompt: next, stripped }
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
    wrapGenerate: async ({ doGenerate, params, model }) => {
      const responsesOptionsKey = contract.responsesOptionsKey
      const requestStore = responsesOptionsKey
        ? params.providerOptions?.[responsesOptionsKey]?.store !== false
        : undefined
      let observer: ResponsesStoreObserver = { responseStore: undefined }
      let result
      try {
        result = responsesOptionsKey ? await runWithResponsesStoreObserver(observer, doGenerate) : await doGenerate()
      } catch (error) {
        if (!responsesOptionsKey || !isResponsesItemReferenceNotFoundError(error)) throw error
        const retry = stripResponsesItemIdsFromPrompt(params.prompt, responsesOptionsKey)
        if (!retry.stripped) throw error
        observer = { responseStore: undefined }
        result = await runWithResponsesStoreObserver(observer, () =>
          model.doGenerate({ ...params, prompt: retry.prompt })
        )
      }
      const bodyStore = readResponseBodyStore(result.response?.body)
      const store =
        requestStore === undefined
          ? undefined
          : requestStore === false || bodyStore === false || observer.responseStore === false
            ? false
            : true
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
    wrapStream: async ({ doStream, params, model }) => {
      const responsesOptionsKey = contract.responsesOptionsKey
      const requestStore = responsesOptionsKey
        ? params.providerOptions?.[responsesOptionsKey]?.store !== false
        : undefined
      let observer: ResponsesStoreObserver = { responseStore: undefined }
      let result
      try {
        result = responsesOptionsKey ? await runWithResponsesStoreObserver(observer, doStream) : await doStream()
      } catch (error) {
        if (!responsesOptionsKey || !isResponsesItemReferenceNotFoundError(error)) throw error
        const retry = stripResponsesItemIdsFromPrompt(params.prompt, responsesOptionsKey)
        if (!retry.stripped) throw error
        observer = { responseStore: undefined }
        result = await runWithResponsesStoreObserver(observer, () =>
          model.doStream({ ...params, prompt: retry.prompt })
        )
      }
      const activeObserver = observer
      const currentStore = () =>
        requestStore === undefined
          ? undefined
          : requestStore === false || activeObserver.responseStore === false
            ? false
            : true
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
              const store = currentStore()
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
          const { foreign, unstored, responsesOptionsKey } = classifyPart(part)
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
