/**
 * AI SDK to OpenAI Compatible SSE Adapter
 *
 * Converts AI SDK's fullStream (TextStreamPart) events to OpenAI-compatible Chat Completions API SSE format.
 * This enables any AI provider supported by AI SDK to be exposed via OpenAI-compatible API.
 *
 * Supports extended features used by OpenAI-compatible providers:
 * - reasoning_content: DeepSeek-style reasoning/thinking content
 * - Standard OpenAI fields: content, tool_calls, finish_reason, usage
 *
 * OpenAI SSE Event Flow:
 * 1. data: {chunk with role} - First chunk with assistant role
 * 2. data: {chunk with content/reasoning_content delta} - Incremental content updates
 * 3. data: {chunk with tool_calls} - Tool call deltas
 * 4. data: {chunk with finish_reason} - Final chunk with finish reason
 * 5. data: [DONE] - Stream complete
 *
 * @see https://platform.openai.com/docs/api-reference/chat/streaming
 */

import type { JSONValue } from '@ai-sdk/provider'
import type { FinishReason, UIMessageChunk } from 'ai'

import type OpenAI from '@cherrystudio/openai'
import { loggerService } from '@logger'

import type { GatewayUsageMetadata, StreamAdapterOptions } from '../interfaces'
import { BaseStreamAdapter, remainingToolArguments } from './BaseStreamAdapter'

const logger = loggerService.withContext('AiSdkToOpenAiSse')

/**
 * Use official OpenAI SDK types as base
 */
type ChatCompletionChunkBase = OpenAI.Chat.Completions.ChatCompletionChunk

type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion

/**
 * Extended delta type with reasoning_content support (DeepSeek-style)
 */
interface OpenAiCompatibleDelta {
  role?: 'assistant'
  content?: string | null
  reasoning_content?: string | null
  encrypted_content?: string
  reasoning_details?: JSONValue[]
  tool_calls?: ChatCompletionChunkBase['choices'][0]['delta']['tool_calls']
}

/**
 * Extended ChatCompletionChunk with reasoning_content support
 */
export interface OpenAiCompatibleChunk extends Omit<ChatCompletionChunkBase, 'choices'> {
  choices: Array<{
    index: number
    delta: OpenAiCompatibleDelta
    finish_reason: ChatCompletionChunkBase['choices'][0]['finish_reason']
    logprobs?: ChatCompletionChunkBase['choices'][0]['logprobs']
  }>
}

/**
 * Extended ChatCompletion message with reasoning_content support
 */
interface OpenAiCompatibleMessage extends OpenAI.Chat.Completions.ChatCompletionMessage {
  reasoning_content?: string | null
  encrypted_content?: string
  reasoning_details?: JSONValue[]
}

/**
 * Extended ChatCompletion with reasoning_content support
 */
export interface OpenAiCompatibleCompletion extends Omit<ChatCompletion, 'choices'> {
  choices: Array<{
    index: number
    message: OpenAiCompatibleMessage
    finish_reason: ChatCompletion['choices'][0]['finish_reason']
    logprobs: ChatCompletion['choices'][0]['logprobs']
  }>
}

/**
 * OpenAI finish reasons
 */
type OpenAiFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | null

/**
 * Tool call state for tracking incremental tool calls
 */
interface ToolCallState {
  index: number
  id: string
  name: string
  arguments: string
  completed: boolean
}

/**
 * Adapter that converts AI SDK fullStream events to OpenAI-compatible SSE events
 *
 * Uses TransformStream for composable stream processing:
 * ```
 * const adapter = new AiSdkToOpenAiSse({ model: 'gpt-4' })
 * const outputStream = adapter.transform(aiSdkStream)
 * ```
 */
export class AiSdkToOpenAiSse extends BaseStreamAdapter<OpenAiCompatibleChunk, OpenAiCompatibleCompletion> {
  private reasoningDetails?: JSONValue[]
  private encryptedContent?: string
  private createdTimestamp: number
  private readonly includeUsage: boolean
  private toolCalls: Map<string, ToolCallState> = new Map()
  private currentToolCallIndex = 0
  private finishReason: OpenAiFinishReason = null
  private reasoningContent = ''

  override getMessageId(): string {
    return `chatcmpl-${this.state.messageId}`
  }

  constructor(options: StreamAdapterOptions) {
    super(options)
    this.includeUsage = options.includeUsage === true
    this.createdTimestamp = Math.floor(Date.now() / 1000)
  }

  /**
   * Create a base chunk structure
   */
  private createBaseChunk(delta: OpenAiCompatibleDelta): OpenAiCompatibleChunk {
    return {
      id: this.getMessageId(),
      object: 'chat.completion.chunk',
      created: this.createdTimestamp,
      model: this.state.model,
      ...(this.includeUsage && { usage: null }),
      choices: [
        {
          index: 0,
          delta,
          finish_reason: null
        }
      ]
    }
  }

  /**
   * Emit the initial message start event (with role)
   */
  protected emitMessageStart(): void {
    if (this.state.hasEmittedMessageStart) return

    this.state.hasEmittedMessageStart = true

    // Emit initial chunk with role
    const chunk = this.createBaseChunk({ role: 'assistant' })
    this.emit(chunk)
  }

  /**
   * Process a single UIMessageChunk and emit corresponding OpenAI events
   */
  protected processChunk(chunk: UIMessageChunk): void {
    // Log only the chunk type — full payloads can carry prompt/tool/reasoning content.
    logger.silly('AiSdkToOpenAiSse - Processing chunk', { type: chunk.type })
    const metadata = 'providerMetadata' in chunk ? chunk.providerMetadata : undefined
    const details = metadata?.openrouter?.reasoning_details
    // OpenRouter repeats a cumulative snapshot on reasoning and tool events.
    if (Array.isArray(details)) this.reasoningDetails = details
    const encryptedContent = metadata?.openaiCompatible?.reasoningEncryptedContent
    if (typeof encryptedContent === 'string' && encryptedContent && encryptedContent !== this.encryptedContent) {
      this.encryptedContent = encryptedContent
      this.emit(this.createBaseChunk({ encrypted_content: encryptedContent }))
    }
    switch (chunk.type) {
      // === Text Events ===
      // OpenAI has no separate text-start/text-end; only deltas matter.
      case 'text-delta':
        this.emitContentDelta(chunk.delta || '')
        break

      // === Reasoning/Thinking Events ===
      // Support DeepSeek-style reasoning_content. No separate start/end events.
      case 'reasoning-delta':
        this.emitReasoningDelta(chunk.delta || '')
        break

      // === Tool Events ===
      case 'tool-input-start':
        this.startToolCall(chunk.toolCallId, chunk.toolName)
        break

      case 'tool-input-delta':
        this.appendToolArguments(chunk.toolCallId, chunk.inputTextDelta)
        break

      case 'tool-input-error':
      case 'tool-input-available':
        this.handleToolCall({
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          args: chunk.input
        })
        break

      case 'finish':
        this.handleFinish(chunk)
        break

      case 'message-metadata':
        // SAFETY: Gateway usage comes from the AI SDK observer's MessageStats projection; stream listeners erase its metadata type without changing the payload.
        this.applyUsageMetadata(chunk.messageMetadata as GatewayUsageMetadata | undefined)
        break

      case 'error':
        throw new Error(chunk.errorText)

      default:
        // start / start-step / finish-step / text-start / text-end /
        // reasoning-start / reasoning-end /
        // tool-output-available / source-url / file / abort — no OpenAI chunk.
        break
    }
  }

  /** Track cumulative usage from the `message-metadata` projection. */
  private applyUsageMetadata(metadata: GatewayUsageMetadata | undefined): void {
    if (!metadata) return

    if (metadata.stats?.inputTokens !== undefined) this.state.inputTokens = metadata.stats.inputTokens

    if (metadata.stats?.inputTokenDetails?.cacheReadTokens !== undefined) {
      this.state.cacheReadTokens = metadata.stats.inputTokenDetails.cacheReadTokens
    }

    if (metadata.stats?.outputTokens !== undefined) this.state.outputTokens = metadata.stats.outputTokens
    if (metadata.stats?.inputTokenDetails?.cacheWriteTokens !== undefined) {
      this.state.cacheWriteTokens = metadata.stats.inputTokenDetails.cacheWriteTokens
    }
    if (metadata.stats?.outputTokenDetails?.reasoningTokens !== undefined) {
      this.state.reasoningTokens = metadata.stats.outputTokenDetails.reasoningTokens
    }
  }

  private buildUsage(): NonNullable<ChatCompletion['usage']> {
    const usage: NonNullable<ChatCompletion['usage']> = {
      prompt_tokens: this.state.inputTokens,
      completion_tokens: this.state.outputTokens,
      total_tokens: this.state.inputTokens + this.state.outputTokens
    }
    if (this.state.cacheReadTokens !== undefined || this.state.cacheWriteTokens !== undefined) {
      const promptTokensDetails: NonNullable<NonNullable<ChatCompletion['usage']>['prompt_tokens_details']> & {
        cache_write_tokens?: number
      } = {}
      if (this.state.cacheReadTokens !== undefined) promptTokensDetails.cached_tokens = this.state.cacheReadTokens
      if (this.state.cacheWriteTokens !== undefined)
        promptTokensDetails.cache_write_tokens = this.state.cacheWriteTokens
      usage.prompt_tokens_details = promptTokensDetails
    }

    if (this.state.reasoningTokens !== undefined) {
      usage.completion_tokens_details = { reasoning_tokens: this.state.reasoningTokens }
    }

    return usage
  }

  private emitContentDelta(content: string): void {
    if (!content) return

    // Track content in state
    let textBlock = this.state.blocks.get(0)

    if (!textBlock) {
      textBlock = {
        type: 'text',
        index: 0,
        started: true,
        content: ''
      }
      this.state.blocks.set(0, textBlock)
    }

    textBlock.content += content

    const chunk = this.createBaseChunk({ content })
    this.emit(chunk)
  }

  private emitReasoningDelta(reasoningContent: string): void {
    if (!reasoningContent) return

    // Track reasoning content
    this.reasoningContent += reasoningContent

    // Also track in state blocks for non-streaming response
    let thinkingBlock = this.state.blocks.get(-1) // Use -1 for thinking block

    if (!thinkingBlock) {
      thinkingBlock = {
        type: 'thinking',
        index: -1,
        started: true,
        content: ''
      }
      this.state.blocks.set(-1, thinkingBlock)
    }

    thinkingBlock.content += reasoningContent

    // Emit chunk with reasoning_content (DeepSeek-style)
    const chunk = this.createBaseChunk({ reasoning_content: reasoningContent })
    this.emit(chunk)
  }

  private startToolCall(toolCallId: string, toolName: string, args = ''): ToolCallState {
    const known = this.toolCalls.get(toolCallId)
    if (known) return known
    const index = this.currentToolCallIndex++
    const call = { index, id: toolCallId, name: toolName, arguments: args, completed: false }
    this.toolCalls.set(toolCallId, call)
    this.emit(
      this.createBaseChunk({
        tool_calls: [{ index, id: toolCallId, type: 'function', function: { name: toolName, arguments: args } }]
      })
    )
    return call
  }

  private appendToolArguments(toolCallId: string, delta: string): void {
    const call = this.toolCalls.get(toolCallId)
    if (!call || call.completed || !delta) return
    call.arguments += delta
    this.emit(this.createBaseChunk({ tool_calls: [{ index: call.index, function: { arguments: delta } }] }))
  }

  private handleToolCall({
    toolCallId,
    toolName,
    args
  }: {
    toolCallId: string
    toolName: string
    args: unknown
  }): void {
    const call = this.toolCalls.get(toolCallId) ?? this.startToolCall(toolCallId, toolName, JSON.stringify(args ?? {}))
    if (call.completed) return
    this.appendToolArguments(toolCallId, remainingToolArguments(call.arguments, args))
    call.completed = true
    this.finishReason = 'tool_calls'
  }

  private handleFinish(chunk: { finishReason?: FinishReason; messageMetadata?: unknown }): void {
    // SAFETY: Gateway metadata is the observer-owned MessageStats projection or absent; the listener interface erases that type.
    this.applyUsageMetadata(chunk.messageMetadata as GatewayUsageMetadata | undefined)

    switch (chunk.finishReason) {
      case 'length':
        this.finishReason = 'length'
        break
      case 'tool-calls':
        this.finishReason = 'tool_calls'
        break
      case 'content-filter':
        this.finishReason = 'content_filter'
        break
      case 'stop':
      case 'other':
      default:
        this.finishReason = this.finishReason === 'tool_calls' ? 'tool_calls' : 'stop'
    }

    this.state.stopReason = this.finishReason
  }

  /**
   * Finalize the stream and emit closing events
   */
  protected finalize(): void {
    // Emit final chunk with finish_reason and usage
    const finalChunk: OpenAiCompatibleChunk = {
      id: this.getMessageId(),
      object: 'chat.completion.chunk',
      created: this.createdTimestamp,
      model: this.state.model,
      choices: [
        {
          index: 0,
          delta: this.reasoningDetails !== undefined ? { reasoning_details: this.reasoningDetails } : {},
          finish_reason: this.finishReason || 'stop'
        }
      ],
      ...(this.includeUsage && { usage: null })
    }

    this.emit(finalChunk)
    if (this.includeUsage) this.emit({ ...finalChunk, choices: [], usage: this.buildUsage() })
  }

  /**
   * Build a complete ChatCompletion object for non-streaming responses
   */
  buildNonStreamingResponse(): OpenAiCompatibleCompletion {
    // Collect text content
    let content: string | null = null
    const textBlock = this.state.blocks.get(0)

    if (textBlock && textBlock.type === 'text' && textBlock.content) {
      content = textBlock.content
    }

    // Collect reasoning content
    let reasoningContent: string | null = null
    const thinkingBlock = this.state.blocks.get(-1)

    if (thinkingBlock && thinkingBlock.type === 'thinking' && thinkingBlock.content) {
      reasoningContent = thinkingBlock.content
    }

    // Collect tool calls
    const toolCallsArray: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] = Array.from(this.toolCalls.values())
      .filter((call) => call.completed)
      .map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: tc.arguments
        }
      }))

    const message: OpenAiCompatibleMessage = {
      role: 'assistant',
      content,
      refusal: null
    }

    if (reasoningContent) message.reasoning_content = reasoningContent
    if (this.encryptedContent) message.encrypted_content = this.encryptedContent
    if (this.reasoningDetails !== undefined) message.reasoning_details = this.reasoningDetails
    if (toolCallsArray.length > 0) message.tool_calls = toolCallsArray

    return {
      id: this.getMessageId(),
      object: 'chat.completion',
      created: this.createdTimestamp,
      model: this.state.model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: this.finishReason || 'stop',
          logprobs: null
        }
      ],
      usage: this.buildUsage()
    }
  }
}

export default AiSdkToOpenAiSse
