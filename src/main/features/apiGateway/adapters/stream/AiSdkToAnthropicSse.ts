/**
 * AI SDK to Anthropic SSE Adapter
 *
 * Converts AI SDK's fullStream (TextStreamPart) events to Anthropic Messages API SSE format.
 * This enables any AI provider supported by AI SDK to be exposed via Anthropic-compatible API.
 *
 * Anthropic SSE Event Flow:
 * 1. message_start - Initial message with metadata
 * 2. content_block_start - Begin a content block (text, tool_use, thinking)
 * 3. content_block_delta - Incremental content updates
 * 4. content_block_stop - End a content block
 * 5. message_delta - Updates to overall message (stop_reason, usage)
 * 6. message_stop - Stream complete
 *
 * @see https://docs.anthropic.com/en/api/messages-streaming
 */

import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type {
  ContentBlock,
  Message,
  MessageDeltaUsage,
  RawContentBlockDeltaEvent,
  RawContentBlockStartEvent,
  RawContentBlockStopEvent,
  RawMessageStartEvent,
  RawMessageStopEvent,
  RawMessageStreamEvent,
  RedactedThinkingBlock,
  SignatureDelta,
  StopReason,
  TextBlock,
  TextDelta,
  ThinkingBlock,
  ThinkingDelta,
  ToolUseBlock,
  Usage
} from '@anthropic-ai/sdk/resources/messages'
import type { FinishReason, UIMessageChunk } from 'ai'

import { loggerService } from '@logger'

import { googleReasoningCache, openRouterReasoningCache } from '../../reasoningCache'
import type { GatewayUsageMetadata, StreamAdapterOptions } from '../interfaces'
import { BaseStreamAdapter, remainingToolArguments } from './BaseStreamAdapter'

const logger = loggerService.withContext('AiSdkToAnthropicSse')

/**
 * Newer `@anthropic-ai/sdk` requires fields the gateway has no real source for
 * (cache TTL breakdown, inference geo, service tier, code-execution container,
 * tool caller). The gateway forwards models the client invokes, so these are
 * always client-side null; supply the SDK-required defaults to satisfy the type
 * while keeping the emitted SSE shapes otherwise unchanged.
 */
const NULL_CACHE_CREATION = null
const NULL_INFERENCE_GEO = null
const NULL_SERVICE_TIER = null
const NULL_CONTAINER = null
const NATIVE_ANTHROPIC_STOP_REASONS: ReadonlySet<string> = new Set([
  'pause_turn',
  'compaction',
  'model_context_window_exceeded',
  'refusal',
  'stop_sequence'
])

/**
 * Adapter that converts AI SDK fullStream events to Anthropic SSE events
 *
 * Uses TransformStream for composable stream processing:
 * ```
 * const adapter = new AiSdkToAnthropicSse({ model: 'claude-3' })
 * const outputStream = adapter.transform(aiSdkStream)
 * ```
 */
export class AiSdkToAnthropicSse extends BaseStreamAdapter<RawMessageStreamEvent> {
  private readonly toClientToolName?: (toolName: string) => string
  private readonly captureReplay?: StreamAdapterOptions['captureReplay']
  /** Split cache writes from the cache-inclusive input total for Anthropic usage. */
  private cacheWriteTokens?: number
  private rawFinishReason?: string
  private stopSequence: string | null = null

  constructor(options: StreamAdapterOptions) {
    super(options)
    this.toClientToolName = options.toClientToolName
    this.captureReplay = options.captureReplay
  }

  /**
   * Emit the initial message_start event
   */
  protected emitMessageStart(): void {
    if (this.state.hasEmittedMessageStart) return

    this.state.hasEmittedMessageStart = true

    const usage: Usage = {
      input_tokens: this.state.inputTokens,
      output_tokens: 0,
      output_tokens_details: null,
      cache_creation: NULL_CACHE_CREATION,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      inference_geo: NULL_INFERENCE_GEO,
      server_tool_use: null,
      service_tier: NULL_SERVICE_TIER
    }

    const message: Message = {
      id: this.state.messageId,
      type: 'message',
      role: 'assistant',
      content: [],
      container: NULL_CONTAINER,
      diagnostics: null,
      model: this.state.model,
      stop_details: null,
      stop_reason: null,
      stop_sequence: null,
      usage
    }

    const event: RawMessageStartEvent = {
      type: 'message_start',
      message
    }

    this.emit(event)
  }

  /**
   * Process a single UIMessageChunk and emit corresponding Anthropic events
   */
  protected processChunk(chunk: UIMessageChunk): void {
    // Log only the chunk type — full payloads can carry prompt/tool/reasoning content.
    logger.silly('AiSdkToAnthropicSse - Processing chunk', { type: chunk.type })
    switch (chunk.type) {
      // === Text Events ===
      case 'text-start':
        this.startTextBlock()
        this.captureReplayMetadata(this.state.textBlockIndex, chunk.providerMetadata)
        break

      case 'text-delta':
        this.emitTextDelta(chunk.delta || '')
        this.captureReplayMetadata(this.state.textBlockIndex, chunk.providerMetadata)
        break

      case 'text-end':
        this.captureReplayMetadata(this.state.textBlockIndex, chunk.providerMetadata)
        this.stopTextBlock()
        break

      // === Reasoning/Thinking Events ===
      case 'reasoning-start': {
        const redactedData = chunk.providerMetadata?.anthropic?.redactedData
        this.startThinkingBlock(chunk.id, typeof redactedData === 'string' ? redactedData : undefined)
        this.captureReplayMetadata(this.state.thinkingBlocks.get(chunk.id), chunk.providerMetadata)
        break
      }

      case 'reasoning-delta':
        // @ai-sdk/anthropic delivers the signature on an empty-delta chunk's metadata.
        this.captureThinkingSignature(chunk.id, chunk.providerMetadata)
        this.emitThinkingDelta(chunk.delta || '', chunk.id)
        this.captureReplayMetadata(this.state.thinkingBlocks.get(chunk.id), chunk.providerMetadata)
        break

      case 'reasoning-end':
        this.captureThinkingSignature(chunk.id, chunk.providerMetadata)
        this.captureReplayMetadata(this.state.thinkingBlocks.get(chunk.id), chunk.providerMetadata)
        this.stopThinkingBlock(chunk.id)
        break

      // === Tool Events ===
      // Client runtimes validate object arguments and feed tool errors back to the model.
      // Preserve provider signatures for the next native turn.
      case 'tool-input-start':
        this.startToolCall(chunk.toolCallId, chunk.toolName)
        break

      case 'tool-input-delta':
        this.appendToolArguments(chunk.toolCallId, chunk.inputTextDelta)
        break

      case 'tool-input-error':
      case 'tool-input-available': {
        const meta = chunk.providerMetadata
        const thoughtSignature = meta?.google?.thoughtSignature
        if (!this.captureReplay && typeof thoughtSignature === 'string') {
          googleReasoningCache.set(`google-${chunk.toolCallId}`, thoughtSignature)
        }
        const reasoningDetails = meta?.openrouter?.reasoning_details
        if (!this.captureReplay && Array.isArray(reasoningDetails)) {
          openRouterReasoningCache.set(`openrouter-${chunk.toolCallId}`, reasoningDetails)
        }
        this.handleToolCall({
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          args: chunk.input,
          allowRawString: chunk.type === 'tool-input-error'
        })
        this.captureReplayMetadata(this.state.toolBlocks.get(chunk.toolCallId), chunk.providerMetadata)
        break
      }

      case 'tool-output-available':
        // Client-executed tool results are not part of the model's output stream.
        break

      case 'finish':
        if (this.captureReplay) {
          try {
            const blocks = this.buildNonStreamingResponse().content
            this.captureReplay(
              blocks.map((block, index) => ({ block, metadata: this.state.blocks.get(index)?.providerMetadata }))
            )
          } catch {
            // Malformed tool arguments cannot be replayed as a JSON object.
          }
        }
        this.handleFinish(chunk)
        break

      case 'message-metadata':
        this.applyUsageMetadata(chunk.messageMetadata as GatewayUsageMetadata | undefined)
        break

      case 'error':
        throw new Error(chunk.errorText)

      default:
        // start / start-step / finish-step /
        // source-url / file / abort — no Anthropic SSE equivalent, ignore safely.
        break
    }
  }

  private captureReplayMetadata(index: number | null | undefined, metadata: SharedV3ProviderMetadata | undefined) {
    if (!this.captureReplay || index == null || !metadata) return
    const block = this.state.blocks.get(index)
    if (!block) return
    block.providerMetadata ??= {}
    for (const [key, options] of Object.entries(metadata)) {
      block.providerMetadata[key] = { ...block.providerMetadata[key], ...options }
    }
  }

  /** Track cumulative usage from the `message-metadata` projection. */
  private applyUsageMetadata(metadata: GatewayUsageMetadata | undefined): void {
    if (!metadata) return
    if (typeof metadata.rawFinishReason === 'string' && NATIVE_ANTHROPIC_STOP_REASONS.has(metadata.rawFinishReason)) {
      this.rawFinishReason = metadata.rawFinishReason
    }
    const stopSequence = metadata.providerMetadata?.anthropic?.stopSequence
    if (metadata.rawFinishReason === 'stop_sequence' && typeof stopSequence === 'string') {
      this.stopSequence = stopSequence
    }
    if (metadata.stats?.inputTokens !== undefined) this.state.inputTokens = metadata.stats.inputTokens
    if (metadata.stats?.outputTokens !== undefined) this.state.outputTokens = metadata.stats.outputTokens
    if (metadata.stats?.inputTokenDetails?.cacheReadTokens !== undefined) {
      this.state.cacheReadTokens = metadata.stats.inputTokenDetails.cacheReadTokens
    }
    if (metadata.stats?.outputTokenDetails?.reasoningTokens !== undefined) {
      this.state.reasoningTokens = metadata.stats.outputTokenDetails.reasoningTokens
    }
    if (metadata.stats?.inputTokenDetails?.cacheWriteTokens !== undefined) {
      this.cacheWriteTokens = metadata.stats.inputTokenDetails.cacheWriteTokens
    }
  }

  /**
   * Split the cache-inclusive projected input total into the Anthropic usage
   * shape. The projection's `inputTokens` follows the AI SDK v6 semantic of
   * TOTAL input (cache reads and writes included), while Anthropic clients
   * expect `input_tokens` to be the uncached portion with cache reads/writes
   * reported separately (billed input = input + cache_creation + cache_read).
   * Without a projected breakdown there is nothing to split, so the total is
   * reported as-is and the cache buckets keep their SDK defaults.
   */
  private splitAnthropicInputUsage(): {
    inputTokens: number
    cacheCreationInputTokens: number
    cacheReadInputTokens: number | null
  } {
    const cacheRead = this.state.cacheReadTokens
    const cacheWrite = this.cacheWriteTokens
    if (cacheRead === undefined && cacheWrite === undefined) {
      return { inputTokens: this.state.inputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens: null }
    }

    const cacheCreationInputTokens = cacheWrite ?? 0
    const cacheReadInputTokens = cacheRead ?? 0
    const inputTokens = Math.max(0, this.state.inputTokens - cacheCreationInputTokens - cacheReadInputTokens)
    return { inputTokens, cacheCreationInputTokens, cacheReadInputTokens }
  }

  private startTextBlock(): void {
    if (this.state.textBlockIndex !== null) return

    const index = this.allocateBlockIndex()
    this.state.textBlockIndex = index
    this.state.blocks.set(index, {
      type: 'text',
      index,
      started: true,
      content: ''
    })

    const contentBlock: TextBlock = {
      type: 'text',
      text: '',
      citations: null
    }

    const event: RawContentBlockStartEvent = {
      type: 'content_block_start',
      index,
      content_block: contentBlock
    }

    this.emit(event)
  }

  private emitTextDelta(text: string): void {
    if (!text) return

    if (this.state.textBlockIndex === null) {
      this.startTextBlock()
    }

    const index = this.state.textBlockIndex!
    const block = this.state.blocks.get(index)
    if (block) {
      block.content += text
    }

    const delta: TextDelta = {
      type: 'text_delta',
      text
    }

    const event: RawContentBlockDeltaEvent = {
      type: 'content_block_delta',
      index,
      delta
    }

    this.emit(event)
  }

  private stopTextBlock(): void {
    if (this.state.textBlockIndex === null) return

    const index = this.state.textBlockIndex

    const event: RawContentBlockStopEvent = {
      type: 'content_block_stop',
      index
    }

    this.emit(event)
    this.state.textBlockIndex = null
  }

  private startThinkingBlock(reasoningId: string, redactedData?: string): void {
    if (this.state.thinkingBlocks.has(reasoningId)) return

    const index = this.allocateBlockIndex()
    this.state.thinkingBlocks.set(reasoningId, index)
    this.state.currentThinkingId = reasoningId
    this.state.blocks.set(index, {
      type: redactedData === undefined ? 'thinking' : 'redacted_thinking',
      index,
      started: true,
      content: redactedData ?? ''
    })

    const contentBlock: ThinkingBlock | RedactedThinkingBlock =
      redactedData === undefined
        ? { type: 'thinking', thinking: '', signature: '' }
        : { type: 'redacted_thinking', data: redactedData }

    const event: RawContentBlockStartEvent = {
      type: 'content_block_start',
      index,
      content_block: contentBlock
    }

    this.emit(event)
  }

  private emitThinkingDelta(text: string, reasoningId?: string): void {
    if (!text) return

    const targetId = reasoningId || this.state.currentThinkingId
    if (!targetId) {
      const newId = `reasoning_${Date.now()}`
      this.startThinkingBlock(newId)
      return this.emitThinkingDelta(text, newId)
    }

    const index = this.state.thinkingBlocks.get(targetId)
    if (index === undefined) {
      this.startThinkingBlock(targetId)
      return this.emitThinkingDelta(text, targetId)
    }

    const block = this.state.blocks.get(index)
    if (block) {
      block.content += text
    }

    const delta: ThinkingDelta = {
      type: 'thinking_delta',
      thinking: text
    }

    const event: RawContentBlockDeltaEvent = {
      type: 'content_block_delta',
      index,
      delta
    }

    this.emit(event)
  }

  /** Store the upstream thinking signature so clients get a replayable block. */
  private captureThinkingSignature(reasoningId: string | undefined, providerMetadata: unknown): void {
    const signature = (providerMetadata as { anthropic?: { signature?: unknown } } | undefined)?.anthropic?.signature
    if (typeof signature !== 'string' || !signature) return

    const targetId = reasoningId || this.state.currentThinkingId
    if (!targetId) return
    const index = this.state.thinkingBlocks.get(targetId)
    if (index === undefined) return
    const block = this.state.blocks.get(index)
    if (block) block.signature = signature
  }

  private stopThinkingBlock(reasoningId?: string): void {
    const targetId = reasoningId || this.state.currentThinkingId
    if (!targetId) return

    const index = this.state.thinkingBlocks.get(targetId)
    if (index === undefined) return

    const signature = this.state.blocks.get(index)?.signature
    if (signature) {
      const delta: SignatureDelta = { type: 'signature_delta', signature }
      const deltaEvent: RawContentBlockDeltaEvent = { type: 'content_block_delta', index, delta }
      this.emit(deltaEvent)
    }

    const event: RawContentBlockStopEvent = {
      type: 'content_block_stop',
      index
    }

    this.emit(event)
    this.state.thinkingBlocks.delete(targetId)

    if (this.state.currentThinkingId === targetId) {
      const remaining = Array.from(this.state.thinkingBlocks.keys())
      this.state.currentThinkingId = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
  }

  private startToolCall(toolCallId: string, name: string): number {
    const known = this.state.toolBlocks.get(toolCallId)
    if (known !== undefined) return known
    const index = this.allocateBlockIndex()
    const toolName = this.toClientToolName?.(name) ?? name
    this.state.toolBlocks.set(toolCallId, index)
    this.state.blocks.set(index, { type: 'tool_use', index, started: true, content: '', toolId: toolCallId, toolName })
    this.emit({
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: toolCallId, name: toolName, input: {}, caller: { type: 'direct' } }
    })
    return index
  }

  private appendToolArguments(toolCallId: string, partialJson: string): void {
    const index = this.state.toolBlocks.get(toolCallId)
    if (index === undefined || !partialJson) return
    const block = this.state.blocks.get(index)!
    if (block.toolInput !== undefined) return
    block.content += partialJson
    this.emit({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: partialJson } })
  }

  private handleToolCall({
    toolCallId,
    toolName,
    args,
    allowRawString
  }: {
    toolCallId: string
    toolName: string
    args: unknown
    allowRawString: boolean
  }): void {
    const index = this.startToolCall(toolCallId, toolName)
    const block = this.state.blocks.get(index)!
    if (block.toolInput !== undefined) return
    this.appendToolArguments(toolCallId, remainingToolArguments(block.content, args, allowRawString))
    block.toolInput = block.content
    this.emit({ type: 'content_block_stop', index })
    this.state.stopReason = 'tool_use'
  }

  private handleFinish(chunk: { finishReason?: FinishReason; messageMetadata?: unknown }): void {
    // `finish` may also carry the final usage projection.
    this.applyUsageMetadata(chunk.messageMetadata as GatewayUsageMetadata | undefined)

    if (chunk.finishReason === 'stop' && (this.stopSequence !== null || this.rawFinishReason === 'stop_sequence')) {
      this.state.stopReason = 'stop_sequence'
      return
    }
    switch (chunk.finishReason) {
      case 'length':
        this.state.stopReason =
          this.rawFinishReason === 'model_context_window_exceeded' ? 'model_context_window_exceeded' : 'max_tokens'
        break
      case 'tool-calls':
        this.state.stopReason = 'tool_use'
        break
      case 'content-filter':
        this.state.stopReason = 'refusal'
        break
      case 'stop':
      case 'other':
      default:
        if (this.rawFinishReason && this.rawFinishReason !== 'stop_sequence') {
          this.state.stopReason = this.rawFinishReason
        } else if (this.rawFinishReason === 'stop_sequence' && chunk.finishReason !== 'stop') {
          this.state.stopReason = 'stop_sequence'
        } else {
          this.state.stopReason = this.state.stopReason === 'tool_use' ? 'tool_use' : 'end_turn'
        }
    }
  }

  /**
   * Finalize the stream and emit closing events
   */
  protected finalize(): void {
    // Close any open blocks
    if (this.state.textBlockIndex !== null) {
      this.stopTextBlock()
    }
    // Close all open thinking blocks
    for (const reasoningId of this.state.thinkingBlocks.keys()) {
      this.stopThinkingBlock(reasoningId)
    }
    // Close any open tool_use blocks (e.g. truncated mid-arguments by max_tokens)
    // without populating `toolInput`, so `buildNonStreamingResponse()` skips truncated JSON.
    for (const index of this.state.toolBlocks.values()) {
      const block = this.state.blocks.get(index)
      if (block?.type === 'tool_use' && block.toolInput === undefined) {
        this.emit({ type: 'content_block_stop', index })
      }
    }
    this.state.toolBlocks.clear()

    // Emit message_delta with final stop reason and usage
    const inputUsage = this.splitAnthropicInputUsage()
    const usage: MessageDeltaUsage = {
      output_tokens: this.state.outputTokens,
      output_tokens_details:
        this.state.reasoningTokens !== undefined ? { thinking_tokens: this.state.reasoningTokens } : null,
      input_tokens: inputUsage.inputTokens,
      // The usage projection carries cache reads/writes on `inputTokenDetails`
      // (split above); there is no breakdown when the runtime reports totals only.
      cache_creation_input_tokens: inputUsage.cacheCreationInputTokens,
      cache_read_input_tokens: inputUsage.cacheReadInputTokens,
      server_tool_use: null
    }

    const messageDeltaEvent: RawMessageStreamEvent = {
      type: 'message_delta',
      delta: {
        container: NULL_CONTAINER,
        stop_details: null,
        stop_reason: (this.state.stopReason as StopReason) || 'end_turn',
        stop_sequence: this.state.stopReason === 'stop_sequence' ? this.stopSequence : null
      },
      usage
    }

    this.emit(messageDeltaEvent)

    // Emit message_stop
    const messageStopEvent: RawMessageStopEvent = {
      type: 'message_stop'
    }

    this.emit(messageStopEvent)
  }

  /**
   * Build a complete Message object for non-streaming responses
   */
  buildNonStreamingResponse(): Message {
    const content: ContentBlock[] = []

    const sortedBlocks = Array.from(this.state.blocks.values()).sort((a, b) => a.index - b.index)

    for (const block of sortedBlocks) {
      switch (block.type) {
        case 'redacted_thinking':
          content.push({ type: 'redacted_thinking', data: block.content })
          break
        case 'text':
          content.push({
            type: 'text',
            text: block.content,
            citations: null
          })
          break
        case 'thinking':
          content.push({
            type: 'thinking',
            thinking: block.content,
            // Real signature when the upstream provided one; '' matches the empty
            // signature used when the block is opened.
            signature: block.signature ?? ''
          })
          break
        case 'tool_use': {
          if (block.toolInput === undefined) break
          let parsedInput: unknown
          try {
            parsedInput = JSON.parse(block.toolInput || '{}')
          } catch {
            throw new Error(`Invalid tool arguments for ${block.toolName}: expected an object`)
          }
          if (parsedInput === null || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
            throw new Error(`Invalid tool arguments for ${block.toolName}: expected an object`)
          }
          content.push({
            type: 'tool_use',
            id: block.toolId!,
            name: block.toolName!,
            input: parsedInput
          } as ToolUseBlock)
          break
        }
      }
    }

    const inputUsage = this.splitAnthropicInputUsage()

    return {
      id: this.state.messageId,
      type: 'message',
      role: 'assistant',
      content,
      container: NULL_CONTAINER,
      diagnostics: null,
      model: this.state.model,
      stop_details: null,
      stop_reason: (this.state.stopReason as StopReason) || 'end_turn',
      stop_sequence: this.state.stopReason === 'stop_sequence' ? this.stopSequence : null,
      usage: {
        input_tokens: inputUsage.inputTokens,
        output_tokens: this.state.outputTokens,
        output_tokens_details:
          this.state.reasoningTokens !== undefined ? { thinking_tokens: this.state.reasoningTokens } : null,
        cache_creation: NULL_CACHE_CREATION,
        cache_creation_input_tokens: inputUsage.cacheCreationInputTokens,
        cache_read_input_tokens: inputUsage.cacheReadInputTokens ?? 0,
        inference_geo: NULL_INFERENCE_GEO,
        server_tool_use: null,
        service_tier: NULL_SERVICE_TIER
      }
    }
  }
}

export default AiSdkToAnthropicSse
