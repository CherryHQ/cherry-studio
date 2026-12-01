/**
 * Anthropic Message Converter
 *
 * Converts Anthropic Messages API format to AI SDK format.
 * Handles messages, tools, and special content types (images, thinking, tool results).
 */
import { createHash } from 'node:crypto'

import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import type { JSONSchema7 as JsonSchemaLike } from '@ai-sdk/provider'
import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type {
  DocumentBlockParam,
  ImageBlockParam,
  MessageCountTokensParams,
  MessageCreateParams,
  MessageParam,
  Tool as AnthropicTool,
  ToolResultBlockParam
} from '@anthropic-ai/sdk/resources/messages'
import type { DynamicToolUIPart, FileUIPart, ReasoningUIPart, TextUIPart, ToolSet } from 'ai'
import { jsonSchema, Output, tool } from 'ai'

import type { CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isGemini3ModelId } from '@shared/utils/model'

import type { ReasoningCacheReaders } from '../../reasoningCache'
import type { IMessageConverter, StreamTextOptions } from '../interfaces'
import { mapAnthropicThinkingToProviderOptions } from './providerOptionsMapper'

const RESPONSES_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const RESPONSES_TOOL_NAME_MAX_LENGTH = 64
const TOOL_NAME_HASH_LENGTH = 12

function isResponsesCompatibleToolName(name: string): boolean {
  return name.length <= RESPONSES_TOOL_NAME_MAX_LENGTH && RESPONSES_TOOL_NAME_PATTERN.test(name)
}

function sanitizeDescription(value: string): string {
  let out = ''

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)

    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += value[i]
      continue
    }

    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) continue
    out += value[i]
  }

  return out
}

function buildResponsesToolName(name: string, attempt: number): string {
  const sanitized = Array.from(name, (char) => (RESPONSES_TOOL_NAME_PATTERN.test(char) ? char : '_')).join('') || '_'
  const hash = createHash('sha1').update(`${name}\0${attempt}`).digest('hex').slice(0, TOOL_NAME_HASH_LENGTH)
  const prefixLength = RESPONSES_TOOL_NAME_MAX_LENGTH - hash.length - 1

  return `${sanitized.slice(0, prefixLength)}_${hash}`
}

/** The `apiModelId` half of a gateway `providerId:apiModelId` address, split at the
 *  first `:` like the routes do — a bare model id passes through unchanged. */
function toApiModelId(modelAddress: string): string {
  return modelAddress.slice(modelAddress.indexOf(':') + 1)
}

let uiMessageSeq = 0

function nextUIMessageId(): string {
  return `gateway-msg-${Date.now()}-${uiMessageSeq++}`
}

/** An Anthropic image block as a `file` UI part (undefined for unknown sources). */
function imageBlockToFilePart(source: ImageBlockParam['source']): FileUIPart | undefined {
  if (source.type === 'base64') {
    return { type: 'file', mediaType: source.media_type, url: `data:${source.media_type};base64,${source.data}` }
  }

  if (source.type === 'url') {
    return { type: 'file', mediaType: 'image/png', url: source.url }
  }

  return undefined
}

function documentBlockToFilePart(block: DocumentBlockParam): FileUIPart {
  const source = block.source
  let mediaType: string
  let url: string
  switch (source.type) {
    case 'base64':
      mediaType = source.media_type
      url = `data:${mediaType};base64,${source.data}`
      break
    case 'url':
      mediaType = 'application/pdf'
      url = source.url
      break
    case 'text':
      mediaType = source.media_type
      url = `data:${mediaType};base64,${Buffer.from(source.data).toString('base64')}`
      break
    default:
      throw new UnsupportedFunctionalityError({
        functionality: 'Anthropic document source; supply PDF URL/base64 or plain text'
      })
  }
  const anthropic: ProviderOptions[string] = { ...cacheProviderOptions(block)?.anthropic }
  if (block.title != null) anthropic.title = block.title
  if (block.context != null) anthropic.context = block.context
  return {
    type: 'file',
    mediaType,
    url,
    providerMetadata: { anthropic }
  }
}

/** A tool_result split into the model-visible string output and relocated user parts. */
interface ToolResultConversion {
  output: string
  relocatedParts: Array<TextUIPart | FileUIPart>
  isError?: boolean
  providerMetadata?: ProviderOptions
}

function cacheProviderOptions(block: { cache_control?: AnthropicTool['cache_control'] }): ProviderOptions | undefined {
  return block.cache_control ? { anthropic: { cacheControl: { ...block.cache_control } } } : undefined
}

function toolResultImageAnchor(toolCallId: string, index: number): string {
  return `[tool-result attachment call_id=${JSON.stringify(toolCallId)} image=${index}]`
}

/**
 * Convert Anthropic tool_result content for the `dynamic-tool` UI part.
 *
 * Image blocks cannot ride inside the tool output: `convertToModelMessages`
 * only supports string/JSON tool outputs there, and OpenAI-style protocols have
 * no image tool content at all — inlining base64 blows up the prompt (#17078).
 * Instead each image becomes a `file` part relocated into the user message that
 * carried the tool_result (every protocol accepts user images), and the output
 * keeps a placeholder pointing at it.
 */
function toolResultToOutput(
  toolCallId: string,
  content: NonNullable<ToolResultBlockParam['content']>,
  toProviderToolName: (name: string) => string
): ToolResultConversion {
  if (typeof content === 'string') return { output: content, relocatedParts: [] }
  const lines: string[] = []
  const relocatedParts: Array<TextUIPart | FileUIPart> = []
  let imageIndex = 0

  for (const block of content) {
    if (block.type === 'text') {
      lines.push(block.text)
    } else if (block.type === 'tool_reference') {
      lines.push(`Tool available: ${toProviderToolName(block.tool_name)}`)
    } else if (block.type === 'image' || block.type === 'document') {
      const file = block.type === 'document' ? documentBlockToFilePart(block) : imageBlockToFilePart(block.source)

      if (file) {
        const anchor =
          block.type === 'image'
            ? toolResultImageAnchor(toolCallId, ++imageIndex)
            : `[tool-result attachment call_id=${JSON.stringify(toolCallId)} document=${++imageIndex}]`
        lines.push(`${anchor} (${file.mediaType}): attached in the following user message`)
        relocatedParts.push({ type: 'text', text: anchor }, file)
      }
    }
  }

  return { output: lines.join('\n'), relocatedParts }
}

/** Anthropic text content (`string` or content blocks) flattened to one string. */
function systemMessages(content: MessageCreateParams['system'] | MessageParam['content']): CherryUIMessage[] {
  const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : (content ?? [])

  return blocks.flatMap((block) =>
    block.type === 'text' && block.text
      ? [
          {
            id: nextUIMessageId(),
            role: 'system' as const,
            parts: [{ type: 'text' as const, text: block.text, providerMetadata: cacheProviderOptions(block) }]
          }
        ]
      : []
  )
}

/**
 * The Claude Agent SDK puts `system` messages inside `messages` (agent/skill catalogs,
 * deferred-tool notices), which `MessageParam` does not model.
 */
type AgentInputMessage = MessageParam | { role: 'system'; content: MessageParam['content'] }

/**
 * Anthropic Message Converter
 *
 * Converts Anthropic MessageCreateParams to AI SDK format for unified processing.
 */
export class AnthropicMessageConverter implements IMessageConverter<MessageCreateParams> {
  private mappedTools?: MessageCreateParams['tools']
  private readonly providerToolNames = new Map<string, string>()
  private readonly clientToolNames = new Map<string, string>()

  constructor(private readonly caches: ReasoningCacheReaders = {}) {}

  /**
   * Convert Anthropic MessageCreateParams to AI SDK `CherryUIMessage[]`.
   *
   * The leading system prompt is emitted as a `role: 'system'` UIMessage —
   * `convertToModelMessages` (run by main) lifts that to the SDK `system`.
   * Tool calls become `dynamic-tool` parts; a matching tool_result in a later
   * message upgrades the part to `output-available` so history stays coherent.
   *
   * Inline `system` messages stay at their original index as `role: 'system'`
   * UIMessages. Mapping them by position to `assistant` (every other non-user role)
   * would attribute the Agent SDK's harness context to the model, and hoisting them
   * would rewrite the prompt prefix on every turn one arrives, costing the prefix
   * cache. `hoistSystemMessages` folds them only for targets that reject them.
   */
  toUIMessages(params: MessageCreateParams | MessageCountTokensParams): CherryUIMessage[] {
    this.prepareToolNames(params.tools)
    const messages: CherryUIMessage[] = []

    // Array covariance widens without a cast, so `role` narrows natively from here on.
    const inputMessages: AgentInputMessage[] = params.messages

    // System message
    messages.push(...systemMessages(params.system))

    // tool_use id → result conversion.
    const toolResults = new Map<string, ToolResultConversion>()

    for (const msg of params.messages) {
      if (!Array.isArray(msg.content)) continue

      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          toolResults.set(block.tool_use_id, {
            ...toolResultToOutput(block.tool_use_id, block.content ?? '', (name) => this.toProviderToolName(name)),
            isError: block.is_error === true,
            providerMetadata: cacheProviderOptions(block) ?? {}
          })
        }
      }
    }

    for (const msg of inputMessages) {
      if (msg.role === 'system') {
        messages.push(...systemMessages(msg.content))
        continue
      }

      const role = msg.role === 'user' ? 'user' : 'assistant'

      if (typeof msg.content === 'string') {
        if (msg.content.length > 0) {
          messages.push({ id: nextUIMessageId(), role, parts: [{ type: 'text', text: msg.content }] })
        }

        continue
      }

      if (!Array.isArray(msg.content)) continue

      const parts: CherryUIMessage['parts'] = []

      for (const block of msg.content) {
        const replay = role === 'assistant' ? this.caches.getReplayMetadata?.(block) : undefined
        if (block.type === 'text') {
          const part: TextUIPart = {
            type: 'text',
            text: block.text,
            providerMetadata: replay ? { ...cacheProviderOptions(block), ...replay } : cacheProviderOptions(block)
          }

          parts.push(part)
        } else if (block.type === 'thinking') {
          if (replay === null) continue
          // Preserve the signature (even '') — @ai-sdk/anthropic drops reasoning
          // parts without one, so thinking blocks would never replay upstream (#18150).
          const part: ReasoningUIPart = {
            type: 'reasoning',
            text: block.thinking,
            providerMetadata: replay ?? { anthropic: { signature: block.signature } }
          }

          parts.push(part)
        } else if (block.type === 'redacted_thinking') {
          if (replay === null) continue
          const part: ReasoningUIPart = {
            type: 'reasoning',
            text: '',
            providerMetadata: replay ?? { anthropic: { redactedData: block.data } }
          }

          parts.push(part)
        } else if (block.type === 'image') {
          const part = imageBlockToFilePart(block.source)

          if (part) {
            parts.push({ ...part, providerMetadata: cacheProviderOptions(block) })
          }
        } else if (block.type === 'document') {
          parts.push(documentBlockToFilePart(block))
        } else if (block.type === 'tool_use') {
          const toolName = this.toProviderToolName(block.name)

          const callProviderMetadata = {
            ...cacheProviderOptions(block),
            ...(replay === null
              ? { cherry: { omitGeminiThoughtSignature: true } }
              : (replay ?? this.buildToolCallProviderOptions(params.model, block.id)))
          }

          const result = toolResults.get(block.id)

          const base: Pick<DynamicToolUIPart, 'type' | 'toolName' | 'toolCallId' | 'callProviderMetadata'> = {
            type: 'dynamic-tool',
            toolName,
            toolCallId: block.id
          }

          if (Object.keys(callProviderMetadata).length) base.callProviderMetadata = callProviderMetadata

          const part: DynamicToolUIPart = result
            ? result.isError
              ? {
                  ...base,
                  state: 'output-error',
                  input: block.input,
                  errorText: result.output,
                  resultProviderMetadata: result.providerMetadata
                }
              : {
                  ...base,
                  state: 'output-available',
                  input: block.input,
                  output: result.output,
                  resultProviderMetadata: result.providerMetadata
                }
            : { ...base, state: 'input-available', input: block.input }

          parts.push(part)
        } else if (block.type === 'tool_result') {
          // The string output is absorbed into the matching tool_use part above;
          // relocated images surface here with call-id anchors for parallel results.
          const relocatedParts = toolResults.get(block.tool_use_id)?.relocatedParts

          if (relocatedParts?.length) {
            parts.push(...relocatedParts)
          }
        }
      }

      if (parts.length > 0) {
        messages.push({ id: nextUIMessageId(), role, parts })
      }
    }

    return messages
  }

  /**
   * Reconstruct per-tool-call provider metadata (Gemini thought-signature /
   * OpenRouter reasoning_details) from the reasoning caches, mirroring the
   * branch's assistant/tool-call providerOptions handling.
   */
  private buildToolCallProviderOptions(model: string | undefined, toolCallId: string): ProviderOptions | undefined {
    const options: ProviderOptions = {}

    if (model && isGemini3ModelId(toApiModelId(model))) {
      // Gemini 3 rejects a replayed functionCall whose signature is missing; the
      // Anthropic wire format has nowhere to carry it, so restore it from the cache.
      const thoughtSignature = this.caches.googleReasoningCache?.get(`google-${toolCallId}`)
      if (thoughtSignature !== undefined) {
        options.google = { thoughtSignature }
      }
    }
    const reasoningDetails = this.caches.openRouterReasoningCache?.get(`openrouter-${toolCallId}`)
    if (reasoningDetails) {
      options.openrouter = { reasoning_details: reasoningDetails }
    }

    return Object.keys(options).length > 0 ? options : undefined
  }

  /**
   * Convert Anthropic tools to an AI SDK `ToolSet` (client tools, no `execute`).
   */
  toAiSdkTools(
    params: MessageCreateParams | MessageCountTokensParams,
    targetEndpointType?: EndpointType
  ): ToolSet | undefined {
    const tools = params.tools

    if (!tools || tools.length === 0) return undefined
    this.prepareToolNames(tools)

    const aiSdkTools: ToolSet = {}

    for (const anthropicTool of tools) {
      // Client tools always carry `input_schema`; without it this is a server tool
      // (bash/web_search/text_editor/tool_search/…) only Anthropic's own backend executes.
      if (!('input_schema' in anthropicTool) || !anthropicTool.input_schema) continue
      const toolDef = anthropicTool
      const rawSchema = toolDef.input_schema
      const schema = rawSchema as JsonSchemaLike

      const definition = {
        description: sanitizeDescription(toolDef.description || ''),
        inputSchema: jsonSchema(schema),
        providerOptions: cacheProviderOptions(toolDef)
      }

      // Only Responses needs an explicit opt-out; omit elsewhere because CherryIN/Bedrock rejects unknown tool fields (#23378).
      if (typeof toolDef.strict === 'boolean') Object.assign(definition, { strict: toolDef.strict })
      else if (targetEndpointType === ENDPOINT_TYPE.OPENAI_RESPONSES) Object.assign(definition, { strict: false })

      const aiTool = tool(definition)
      aiSdkTools[this.toProviderToolName(toolDef.name)] = aiTool
    }

    return Object.keys(aiSdkTools).length > 0 ? aiSdkTools : undefined
  }

  /** Restore the client-visible identity after the target model calls a normalized tool. */
  toClientToolName(toolName: string): string {
    return this.clientToolNames.get(toolName) ?? toolName
  }

  private prepareToolNames(tools: MessageCreateParams['tools']): void {
    if (tools === this.mappedTools) return

    this.mappedTools = tools
    this.providerToolNames.clear()
    this.clientToolNames.clear()

    const names = [
      ...new Set(
        (tools ?? []).flatMap((toolDef) =>
          'name' in toolDef && typeof toolDef.name === 'string' ? [toolDef.name] : []
        )
      )
    ]

    for (const name of names.filter(isResponsesCompatibleToolName)) {
      this.providerToolNames.set(name, name)
      this.clientToolNames.set(name, name)
    }

    for (const name of names.filter((candidate) => !isResponsesCompatibleToolName(candidate)).sort()) {
      this.registerProviderToolName(name)
    }
  }

  /** Wire-safe name for a client tool name (identity when already compatible). */
  toProviderToolName(toolName: string): string {
    return this.providerToolNames.get(toolName) ?? this.registerProviderToolName(toolName)
  }

  private registerProviderToolName(toolName: string): string {
    if (isResponsesCompatibleToolName(toolName) && !this.clientToolNames.has(toolName)) {
      this.providerToolNames.set(toolName, toolName)
      this.clientToolNames.set(toolName, toolName)

      return toolName
    }

    let attempt = 0
    let providerToolName = buildResponsesToolName(toolName, attempt)

    while (this.clientToolNames.has(providerToolName)) {
      providerToolName = buildResponsesToolName(toolName, ++attempt)
    }

    this.providerToolNames.set(toolName, providerToolName)
    this.clientToolNames.set(providerToolName, toolName)

    return providerToolName
  }

  /**
   * Extract stream/generation options from Anthropic params
   */
  extractStreamOptions(params: MessageCreateParams): StreamTextOptions {
    const choice = params.tool_choice

    const options: StreamTextOptions = {
      maxOutputTokens: params.max_tokens,
      temperature: params.temperature,
      topP: params.top_p,
      topK: params.top_k,
      stopSequences: params.stop_sequences
    }

    if (params.output_config?.format?.type === 'json_schema') {
      options.output = Output.object({ schema: jsonSchema(params.output_config.format.schema) })
    }

    if (choice) {
      options.toolChoice =
        choice.type === 'tool'
          ? { type: 'tool', toolName: this.toProviderToolName(choice.name) }
          : choice.type === 'any'
            ? 'required'
            : choice.type
    }

    return options
  }

  /**
   * Extract provider-specific options from Anthropic params
   * Maps thinking configuration to provider-specific parameters
   */
  extractProviderOptions(
    provider: Provider,
    model: Model,
    params: MessageCreateParams,
    maxOutputTokens?: number,
    overrideReasoning = false
  ): ProviderOptions | undefined {
    const reasoning = overrideReasoning
      ? undefined
      : mapAnthropicThinkingToProviderOptions(
          provider,
          model,
          params.thinking,
          params.output_config?.effort,
          maxOutputTokens
        )

    if (model.endpointTypes?.[0] !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return reasoning
    const choice = params.tool_choice
    const anthropic: ProviderOptions['anthropic'] = { ...reasoning?.anthropic }

    if (params.cache_control) anthropic.cacheControl = { ...params.cache_control }

    if (choice && 'disable_parallel_tool_use' in choice && choice.disable_parallel_tool_use !== undefined)
      anthropic.disableParallelToolUse = choice.disable_parallel_tool_use

    return { ...reasoning, anthropic }
  }
}

export default AnthropicMessageConverter
