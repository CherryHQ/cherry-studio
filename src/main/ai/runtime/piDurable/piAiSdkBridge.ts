import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type * as PiAiTypes from '@earendil-works/pi-ai'
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  ImageContent,
  JsonObject,
  Model as PiModel,
  StopReason,
  TextContent,
  TextSignatureV1,
  ThinkingContent,
  Tool as PiTool,
  ToolCall,
  ToolResultMessage,
  TranscriptContext,
  Usage
} from '@earendil-works/pi-ai'
import {
  jsonSchema,
  type LanguageModelUsage,
  type ModelMessage,
  type ProviderMetadata,
  type TextStreamPart,
  tool,
  type ToolSet
} from 'ai'
import type { FinishReason } from 'ai'

import type { RecoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import { recoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import type { AppProviderId } from '@main/ai/types'
import { keepsSystemMessagesInPlace } from '@main/features/apiGateway/utils/inlineSystemMessages'
import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'

import type { ReplayAssistantFile, ReplayAssistantMessage, ReplayAssistantSource } from './replayHistory'
import { sanitizeNullBytes } from './replayHistory'

type PiAiModule = typeof PiAiTypes

type PackedResponsesReasoningSignature = {
  cherryCodec: 'responses-reasoning'
  v: 1
  itemId?: string
  encryptedContent?: string
}

type PackedOpenRouterReasoningSignature = {
  cherryCodec: 'openrouter-reasoning'
  v: 1
  details: unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue)
  if (!isPlainObject(value)) return value
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) copy[key] = cloneJsonValue(entry)
  }
  return copy
}

function cloneJsonSchema(parameters: unknown): Record<string, unknown> {
  if (!isPlainObject(parameters)) return { type: 'object', properties: {} }
  const cloned = cloneJsonValue(parameters)
  return isPlainObject(cloned) ? cloned : { type: 'object', properties: {} }
}

function zeroPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function mapAiSdkUsageToPi(usage: LanguageModelUsage | undefined): Usage {
  if (!usage) return zeroPiUsage()
  const cacheRead = usage.inputTokenDetails?.cacheReadTokens ?? 0
  const cacheWrite = usage.inputTokenDetails?.cacheWriteTokens ?? 0
  const noCache = usage.inputTokenDetails?.noCacheTokens
  const totalInput = usage.inputTokens ?? (noCache ?? 0) + cacheRead + cacheWrite
  const input = noCache ?? Math.max(0, totalInput - cacheRead - cacheWrite)
  const output = usage.outputTokens ?? 0
  const reasoning = usage.outputTokenDetails?.reasoningTokens
  const totalTokens = usage.totalTokens ?? totalInput + output
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function mapFinishReasonToPiStopReason(finishReason: FinishReason): Extract<StopReason, 'stop' | 'length' | 'toolUse'> {
  switch (finishReason) {
    case 'length':
      return 'length'
    case 'tool-calls':
      return 'toolUse'
    default:
      return 'stop'
  }
}

function parseJsonSignature(raw: string): Record<string, unknown> | undefined {
  if (!raw.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isGoogleTarget(endpointType: EndpointType | undefined, providerOptionsKey: string): boolean {
  return (
    endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ||
    providerOptionsKey === 'google' ||
    providerOptionsKey === 'vertex'
  )
}

function readNamespace(
  metadata: ProviderMetadata | undefined,
  providerOptionsKey: string,
  fallbacks: readonly string[]
): Record<string, unknown> | undefined {
  if (!metadata) return undefined
  const direct = metadata[providerOptionsKey]
  if (isPlainObject(direct)) return direct
  for (const key of fallbacks) {
    const candidate = metadata[key]
    if (isPlainObject(candidate)) return candidate
  }
  return undefined
}

function extractTextSignature(metadata: ProviderMetadata | undefined, providerOptionsKey: string): string | undefined {
  const googleNs = readNamespace(metadata, providerOptionsKey, ['google', 'vertex'])
  if (typeof googleNs?.thoughtSignature === 'string') return googleNs.thoughtSignature

  const responsesNs = readNamespace(metadata, providerOptionsKey, ['openai', 'azure', 'xai', 'open-responses'])
  if (typeof responsesNs?.itemId === 'string') {
    const phase =
      responsesNs.phase === 'commentary' || responsesNs.phase === 'final_answer' ? responsesNs.phase : undefined
    const payload: TextSignatureV1 = { v: 1, id: responsesNs.itemId, ...(phase && { phase }) }
    return JSON.stringify(payload)
  }
  return undefined
}

function extractThinkingSignature(
  metadata: ProviderMetadata | undefined,
  providerOptionsKey: string
): { signature: string; redacted?: true } | undefined {
  const anthropicNs = readNamespace(metadata, providerOptionsKey, ['anthropic', 'bedrock'])
  if (typeof anthropicNs?.redactedData === 'string') {
    return { signature: anthropicNs.redactedData, redacted: true }
  }
  if (typeof anthropicNs?.signature === 'string') {
    return { signature: anthropicNs.signature }
  }

  const googleNs = readNamespace(metadata, providerOptionsKey, ['google', 'vertex'])
  if (typeof googleNs?.thoughtSignature === 'string') {
    return { signature: googleNs.thoughtSignature }
  }

  const openrouterNs = readNamespace(metadata, providerOptionsKey, ['openrouter'])
  if (openrouterNs?.reasoning_details !== undefined) {
    const payload: PackedOpenRouterReasoningSignature = {
      cherryCodec: 'openrouter-reasoning',
      v: 1,
      details: openrouterNs.reasoning_details
    }
    return { signature: JSON.stringify(payload) }
  }

  const responsesNs = readNamespace(metadata, providerOptionsKey, ['openai', 'azure', 'xai', 'open-responses'])
  const itemId = typeof responsesNs?.itemId === 'string' ? responsesNs.itemId : undefined
  const encryptedContent =
    typeof responsesNs?.reasoningEncryptedContent === 'string' ? responsesNs.reasoningEncryptedContent : undefined
  if (itemId !== undefined || encryptedContent !== undefined) {
    const payload: PackedResponsesReasoningSignature = {
      cherryCodec: 'responses-reasoning',
      v: 1,
      ...(itemId !== undefined && { itemId }),
      ...(encryptedContent !== undefined && { encryptedContent })
    }
    return { signature: JSON.stringify(payload) }
  }
  return undefined
}

function extractToolThoughtSignature(
  metadata: ProviderMetadata | undefined,
  providerOptionsKey: string
): string | undefined {
  const googleNs = readNamespace(metadata, providerOptionsKey, ['google', 'vertex'])
  if (typeof googleNs?.thoughtSignature === 'string') return googleNs.thoughtSignature

  const openrouterNs = readNamespace(metadata, providerOptionsKey, ['openrouter'])
  if (openrouterNs?.reasoning_details !== undefined) {
    const payload: PackedOpenRouterReasoningSignature = {
      cherryCodec: 'openrouter-reasoning',
      v: 1,
      details: openrouterNs.reasoning_details
    }
    return JSON.stringify(payload)
  }
  return undefined
}

function buildTextProviderOptions(
  signature: string,
  endpointType: EndpointType | undefined,
  providerOptionsKey: string
): ProviderOptions | undefined {
  const parsed = parseJsonSignature(signature)
  if (parsed && parsed.v === 1 && typeof parsed.id === 'string') {
    if (endpointType !== ENDPOINT_TYPE.OPENAI_RESPONSES) return undefined
    const phase = parsed.phase === 'commentary' || parsed.phase === 'final_answer' ? parsed.phase : undefined
    return { [providerOptionsKey]: { itemId: parsed.id, ...(phase && { phase }) } }
  }
  if (isGoogleTarget(endpointType, providerOptionsKey)) {
    const ns = providerOptionsKey === 'vertex' ? 'vertex' : 'google'
    return { [ns]: { thoughtSignature: signature } }
  }
  return undefined
}

function buildThinkingProviderOptions(
  part: ThinkingContent,
  endpointType: EndpointType | undefined,
  providerOptionsKey: string
): ProviderOptions | undefined {
  const signature = part.thinkingSignature
  if (signature === undefined) return undefined

  const parsed = parseJsonSignature(signature)
  if (parsed?.cherryCodec === 'openrouter-reasoning') {
    return providerOptionsKey === 'openrouter'
      ? { openrouter: { reasoning_details: parsed.details as ProviderOptions[string][string] } }
      : undefined
  }
  if (parsed?.cherryCodec === 'responses-reasoning') {
    if (endpointType !== ENDPOINT_TYPE.OPENAI_RESPONSES) return undefined
    const itemId = typeof parsed.itemId === 'string' ? parsed.itemId : undefined
    const encryptedContent = typeof parsed.encryptedContent === 'string' ? parsed.encryptedContent : undefined
    if (itemId === undefined && encryptedContent === undefined) return undefined
    return {
      [providerOptionsKey]: {
        ...(itemId !== undefined && { itemId }),
        ...(encryptedContent !== undefined && { reasoningEncryptedContent: encryptedContent })
      }
    }
  }

  if (endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES && parsed && typeof parsed.id === 'string') {
    const encrypted = typeof parsed.encrypted_content === 'string' ? parsed.encrypted_content : undefined
    return {
      [providerOptionsKey]: {
        itemId: parsed.id,
        ...(encrypted !== undefined && { reasoningEncryptedContent: encrypted })
      }
    }
  }

  if (isGoogleTarget(endpointType, providerOptionsKey)) {
    const ns = providerOptionsKey === 'vertex' ? 'vertex' : 'google'
    return { [ns]: { thoughtSignature: signature } }
  }

  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES || providerOptionsKey === 'bedrock') {
    const ns = providerOptionsKey === 'bedrock' ? 'bedrock' : 'anthropic'
    if (part.redacted) return { [ns]: { redactedData: signature } }
    return { [ns]: { signature } }
  }
  return undefined
}

function buildToolCallProviderOptions(
  part: ToolCall,
  sameRoute: boolean,
  endpointType: EndpointType | undefined,
  providerOptionsKey: string
): ProviderOptions | undefined {
  if (!sameRoute) {
    return isGoogleTarget(endpointType, providerOptionsKey)
      ? { cherry: { omitGeminiThoughtSignature: true } }
      : undefined
  }
  if (!part.thoughtSignature) return undefined
  const parsed = parseJsonSignature(part.thoughtSignature)
  if (parsed?.cherryCodec === 'openrouter-reasoning') {
    return providerOptionsKey === 'openrouter'
      ? { openrouter: { reasoning_details: parsed.details as ProviderOptions[string][string] } }
      : undefined
  }
  if (isGoogleTarget(endpointType, providerOptionsKey)) {
    const ns = providerOptionsKey === 'vertex' ? 'vertex' : 'google'
    return { [ns]: { thoughtSignature: part.thoughtSignature } }
  }
  return undefined
}

function sanitizePiContentParts(content: (TextContent | ImageContent)[]) {
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text' as const, text: sanitizeNullBytes(part.text) }
      : { type: 'image' as const, image: part.data, mediaType: part.mimeType }
  )
}

function isSameRouteMessage(message: ReplayAssistantMessage, model: PiModel<Api>, routeId: string): boolean {
  if (message.cherryReplayRouteId !== undefined) {
    return message.cherryReplayRouteId === routeId
  }
  return message.provider === model.provider && message.model === model.id && message.api === model.api
}

function convertAssistantMessage(
  message: ReplayAssistantMessage,
  model: PiModel<Api>,
  routeId: string,
  endpointType: EndpointType | undefined,
  providerOptionsKey: string
): ModelMessage | undefined {
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined
  const sameRoute = isSameRouteMessage(message, model, routeId)
  const parts: Array<
    | { type: 'text'; text: string; providerOptions?: ProviderOptions }
    | { type: 'reasoning'; text: string; providerOptions?: ProviderOptions }
    | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown; providerOptions?: ProviderOptions }
  > = []

  for (const part of message.content) {
    if (part.type === 'text') {
      if (part.text.length === 0 && !(sameRoute && part.textSignature)) continue
      const providerOptions =
        sameRoute && part.textSignature
          ? buildTextProviderOptions(part.textSignature, endpointType, providerOptionsKey)
          : undefined
      parts.push({
        type: 'text',
        text: part.textSignature !== undefined ? part.text : sanitizeNullBytes(part.text),
        ...(providerOptions && { providerOptions })
      })
      continue
    }

    if (part.type === 'thinking') {
      if (!sameRoute) continue
      if (part.redacted && part.thinkingSignature !== undefined) {
        const providerOptions = buildThinkingProviderOptions(part, endpointType, providerOptionsKey)
        if (providerOptions) parts.push({ type: 'reasoning', text: '', providerOptions })
        continue
      }
      if (typeof part.thinkingSignature === 'string') {
        const providerOptions = buildThinkingProviderOptions(part, endpointType, providerOptionsKey)
        parts.push({
          type: 'reasoning',
          text: part.thinking,
          ...(providerOptions && { providerOptions })
        })
        continue
      }
      if (part.thinking.length > 0) {
        parts.push({ type: 'reasoning', text: part.thinking })
      }
      continue
    }

    if (part.type === 'toolCall') {
      const providerOptions = buildToolCallProviderOptions(part, sameRoute, endpointType, providerOptionsKey)
      parts.push({
        type: 'tool-call',
        toolCallId: part.id,
        toolName: part.name,
        input: part.arguments,
        ...(providerOptions && { providerOptions })
      })
    }
  }

  if (parts.length === 0) return undefined
  return { role: 'assistant', content: parts }
}

function convertToolResultPart(message: ToolResultMessage) {
  const hasImage = message.content.some((part) => part.type === 'image')
  if (hasImage) {
    return {
      type: 'tool-result' as const,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      output: {
        type: 'content' as const,
        value: message.content.map((part) =>
          part.type === 'text'
            ? { type: 'text' as const, text: sanitizeNullBytes(part.text) }
            : { type: 'image-data' as const, data: part.data, mediaType: part.mimeType }
        )
      }
    }
  }
  const text = message.content
    .flatMap((part) => (part.type === 'text' ? [sanitizeNullBytes(part.text)] : []))
    .join('\n')
  return {
    type: 'tool-result' as const,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    output: message.isError ? { type: 'error-text' as const, value: text } : { type: 'text' as const, value: text }
  }
}

function convertPiTools(piTools: PiTool[]): ToolSet | undefined {
  if (piTools.length === 0) return undefined
  const out: ToolSet = {}
  for (const item of piTools) {
    out[item.name] = tool({
      description: item.description,
      inputSchema: jsonSchema(cloneJsonSchema(item.parameters))
    })
  }
  return out
}

/**
 * Convert a normalized Pi `TranscriptContext` and target route metadata into a
 * single-step AI SDK `{ system, messages, tools }` request payload.
 */
export function piContextToAiSdkRequest(
  piAi: Pick<
    PiAiModule,
    'resolveTranscript' | 'getCurrentTools' | 'getSystemMessageText' | 'renderSystemMessageUpdate'
  >,
  context: TranscriptContext | Context,
  options: {
    model: PiModel<Api>
    routeId: string
    endpointType: EndpointType | undefined
    adapter: AppProviderId
    providerOptionsKey: string
    normalizeContext?: PiAiModule['normalizeContext']
  }
): { system?: string; messages: ModelMessage[]; tools?: ToolSet } {
  const hasRawContextFields = 'systemPrompt' in context || 'tools' in context
  const normalized =
    hasRawContextFields && options.normalizeContext ? options.normalizeContext(context) : (context as TranscriptContext)
  const resolved = piAi.resolveTranscript(normalized, keepsSystemMessagesInPlace(options.endpointType, options.adapter))
  const piTools = piAi.getCurrentTools(resolved.messages)
  const tools = convertPiTools(piTools)

  let system: string | undefined
  const messages: ModelMessage[] = []
  let pendingToolResults: ReturnType<typeof convertToolResultPart>[] = []

  const flushToolResults = () => {
    if (pendingToolResults.length === 0) return
    messages.push({ role: 'tool', content: pendingToolResults })
    pendingToolResults = []
  }

  for (let index = 0; index < resolved.messages.length; index++) {
    const message = resolved.messages[index]
    if (message.role === 'toolResult') {
      pendingToolResults.push(convertToolResultPart(message))
      continue
    }
    flushToolResults()

    if (message.role === 'system') {
      if (index === 0) {
        const rendered = sanitizeNullBytes(piAi.getSystemMessageText(message))
        if (rendered.length > 0) system = rendered
      } else {
        const rendered = sanitizeNullBytes(piAi.renderSystemMessageUpdate(message))
        if (rendered.length > 0) messages.push({ role: 'system', content: rendered })
      }
      continue
    }

    if (message.role === 'user') {
      messages.push({
        role: 'user',
        content:
          typeof message.content === 'string'
            ? sanitizeNullBytes(message.content)
            : sanitizePiContentParts(message.content)
      })
      continue
    }

    if (message.role === 'assistant') {
      const converted = convertAssistantMessage(
        message,
        options.model,
        options.routeId,
        options.endpointType,
        options.providerOptionsKey
      )
      if (converted) messages.push(converted)
    }
  }
  flushToolResults()

  return {
    ...(system !== undefined && { system }),
    messages,
    ...(tools && { tools })
  }
}

export interface PipeAiSdkFullStreamOptions {
  model: PiModel<Api>
  routeId: string
  requiresPlainToolReasoning: boolean
  providerOptionsKey: string
  signal?: AbortSignal
  onStreamError?: (cause: unknown) => void
  onTransportFailure?: (failure: RecoverableModelTransportFailure, errorMessage: AssistantMessage) => void
  onErrorBeforeEnd?: (errorMessage: AssistantMessage) => void
}

/**
 * Pipe raw AI SDK `fullStream` parts directly into a Pi `AssistantMessageEventStream`
 * with zero UIMessage/HTTP round-trips, preserving streaming tool-call deltas,
 * provider signatures, usage breakdown, and recoverable transport errors.
 */
export async function pipeAiSdkFullStreamToPi(
  piAi: Pick<PiAiModule, 'ToolCallArgumentsStream'>,
  fullStream: AsyncIterable<TextStreamPart<ToolSet>>,
  output: AssistantMessageEventStream,
  options: PipeAiSdkFullStreamOptions
): Promise<AssistantMessage> {
  const {
    model,
    routeId,
    requiresPlainToolReasoning,
    providerOptionsKey,
    signal,
    onStreamError,
    onTransportFailure,
    onErrorBeforeEnd
  } = options
  const partial: ReplayAssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroPiUsage(),
    stopReason: 'stop',
    timestamp: Date.now()
  }

  let started = false
  let doneStopReason: Extract<StopReason, 'stop' | 'length' | 'toolUse' | 'deferred'> = 'stop'
  let terminalErrorReason: { finishReason: 'content-filter' | 'error'; rawFinishReason?: string } | undefined
  let sawStepFinish = false

  const textBlocks = new Map<string, number>()
  const thinkingBlocks = new Map<string, number>()
  const toolBlocks = new Map<
    string,
    {
      index: number
      argsStream: InstanceType<PiAiModule['ToolCallArgumentsStream']>
      ended: boolean
    }
  >()

  const ensureStarted = () => {
    if (started) return
    started = true
    output.push({ type: 'start', partial })
  }

  const openTextBlock = (id: string, metadata?: ProviderMetadata) => {
    const existing = textBlocks.get(id)
    if (existing !== undefined) return existing
    ensureStarted()
    const index = partial.content.length
    const sig = extractTextSignature(metadata, providerOptionsKey)
    const block: TextContent = { type: 'text', text: '', ...(sig !== undefined && { textSignature: sig }) }
    partial.content.push(block)
    textBlocks.set(id, index)
    output.push({ type: 'text_start', contentIndex: index, partial })
    return index
  }

  const applyTextMeta = (index: number, metadata?: ProviderMetadata) => {
    const sig = extractTextSignature(metadata, providerOptionsKey)
    if (sig !== undefined) (partial.content[index] as TextContent).textSignature = sig
  }

  const openThinkingBlock = (id: string, metadata?: ProviderMetadata) => {
    const existing = thinkingBlocks.get(id)
    if (existing !== undefined) return existing
    ensureStarted()
    const index = partial.content.length
    const sig = extractThinkingSignature(metadata, providerOptionsKey)
    const block: ThinkingContent = {
      type: 'thinking',
      thinking: '',
      ...(sig !== undefined && { thinkingSignature: sig.signature }),
      ...(sig?.redacted && { redacted: true })
    }
    partial.content.push(block)
    thinkingBlocks.set(id, index)
    output.push({ type: 'thinking_start', contentIndex: index, partial })
    return index
  }

  const applyThinkingMeta = (index: number, metadata?: ProviderMetadata) => {
    const sig = extractThinkingSignature(metadata, providerOptionsKey)
    if (sig === undefined) return
    const block = partial.content[index] as ThinkingContent
    block.thinkingSignature = sig.signature
    if (sig.redacted) block.redacted = true
  }

  const openToolBlock = (id: string, toolName: string, metadata?: ProviderMetadata) => {
    const existing = toolBlocks.get(id)
    if (existing) return existing
    ensureStarted()
    const index = partial.content.length
    const thoughtSignature = extractToolThoughtSignature(metadata, providerOptionsKey)
    const block: ToolCall = {
      type: 'toolCall',
      id,
      name: toolName,
      arguments: {},
      ...(thoughtSignature !== undefined && { thoughtSignature })
    }
    partial.content.push(block)
    const entry = {
      index,
      argsStream: new piAi.ToolCallArgumentsStream(),
      ended: false
    }
    toolBlocks.set(id, entry)
    output.push({ type: 'toolcall_start', contentIndex: index, partial })
    return entry
  }

  const applyToolMeta = (index: number, metadata?: ProviderMetadata) => {
    const thoughtSignature = extractToolThoughtSignature(metadata, providerOptionsKey)
    if (thoughtSignature !== undefined) {
      ;(partial.content[index] as ToolCall).thoughtSignature = thoughtSignature
    }
  }

  try {
    for await (const part of fullStream) {
      signal?.throwIfAborted()
      switch (part.type) {
        case 'start':
          ensureStarted()
          break

        case 'text-start':
          openTextBlock(part.id, part.providerMetadata)
          break

        case 'text-delta': {
          const index = openTextBlock(part.id, part.providerMetadata)
          applyTextMeta(index, part.providerMetadata)
          if (part.text.length > 0) {
            const block = partial.content[index] as TextContent
            block.text += part.text
            output.push({ type: 'text_delta', contentIndex: index, delta: part.text, partial })
          }
          break
        }

        case 'text-end': {
          const index = textBlocks.get(part.id)
          if (index !== undefined) {
            applyTextMeta(index, part.providerMetadata)
            const block = partial.content[index] as TextContent
            textBlocks.delete(part.id)
            output.push({ type: 'text_end', contentIndex: index, content: block.text, partial })
          }
          break
        }

        case 'reasoning-start':
          openThinkingBlock(part.id, part.providerMetadata)
          break

        case 'reasoning-delta': {
          const index = openThinkingBlock(part.id, part.providerMetadata)
          applyThinkingMeta(index, part.providerMetadata)
          if (part.text.length > 0) {
            const block = partial.content[index] as ThinkingContent
            block.thinking += part.text
            output.push({ type: 'thinking_delta', contentIndex: index, delta: part.text, partial })
          }
          break
        }

        case 'reasoning-end': {
          const index = thinkingBlocks.get(part.id)
          if (index !== undefined) {
            applyThinkingMeta(index, part.providerMetadata)
            const block = partial.content[index] as ThinkingContent
            thinkingBlocks.delete(part.id)
            output.push({ type: 'thinking_end', contentIndex: index, content: block.thinking, partial })
          }
          break
        }

        case 'tool-input-start':
          openToolBlock(part.id, part.toolName, part.providerMetadata)
          break

        case 'tool-input-delta': {
          const entry = toolBlocks.get(part.id)
          if (entry) {
            applyToolMeta(entry.index, part.providerMetadata)
            const block = partial.content[entry.index] as ToolCall
            block.arguments = entry.argsStream.append(part.delta)
            output.push({ type: 'toolcall_delta', contentIndex: entry.index, delta: part.delta, partial })
          }
          break
        }

        case 'tool-input-end': {
          const entry = toolBlocks.get(part.id)
          if (entry) applyToolMeta(entry.index, part.providerMetadata)
          break
        }

        case 'tool-call': {
          const existing = toolBlocks.get(part.toolCallId)
          if (existing) {
            applyToolMeta(existing.index, part.providerMetadata)
            const block = partial.content[existing.index] as ToolCall
            const streamed = existing.argsStream.text.length > 0 ? existing.argsStream.finish() : undefined
            const invalidError =
              'invalid' in part && part.invalid
                ? 'error' in part && part.error instanceof Error
                  ? part.error.message
                  : typeof ('error' in part ? part.error : undefined) === 'string'
                    ? String((part as { error: unknown }).error)
                    : 'Invalid tool call arguments'
                : undefined
            if (invalidError) {
              block.arguments = streamed?.arguments ?? {}
              block.argumentsError = streamed?.argumentsError ?? invalidError
            } else if (streamed?.argumentsError) {
              block.arguments = streamed.arguments
              block.argumentsError = streamed.argumentsError
            } else if (isPlainObject(part.input)) {
              block.arguments = part.input as JsonObject
            } else if (streamed) {
              block.arguments = streamed.arguments
            }
            existing.ended = true
            toolBlocks.delete(part.toolCallId)
            output.push({ type: 'toolcall_end', contentIndex: existing.index, toolCall: block, partial })
          } else {
            const entry = openToolBlock(part.toolCallId, part.toolName, part.providerMetadata)
            const block = partial.content[entry.index] as ToolCall
            if ('invalid' in part && part.invalid) {
              block.arguments = {}
              block.argumentsError =
                'error' in part && part.error instanceof Error ? part.error.message : 'Invalid tool call arguments'
            } else if (isPlainObject(part.input)) {
              block.arguments = part.input as JsonObject
            }
            entry.ended = true
            toolBlocks.delete(part.toolCallId)
            output.push({ type: 'toolcall_end', contentIndex: entry.index, toolCall: block, partial })
          }
          break
        }

        case 'source': {
          ensureStarted()
          const source: ReplayAssistantSource =
            part.sourceType === 'url'
              ? {
                  sourceType: 'url',
                  id: part.id,
                  url: part.url,
                  ...(part.title !== undefined && { title: part.title })
                }
              : {
                  sourceType: 'document',
                  id: part.id,
                  mediaType: part.mediaType,
                  title: part.title,
                  ...(part.filename !== undefined && { filename: part.filename })
                }
          ;(partial.cherrySources ??= []).push(source)
          break
        }

        case 'file': {
          ensureStarted()
          if (part.file?.base64 && part.file?.mediaType) {
            const generatedFile: ReplayAssistantFile = {
              mediaType: part.file.mediaType,
              base64: part.file.base64
            }
            ;(partial.cherryFiles ??= []).push(generatedFile)
          }
          break
        }

        case 'finish-step':
          sawStepFinish = true
          if (part.response.id) partial.responseId = part.response.id
          if (part.response.modelId) partial.responseModel = part.response.modelId
          partial.usage = mapAiSdkUsageToPi(part.usage)
          if (part.rawFinishReason !== undefined) partial.rawStopReason = part.rawFinishReason
          if (part.finishReason === 'content-filter' || part.finishReason === 'error') {
            terminalErrorReason = { finishReason: part.finishReason, rawFinishReason: part.rawFinishReason }
          } else {
            terminalErrorReason = undefined
            doneStopReason = mapFinishReasonToPiStopReason(part.finishReason)
            partial.stopReason = doneStopReason
          }
          break

        case 'finish':
          if (!sawStepFinish) {
            partial.usage = mapAiSdkUsageToPi(part.totalUsage)
            if (part.rawFinishReason !== undefined) partial.rawStopReason = part.rawFinishReason
            if (part.finishReason === 'content-filter' || part.finishReason === 'error') {
              terminalErrorReason = { finishReason: part.finishReason, rawFinishReason: part.rawFinishReason }
            } else {
              terminalErrorReason = undefined
              doneStopReason = mapFinishReasonToPiStopReason(part.finishReason)
              partial.stopReason = doneStopReason
            }
          }
          break

        case 'error':
          throw part.error

        case 'abort':
          throw signal?.reason ?? new DOMException('Model call aborted', 'AbortError')
      }
    }

    for (const [id, index] of textBlocks) {
      textBlocks.delete(id)
      output.push({
        type: 'text_end',
        contentIndex: index,
        content: (partial.content[index] as TextContent).text,
        partial
      })
    }
    for (const [id, index] of thinkingBlocks) {
      thinkingBlocks.delete(id)
      output.push({
        type: 'thinking_end',
        contentIndex: index,
        content: (partial.content[index] as ThinkingContent).thinking,
        partial
      })
    }
    for (const [id, entry] of toolBlocks) {
      toolBlocks.delete(id)
      if (!entry.ended) {
        const block = partial.content[entry.index] as ToolCall
        if (entry.argsStream.text.length > 0) {
          const finished = entry.argsStream.finish()
          block.arguments = finished.arguments
          if (finished.argumentsError) block.argumentsError = finished.argumentsError
        }
        entry.ended = true
        output.push({ type: 'toolcall_end', contentIndex: entry.index, toolCall: block, partial })
      }
    }

    if (terminalErrorReason) {
      throw new Error(
        `Provider finish_reason: ${terminalErrorReason.rawFinishReason ?? terminalErrorReason.finishReason}`
      )
    }

    if (partial.content.some((part) => part.type === 'toolCall') && doneStopReason === 'stop') {
      doneStopReason = 'toolUse'
      partial.stopReason = 'toolUse'
    }

    partial.cherryReplayRouteId = routeId
    if (requiresPlainToolReasoning) partial.cherryRequiresToolReasoning = true
    ensureStarted()
    output.push({ type: 'done', reason: doneStopReason, message: partial })
    output.end(partial)
    return partial
  } catch (cause) {
    const reason: 'aborted' | 'error' = signal?.aborted ? 'aborted' : 'error'
    partial.stopReason = reason
    partial.errorMessage = cause instanceof Error ? cause.message : String(cause)
    if (reason === 'error') {
      // Only pre-content failures may trigger model failover; once content blocks exist on `partial`,
      // the producer may hit an error before the consumer drains buffered events.
      if (partial.content.length === 0) onStreamError?.(cause)
      const failure = recoverableModelTransportFailure(cause)
      if (failure) onTransportFailure?.(failure, partial)
      onErrorBeforeEnd?.(partial)
    }
    output.push({ type: 'error', reason, error: partial })
    output.end(partial)
    return partial
  }
}

export type PiAiSdkEvent = AssistantMessageEvent
export type PiAiSdkUsage = Usage
