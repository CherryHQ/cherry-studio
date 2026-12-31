/**
 * AI SDK to OpenAI Responses API SSE Adapter
 *
 * Converts AI SDK's fullStream (TextStreamPart) events to OpenAI Responses API SSE format.
 * This adapter emits semantic events like:
 * - response.created
 * - response.in_progress
 * - response.output_item.added
 * - response.reasoning_summary_text.delta
 * - response.content_part.added
 * - response.output_text.delta
 * - response.output_text.done
 * - response.completed (or response.incomplete when the output was truncated)
 *
 * Output items are indexed in emission order rather than at fixed positions: a `reasoning`
 * item has to precede the `message` it belongs to, so the message item's own index is only
 * allocated when the corresponding text block begins.
 *
 * @see https://platform.openai.com/docs/api-reference/responses-streaming
 */

import type { FinishReason, ProviderMetadata, UIMessageChunk } from 'ai'

import type OpenAI from '@cherrystudio/openai'
import { loggerService } from '@logger'

import type { GatewayUsageMetadata, StreamAdapterOptions } from '../interfaces'
import { BaseStreamAdapter, remainingToolArguments } from './BaseStreamAdapter'

const logger = loggerService.withContext('AiSdkToOpenAiResponsesSse')

/**
 * Use SDK types for events
 */
type Response = OpenAI.Responses.Response
type ResponseStreamEvent = OpenAI.Responses.ResponseStreamEvent
type ResponseUsage = OpenAI.Responses.ResponseUsage
type ResponseStatus = OpenAI.Responses.ResponseStatus
type ResponseOutputText = OpenAI.Responses.ResponseOutputText
type ResponseOutputMessage = OpenAI.Responses.ResponseOutputMessage
type ResponseFunctionToolCall = OpenAI.Responses.ResponseFunctionToolCall
type ResponseOutputItem = OpenAI.Responses.ResponseOutputItem
type ResponseReasoningItem = OpenAI.Responses.ResponseReasoningItem

/**
 * Minimal response fields required for streaming.
 * Uses Pick to select only necessary fields from the full Response type.
 */
type StreamingResponseFields = Pick<
  Response,
  'id' | 'object' | 'created_at' | 'status' | 'model' | 'output' | 'incomplete_details'
>

/**
 * Partial response type for streaming that includes optional usage.
 * During streaming, we only emit a subset of fields.
 */
type PartialStreamingResponse = StreamingResponseFields & {
  usage?: StreamingUsage
}

/**
 * `ResponseUsage` requires both detail objects and their counts, so only the
 * gateway's cache-write extension is added to that shape.
 */
type StreamingUsage = Pick<ResponseUsage, 'input_tokens' | 'output_tokens' | 'total_tokens'> & {
  input_tokens_details: ResponseUsage['input_tokens_details'] & { cache_write_tokens?: number }
  output_tokens_details: ResponseUsage['output_tokens_details']
}

/**
 * OpenAI Responses finish reasons
 */
type ResponsesFinishReason = 'stop' | 'max_output_tokens' | 'content_filter' | 'tool_calls' | 'cancelled' | null

/**
 * Tool call state for tracking
 */
interface ToolCallState {
  /** Position in the response `output[]`, allocated when the call is emitted. */
  outputIndex: number
  /** The function_call output item's id (`fc_<callId>`). */
  itemId: string
  callId: string
  name: string
  arguments: string
  namespace?: string
  completed: boolean
}

interface TextItem {
  id: string
  outputIndex: number
  text: string
  phase?: 'commentary' | 'final_answer'
  sourceUrls: Array<{ url: string; title: string }>
  ended?: { metadata?: ProviderMetadata }
}

function textMetadata(metadata?: ProviderMetadata) {
  return metadata?.openai ?? metadata?.azure ?? metadata?.xai
}

/** An open `reasoning` output item. */
interface ReasoningState {
  itemId: string
  outputIndex: number
  text: string
  rawText: string
  native: boolean
  encryptedContent?: string
}

/**
 * Adapter that converts AI SDK fullStream events to OpenAI Responses API SSE events
 */
export class AiSdkToOpenAiResponsesSse extends BaseStreamAdapter<ResponseStreamEvent> {
  private createdAt: number
  private sequenceNumber = 0
  private toolCalls: Map<string, ToolCallState> = new Map()
  private finishReason: ResponsesFinishReason = null
  private readonly textItems = new Map<string, TextItem>()
  /** Next free `output[]` position; items claim one as they start. */
  private nextOutputIndex = 0
  /** Completed output items keyed by their `output_index`. */
  private outputItems: Map<number, ResponseOutputItem> = new Map()
  private reasoning: ReasoningState | null = null
  private reasoningCount = 0
  private pendingSourceUrls: Array<{ url: string; title: string }> = []
  private lastTextItemId: string | null = null
  private readonly toClientToolName?: StreamAdapterOptions['toClientToolName']
  private readonly resolveClientToolCall?: StreamAdapterOptions['resolveClientToolCall']

  override getMessageId(): string {
    return `resp_${this.state.messageId}`
  }

  constructor(options: StreamAdapterOptions) {
    super(options)
    this.createdAt = Math.floor(Date.now() / 1000)
    this.toClientToolName = options.toClientToolName
    this.resolveClientToolCall = options.resolveClientToolCall
  }

  /**
   * Get next sequence number
   */
  private nextSequence(): number {
    return this.sequenceNumber++
  }

  /** Completed output items in `output[]` order. */
  private buildOutputItems(): ResponseOutputItem[] {
    return [...this.outputItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)
  }

  /**
   * Build base response object for streaming events.
   * Returns a partial response with only the fields needed for streaming.
   * Cast to Response for SDK compatibility - streaming events intentionally
   * omit fields that are not available until completion.
   */
  private buildBaseResponse(status: ResponseStatus = 'in_progress'): PartialStreamingResponse {
    return {
      id: this.getMessageId(),
      object: 'response',
      created_at: this.createdAt,
      status,
      model: this.state.model,
      output: [],
      incomplete_details: this.buildIncompleteDetails(),
      usage: this.buildUsage()
    }
  }

  /**
   * @quirk responses-usage-details-required: Codex rejects missing input/output_tokens_details
   * @why Responses schema mandates both detail objects so unreported counts must emit 0
   * @revisit Strict Responses clients treat missing detail sub-objects as optional
   */
  private buildUsage(): StreamingUsage {
    return {
      input_tokens: this.state.inputTokens,
      output_tokens: this.state.outputTokens,
      total_tokens: this.state.inputTokens + this.state.outputTokens,
      input_tokens_details: {
        cached_tokens: this.state.cacheReadTokens ?? 0,
        ...(this.state.cacheWriteTokens !== undefined ? { cache_write_tokens: this.state.cacheWriteTokens } : {})
      },
      output_tokens_details: { reasoning_tokens: this.state.reasoningTokens ?? 0 }
    }
  }

  private buildIncompleteDetails(): Response['incomplete_details'] {
    const reason = this.finishReason
    return reason === 'max_output_tokens' || reason === 'content_filter' ? { reason } : null
  }

  private terminalStatus(): 'completed' | 'incomplete' {
    return this.buildIncompleteDetails() ? 'incomplete' : 'completed'
  }

  /**
   * Build base response and cast to Response for event emission.
   * This is safe because streaming consumers expect partial data.
   */
  private buildResponseForEvent(status: ResponseStatus = 'in_progress'): Response {
    return this.buildBaseResponse(status) as Response
  }

  /**
   * Emit the initial message start events
   */
  protected emitMessageStart(): void {
    if (this.state.hasEmittedMessageStart) return
    this.state.hasEmittedMessageStart = true

    // Emit response.created
    const createdEvent: ResponseStreamEvent = {
      type: 'response.created',
      response: this.buildResponseForEvent('in_progress'),
      sequence_number: this.nextSequence()
    }
    this.emit(createdEvent)

    // Emit response.in_progress
    const inProgressEvent: ResponseStreamEvent = {
      type: 'response.in_progress',
      response: this.buildResponseForEvent('in_progress'),
      sequence_number: this.nextSequence()
    }
    this.emit(inProgressEvent)
  }

  private ensureTextItem(id: string, metadata?: ProviderMetadata): TextItem {
    const known = this.textItems.get(id)
    if (known) return known
    this.closeEndedTextItems()
    this.closeReasoningItem()
    const native = textMetadata(metadata)
    const phase = native?.phase === 'commentary' || native?.phase === 'final_answer' ? native.phase : undefined
    const outputIndex = this.nextOutputIndex++
    const item: TextItem = {
      id: typeof native?.itemId === 'string' ? native.itemId : `msg_${this.state.messageId}_${outputIndex}`,
      outputIndex,
      text: '',
      phase,
      sourceUrls: this.pendingSourceUrls.splice(0)
    }
    this.textItems.set(id, item)
    this.lastTextItemId = id
    this.emit({
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: {
        type: 'message',
        id: item.id,
        status: 'in_progress',
        role: 'assistant',
        content: [],
        ...(phase && { phase })
      },
      sequence_number: this.nextSequence()
    })
    this.emit({
      type: 'response.content_part.added',
      item_id: item.id,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
      sequence_number: this.nextSequence()
    })
    return item
  }

  /**
   * Process a single AI SDK chunk and emit corresponding Responses API events
   */
  protected processChunk(chunk: UIMessageChunk): void {
    // Log only the chunk type — full payloads can carry prompt/tool/reasoning content.
    logger.silly('AiSdkToOpenAiResponsesSse - Processing chunk', { type: chunk.type })

    switch (chunk.type) {
      case 'text-start':
        if (textMetadata(chunk.providerMetadata)?.itemId) this.ensureTextItem(chunk.id, chunk.providerMetadata)
        break

      case 'text-delta':
        this.emitTextDelta(chunk.id, chunk.delta, chunk.providerMetadata)
        break

      case 'text-end': {
        const item = this.textItems.get(chunk.id)
        if (item) item.ended = { metadata: chunk.providerMetadata }
        break
      }

      case 'reasoning-start':
        this.ensureReasoningItem(chunk.providerMetadata)
        break

      case 'reasoning-delta':
        this.ensureReasoningItem(chunk.providerMetadata)
        this.emitReasoningDelta(chunk.delta || '', chunk.providerMetadata)
        break

      case 'reasoning-end':
        this.ensureReasoningItem(chunk.providerMetadata)
        // Native summary parts share one item; the final part supplies its encrypted content.
        if (!this.reasoning?.native) this.closeReasoningItem()
        break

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
          args: chunk.input,
          allowRawString: chunk.type === 'tool-input-error'
        })
        break

      case 'finish':
        this.handleFinish(chunk)
        break

      case 'message-metadata':
        this.applyUsageMetadata(chunk.messageMetadata as GatewayUsageMetadata | undefined)
        break

      case 'source-url': {
        const entry = { url: chunk.url, title: chunk.title ?? '' }
        const target = this.lastTextItemId ? this.textItems.get(this.lastTextItemId) : undefined
        if (target) target.sourceUrls.push(entry)
        else this.pendingSourceUrls.push(entry)
        break
      }

      case 'error':
        throw new Error(chunk.errorText)

      default:
        // start / start-step / finish-step /
        // tool-output-available / source-url / file / abort —
        // no Responses-API semantic event here.
        break
    }
  }

  /** Track cumulative usage from the `message-metadata` projection. */
  private applyUsageMetadata(metadata: GatewayUsageMetadata | undefined): void {
    if (!metadata) return
    if (metadata.stats?.inputTokens !== undefined) this.state.inputTokens = metadata.stats.inputTokens
    if (metadata.stats?.outputTokens !== undefined) this.state.outputTokens = metadata.stats.outputTokens
    if (metadata.stats?.inputTokenDetails?.cacheReadTokens !== undefined) {
      this.state.cacheReadTokens = metadata.stats.inputTokenDetails.cacheReadTokens
    }
    if (metadata.stats?.inputTokenDetails?.cacheWriteTokens !== undefined) {
      this.state.cacheWriteTokens = metadata.stats.inputTokenDetails.cacheWriteTokens
    }
    if (metadata.stats?.outputTokenDetails?.reasoningTokens !== undefined) {
      this.state.reasoningTokens = metadata.stats.outputTokenDetails.reasoningTokens
    }
  }

  /**
   * Emit text delta event
   */
  private emitTextDelta(id: string, delta: string, metadata?: ProviderMetadata): void {
    if (!delta) return
    const item = this.ensureTextItem(id, metadata)
    item.text += delta
    this.emit({
      type: 'response.output_text.delta',
      item_id: item.id,
      output_index: item.outputIndex,
      content_index: 0,
      delta,
      logprobs: [],
      sequence_number: this.nextSequence()
    })
  }

  private closeEndedTextItems(): void {
    for (const [id, item] of this.textItems) {
      if (item.ended) this.closeTextItem(id, item, 'completed')
    }
  }

  private closeTextItem(id: string, item: TextItem, status: 'completed' | 'incomplete'): void {
    this.textItems.delete(id)
    const native = textMetadata(item.ended?.metadata)
    const phase = native?.phase === 'commentary' || native?.phase === 'final_answer' ? native.phase : item.phase
    const nativeAnnotations = Array.isArray(native?.annotations)
      ? (native.annotations as unknown as ResponseOutputText['annotations'])
      : []
    const seenUrls = new Set(
      nativeAnnotations
        .filter(
          (a): a is Extract<ResponseOutputText['annotations'][number], { type: 'url_citation' }> =>
            a.type === 'url_citation'
        )
        .map((a) => a.url)
    )
    const synthesizedAnnotations: ResponseOutputText['annotations'] = []
    for (const src of item.sourceUrls) {
      if (seenUrls.has(src.url)) continue
      seenUrls.add(src.url)
      synthesizedAnnotations.push({
        type: 'url_citation',
        url: src.url,
        title: src.title,
        start_index: 0,
        end_index: 0
      })
    }
    const annotations: ResponseOutputText['annotations'] = [...nativeAnnotations, ...synthesizedAnnotations]
    const part: ResponseOutputText = { type: 'output_text', text: item.text, annotations }
    const position = { item_id: item.id, output_index: item.outputIndex, content_index: 0 }
    annotations.forEach((annotation, annotation_index) =>
      this.emit({
        type: 'response.output_text.annotation.added',
        ...position,
        annotation,
        annotation_index,
        sequence_number: this.nextSequence()
      })
    )
    this.emit({
      type: 'response.output_text.done',
      ...position,
      text: item.text,
      logprobs: [],
      sequence_number: this.nextSequence()
    })
    this.emit({
      type: 'response.content_part.done',
      ...position,
      part,
      sequence_number: this.nextSequence()
    })
    const message: ResponseOutputMessage = {
      type: 'message',
      id: item.id,
      role: 'assistant',
      status,
      content: [part],
      ...(phase && { phase })
    }
    this.outputItems.set(item.outputIndex, message)
    this.emit({
      type: 'response.output_item.done',
      output_index: item.outputIndex,
      item: message,
      sequence_number: this.nextSequence()
    })
  }

  private emitReasoningDelta(delta: string, metadata?: ProviderMetadata): void {
    if (!delta) return

    this.ensureReasoningItem(undefined, true)
    const native = metadata?.openai ?? metadata?.azure ?? metadata?.xai
    if (native?.rawReasoningContent === true) {
      this.reasoning!.rawText += delta
      this.emit({
        type: 'response.reasoning_text.delta',
        item_id: this.reasoning!.itemId,
        output_index: this.reasoning!.outputIndex,
        content_index: 0,
        delta,
        sequence_number: this.nextSequence()
      })
      return
    }
    this.reasoning!.text += delta
    this.emit({
      type: 'response.reasoning_summary_text.delta',
      item_id: this.reasoning!.itemId,
      output_index: this.reasoning!.outputIndex,
      summary_index: 0,
      delta,
      sequence_number: this.nextSequence()
    })
  }

  private ensureReasoningItem(metadata?: ProviderMetadata, hasText = false): void {
    const native = metadata?.openai ?? metadata?.azure ?? metadata?.xai
    const itemId = typeof native?.itemId === 'string' ? native.itemId : undefined
    const encryptedContent =
      typeof native?.reasoningEncryptedContent === 'string' && native.reasoningEncryptedContent.length > 0
        ? native.reasoningEncryptedContent
        : undefined
    if (itemId && this.reasoning && this.reasoning.itemId !== itemId) this.closeReasoningItem()
    if (!this.reasoning && (hasText || itemId || encryptedContent)) {
      this.closeEndedTextItems()
      const outputIndex = this.nextOutputIndex++
      this.reasoning = {
        itemId: itemId ?? `rs_${this.state.messageId}_${this.reasoningCount++}`,
        outputIndex,
        text: '',
        rawText: '',
        native: !!itemId
      }

      this.emit({
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { type: 'reasoning', id: this.reasoning.itemId, summary: [], status: 'in_progress' },
        sequence_number: this.nextSequence()
      })
      this.emit({
        type: 'response.reasoning_summary_part.added',
        item_id: this.reasoning.itemId,
        output_index: outputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: '' },
        sequence_number: this.nextSequence()
      })
    }

    if (this.reasoning && encryptedContent !== undefined) this.reasoning.encryptedContent = encryptedContent
  }

  /** Close the open reasoning item, if any. Idempotent — several paths may reach it. */
  private closeReasoningItem(): void {
    if (!this.reasoning) return
    const { itemId, outputIndex, text, rawText, native, encryptedContent } = this.reasoning
    this.reasoning = null

    this.emit({
      type: 'response.reasoning_summary_text.done',
      item_id: itemId,
      output_index: outputIndex,
      summary_index: 0,
      text,
      sequence_number: this.nextSequence()
    })
    this.emit({
      type: 'response.reasoning_summary_part.done',
      item_id: itemId,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text },
      sequence_number: this.nextSequence()
    })

    if (rawText) {
      this.emit({
        type: 'response.reasoning_text.done',
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        text: rawText,
        sequence_number: this.nextSequence()
      })
    }

    // Preserve the legacy projection when adapting a protocol without Responses items.
    const content = rawText || (!native ? text : '')
    const item: ResponseReasoningItem = {
      type: 'reasoning',
      id: itemId,
      summary: text ? [{ type: 'summary_text', text }] : [],
      ...(content && { content: [{ type: 'reasoning_text' as const, text: content }] }),
      ...(encryptedContent !== undefined && { encrypted_content: encryptedContent }),
      status: 'completed'
    }
    this.outputItems.set(outputIndex, item)
    this.emit({
      type: 'response.output_item.done',
      output_index: outputIndex,
      item,
      sequence_number: this.nextSequence()
    })
  }

  private startToolCall(toolCallId: string, toolName: string): ToolCallState {
    const known = this.toolCalls.get(toolCallId)
    if (known) return known
    const resolved = this.resolveClientToolCall?.(toolName) ?? {
      name: this.toClientToolName?.(toolName) ?? toolName
    }
    this.closeEndedTextItems()
    this.closeReasoningItem()
    const call = {
      outputIndex: this.nextOutputIndex++,
      itemId: `fc_${toolCallId}`,
      callId: toolCallId,
      ...resolved,
      arguments: '',
      completed: false
    }
    this.toolCalls.set(toolCallId, call)
    this.emit({
      type: 'response.output_item.added',
      output_index: call.outputIndex,
      item: this.toolItem(call, 'in_progress'),
      sequence_number: this.nextSequence()
    })
    return call
  }

  private toolItem(call: ToolCallState, status: ResponseFunctionToolCall['status']): ResponseFunctionToolCall {
    return {
      type: 'function_call',
      id: call.itemId,
      call_id: call.callId,
      name: call.name,
      ...(call.namespace ? { namespace: call.namespace } : {}),
      arguments: call.arguments,
      status
    }
  }

  private appendToolArguments(toolCallId: string, delta: string): void {
    const call = this.toolCalls.get(toolCallId)
    if (!call || call.completed || !delta) return
    call.arguments += delta
    this.emit({
      type: 'response.function_call_arguments.delta',
      item_id: call.itemId,
      output_index: call.outputIndex,
      delta,
      sequence_number: this.nextSequence()
    })
  }

  private closeToolCall(call: ToolCallState, status: 'completed' | 'incomplete'): void {
    if (call.completed) return
    call.completed = true
    this.emit({
      type: 'response.function_call_arguments.done',
      item_id: call.itemId,
      output_index: call.outputIndex,
      name: call.name,
      arguments: call.arguments,
      sequence_number: this.nextSequence()
    })
    const item = this.toolItem(call, status)
    this.outputItems.set(call.outputIndex, item)
    this.emit({
      type: 'response.output_item.done',
      output_index: call.outputIndex,
      item,
      sequence_number: this.nextSequence()
    })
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
    const call = this.startToolCall(toolCallId, toolName)
    if (call.completed) return
    this.appendToolArguments(toolCallId, remainingToolArguments(call.arguments, args, allowRawString))
    this.closeToolCall(call, 'completed')
    this.finishReason = 'tool_calls'
  }

  /**
   * Handle finish event
   */
  private handleFinish(chunk: { finishReason?: FinishReason; messageMetadata?: unknown }): void {
    this.applyUsageMetadata(chunk.messageMetadata as GatewayUsageMetadata | undefined)

    switch (chunk.finishReason) {
      case 'length':
        this.finishReason = 'max_output_tokens'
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
    // Explicit, not via `ensureMessageItem`: reasoning that opened AFTER the message item
    // (a later step, or a stream that ended before `reasoning-end`) would otherwise stay
    // open and never reach `output[]`.
    this.closeReasoningItem()
    const status = this.terminalStatus()
    for (const [id, item] of this.textItems) this.closeTextItem(id, item, status)
    for (const call of this.toolCalls.values()) {
      if (!call.completed) this.closeToolCall(call, 'incomplete')
    }

    const terminalEvent: ResponseStreamEvent = {
      type: status === 'incomplete' ? 'response.incomplete' : 'response.completed',
      response: {
        ...this.buildResponseForEvent(status),
        output: this.buildOutputItems()
      },
      sequence_number: this.nextSequence()
    }
    this.emit(terminalEvent)
  }

  /**
   * Build a complete Response object for non-streaming responses.
   * Returns a partial response cast to Response type.
   */
  buildNonStreamingResponse(): Response {
    const partialResponse: PartialStreamingResponse = {
      id: this.getMessageId(),
      object: 'response',
      created_at: this.createdAt,
      status: this.terminalStatus(),
      model: this.state.model,
      // `finalizeEvents()` runs before this on the non-streaming path, so every item
      // (reasoning, function calls, messages) has already landed in `outputItems`.
      output: this.buildOutputItems(),
      incomplete_details: this.buildIncompleteDetails(),
      usage: this.buildUsage()
    }

    return partialResponse as Response
  }
}

export default AiSdkToOpenAiResponsesSse
