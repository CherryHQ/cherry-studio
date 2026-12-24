import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart
} from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { redactionAuditService, type RecordRedactionHitInput } from '@data/services/RedactionAuditService'
import { loggerService } from '@logger'
import { redactionService } from '@main/ai/redaction/RedactionService'
import type { RedactionHitSummary } from '@main/ai/redaction/sessionMapper'
import { restoreJsonArguments, restoreUnknownValue, StreamRestorer } from '@main/ai/redaction/streamRestorer'
import type { RedactionRequestSourceType, RedactionSettings } from '@shared/data/types/redaction'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'

const logger = loggerService.withContext('privacyRedaction')

export interface PrivacyRedactionContext {
  requestId: string
  sessionId: string
  sourceType: RedactionRequestSourceType
  sourceName: string
  providerId: string
  providerName: string
  modelId: string
}

function resolveSourceAttribution(scope: RequestScope): Pick<PrivacyRedactionContext, 'sourceType' | 'sourceName'> {
  if (scope.request.contextOwner === 'caller') {
    return { sourceType: 'gateway', sourceName: 'Unified Gateway' }
  }
  const convId = scope.request.conversation?.id ?? ''
  if (convId.startsWith('agent:') || scope.assistant?.name?.toLowerCase().includes('agent')) {
    return { sourceType: 'agent', sourceName: scope.assistant?.name || 'Agent' }
  }
  return { sourceType: 'chat', sourceName: scope.assistant?.name || 'Cherry Chat' }
}

function mergeHitSummary(target: Map<string, RedactionHitSummary>, hits: readonly RedactionHitSummary[]): void {
  for (const hit of hits) {
    const existing = target.get(hit.placeholder)
    if (existing) {
      existing.occurrences += hit.occurrences
    } else {
      target.set(hit.placeholder, { ...hit })
    }
  }
}

function mergeCounts(target: Record<string, number>, delta: Record<string, number>): void {
  for (const [token, count] of Object.entries(delta)) {
    target[token] = (target[token] ?? 0) + count
  }
}

function collectJsonStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, out)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) collectJsonStrings(v, out)
  }
}

function collectPromptStrings(prompt: LanguageModelV3Prompt): string[] {
  const strings: string[] = []
  for (const message of prompt) {
    if (message.role === 'system') {
      strings.push(message.content)
      continue
    }
    if (message.role === 'user' || message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'text') strings.push(part.text)
      }
      continue
    }
    if (message.role === 'tool') {
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue
        if (part.output.type === 'text') strings.push(part.output.value)
        else if (part.output.type === 'json') collectJsonStrings(part.output.value, strings)
      }
    }
  }
  return strings
}

function redactJsonValue(value: unknown, maskText: (text: string) => string): unknown {
  if (typeof value === 'string') {
    return maskText(value)
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, maskText))
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactJsonValue(v, maskText)
    }
    return out
  }
  return value
}

/**
 * Walks AI SDK v3 prompt messages and masks only readable text and tool-result payloads.
 * Strictly preserves binary/file parts and provider encrypted/signed metadata.
 */
async function redactPromptMessages(
  prompt: LanguageModelV3Prompt,
  ctx: PrivacyRedactionContext,
  settings: RedactionSettings
): Promise<{
  prompt: LanguageModelV3Prompt
  hits: RedactionHitSummary[]
  degraded: boolean
  degradedReason: string | null
}> {
  const collected = new Map<string, RedactionHitSummary>()
  const state = { degraded: false, degradedReason: null as string | null }

  // Run optional L3 local ONNX NER once across all readable prompt strings.
  const allStrings = settings.layers.localModel ? collectPromptStrings(prompt) : []
  const l3 = settings.layers.localModel
    ? await redactionService.detectLocalModelSpansBatch(allStrings, settings)
    : { spansByText: [], degraded: false, degradedReason: null }
  if (l3.degraded) {
    state.degraded = true
    state.degradedReason = l3.degradedReason
  }
  let slotCursor = 0

  const maskText = (text: string): string => {
    const l3Spans = settings.layers.localModel ? (l3.spansByText[slotCursor++] ?? []) : []
    const extraDetectors = l3Spans.length > 0 ? [() => l3Spans] : undefined
    const res = redactionService.redactTextSafe(text, ctx.sessionId, settings, { extraDetectors })
    mergeHitSummary(collected, res.hits)
    if (res.degraded) {
      state.degraded = true
      state.degradedReason = res.degradedReason
    }
    return res.redactedText
  }

  const nextPrompt = prompt.map((message) => {
    if (message.role === 'system') {
      return { ...message, content: maskText(message.content) }
    }

    if (message.role === 'user') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type === 'text') {
            return { ...part, text: maskText(part.text) }
          }
          return part
        })
      }
    }

    if (message.role === 'assistant') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type === 'text') {
            return { ...part, text: maskText(part.text) }
          }
          // Skip provider-signed/encrypted reasoning & opaque replay items.
          return part
        })
      }
    }

    if (message.role === 'tool') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== 'tool-result') return part
          const output = part.output
          if (output.type === 'text') {
            return { ...part, output: { ...output, value: maskText(output.value) } }
          }
          if (output.type === 'json') {
            return {
              ...part,
              output: {
                ...output,
                value: redactJsonValue(output.value, maskText) as typeof output.value
              }
            }
          }
          return part
        })
      }
    }

    return message
  }) as LanguageModelV3Prompt

  return {
    prompt: nextPrompt,
    hits: [...collected.values()],
    degraded: state.degraded,
    degradedReason: state.degradedReason
  }
}

export function formatAuditModelId(modelId: string, providerId?: string): string {
  if (providerId && modelId.startsWith(`${providerId}::`)) {
    return modelId.slice(providerId.length + 2)
  }
  const sepIndex = modelId.indexOf('::')
  return sepIndex > 0 ? modelId.slice(sepIndex + 2) : modelId
}

function finalizeAudit(
  ctx: PrivacyRedactionContext,
  hits: readonly RedactionHitSummary[],
  restoredByPlaceholder: Record<string, number>,
  unrestoredCount: number,
  degraded: boolean,
  degradedReason: string | null
): void {
  const hitInputs: RecordRedactionHitInput[] = hits.map((hit) => ({
    valueHash: hit.valueHash,
    original: hit.original,
    maskedPreview: hit.maskedPreview,
    placeholder: hit.placeholder,
    layer: hit.layer,
    category: hit.category,
    occurrences: hit.occurrences,
    restoredOccurrences: restoredByPlaceholder[hit.placeholder] ?? 0
  }))
  const totalHits = hitInputs.reduce((sum, hit) => sum + hit.occurrences, 0)
  const totalRestored = Object.values(restoredByPlaceholder).reduce((sum, count) => sum + count, 0)
  const status = degraded ? 'degraded' : totalHits > 0 ? 'redacted' : 'clean'

  redactionAuditService.enqueueRequestAudit({
    requestId: ctx.requestId,
    sessionId: ctx.sessionId,
    sourceType: ctx.sourceType,
    sourceName: ctx.sourceName,
    providerId: ctx.providerId,
    providerName: ctx.providerName,
    modelId: ctx.modelId,
    status,
    degradedReason,
    restoredCount: totalRestored,
    unrestoredCount,
    hits: hitInputs
  })

  if (totalHits > 0 || degraded) {
    const secretHits = hitInputs.filter((h) => h.layer === 'secret').reduce((s, h) => s + h.occurrences, 0)
    const ruleHits = hitInputs.filter((h) => h.layer === 'rule').reduce((s, h) => s + h.occurrences, 0)
    const localModelHits = hitInputs.filter((h) => h.layer === 'local_model').reduce((s, h) => s + h.occurrences, 0)
    redactionService.broadcastLiveEvent({
      id: `${ctx.requestId}-${Date.now()}`,
      requestId: ctx.requestId,
      sessionId: ctx.sessionId,
      sourceType: ctx.sourceType,
      sourceName: ctx.sourceName,
      providerId: ctx.providerId,
      providerName: ctx.providerName,
      modelId: ctx.modelId,
      status,
      degradedReason,
      redactedCount: totalHits,
      distinctValueCount: new Set(hitInputs.map((h) => h.valueHash)).size,
      restoredCount: totalRestored,
      unrestoredCount,
      secretHits,
      ruleHits,
      localModelHits,
      createdAt: Date.now()
    })
  }
}

export function createPrivacyRedactionMiddleware(
  ctx: PrivacyRedactionContext,
  getSettings: () => RedactionSettings = () => redactionService.getSettings()
): LanguageModelMiddleware {
  let turnHits: RedactionHitSummary[] = []
  let turnDegraded = false
  let turnDegradedReason: string | null = null

  return {
    specificationVersion: 'v3',

    transformParams: async ({ params }: { params: LanguageModelV3CallOptions }) => {
      const settings = getSettings()
      if (!settings.enabled) return params

      try {
        const result = await redactPromptMessages(params.prompt, ctx, settings)
        turnHits = result.hits
        turnDegraded = result.degraded
        turnDegradedReason = result.degradedReason
        return { ...params, prompt: result.prompt }
      } catch (error) {
        if (settings.failureMode === 'fail-closed') throw error
        turnDegraded = true
        turnDegradedReason = error instanceof Error ? error.message : String(error)
        logger.warn('Privacy redaction transformParams failed; falling back to original prompt', {
          requestId: ctx.requestId,
          error: turnDegradedReason
        })
        return params
      }
    },

    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      const mapper = redactionService.sessions.getOrCreate(ctx.sessionId)
      const restoredByPlaceholder: Record<string, number> = {}
      let unrestoredCount = 0

      const content: LanguageModelV3Content[] = result.content.map((part) => {
        if (part.type === 'text') {
          const restored = restoreUnknownValue(part.text, mapper)
          mergeCounts(restoredByPlaceholder, restored.restoredByPlaceholder)
          unrestoredCount += restored.unrestoredCount
          return restored.restoredCount > 0 ? { ...part, text: restored.value } : part
        }
        if (part.type === 'reasoning') {
          const restored = restoreUnknownValue(part.text, mapper)
          mergeCounts(restoredByPlaceholder, restored.restoredByPlaceholder)
          unrestoredCount += restored.unrestoredCount
          return restored.restoredCount > 0 ? { ...part, text: restored.value } : part
        }
        if (part.type === 'tool-call') {
          if (typeof part.input === 'string') {
            const restored = restoreJsonArguments(part.input, mapper)
            mergeCounts(restoredByPlaceholder, restored.restoredByPlaceholder)
            unrestoredCount += restored.unrestoredCount
            return restored.restoredCount > 0 ? { ...part, input: restored.value } : part
          }
          const restored = restoreUnknownValue(part.input, mapper)
          mergeCounts(restoredByPlaceholder, restored.restoredByPlaceholder)
          unrestoredCount += restored.unrestoredCount
          return restored.restoredCount > 0 ? { ...part, input: restored.value } : part
        }
        return part
      })

      finalizeAudit(ctx, turnHits, restoredByPlaceholder, unrestoredCount, turnDegraded, turnDegradedReason)
      return { ...result, content }
    },

    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream()
      const mapper = redactionService.sessions.getOrCreate(ctx.sessionId)
      const textRestorers = new Map<string, StreamRestorer>()
      const reasoningRestorers = new Map<string, StreamRestorer>()
      const toolInputRestorers = new Map<string, StreamRestorer>()
      const restoredByPlaceholder: Record<string, number> = {}
      let unrestoredCount = 0
      let finalized = false

      const getRestorer = (map: Map<string, StreamRestorer>, id: string, escapeJson = false): StreamRestorer => {
        let restorer = map.get(id)
        if (!restorer) {
          restorer = new StreamRestorer(
            mapper,
            escapeJson ? (original) => JSON.stringify(original).slice(1, -1) : undefined
          )
          map.set(id, restorer)
        }
        return restorer
      }

      const flushRestorer = (map: Map<string, StreamRestorer>, id: string, emit: (text: string) => void): void => {
        const restorer = map.get(id)
        if (!restorer) return
        const flushed = restorer.flush()
        const stats = restorer.getStats()
        mergeCounts(restoredByPlaceholder, stats.restoredByPlaceholder)
        unrestoredCount += stats.unrestoredCount
        map.delete(id)
        if (flushed) emit(flushed)
      }

      const flushAll = (controller: TransformStreamDefaultController<LanguageModelV3StreamPart>): void => {
        for (const [id, restorer] of textRestorers) {
          const flushed = restorer.flush()
          const stats = restorer.getStats()
          mergeCounts(restoredByPlaceholder, stats.restoredByPlaceholder)
          unrestoredCount += stats.unrestoredCount
          if (flushed) controller.enqueue({ type: 'text-delta', id, delta: flushed })
        }
        textRestorers.clear()

        for (const [id, restorer] of reasoningRestorers) {
          const flushed = restorer.flush()
          const stats = restorer.getStats()
          mergeCounts(restoredByPlaceholder, stats.restoredByPlaceholder)
          unrestoredCount += stats.unrestoredCount
          if (flushed) controller.enqueue({ type: 'reasoning-delta', id, delta: flushed })
        }
        reasoningRestorers.clear()

        for (const [id, restorer] of toolInputRestorers) {
          const flushed = restorer.flush()
          const stats = restorer.getStats()
          mergeCounts(restoredByPlaceholder, stats.restoredByPlaceholder)
          unrestoredCount += stats.unrestoredCount
          if (flushed) controller.enqueue({ type: 'tool-input-delta', id, delta: flushed })
        }
        toolInputRestorers.clear()
      }

      const finishOnce = (): void => {
        if (finalized) return
        finalized = true
        finalizeAudit(ctx, turnHits, restoredByPlaceholder, unrestoredCount, turnDegraded, turnDegradedReason)
      }

      const transformed = stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(chunk, controller) {
            if (chunk.type === 'text-delta') {
              const out = getRestorer(textRestorers, chunk.id).push(chunk.delta)
              if (out) controller.enqueue({ ...chunk, delta: out })
              return
            }
            if (chunk.type === 'text-end') {
              flushRestorer(textRestorers, chunk.id, (text) =>
                controller.enqueue({ type: 'text-delta', id: chunk.id, delta: text })
              )
              controller.enqueue(chunk)
              return
            }
            if (chunk.type === 'reasoning-delta') {
              const out = getRestorer(reasoningRestorers, chunk.id).push(chunk.delta)
              if (out) controller.enqueue({ ...chunk, delta: out })
              return
            }
            if (chunk.type === 'reasoning-end') {
              flushRestorer(reasoningRestorers, chunk.id, (text) =>
                controller.enqueue({ type: 'reasoning-delta', id: chunk.id, delta: text })
              )
              controller.enqueue(chunk)
              return
            }
            if (chunk.type === 'tool-input-delta') {
              const out = getRestorer(toolInputRestorers, chunk.id, true).push(chunk.delta)
              if (out) {
                controller.enqueue({ ...chunk, delta: out })
              }
              return
            }
            if (chunk.type === 'tool-input-end') {
              flushRestorer(toolInputRestorers, chunk.id, (text) =>
                controller.enqueue({ type: 'tool-input-delta', id: chunk.id, delta: text })
              )
              controller.enqueue(chunk)
              return
            }
            if (chunk.type === 'tool-call') {
              if (typeof chunk.input === 'string') {
                const restored = restoreJsonArguments(chunk.input, mapper)
                mergeCounts(restoredByPlaceholder, restored.restoredByPlaceholder)
                unrestoredCount += restored.unrestoredCount
                controller.enqueue(restored.restoredCount > 0 ? { ...chunk, input: restored.value } : chunk)
                return
              }
              const restored = restoreUnknownValue(chunk.input, mapper)
              mergeCounts(restoredByPlaceholder, restored.restoredByPlaceholder)
              unrestoredCount += restored.unrestoredCount
              controller.enqueue(restored.restoredCount > 0 ? { ...chunk, input: restored.value } : chunk)
              return
            }
            if (chunk.type === 'finish' || chunk.type === 'error') {
              flushAll(controller)
              controller.enqueue(chunk)
              finishOnce()
              return
            }
            controller.enqueue(chunk)
          },
          flush(controller) {
            flushAll(controller)
            finishOnce()
          }
        })
      )

      return { ...rest, stream: transformed }
    }
  }
}

export const privacyRedactionFeature: RequestFeature = {
  name: 'privacy-redaction',

  applies: (scope) => {
    // Fast zero-overhead path when disabled globally.
    if (!redactionService.isEnabled()) return false

    const settingsObj = scope.sdkConfig?.providerSettings
    const baseUrl =
      settingsObj && 'baseURL' in settingsObj && typeof settingsObj.baseURL === 'string'
        ? settingsObj.baseURL
        : undefined
    return !redactionService.shouldExempt({
      providerId: scope.provider.id,
      providerType: scope.provider.presetProviderId,
      modelId: scope.model.id,
      baseUrl
    })
  },

  contributeModelAdapters: (scope) => {
    const requestId = `red-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const sessionId = scope.request.conversation?.topicId ?? scope.request.conversation?.id ?? requestId
    const { sourceType, sourceName } = resolveSourceAttribution(scope)
    const ctx: PrivacyRedactionContext = {
      requestId,
      sessionId,
      sourceType,
      sourceName,
      providerId: scope.provider.id,
      providerName: scope.provider.name || scope.provider.id,
      modelId: formatAuditModelId(scope.model.id, scope.provider.id)
    }

    return [
      definePlugin({
        name: 'privacy-redaction',
        enforce: 'pre',
        configureContext: (context) => {
          context.middlewares = context.middlewares || []
          context.middlewares.push(createPrivacyRedactionMiddleware(ctx))
        }
      })
    ]
  }
}
