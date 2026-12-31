import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { ENDPOINT_TYPE } from '../types/model'
import { hasGeminiSignature, hasGeminiThought } from '../wire/geminiTextSignature'
import { type AssistantPart, isReplayUserMessage, type ReplayBinding, type ReplayContract } from '../wire/replayTypes'

interface ReasoningBlockState {
  hasText: boolean
  hasOpaque: boolean
}

export interface ResponsesStoreObserver {
  responseStore: boolean | undefined
}

export interface ReplayMiddlewareOptions {
  readonly runWithResponsesStoreObserver?: <T>(observer: ResponsesStoreObserver, fn: () => T) => T
}

const RESPONSES_ITEM_NOT_FOUND_PATTERN = /\bitem with id ['"][^'"]+['"] not found\b/i

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return i
  }
  return -1
}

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

function hasProviderResponsesReference(
  part: AssistantPart,
  optionsKey: string,
  allowStoreFallbackRef: boolean
): boolean {
  if (hasProviderResponsesItemId(part, optionsKey)) return true
  if (!allowStoreFallbackRef) return false
  return part.type === 'tool-result' || (part.type === 'tool-call' && part.providerExecuted === true)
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

function prepareResponsesInlineRetry(
  prompt: LanguageModelV3Prompt,
  optionsKey: string,
  allowStoreFallbackRef: boolean
): { prompt: LanguageModelV3Prompt; retryable: boolean } {
  let retryable = false
  const next = prompt.map((message) => {
    if (message.role !== 'assistant') return message
    let messageChanged = false
    const content = message.content.map((part) => {
      if (hasProviderResponsesReference(part, optionsKey, allowStoreFallbackRef)) {
        retryable = true
      }
      if (!hasProviderResponsesItemId(part, optionsKey)) return part
      messageChanged = true
      return omitResponsesItemId(part, optionsKey)
    })
    return messageChanged ? { ...message, content } : message
  })
  return { prompt: next, retryable }
}

// A hosted call and its inline result must travel together. Some adapters send only the call as a client tool.
function isUnsupportedHostedTool<TEndpoint>(part: AssistantPart, endpoint: TEndpoint): boolean {
  if (part.type !== 'tool-result' && !(part.type === 'tool-call' && part.providerExecuted)) return false
  if (endpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    const options = part.providerOptions?.google ?? part.providerOptions?.googleVertex ?? part.providerOptions?.vertex
    return !options?.serverToolCallId || !options.serverToolType
  }
  return endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpoint === ENDPOINT_TYPE.OLLAMA_CHAT
}

const defaultRunWithResponsesStoreObserver = <T>(_observer: ResponsesStoreObserver, fn: () => T): T => fn()

/** Create one unified AI SDK replay middleware driven by a resolved `ReplayContract`. */
export function createReplayMiddleware<TEndpoint = string>(
  routeId: string,
  contract: ReplayContract<TEndpoint>,
  options?: ReplayMiddlewareOptions
): LanguageModelMiddleware {
  const runObserved = options?.runWithResponsesStoreObserver ?? defaultRunWithResponsesStoreObserver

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
      let effectiveRequestStore = responsesOptionsKey
        ? params.providerOptions?.[responsesOptionsKey]?.store !== false
        : undefined
      let observer: ResponsesStoreObserver = { responseStore: undefined }
      let result
      try {
        result = responsesOptionsKey ? await runObserved(observer, doGenerate) : await doGenerate()
      } catch (error) {
        if (!responsesOptionsKey || !isResponsesItemReferenceNotFoundError(error)) throw error
        const retry = prepareResponsesInlineRetry(params.prompt, responsesOptionsKey, effectiveRequestStore === true)
        if (!retry.retryable) throw error
        effectiveRequestStore = false
        observer = { responseStore: undefined }
        result = await runObserved(observer, () =>
          model.doGenerate({
            ...params,
            prompt: retry.prompt,
            providerOptions: {
              ...params.providerOptions,
              [responsesOptionsKey]: {
                ...params.providerOptions?.[responsesOptionsKey],
                store: false
              }
            }
          })
        )
      }
      const bodyStore = readResponseBodyStore(result.response?.body)
      const store =
        effectiveRequestStore === undefined
          ? undefined
          : effectiveRequestStore === false || bodyStore === false || observer.responseStore === false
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
      let effectiveRequestStore = responsesOptionsKey
        ? params.providerOptions?.[responsesOptionsKey]?.store !== false
        : undefined
      let observer: ResponsesStoreObserver = { responseStore: undefined }
      let result
      try {
        result = responsesOptionsKey ? await runObserved(observer, doStream) : await doStream()
      } catch (error) {
        if (!responsesOptionsKey || !isResponsesItemReferenceNotFoundError(error)) throw error
        const retry = prepareResponsesInlineRetry(params.prompt, responsesOptionsKey, effectiveRequestStore === true)
        if (!retry.retryable) throw error
        effectiveRequestStore = false
        observer = { responseStore: undefined }
        result = await runObserved(observer, () =>
          model.doStream({
            ...params,
            prompt: retry.prompt,
            providerOptions: {
              ...params.providerOptions,
              [responsesOptionsKey]: {
                ...params.providerOptions?.[responsesOptionsKey],
                store: false
              }
            }
          })
        )
      }
      const activeObserver = observer
      const currentStore = () =>
        effectiveRequestStore === undefined
          ? undefined
          : effectiveRequestStore === false || activeObserver.responseStore === false
            ? false
            : true
      const blocks = new Map<string, ReasoningBlockState>()
      const deferred: Array<(store: boolean | undefined) => LanguageModelV3StreamPart> = []
      const shouldDeferFinalPart = () => effectiveRequestStore === true && activeObserver.responseStore === undefined
      const flushDeferred = (controller: TransformStreamDefaultController<LanguageModelV3StreamPart>) => {
        if (!deferred.length) return
        const store = currentStore()
        for (const build of deferred.splice(0)) {
          controller.enqueue(build(store))
        }
      }
      const emitOrDefer = (
        controller: TransformStreamDefaultController<LanguageModelV3StreamPart>,
        defer: boolean,
        build: (store: boolean | undefined) => LanguageModelV3StreamPart
      ) => {
        if (shouldDeferFinalPart() && (defer || deferred.length > 0)) {
          deferred.push(build)
          return
        }
        flushDeferred(controller)
        controller.enqueue(build(currentStore()))
      }
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(part, controller) {
              if (part.type === 'finish') {
                flushDeferred(controller)
                controller.enqueue(part)
                return
              }
              if (part.type === 'reasoning-start') {
                const hasOpaque = contract.hasOpaqueState(part.providerMetadata)
                blocks.set(part.id, { hasText: false, hasOpaque })
                emitOrDefer(controller, false, (store) =>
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
                  emitOrDefer(controller, false, (store) =>
                    stamp(
                      part,
                      store,
                      state.hasOpaque ? 'opaque-state' : 'none',
                      hasMeta && contract.tracksPlainReasoning
                    )
                  )
                } else {
                  emitOrDefer(controller, false, () => part)
                }
                return
              }
              if (part.type === 'reasoning-end') {
                const state = blocks.get(part.id)
                blocks.delete(part.id)
                const isOpaque = (state?.hasOpaque ?? false) || contract.hasOpaqueState(part.providerMetadata)
                const hasText = state?.hasText ?? false
                const hasMeta = part.providerMetadata !== undefined
                emitOrDefer(controller, true, (store) => {
                  if (isOpaque) return hasMeta ? stamp(part, store, 'opaque-state', false) : part
                  if (contract.requiresPlainToolReasoning && hasText)
                    return stamp(part, store, 'plain-reasoning', false)
                  if (contract.tracksPlainReasoning && hasMeta) return stamp(part, store, 'none', false)
                  return part
                })
                return
              }
              const metadata =
                'providerMetadata' in part ? (part.providerMetadata as SharedV3ProviderMetadata) : undefined
              const defer = part.type === 'text-end' || part.type === 'tool-call' || part.type === 'tool-result'
              emitOrDefer(controller, defer, (store) =>
                stamp(part, store, contract.hasOpaqueState(metadata) ? 'opaque-state' : 'none', false)
              )
            },
            flush(controller) {
              flushDeferred(controller)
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
      const currentTurn = findLastIndex(
        params.prompt,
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
          if (index < currentTurn && isUnsupportedHostedTool(part, contract.endpoint)) return []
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
