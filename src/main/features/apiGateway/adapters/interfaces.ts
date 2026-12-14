/**
 * Core interfaces for the API Server adapter system
 *
 * This module defines the contracts for:
 * - Stream adapters: Transform AI SDK streams to various output formats
 * - Message converters: Convert between API message formats
 * - SSE formatters: Format events for Server-Sent Events
 */

import type { SharedV3ProviderMetadata } from '@ai-sdk/provider'
import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { ProviderMetadata, ToolSet, UIMessageChunk } from 'ai'

import type { CallOverrides } from '@main/ai/types'
import type { ProviderReportedOutputUsage } from '@shared/ai/reportedOutputUsage'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { ClaudeCodeReplayBlock } from '../claudeCodeReplay'

/**
 * Token usage carried on `message-metadata` UIMessageChunks emitted by main's
 * `AiService.streamText`: the nested `stats` snapshot (Cherry `MessageStats`,
 * AI SDK v6 names) is the single carrier — the gateway SSE adapters read the
 * input/output totals from it, plus the cache and reasoning breakdowns for
 * dialects that expose them. Top-level `inputTokens` follows the v6 semantic
 * of TOTAL input (cache reads and writes included); the uncached portion is
 * only available through `inputTokenDetails`.
 */
export interface GatewayUsageMetadata {
  providerMetadata?: ProviderMetadata
  rawFinishReason?: string
  reportedOutputUsage?: ProviderReportedOutputUsage
  stats?: {
    totalTokens?: number
    inputTokens?: number
    outputTokens?: number
    inputTokenDetails?: {
      noCacheTokens?: number
      cacheReadTokens?: number
      cacheWriteTokens?: number
    }
    outputTokenDetails?: {
      reasoningTokens?: number
    }
  }
}

/**
 * Supported output formats for stream adapters
 */
export type OutputFormat = 'anthropic' | 'openai' | 'openai-responses' | 'gemini'

/**
 * Supported input formats for message converters
 */
export type InputFormat = 'anthropic' | 'openai' | 'openai-responses' | 'gemini'

/**
 * Stream text options extracted from input params
 * These are the common parameters used by AI SDK's streamText/generateText
 */
export type StreamTextOptions = Omit<CallOverrides, 'tools' | 'providerOptions'>

/**
 * Stream Adapter Interface
 *
 * Uses TransformStream pattern for composability:
 * ```
 * input.pipeThrough(adapter1.getTransformStream()).pipeThrough(adapter2.getTransformStream())
 * ```
 */
export interface IStreamAdapter<TOutputEvent = unknown> {
  /**
   * Transform the AI SDK UI-message stream to a target-format event stream.
   * @param input - ReadableStream of UIMessageChunk from `AiService.streamText`
   * @returns ReadableStream of formatted output events
   */
  transform(input: ReadableStream<UIMessageChunk>): ReadableStream<TOutputEvent>

  /**
   * Get the internal TransformStream for advanced use cases
   */
  getTransformStream(): TransformStream<UIMessageChunk, TOutputEvent>

  /**
   * Push API: process one chunk and return the events it produced.
   * Used by the AiStreamManager `SseListener` path; lazily emits message_start.
   */
  transformChunk(chunk: UIMessageChunk): TOutputEvent[]

  /**
   * Push API: process one chunk while separating lazy opening scaffolding
   * (`message_start` / initial assistant frame) from chunk-produced semantic events.
   */
  transformChunkWithOpening(chunk: UIMessageChunk): { opening: TOutputEvent[]; events: TOutputEvent[] }

  /**
   * Push API: finalize the stream and return its closing events.
   */
  finalizeEvents(): TOutputEvent[]

  /**
   * Build a non-streaming response from accumulated state
   * Call after stream is fully consumed
   */
  buildNonStreamingResponse(): unknown

  /**
   * Get the response ID serialized on the provider-compatible wire
   */
  getMessageId(): string

  /**
   * Set input token count (for usage tracking)
   */
  setInputTokens(count: number): void
}

/**
 * Options for creating stream adapters
 */
export interface StreamAdapterOptions {
  /** Model identifier (e.g., "anthropic:claude-3-opus") */
  model: string
  /** Optional message ID, auto-generated if not provided */
  messageId?: string
  /** Initial input token count */
  inputTokens?: number
  includeUsage?: boolean
  /** Restore a provider-safe tool name to the identity expected by the API client. */
  toClientToolName?: (toolName: string) => string
  /**
   * Private object transports only: surface upstream count provenance on emitted events. The public
   * HTTP gateway keeps its normalized usage payloads unchanged.
   */
  exposeReportedOutputUsage?: boolean
  /** Restore a client tool call's name and optional namespace (OpenAI Responses MCP namespace tools). */
  resolveClientToolCall?: (toolName: string) => { name: string; namespace?: string }
  captureReplay?: (blocks: readonly ClaudeCodeReplayBlock[]) => void
}

/**
 * Message Converter Interface
 *
 * Converts between different API message formats and AI SDK format.
 * Each converter handles a specific input format (OpenAI, Anthropic, etc.)
 */
export interface IMessageConverter<TInputParams = unknown> {
  /**
   * Convert input params to AI SDK `UIMessage[]`. Any system/instructions
   * prompt becomes a leading `{ role: 'system' }` UIMessage — main's pipeline
   * runs `convertToModelMessages`, which lifts that into the SDK `system`.
   */
  toUIMessages(params: TInputParams): CherryUIMessage[]

  /**
   * Convert input tools to AI SDK `ToolSet`. Tools have NO `execute` (client
   * tools): the model emits the call and the gateway forwards it to the client.
   */
  toAiSdkTools?(params: TInputParams, targetEndpointType?: EndpointType): ToolSet | undefined

  /** Restore a provider-safe tool name before returning a tool call to the API client. */
  toClientToolName?(toolName: string): string

  /** Restore a client tool call's name and optional namespace before returning it to the API client. */
  resolveClientToolCall?(toolName: string): { name: string; namespace?: string }

  /** Wire-safe (normalized) name for a client tool name; identity when already compatible. */
  toProviderToolName?(toolName: string): string

  /**
   * Extract stream/generation options from input params
   * Maps format-specific parameters to AI SDK common options
   */
  extractStreamOptions(params: TInputParams): StreamTextOptions

  /**
   * Extract provider-specific options from input params
   * Handles thinking/reasoning configuration based on provider type
   */
  extractProviderOptions(
    provider: Provider,
    model: Model,
    params: TInputParams,
    maxOutputTokens?: number,
    overrideReasoning?: boolean
  ): ProviderOptions | undefined
}

/**
 * SSE Formatter Interface
 *
 * Formats events for Server-Sent Events streaming
 */
export interface ISseFormatter<TEvent = unknown> {
  /**
   * Format an event for SSE streaming
   * @returns Formatted string like "event: type\ndata: {...}\n\n"
   */
  formatEvent(event: TEvent): string

  /**
   * Format the stream termination marker
   * @returns Done marker like "data: [DONE]\n\n"
   */
  formatDone(): string
}

/**
 * Content block state for tracking streaming content
 */
export interface ContentBlockState {
  type: 'text' | 'tool_use' | 'thinking' | 'redacted_thinking'
  index: number
  started: boolean
  content: string
  // For tool_use blocks
  toolId?: string
  toolName?: string
  toolInput?: string
  // For thinking blocks — captured from reasoning chunk providerMetadata
  signature?: string
  providerMetadata?: SharedV3ProviderMetadata
}

/**
 * Adapter state for tracking stream processing
 */
export interface AdapterState {
  messageId: string
  model: string
  inputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens: number
  reasoningTokens?: number
  currentBlockIndex: number
  blocks: Map<number, ContentBlockState>
  textBlockIndex: number | null
  thinkingBlocks: Map<string, number>
  currentThinkingId: string | null
  toolBlocks: Map<string, number>
  stopReason: string | null
  hasEmittedMessageStart: boolean
}
