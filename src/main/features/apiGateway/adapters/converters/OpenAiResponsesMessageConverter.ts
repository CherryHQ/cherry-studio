/**
 * OpenAI Responses API Message Converter
 *
 * Converts OpenAI Responses API format to AI SDK format.
 * Uses types from @cherrystudio/openai SDK.
 */

import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { DynamicToolUIPart, FileUIPart, ReasoningUIPart, TextUIPart, ToolSet } from 'ai'
import { jsonSchema, tool } from 'ai'
import mime from 'mime'

import type OpenAI from '@cherrystudio/openai'
import { loggerService } from '@logger'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { type DataUrlParts, parseDataUrl } from '@shared/utils/dataUrl'

import type { IMessageConverter, StreamTextOptions } from '../interfaces'
import { openAiOutput } from './openAiOutput'
import type { ReasoningEffort } from './providerOptionsMapper'
import { mapReasoningEffortToProviderOptions } from './providerOptionsMapper'
import { ReplayToolIds } from './replayToolIds'
import { inlineTextFileContent } from './textFileInlining'
import { isBlankToolName } from './toolName'

const logger = loggerService.withContext('OpenAiResponsesMessageConverter')

let uiMessageSeq = 0
function nextUIMessageId(): string {
  return `gateway-msg-${Date.now()}-${uiMessageSeq++}`
}

// SDK types
type ResponseCreateParams = OpenAI.Responses.ResponseCreateParams
type EasyInputMessage = OpenAI.Responses.EasyInputMessage
type FunctionCallOutput = OpenAI.Responses.ResponseInputItem.FunctionCallOutput

interface NamespaceSubtool {
  type: 'function'
  name: string
  description?: string | null
  parameters?: Record<string, unknown> | null
  strict?: boolean | null
}

interface NamespaceToolDefinition {
  type: 'namespace'
  name: string
  description?: string | null
  tools: unknown[]
}

function isNamespaceToolDefinition(toolDef: unknown): toolDef is NamespaceToolDefinition {
  if (!toolDef || typeof toolDef !== 'object') return false
  const candidate = toolDef as Partial<NamespaceToolDefinition>
  return candidate.type === 'namespace' && Array.isArray(candidate.tools)
}

function isNamespaceSubtool(toolDef: unknown): toolDef is NamespaceSubtool {
  if (!toolDef || typeof toolDef !== 'object') return false
  const candidate = toolDef as Partial<NamespaceSubtool>
  return candidate.type === 'function' && typeof candidate.name === 'string'
}

function nextAvailableToolName(preferred: string, reserved: Set<string>): string {
  if (!reserved.has(preferred)) return preferred
  let suffix = 2
  while (reserved.has(`${preferred}__${suffix}`)) suffix += 1
  return `${preferred}__${suffix}`
}

/** A function_call_output split into the model-visible string output and relocated user parts. */
interface FunctionOutputConversion {
  output: string
  relocatedParts: Array<TextUIPart | FileUIPart>
}

function hasBase64PdfHeader(data: string): boolean {
  return Buffer.from(data.trimStart().slice(0, 16), 'base64').toString('latin1', 0, 5) === '%PDF-'
}

function normalizeInlineFileDataUrl(fileData: string, parsed: DataUrlParts | null, mediaType: string): string {
  if (parsed === null) return `data:${mediaType};base64,${fileData}`
  // AI SDK's splitDataUrl overwrites part.mediaType with '' when a data URL omits it;
  // only backfill PDF when the base64 payload itself carries a %PDF- header.
  const isPdfDataUrl =
    parsed.mediaType === 'application/pdf' ||
    (!parsed.mediaType && mediaType === 'application/pdf' && parsed.isBase64 && hasBase64PdfHeader(parsed.data))
  if (isPdfDataUrl) {
    const mediaTypeEnd = fileData.search(/[;,]/)
    if (fileData.slice(0, mediaTypeEnd) !== 'data:application/pdf') {
      return `data:application/pdf${fileData.slice(mediaTypeEnd)}`
    }
  }
  return fileData
}

function inputFilePart(item: {
  file_id?: string | null
  file_data?: string | null
  file_url?: string | null
  filename?: string | null
}): FileUIPart {
  if (!item.file_data && !item.file_url) {
    throw new UnsupportedFunctionalityError({ functionality: 'Responses file_id without file_data or file_url' })
  }
  const parsed = item.file_data ? parseDataUrl(item.file_data) : null
  const dataUrlType = parsed?.mediaType
  const filePath = item.file_url?.split(/[?#]/, 1)[0]
  const mediaType =
    dataUrlType ||
    (item.filename && mime.getType(item.filename)) ||
    (filePath && mime.getType(filePath)) ||
    'application/pdf'
  const url = item.file_data ? normalizeInlineFileDataUrl(item.file_data, parsed, mediaType) : item.file_url!
  return { type: 'file', mediaType, url, ...(item.filename && { filename: item.filename }) }
}

function functionOutputAttachmentAnchor(callId: string, kind: string, index: number): string {
  return `[tool-result attachment call_id=${JSON.stringify(callId)} ${kind}=${index}]`
}

/**
 * Convert a function_call_output payload for the `dynamic-tool` UI part.
 *
 * Image/file items cannot ride inside the tool output: `convertToModelMessages`
 * only supports string/JSON tool outputs there, and OpenAI-style protocols have
 * no media tool content downstream — inlining base64 blows up the prompt
 * (#17078). Instead each media item becomes a `file` part relocated into a user
 * message right after the tool call, and the output keeps a placeholder
 * pointing at it. Only provider-bound `file_id`-only items (not resolvable
 * cross-vendor) are downgraded to a placeholder alone.
 */
function functionOutputToConversion(callId: string, output: FunctionCallOutput['output']): FunctionOutputConversion {
  if (typeof output === 'string') return { output, relocatedParts: [] }
  const lines: string[] = []
  const relocatedParts: Array<TextUIPart | FileUIPart> = []
  let attachmentIndex = 0
  const attach = (kind: string, file: FileUIPart) => {
    const anchor = functionOutputAttachmentAnchor(callId, kind, ++attachmentIndex)
    const name = file.filename ? `, ${file.filename}` : ''
    // Text files are normalized to text parts at this protocol boundary — see
    // textFileInlining.ts. Full content: the gateway caller owns its window.
    const text = inlineTextFileContent(file.mediaType, file.url)
    if (text !== undefined) {
      lines.push(`${anchor} (${file.mediaType}${name}): inlined as text in the following user message`)
      relocatedParts.push(
        { type: 'text', text: anchor },
        { type: 'text', text: file.filename ? `Attached file "${file.filename}":\n${text}` : text }
      )
      return
    }
    lines.push(`${anchor} (${file.mediaType}${name}): attached in the following user message`)
    relocatedParts.push({ type: 'text', text: anchor }, file)
  }
  for (const item of output) {
    if (item.type === 'input_text') {
      lines.push(item.text)
    } else if (item.type === 'input_image' && item.image_url) {
      const mediaType = parseDataUrl(item.image_url)?.mediaType ?? 'image/*'
      attach('image', { type: 'file', mediaType, url: item.image_url })
    } else if (item.type === 'input_file' && (item.file_data || item.file_url)) {
      const parsed = item.file_data ? parseDataUrl(item.file_data) : null
      const dataUrlType = parsed?.mediaType
      const filePath = item.file_url?.split(/[?#]/, 1)[0]
      const mediaType =
        dataUrlType ||
        (item.filename && mime.getType(item.filename)) ||
        (filePath && mime.getType(filePath)) ||
        'application/octet-stream'
      const url = item.file_url || normalizeInlineFileDataUrl(item.file_data!, parsed, mediaType)
      attach('file', { type: 'file', mediaType, url, ...(item.filename ? { filename: item.filename } : {}) })
    } else {
      // file_id-only items reference provider-hosted files we can't resolve.
      lines.push(`[unsupported ${item.type} tool output item omitted]`)
    }
  }
  return { output: lines.join('\n'), relocatedParts }
}

/**
 * Extended ResponseCreateParams with reasoning_effort
 */
export type ResponsesCreateParams = ResponseCreateParams & {
  reasoning_effort?: ReasoningEffort
}

/**
 * OpenAI Responses Message Converter
 */
export class OpenAiResponsesMessageConverter implements IMessageConverter<ResponsesCreateParams> {
  private readonly namespacedTools = new Map<string, { name: string; namespace: string }>()
  private readonly scopedToolNames = new Map<string, string>()

  private indexTools(tools: ResponsesCreateParams['tools']): void {
    this.namespacedTools.clear()
    this.scopedToolNames.clear()
    if (!tools?.length) return

    const reserved = new Set<string>()
    for (const toolDef of tools) {
      if (toolDef.type === 'function' && !isBlankToolName(toolDef.name)) reserved.add(toolDef.name)
    }

    for (const toolDef of tools as readonly unknown[]) {
      if (!isNamespaceToolDefinition(toolDef) || isBlankToolName(toolDef.name)) continue
      for (const sub of toolDef.tools) {
        if (!isNamespaceSubtool(sub) || isBlankToolName(sub.name)) continue
        const flatName = nextAvailableToolName(`${toolDef.name}__${sub.name}`, reserved)
        reserved.add(flatName)
        this.namespacedTools.set(flatName, { name: sub.name, namespace: toolDef.name })
        this.scopedToolNames.set(`${toolDef.name}\0${sub.name}`, flatName)
      }
    }
  }

  resolveClientToolCall(toolName: string): { name: string; namespace?: string } {
    return this.namespacedTools.get(toolName) ?? { name: toolName }
  }

  /**
   * Convert Responses API params to AI SDK `CherryUIMessage[]`.
   *
   * `instructions` become a leading system UIMessage. `function_call` +
   * `function_call_output` items are paired into a single assistant
   * `dynamic-tool` part so `convertToModelMessages` rebuilds the call/result.
   * `reasoning` items become assistant reasoning parts — thinking-mode upstreams
   * require the chain back once a turn performed a tool call.
   */
  toUIMessages(params: ResponsesCreateParams): CherryUIMessage[] {
    this.indexTools(params.tools)
    const messages: CherryUIMessage[] = []

    if (params.instructions && typeof params.instructions === 'string') {
      messages.push({ id: nextUIMessageId(), role: 'system', parts: [{ type: 'text', text: params.instructions }] })
    }

    if (!params.input) return messages

    if (typeof params.input === 'string') {
      messages.push({ id: nextUIMessageId(), role: 'user', parts: [{ type: 'text', text: params.input }] })
      return messages
    }

    const inputArray = params.input

    // function_call items (callId → name + raw arguments) and their outputs.
    const ids = new ReplayToolIds()
    const functionCalls = new Map<string, { name: string; input: unknown }>()
    const functionOutputs = new Map<string, FunctionOutputConversion>()
    for (const item of inputArray) {
      if ('type' in item && item.type === 'function_call' && 'call_id' in item && 'name' in item) {
        const funcCall = item as OpenAI.Responses.ResponseFunctionToolCall & { namespace?: unknown }
        const ns =
          typeof funcCall.namespace === 'string' && !isBlankToolName(funcCall.namespace)
            ? funcCall.namespace
            : undefined
        const resolvedName = ns
          ? (this.scopedToolNames.get(`${ns}\0${funcCall.name}`) ?? `${ns}__${funcCall.name}`)
          : funcCall.name
        let input: unknown
        try {
          input = funcCall.arguments ? JSON.parse(funcCall.arguments) : {}
        } catch {
          input = { raw: funcCall.arguments }
        }
        functionCalls.set(ids.call(item, funcCall.call_id), { name: resolvedName, input })
      } else if ('type' in item && item.type === 'function_call_output') {
        const id = ids.result(item, item.call_id)
        functionOutputs.set(id, functionOutputToConversion(id, item.output))
      }
    }

    let functionGroup: CherryUIMessage | undefined
    for (const item of inputArray) {
      if (item.type !== 'function_call') functionGroup = undefined
      // reasoning → assistant reasoning part. Emitted just ahead of the message or
      // function_call it belongs to, and `coalesceConsecutiveSameRole` merges the two.
      if ('type' in item && item.type === 'reasoning') {
        const raw =
          item.content
            ?.filter((part) => part.type === 'reasoning_text')
            .map((part) => part.text)
            .join('') ?? ''
        const summary = item.summary?.map((part) => part.text).join('') ?? ''
        if (raw || summary || item.id || item.encrypted_content) {
          const metadata = {
            itemId: item.id,
            rawReasoningContent: false,
            ...(item.encrypted_content != null && { reasoningEncryptedContent: item.encrypted_content })
          }
          const parts: ReasoningUIPart[] = []
          if (raw) {
            const rawMetadata = { ...metadata, rawReasoningContent: true }
            parts.push({
              type: 'reasoning',
              text: raw,
              providerMetadata: { openai: rawMetadata, azure: rawMetadata, xai: rawMetadata }
            })
          }
          // Older gateway replies can mirror the same text in both fields.
          if (!raw || (summary && summary !== raw)) {
            parts.push({
              type: 'reasoning',
              text: summary,
              providerMetadata: { openai: metadata, azure: metadata, xai: metadata }
            })
          }
          messages.push({ id: nextUIMessageId(), role: 'assistant', parts })
        }
        continue
      }
      // Input or replayed output message (role + content)
      if ('role' in item && 'content' in item) {
        const converted = this.convertMessage(item)
        if (converted) messages.push(converted)
        continue
      }
      // function_call → assistant dynamic-tool part (pair with output if present)
      if ('type' in item && item.type === 'function_call' && 'call_id' in item) {
        const toolCallId = ids.get(item)
        const call = functionCalls.get(toolCallId)
        if (!call) continue
        const result = functionOutputs.get(toolCallId)
        const base = { type: 'dynamic-tool' as const, toolName: call.name, toolCallId }
        const part: DynamicToolUIPart = result
          ? { ...base, state: 'output-available', input: call.input, output: result.output }
          : { ...base, state: 'input-available', input: call.input }
        if (!functionGroup) {
          functionGroup = { id: nextUIMessageId(), role: 'assistant', parts: [] }
          messages.push(functionGroup)
        }
        functionGroup.parts.push(part)
        continue
      }
      // function_call_output: the string output is folded into its function_call
      // above; relocated tool-output media surface here as a user message.
      if ('type' in item && item.type === 'function_call_output') {
        const relocatedParts = functionOutputs.get(ids.get(item))?.relocatedParts
        if (relocatedParts?.length) {
          messages.push({ id: nextUIMessageId(), role: 'user', parts: [...relocatedParts] })
        }
      }
    }

    return messages
  }

  /**
   * Convert an input or replayed output message to a UIMessage (or null to skip).
   */
  private convertMessage(msg: EasyInputMessage | OpenAI.Responses.ResponseOutputMessage): CherryUIMessage | null {
    switch (msg.role) {
      case 'developer':
      case 'system':
        return this.convertSystemMessage(msg.content)
      case 'user':
        return this.convertUserMessage(msg.content)
      case 'assistant':
        return this.convertAssistantMessage(msg.content, 'phase' in msg ? msg.phase : undefined)
      default:
        return null
    }
  }

  private convertSystemMessage(content: EasyInputMessage['content']): CherryUIMessage | null {
    let text = ''
    if (typeof content === 'string') {
      text = content
    } else {
      text = content
        .filter((part) => part.type === 'input_text')
        .map((part) => part.text)
        .join('\n')
    }
    if (!text) return null
    return { id: nextUIMessageId(), role: 'system', parts: [{ type: 'text', text }] }
  }

  private convertUserMessage(content: EasyInputMessage['content']): CherryUIMessage | null {
    if (typeof content === 'string') {
      if (!content) return null
      return { id: nextUIMessageId(), role: 'user', parts: [{ type: 'text', text: content }] }
    }

    const parts: CherryUIMessage['parts'] = []
    for (const part of content) {
      if (part.type === 'input_text') {
        const p: TextUIPart = { type: 'text', text: part.text }
        parts.push(p)
      } else if (part.type === 'input_image') {
        const img = part
        if (img.image_url) {
          const mediaType = parseDataUrl(img.image_url)?.mediaType ?? 'image/*'
          const p: FileUIPart = { type: 'file', mediaType, url: img.image_url }
          parts.push(p)
        } else if (img.file_id) {
          throw new UnsupportedFunctionalityError({ functionality: 'Responses image file_id without image_url' })
        }
      } else if (part.type === 'input_file') {
        parts.push(inputFilePart(part))
      }
    }

    if (parts.length > 0) return { id: nextUIMessageId(), role: 'user', parts }
    return null
  }

  private convertAssistantMessage(
    content: EasyInputMessage['content'] | OpenAI.Responses.ResponseOutputMessage['content'],
    phase: unknown
  ): CherryUIMessage | null {
    const parts: CherryUIMessage['parts'] = []

    if (typeof content === 'string') {
      parts.push({ type: 'text', text: content })
    } else {
      for (const part of content) {
        if (part.type === 'input_text' || part.type === 'output_text') parts.push({ type: 'text', text: part.text })
      }
    }

    if (phase === 'commentary' || phase === 'final_answer') {
      for (const part of parts) {
        if (part.type === 'text') part.providerMetadata = { openai: { phase }, azure: { phase }, xai: { phase } }
      }
    }
    if (parts.length > 0) return { id: nextUIMessageId(), role: 'assistant', parts }
    return null
  }

  /**
   * Convert Responses API tools to an AI SDK `ToolSet` (client tools, no `execute`).
   */
  toAiSdkTools(params: ResponsesCreateParams): ToolSet | undefined {
    const tools = params.tools
    if (!tools || tools.length === 0) {
      this.indexTools(tools)
      return undefined
    }

    this.indexTools(tools)
    const aiSdkTools: ToolSet = {}
    const droppedTools: Array<{ index: number; path: string; name: string; description?: string | null }> = []

    for (const [index, toolDef] of tools.entries()) {
      if (toolDef.type === 'function') {
        if (isBlankToolName(toolDef.name)) {
          droppedTools.push({
            index,
            path: `tools[${index}].name`,
            name: toolDef.name,
            description: toolDef.description
          })
          continue
        }

        const funcTool = toolDef
        const schema = funcTool.parameters ?? { type: 'object' as const }

        aiSdkTools[funcTool.name] = tool({
          description: funcTool.description || '',
          inputSchema: jsonSchema(schema),
          ...(typeof funcTool.strict === 'boolean' ? { strict: funcTool.strict } : {})
        })
        continue
      }

      const rawToolDef: unknown = toolDef
      if (isNamespaceToolDefinition(rawToolDef)) {
        if (isBlankToolName(rawToolDef.name)) {
          droppedTools.push({
            index,
            path: `tools[${index}].name`,
            name: rawToolDef.name,
            description: rawToolDef.description
          })
          continue
        }
        for (const [subIndex, sub] of rawToolDef.tools.entries()) {
          if (!isNamespaceSubtool(sub)) continue
          if (isBlankToolName(sub.name)) {
            droppedTools.push({
              index,
              path: `tools[${index}].tools[${subIndex}].name`,
              name: sub.name,
              description: sub.description
            })
            continue
          }
          const flatName =
            this.scopedToolNames.get(`${rawToolDef.name}\0${sub.name}`) ?? `${rawToolDef.name}__${sub.name}`
          const schema = sub.parameters ?? { type: 'object' as const }
          aiSdkTools[flatName] = tool({
            description: sub.description || (rawToolDef.description ? `${rawToolDef.description}: ${sub.name}` : ''),
            inputSchema: jsonSchema(schema),
            ...(typeof sub.strict === 'boolean' ? { strict: sub.strict } : {})
          })
        }
      }
    }

    if (droppedTools.length > 0) {
      logger.warn('Dropped tools with empty or whitespace-only names before provider request', {
        inputFormat: 'openai-responses',
        model: params.model,
        droppedTools
      })
    }

    return Object.keys(aiSdkTools).length > 0 ? aiSdkTools : undefined
  }

  private extractToolChoice(params: ResponsesCreateParams): Pick<StreamTextOptions, 'toolChoice' | 'activeTools'> {
    const choice = params.tool_choice
    if (choice === 'auto' || choice === 'none' || choice === 'required') {
      return { toolChoice: choice }
    }
    if (!choice || typeof choice !== 'object') return {}

    let toolsIndexed = false
    const resolveToolName = (name: string, namespace: unknown): string => {
      const ns = typeof namespace === 'string' && !isBlankToolName(namespace) ? namespace : undefined
      if (!ns) return name
      if (!toolsIndexed) {
        this.indexTools(params.tools)
        toolsIndexed = true
      }
      return this.scopedToolNames.get(`${ns}\0${name}`) ?? `${ns}__${name}`
    }

    if (choice.type === 'function') {
      if (typeof choice.name !== 'string' || isBlankToolName(choice.name)) return {}
      const namespace = 'namespace' in choice ? choice.namespace : undefined
      return { toolChoice: { type: 'tool', toolName: resolveToolName(choice.name, namespace) } }
    }

    if (choice.type === 'allowed_tools' && (choice.mode === 'auto' || choice.mode === 'required')) {
      const allowedNames = new Set<string>()
      if (Array.isArray(choice.tools)) {
        for (const entry of choice.tools) {
          if (entry && typeof entry === 'object' && entry.type === 'function' && typeof entry.name === 'string') {
            if (isBlankToolName(entry.name)) continue
            allowedNames.add(resolveToolName(entry.name, entry.namespace))
          }
        }
      }
      if (allowedNames.size === 0) return {}
      return { toolChoice: choice.mode, activeTools: [...allowedNames] }
    }

    return {}
  }

  /**
   * Extract stream/generation options from Responses API params
   */
  extractStreamOptions(params: ResponsesCreateParams): StreamTextOptions {
    return {
      maxOutputTokens: params.max_output_tokens ?? undefined,
      temperature: params.temperature ?? undefined,
      topP: params.top_p ?? undefined,
      ...(params.text?.format && { output: openAiOutput(params.text.format) }),
      ...this.extractToolChoice(params)
    }
  }

  /**
   * Extract provider-specific options from Responses API params
   */
  extractProviderOptions(
    provider: Provider,
    model: Model,
    params: ResponsesCreateParams,
    maxOutputTokens?: number,
    overrideReasoning = false
  ): ProviderOptions | undefined {
    const base = overrideReasoning
      ? undefined
      : mapReasoningEffortToProviderOptions(
          provider,
          model,
          params.reasoning?.effort ?? params.reasoning_effort,
          maxOutputTokens
        )
    const summary = params.reasoning?.summary
    const parallelToolCalls = params.parallel_tool_calls
    const extraOpenAi: Record<string, unknown> = {
      ...(summary === 'auto' || summary === 'concise' || summary === 'detailed' ? { reasoningSummary: summary } : {}),
      ...(typeof parallelToolCalls === 'boolean' ? { parallelToolCalls } : {})
    }
    if (Object.keys(extraOpenAi).length === 0) return base
    const existingOpenAi =
      base?.openai && typeof base.openai === 'object' && !Array.isArray(base.openai)
        ? (base.openai as Record<string, unknown>)
        : undefined
    return {
      ...base,
      openai: { ...existingOpenAi, ...extraOpenAi }
    } as ProviderOptions
  }
}

export default OpenAiResponsesMessageConverter
