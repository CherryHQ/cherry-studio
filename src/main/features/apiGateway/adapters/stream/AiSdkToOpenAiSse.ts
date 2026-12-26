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

import type { JSONValue, SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { FinishReason, UIMessageChunk } from 'ai'

import type OpenAI from '@cherrystudio/openai'
import { loggerService } from '@logger'
import { compatibleGeminiContent, geminiSignatures } from '@main/ai/messages/geminiTextSignature'

import type { GatewayUsageMetadata, StreamAdapterOptions } from '../interfaces'
import { BaseStreamAdapter, remainingToolArguments } from './BaseStreamAdapter'

const logger = loggerService.withContext('AiSdkToOpenAiSse')

/**
 * Use official OpenAI SDK types as base
 */
type ChatCompletionChunkBase = OpenAI.Chat.Completions.ChatCompletionChunk
type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion

type OpenAiCompatibleToolCallDelta = NonNullable<
  ChatCompletionChunkBase['choices'][0]['delta']['tool_calls']
>[number] & {
  extra_content?: { google?: { thought_signature?: string } }
}

type OpenAiCompatibleMessageToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall & {
  extra_content?: { google?: { thought_signature?: string } }
}

function extractToolThoughtSignature(metadata: SharedV3ProviderMetadata | undefined): string | undefined {
  const recorded = geminiSignatures(metadata)[0]?.[1]
  if (recorded) return recorded
  const nested = compatibleGeminiContent(metadata).google.thought_signature
  return typeof nested === 'string' && nested.trim() ? nested : undefined
}

function parseToolCallArguments(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return { raw }
  }
}

/**
 * Extended delta type with reasoning_content support (DeepSeek-style)
 */
interface OpenAiCompatibleDelta {
  role?: 'assistant'
  content?: string | null
  reasoning_content?: string | null
  encrypted_content?: string
  reasoning_details?: JSONValue[]
  tool_calls?: OpenAiCompatibleToolCallDelta[]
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
interface OpenAiCompatibleMessage extends Omit<OpenAI.Chat.Completions.ChatCompletionMessage, 'tool_calls'> {
  reasoning_content?: string | null
  encrypted_content?: string
  reasoning_details?: JSONValue[]
  tool_calls?: OpenAiCompatibleMessageToolCall[]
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
  thoughtSignature?: string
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
export class AiSdkToOpenAiSse extends BaseStreamAdapter<OpenAiCompatibleChunk> {
  private reasoningDetails?: JSONValue[]
  private encryptedContent?: string
  private createdTimestamp: number
  private readonly includeUsage: boolean
  private readonly onToolThoughtSignature?: StreamAdapterOptions['onToolThoughtSignature']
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
    this.onToolThoughtSignature = options.onToolThoughtSignature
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
      case 'tool-input-available': {
        const thoughtSignature = extractToolThoughtSignature(chunk.providerMetadata)
        this.handleToolCall({
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          args: chunk.input,
          allowRawString: chunk.type === 'tool-input-error',
          thoughtSignature
        })
        break
      }

      case 'finish':
        this.handleFinish(chunk)
        break

      case 'message-metadata':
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
    return {
      prompt_tokens: this.state.inputTokens,
      completion_tokens: this.state.outputTokens,
      total_tokens: this.state.inputTokens + this.state.outputTokens,
      ...(this.state.cacheReadTokens !== undefined || this.state.cacheWriteTokens !== undefined
        ? {
            prompt_tokens_details: {
              ...(this.state.cacheReadTokens !== undefined ? { cached_tokens: this.state.cacheReadTokens } : {}),
              ...(this.state.cacheWriteTokens !== undefined ? { cache_write_tokens: this.state.cacheWriteTokens } : {})
            }
          }
        : {}),
      ...(this.state.reasoningTokens !== undefined
        ? { completion_tokens_details: { reasoning_tokens: this.state.reasoningTokens } }
        : {})
    }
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

  private startToolCall(toolCallId: string, toolName: string, args = '', thoughtSignature?: string): ToolCallState {
    const known = this.toolCalls.get(toolCallId)
    if (known) return known
    const index = this.currentToolCallIndex++
    const call: ToolCallState = {
      index,
      id: toolCallId,
      name: toolName,
      arguments: args,
      completed: false,
      ...(thoughtSignature ? { thoughtSignature } : {})
    }
    this.toolCalls.set(toolCallId, call)
    this.emit(
      this.createBaseChunk({
        tool_calls: [
          {
            index,
            id: toolCallId,
            type: 'function',
            function: { name: toolName, arguments: args },
            ...(thoughtSignature ? { extra_content: { google: { thought_signature: thoughtSignature } } } : {})
          }
        ]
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
    args,
    allowRawString,
    thoughtSignature
  }: {
    toolCallId: string
    toolName: string
    args: unknown
    allowRawString: boolean
    thoughtSignature?: string
  }): void {
    const existing = this.toolCalls.get(toolCallId)
    if (!existing) {
      const call = this.startToolCall(
        toolCallId,
        toolName,
        remainingToolArguments('', args, allowRawString),
        thoughtSignature
      )
      call.completed = true
      if (thoughtSignature) {
        this.onToolThoughtSignature?.({
          index: call.index,
          toolCallId: call.id,
          toolName: call.name.trim(),
          input: parseToolCallArguments(call.arguments),
          thoughtSignature
        })
      }
      this.finishReason = 'tool_calls'
      return
    }
    if (existing.completed) return
    if (thoughtSignature) existing.thoughtSignature = thoughtSignature
    const remaining = remainingToolArguments(existing.arguments, args, allowRawString)
    if (remaining) {
      existing.arguments += remaining
      this.emit(
        this.createBaseChunk({
          tool_calls: [
            {
              index: existing.index,
              function: { arguments: remaining },
              ...(thoughtSignature ? { extra_content: { google: { thought_signature: thoughtSignature } } } : {})
            }
          ]
        })
      )
    } else if (thoughtSignature) {
      this.emit(
        this.createBaseChunk({
          tool_calls: [
            {
              index: existing.index,
              extra_content: { google: { thought_signature: thoughtSignature } }
            }
          ]
        })
      )
    }
    existing.completed = true
    if (thoughtSignature) {
      this.onToolThoughtSignature?.({
        index: existing.index,
        toolCallId: existing.id,
        toolName: existing.name.trim(),
        input: parseToolCallArguments(existing.arguments),
        thoughtSignature
      })
    }
    this.finishReason = 'tool_calls'
  }

  private handleFinish(chunk: { finishReason?: FinishReason; messageMetadata?: unknown }): void {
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
    const toolCallsArray: OpenAiCompatibleMessageToolCall[] = Array.from(this.toolCalls.values())
      .filter((call) => call.completed)
      .map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: tc.arguments
        },
        ...(tc.thoughtSignature ? { extra_content: { google: { thought_signature: tc.thoughtSignature } } } : {})
      }))

    const message: OpenAiCompatibleMessage = {
      role: 'assistant',
      content,
      refusal: null,
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      ...(this.encryptedContent && { encrypted_content: this.encryptedContent }),
      ...(this.reasoningDetails !== undefined ? { reasoning_details: this.reasoningDetails } : {}),
      ...(toolCallsArray.length > 0 ? { tool_calls: toolCallsArray } : {})
    }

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
