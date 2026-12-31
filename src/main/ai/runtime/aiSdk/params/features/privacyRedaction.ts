import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3StreamPart,
  SharedV3ProviderMetadata
} from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/model-runtime/runtime'
import { redactionAuditService, type RecordRedactionHitInput } from '@data/services/RedactionAuditService'
import { loggerService } from '@logger'
import { hasAnthropicThinkingCredential } from '@main/ai/messages/anthropicThinking'
import { hasGeminiSignature } from '@main/ai/messages/geminiTextSignature'
import { identifierFieldDetector } from '@main/ai/redaction/detectors/identifierDetector'
import { secretFieldDetector } from '@main/ai/redaction/detectors/secretDetector'
import { RedactionBlockedError, redactionService } from '@main/ai/redaction/RedactionService'
import type { RedactionHitSummary } from '@main/ai/redaction/sessionMapper'
import {
  restoreJsonArguments,
  restoreUnknownValue,
  StreamRestorer,
  type StreamRestorerStats
} from '@main/ai/redaction/streamRestorer'
import type { RedactionDetector } from '@main/ai/redaction/types'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import type {
  RedactionDegradedReason,
  RedactionRequestSourceType,
  RedactionSettings
} from '@shared/data/types/redaction'

import type { RequestFeature } from '../feature'
import type { RequestScope } from '../scope'

const logger = loggerService.withContext('privacyRedaction')

export interface PrivacyRedactionContext {
  requestId: string
  sessionId: string
  sourceType: RedactionRequestSourceType
  sourceName: string
  sourceAgentId?: string
  sourceAgentType?: string
  sourceAgentPresetId?: string
  sourceAgentAvatar?: string
  providerId: string
  providerName: string
  modelId: string
  /** A repair request carries its arguments separately as the only user message. */
  repairInput?: boolean
}

type RedactionScope = Pick<RequestScope, 'request' | 'assistant' | 'provider' | 'model' | 'sdkConfig'>

function resolveSourceAttribution(
  scope: RedactionScope,
  agentSessionId: string | undefined
): Pick<
  PrivacyRedactionContext,
  'sourceType' | 'sourceName' | 'sourceAgentId' | 'sourceAgentType' | 'sourceAgentPresetId' | 'sourceAgentAvatar'
> {
  const conversation = scope.request.conversation
  const topicId = conversation.topicId ?? conversation.id
  if (agentSessionId || isAgentSessionTopic(topicId)) {
    const rawSessionId = agentSessionId ?? extractAgentSessionId(topicId)
    let agentInfo: ReturnType<typeof redactionAuditService.resolveAgentSourceAttribution> = null
    try {
      agentInfo = redactionAuditService.resolveAgentSourceAttribution(rawSessionId)
    } catch {
      agentInfo = null
    }
    return {
      sourceType: 'agent',
      sourceName: agentInfo?.name.trim() || scope.assistant?.name || 'Agent',
      ...(agentInfo
        ? {
            sourceAgentId: agentInfo.agentId,
            sourceAgentType: agentInfo.agentType,
            ...(agentInfo.presetId ? { sourceAgentPresetId: agentInfo.presetId } : {}),
            ...(agentInfo.avatar ? { sourceAgentAvatar: agentInfo.avatar } : {})
          }
        : {})
    }
  }
  const plugin = scope.request.pluginSource
  if (plugin) return { sourceType: 'chat', sourceName: plugin.name || plugin.id }
  const source = scope.request.source
  if (source?.type === 'mini-app') {
    return { sourceType: 'chat', sourceName: source.name || source.id }
  }
  if (scope.request.contextOwner === 'caller') {
    return { sourceType: 'gateway', sourceName: 'Unified Gateway' }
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

function hasSignedReasoning(metadata: SharedV3ProviderMetadata | undefined): boolean {
  return (
    hasAnthropicThinkingCredential(metadata) ||
    hasGeminiSignature(metadata) ||
    typeof metadata?.google?.signature === 'string'
  )
}

const L3_PRIORITY_USER = 0
const L3_PRIORITY_OTHER = 1
const L3_PRIORITY_SYSTEM = 2

type TextVisitor = (text: string, field?: string, priority?: number) => string

function mapJson(value: unknown, visit: TextVisitor, field?: string, priority?: number): unknown {
  if (typeof value === 'string') return visit(value, field, priority)
  if (Array.isArray(value)) return value.map((item) => mapJson(item, visit, field, priority))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapJson(item, visit, key, priority)]))
  }
  return value
}

function mapToolResult(output: LanguageModelV3ToolResultOutput, visit: TextVisitor): LanguageModelV3ToolResultOutput {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return { ...output, value: visit(output.value) }
    case 'json':
    case 'error-json':
      return { ...output, value: mapJson(output.value, visit) as typeof output.value }
    case 'content':
      return {
        ...output,
        value: output.value.map((item) => (item.type === 'text' ? { ...item, text: visit(item.text) } : item))
      }
    case 'execution-denied':
      return output.reason ? { ...output, reason: visit(output.reason) } : output
  }
}

function mapRepairInput(text: string, visit: TextVisitor, priority?: number): string {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    // A malformed tool call may still contain detectable sensitive text.
    return visit(text, undefined, priority)
  }
  return JSON.stringify(mapJson(input, visit, undefined, priority))
}

// Reuse one traversal for batched detection and replacement so slots cannot drift between fields.
function mapReadableText(
  params: LanguageModelV3CallOptions,
  visit: TextVisitor,
  repairInput = false
): LanguageModelV3CallOptions {
  const prompt = params.prompt.map((message) => {
    if (message.role === 'system') return { ...message, content: visit(message.content, undefined, L3_PRIORITY_SYSTEM) }
    if (message.role === 'user') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== 'text') return part
          return {
            ...part,
            text: repairInput
              ? mapRepairInput(part.text, visit, L3_PRIORITY_USER)
              : visit(part.text, undefined, L3_PRIORITY_USER)
          }
        })
      }
    }
    if (message.role === 'assistant') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type === 'reasoning' && hasSignedReasoning(part.providerOptions)) return part
          if (part.type === 'text' || part.type === 'reasoning') {
            return { ...part, text: visit(part.text, undefined, L3_PRIORITY_OTHER) }
          }
          if (part.type === 'tool-call')
            return { ...part, input: mapJson(part.input, visit, undefined, L3_PRIORITY_OTHER) }
          if (part.type === 'tool-result') return { ...part, output: mapToolResult(part.output, visit) }
          return part
        })
      }
    }
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type === 'tool-result') return { ...part, output: mapToolResult(part.output, visit) }
        return part.reason ? { ...part, reason: visit(part.reason, undefined, L3_PRIORITY_OTHER) } : part
      })
    }
  })

  // Responses can remove the system message in favor of a provider-specific instructions field.
  let providerOptions = params.providerOptions
  for (const [key, options] of Object.entries(params.providerOptions ?? {})) {
    if (typeof options?.instructions === 'string') {
      providerOptions = {
        ...providerOptions,
        [key]: { ...options, instructions: visit(options.instructions, undefined, L3_PRIORITY_SYSTEM) }
      }
    }
  }
  return { ...params, prompt, providerOptions }
}

interface CallState {
  hits: RedactionHitSummary[]
  degraded: boolean
  degradedReason: RedactionDegradedReason | null
}

async function maskCall(params: LanguageModelV3CallOptions, ctx: PrivacyRedactionContext, settings: RedactionSettings) {
  const read = (visit: TextVisitor) => mapReadableText(params, visit, ctx.repairInput)
  const texts: string[] = []
  const priorities: number[] = []
  const fieldDetectors = new Map<number, RedactionDetector>()
  read((text, field, priority) => {
    const detector = field && (secretFieldDetector(field) ?? identifierFieldDetector(field))
    if (detector) fieldDetectors.set(texts.length, detector)
    texts.push(text)
    priorities.push(priority ?? L3_PRIORITY_OTHER)
    return text
  })
  const { results, degraded, degradedReason } = await redactionService.redactTextsSafe(texts, ctx.sessionId, settings, {
    fieldDetectors,
    priorities
  })
  const hits = new Map<string, RedactionHitSummary>()
  for (const result of results) mergeHitSummary(hits, result.hits)
  let index = 0
  const masked = read(() => results[index++].redactedText)
  return { masked, state: { hits: [...hits.values()], degraded, degradedReason } }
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
  degradedReason: RedactionDegradedReason | null
): void {
  const hitInputs: RecordRedactionHitInput[] = hits.map((hit) => ({
    valueHash: hit.valueHash,
    original: hit.original,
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
    ...(ctx.sourceAgentId ? { sourceAgentId: ctx.sourceAgentId } : {}),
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
      ...(ctx.sourceAgentId ? { sourceAgentId: ctx.sourceAgentId } : {}),
      ...(ctx.sourceAgentType ? { sourceAgentType: ctx.sourceAgentType } : {}),
      ...(ctx.sourceAgentPresetId ? { sourceAgentPresetId: ctx.sourceAgentPresetId } : {}),
      ...(ctx.sourceAgentAvatar ? { sourceAgentAvatar: ctx.sourceAgentAvatar } : {}),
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

function createRestoration(ctx: PrivacyRedactionContext, state: CallState, jsonOutput: boolean) {
  // Snapshot only this provider call. A different step can reuse or change the session map concurrently.
  const mapper = new Map(state.hits.map((hit) => [hit.placeholder, hit.original]))
  const restoredByPlaceholder: Record<string, number> = {}
  const toolStats = new Map<string, StreamRestorerStats>()
  let unrestoredCount = 0
  let finalized = false

  function count(stats: StreamRestorerStats) {
    mergeCounts(restoredByPlaceholder, stats.restoredByPlaceholder)
    unrestoredCount += stats.unrestoredCount
  }

  function restorePart<T extends LanguageModelV3Content | LanguageModelV3StreamPart>(part: T): T {
    if (part.type === 'reasoning' && hasSignedReasoning(part.providerMetadata)) return part
    if (part.type === 'text' || part.type === 'reasoning') {
      const restored =
        jsonOutput && part.type === 'text'
          ? restoreJsonArguments(part.text, mapper)
          : restoreUnknownValue(part.text, mapper)
      count(restored)
      return restored.restoredCount ? { ...part, text: restored.value } : part
    }
    if (part.type === 'tool-call') {
      const { value, ...restored } = restoreJsonArguments(part.input, mapper)
      // Providers may send the same arguments as deltas and as one complete call.
      toolStats.set(part.toolCallId, restored)
      return restored.restoredCount ? { ...part, input: value } : part
    }
    return part
  }

  function finish() {
    if (finalized) return
    finalized = true
    for (const stats of toolStats.values()) count(stats)
    finalizeAudit(ctx, state.hits, restoredByPlaceholder, unrestoredCount, state.degraded, state.degradedReason)
    mapper.clear()
    state.hits = []
  }

  return { mapper, count, toolStats, restorePart, finish, jsonOutput }
}

type DeltaType = 'text-delta' | 'reasoning-delta' | 'tool-input-delta'

// Stop cuts off Chat forwarding before an abort flush can arrive. Stream known unsigned
// adapters immediately, retaining the late-signature safeguard for unknown routes.
const unsignedReasoningProviders = new Set([
  'deepseek.chat',
  'openai.responses',
  'azure.responses',
  'xai.responses',
  'xai.chat'
])

function restoreStream(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  call: ReturnType<typeof createRestoration>,
  waitForSignature: boolean,
  signal?: AbortSignal
) {
  const reader = stream.getReader()
  const pending = new Map<string, { type: DeltaType; id: string; restorer: StreamRestorer }>()
  let cancelled = false
  let downstream: ReadableStreamDefaultController<LanguageModelV3StreamPart>

  function getRestorer(type: DeltaType, id: string) {
    const key = `${type}:${id}`
    const existing = pending.get(key)
    if (existing) return existing.restorer
    const escape =
      type === 'tool-input-delta' || (call.jsonOutput && type === 'text-delta')
        ? (value: string) => JSON.stringify(value).slice(1, -1)
        : undefined
    const restorer = new StreamRestorer(call.mapper, escape)
    pending.set(key, { type, id, restorer })
    return restorer
  }

  function flush(key: string, controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>) {
    const entry = pending.get(key)
    if (!entry) return
    pending.delete(key)
    const { type, id, restorer } = entry
    const delta = restorer.flush()
    if (type === 'tool-input-delta') {
      if (!call.toolStats.has(id)) call.toolStats.set(id, restorer.getStats())
    } else {
      call.count(restorer.getStats())
    }
    if (delta) controller?.enqueue({ type, id, delta })
  }

  function finish(controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>) {
    signal?.removeEventListener('abort', onAbort)
    for (const key of pending.keys()) flush(key, controller)
    call.finish()
  }

  // The SDK can abandon a stream on abort without cancelling the downstream reader.
  function onAbort() {
    cancelled = true
    finish(downstream)
    downstream.close()
    void reader.cancel(signal?.reason).catch(() => {})
  }

  // TransformStream.flush is skipped on upstream failure and on downstream cancellation.
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      downstream = controller
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      try {
        while (true) {
          const { done, value: chunk } = await reader.read()
          if (cancelled) return
          if (done) {
            finish(controller)
            controller.close()
            return
          }
          if (
            (chunk.type === 'reasoning-start' || chunk.type === 'reasoning-delta' || chunk.type === 'reasoning-end') &&
            hasSignedReasoning(chunk.providerMetadata)
          ) {
            getRestorer('reasoning-delta', chunk.id).preservePlaceholders()
          }
          switch (chunk.type) {
            case 'text-delta':
            case 'reasoning-delta':
            case 'tool-input-delta': {
              const restorer = getRestorer(chunk.type, chunk.id)
              const delta = restorer.push(chunk.delta, waitForSignature && chunk.type === 'reasoning-delta')
              if (!delta && !chunk.providerMetadata) continue
              controller.enqueue({ ...chunk, delta })
              return
            }
            case 'text-end':
              flush(`text-delta:${chunk.id}`, controller)
              break
            case 'reasoning-end':
              flush(`reasoning-delta:${chunk.id}`, controller)
              break
            case 'tool-input-end':
              flush(`tool-input-delta:${chunk.id}`, controller)
              break
            case 'finish':
            case 'error':
              finish(controller)
              break
          }
          controller.enqueue(call.restorePart(chunk))
          return
        }
      } catch (error) {
        if (cancelled) return
        finish(controller)
        // An SDK error part preserves the queued prefix. controller.error() would discard it.
        controller.enqueue({ type: 'error', error })
        controller.close()
      }
    },
    cancel(reason) {
      cancelled = true
      finish()
      return reader.cancel(reason)
    }
  })
}

export function createPrivacyRedactionMiddleware(
  ctx: PrivacyRedactionContext,
  getSettings: () => RedactionSettings = () => redactionService.getSettings()
): LanguageModelMiddleware {
  // The SDK passes each transformed options object back to its corresponding wrapper.
  const calls = new WeakMap<LanguageModelV3CallOptions, CallState>()
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const settings = getSettings()
      if (!settings.enabled) return params
      try {
        const { masked, state } = await maskCall(params, ctx, settings)
        calls.set(masked, state)
        return masked
      } catch {
        if (settings.failureMode === 'fail-closed') throw new RedactionBlockedError()
        logger.warn('Privacy redaction transform failed', { requestId: ctx.requestId })
        const fallback = { ...params }
        calls.set(fallback, { hits: [], degraded: true, degradedReason: 'scan_failed' })
        return fallback
      }
    },

    wrapGenerate: async ({ doGenerate, params }) => {
      const state = calls.get(params)
      if (!state) return doGenerate()
      calls.delete(params)
      const call = createRestoration(ctx, state, params.responseFormat?.type === 'json')
      try {
        const result = await doGenerate()
        return { ...result, content: result.content.map(call.restorePart) }
      } finally {
        call.finish()
      }
    },

    wrapStream: async ({ doStream, params, model }) => {
      const state = calls.get(params)
      if (!state) return doStream()
      calls.delete(params)
      const call = createRestoration(ctx, state, params.responseFormat?.type === 'json')
      try {
        const result = await doStream()
        const waitForSignature = !unsignedReasoningProviders.has(model.provider)
        return { ...result, stream: restoreStream(result.stream, call, waitForSignature, params.abortSignal) }
      } catch (error) {
        call.finish()
        throw error
      }
    }
  }
}

function shouldRedact(scope: RedactionScope): boolean {
  // Fast zero-overhead path when disabled globally.
  if (!redactionService.isEnabled()) return false

  const settingsObj = scope.sdkConfig?.providerSettings
  const baseUrl =
    settingsObj && 'baseURL' in settingsObj && typeof settingsObj.baseURL === 'string' ? settingsObj.baseURL : undefined
  return !redactionService.shouldExempt({
    providerId: scope.provider.id,
    providerType: scope.provider.presetProviderId,
    modelId: scope.model.id,
    baseUrl
  })
}

function createPrivacyRedactionPlugin(scope: RedactionScope, options?: { repairInput?: boolean }) {
  const requestId = `red-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const agentSessionId = scope.request.usageContext?.agentSessionId ?? scope.request.verifiedAgentSessionId
  const sessionId = agentSessionId ?? scope.request.conversation?.topicId ?? scope.request.conversation?.id ?? requestId
  const { sourceType, sourceName, sourceAgentId, sourceAgentType, sourceAgentPresetId, sourceAgentAvatar } =
    resolveSourceAttribution(scope, agentSessionId)
  const ctx: PrivacyRedactionContext = {
    ...options,
    requestId,
    sessionId,
    sourceType,
    sourceName,
    sourceAgentId,
    sourceAgentType,
    sourceAgentPresetId,
    sourceAgentAvatar,
    providerId: scope.provider.id,
    providerName: scope.provider.name || scope.provider.id,
    modelId: formatAuditModelId(scope.model.id, scope.provider.id)
  }

  return definePlugin({
    name: 'privacy-redaction',
    enforce: 'pre',
    configureContext: (context) => {
      context.middlewares = context.middlewares || []
      context.middlewares.push(createPrivacyRedactionMiddleware(ctx))
    }
  })
}

/** Apply the same destination policy when a secondary executor runs outside the regular feature pipeline. */
export function maybeCreatePrivacyRedactionPlugin(scope: RedactionScope, options?: { repairInput?: boolean }) {
  return shouldRedact(scope) ? createPrivacyRedactionPlugin(scope, options) : undefined
}

export const privacyRedactionFeature: RequestFeature = {
  name: 'privacy-redaction',
  applies: shouldRedact,
  contributeModelAdapters: (scope) => [createPrivacyRedactionPlugin(scope)]
}
