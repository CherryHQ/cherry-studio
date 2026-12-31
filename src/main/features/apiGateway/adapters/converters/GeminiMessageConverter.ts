/**
 * Gemini Message Converter
 *
 * Converts Google Generative Language (`generateContent`) request bodies to AI
 * SDK format. Handles `contents` (text / inline data / file data / function
 * calls + responses), `systemInstruction`, `tools.functionDeclarations`, and
 * `generationConfig`, native provider options and function selection.
 *
 * Wire types are declared locally (including ProtoJSON aliases for messages)
 * rather than imported from `@google/genai`, mirroring the other converters:
 * the payload is loosely validated at the route and parsed defensively here.
 */

import type { GoogleLanguageModelOptions } from '@ai-sdk/google'
import { UnsupportedFunctionalityError, type JSONSchema7 as JsonSchemaLike } from '@ai-sdk/provider'
import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { DynamicToolUIPart, FileUIPart, ReasoningUIPart, TextUIPart, ToolSet } from 'ai'
import { jsonSchema, Output, tool } from 'ai'

import type { CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { IMessageConverter, StreamTextOptions } from '../interfaces'
import { mapGeminiThinkingToProviderOptions } from './providerOptionsMapper'
import { inlineTextFileContent } from './textFileInlining'
import { isBlankToolName } from './toolName'

/** Inline binary payload (`inlineData`). */
interface GeminiBlob {
  mimeType?: string
  mime_type?: string
  data?: string
}

/** URI-referenced file payload (`fileData`). */
interface GeminiFileData {
  mimeType?: string
  mime_type?: string
  fileUri?: string
  file_uri?: string
}

interface GeminiFunctionCall {
  id?: string
  name?: string
  args?: Record<string, unknown>
}

/** Shared by ordinary content and multimodal function responses. */
interface GeminiMediaPart {
  inlineData?: GeminiBlob
  inline_data?: GeminiBlob
  fileData?: GeminiFileData
  file_data?: GeminiFileData
}

interface GeminiFunctionResponse {
  id?: string
  name?: string
  response?: Record<string, unknown>
  parts?: GeminiMediaPart[]
}

/** A single content part — exactly one payload field is set per Gemini's spec. */
interface GeminiPart extends GeminiMediaPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  thought_signature?: string
  functionCall?: GeminiFunctionCall
  function_call?: GeminiFunctionCall
  functionResponse?: GeminiFunctionResponse
  function_response?: GeminiFunctionResponse
}

interface GeminiContent {
  role?: string
  parts?: GeminiPart[]
}

interface GeminiFunctionDeclaration {
  name?: string
  description?: string
  /** Gemini `Schema` (OpenAPI subset, UPPERCASE `type`). */
  parameters?: unknown
  /** Standard JSON Schema (preferred when present). */
  parametersJsonSchema?: unknown
}

interface GeminiTool {
  functionDeclarations?: GeminiFunctionDeclaration[]
}

interface GeminiThinkingConfig {
  includeThoughts?: boolean
  thinkingBudget?: number
  /** Gemini 3 reasoning level (`low` / `high`), an alternative to `thinkingBudget`. */
  thinkingLevel?: string | number
}

interface GeminiGenerationConfig extends Pick<
  GoogleLanguageModelOptions,
  'responseModalities' | 'imageConfig' | 'mediaResolution' | 'audioTimestamp'
> {
  temperature?: number
  topP?: number
  topK?: number
  maxOutputTokens?: number
  stopSequences?: string[]
  thinkingConfig?: GeminiThinkingConfig
  presencePenalty?: number
  frequencyPenalty?: number
  seed?: number
  responseMimeType?: string
  responseSchema?: unknown
  responseJsonSchema?: JsonSchemaLike
}

/** `POST /v1beta/models/{model}:generateContent` request body. */
export interface GeminiGenerateContentRequest extends Pick<
  GoogleLanguageModelOptions,
  'safetySettings' | 'cachedContent' | 'labels' | 'serviceTier' | 'continuationToken'
> {
  contents?: GeminiContent[]
  systemInstruction?: GeminiContent | string
  system_instruction?: GeminiContent | string
  tools?: GeminiTool[]
  generationConfig?: GeminiGenerationConfig
  toolConfig?: {
    functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[]; streamFunctionCallArguments?: boolean }
    retrievalConfig?: GoogleLanguageModelOptions['retrievalConfig']
  }
}

let uiMessageSeq = 0
function nextUIMessageId(): string {
  return `gateway-msg-${Date.now()}-${uiMessageSeq++}`
}

/**
 * Some clients echo the model's calls but return only names. Use the preceding turn's
 * call order for those results, reserving IDs explicitly answered in the same batch.
 */
function callIdsForNameOnlyResponses(contents: GeminiContent[], contentIndex: number, parts: GeminiPart[]) {
  const ids = new Map<string, Array<string | undefined>>()
  if (!parts.some((p) => p.functionResponse && p.functionResponse.id === undefined)) return ids

  // Streaming AFC clients replay each model frame, including the empty terminal frame.
  let start = contentIndex
  while (start > 0 && contents[start - 1].role === 'model') start--

  const answered = new Set(parts.map((p) => p.functionResponse?.id))
  for (const content of contents.slice(start, contentIndex)) {
    if (!Array.isArray(content.parts)) continue
    for (const { functionCall } of content.parts) {
      if (!functionCall?.name || (functionCall.id !== undefined && answered.has(functionCall.id))) continue
      const queue = ids.get(functionCall.name)
      if (queue) queue.push(functionCall.id)
      else ids.set(functionCall.name, [functionCall.id])
    }
  }
  return ids
}

/** Extract the concatenated text of a `Content`/string (used for `systemInstruction`). */
function contentToText(content: GeminiContent | string | undefined): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content.parts)) return ''
  return content.parts
    .filter((part) => typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n')
}

/** Normalize only the envelope before pairing calls. Arguments and results use caller-defined keys. */
function normalizeContent(content: GeminiContent): GeminiContent {
  if (!Array.isArray(content.parts)) return content
  return {
    ...content,
    parts: content.parts.map((part) => {
      if (!part.function_call && !part.function_response && !part.thought_signature) return part
      return {
        ...part,
        functionCall: part.functionCall ?? part.function_call,
        functionResponse: part.functionResponse ?? part.function_response,
        thoughtSignature: part.thoughtSignature ?? part.thought_signature
      }
    })
  }
}

function mediaToFilePart(part: GeminiMediaPart): FileUIPart | undefined {
  const inline = part.inlineData ?? part.inline_data
  if (inline?.data) {
    const mediaType = (inline.mimeType ?? inline.mime_type) || 'application/octet-stream'
    return { type: 'file', mediaType, url: `data:${mediaType};base64,${inline.data}` }
  }
  const file = part.fileData ?? part.file_data
  const url = file?.fileUri ?? file?.file_uri
  if (!file || !url) return undefined
  return { type: 'file', mediaType: (file.mimeType ?? file.mime_type) || 'application/octet-stream', url }
}

interface FunctionResponseConversion {
  output: string
  relocatedParts: Array<TextUIPart | FileUIPart>
}

function functionResponseMediaAnchor(association: string, index: number): string {
  return `[tool-result attachment ${association} media=${index}]`
}

/**
 * Flatten a Gemini `functionResponse` into the plain-string tool output.
 *
 * Multimodal `parts` cannot ride inside the tool output: `convertToModelMessages`
 * only supports string/JSON tool outputs there, and OpenAI-style protocols have
 * no media tool content downstream — inlining base64 blows up the prompt (#17078).
 * Instead each media part becomes a `file` part relocated into the user message
 * that carried the functionResponse, and the output keeps a placeholder.
 */
function functionResponseToConversion(
  functionResponse: GeminiFunctionResponse,
  association: string
): FunctionResponseConversion {
  const response = functionResponse.response
  const base = response === undefined ? '' : typeof response === 'string' ? response : JSON.stringify(response)
  if (!Array.isArray(functionResponse.parts)) return { output: base, relocatedParts: [] }
  const media = functionResponse.parts.map(mediaToFilePart).filter((file) => file !== undefined)

  const lines: string[] = []
  const relocatedParts: Array<TextUIPart | FileUIPart> = []
  for (const [index, file] of media.entries()) {
    const anchor = functionResponseMediaAnchor(association, index + 1)
    // Text payloads are normalized to text parts at this protocol boundary —
    // see textFileInlining.ts. Full content: the gateway caller owns its window.
    const text = inlineTextFileContent(file.mediaType, file.url)
    if (text !== undefined) {
      lines.push(`${anchor} (${file.mediaType}): inlined as text in the following user message`)
      relocatedParts.push({ type: 'text', text: anchor }, { type: 'text', text })
      continue
    }
    lines.push(`${anchor} (${file.mediaType}): attached in the following user message`)
    relocatedParts.push({ type: 'text', text: anchor }, file)
  }
  return { output: [base, ...lines].filter(Boolean).join('\n'), relocatedParts }
}

/**
 * Recursively lower-case a Gemini `Schema`'s UPPERCASE `type` enums (`STRING`,
 * `OBJECT`, …) into the JSON Schema vocabulary the SDK expects. Modern
 * clients send `parametersJsonSchema` (already JSON Schema) and skip this.
 */
function geminiSchemaToJsonSchema(schema: unknown): JsonSchemaLike {
  if (!schema || typeof schema !== 'object') return {}
  const source = schema as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'type' && typeof value === 'string') {
      const lowered = value.toLowerCase()
      if (lowered !== 'type_unspecified') result.type = lowered
    } else if (key === 'properties' && value && typeof value === 'object') {
      const properties: Record<string, unknown> = {}
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        properties[propName] = geminiSchemaToJsonSchema(propSchema)
      }
      result.properties = properties
    } else if (key === 'items') {
      result.items = geminiSchemaToJsonSchema(value)
    } else if (key === 'anyOf' && Array.isArray(value)) {
      result.anyOf = value.map(geminiSchemaToJsonSchema)
    } else {
      result[key] = value
    }
  }
  return result
}

/**
 * Gemini Message Converter
 *
 * Converts a Gemini `GenerateContentRequest` to AI SDK `CherryUIMessage[]` +
 * `ToolSet` for the gateway's unified `AiStreamManager` pipeline.
 */
export class GeminiMessageConverter implements IMessageConverter<GeminiGenerateContentRequest> {
  /**
   * Convert Gemini `contents` (+ `systemInstruction`) to `CherryUIMessage[]`.
   *
   * `systemInstruction` becomes a leading `role: 'system'` message.
   * `functionResponse` parts are folded into the matching assistant
   * `functionCall`'s `dynamic-tool` part so `convertToModelMessages`
   * reconstructs the call/result pair coherently. Calls and responses are paired by
   * their explicit id when present (Gemini 3); id-less payloads (Gemini 1.5/2.0/2.5)
   * fall back to a per-name FIFO queue so parallel same-name calls stay paired 1:1.
   */
  toUIMessages(params: GeminiGenerateContentRequest): CherryUIMessage[] {
    const messages: CherryUIMessage[] = []

    const systemText = contentToText(params.systemInstruction ?? params.system_instruction)
    if (systemText) {
      messages.push({ id: nextUIMessageId(), role: 'system', parts: [{ type: 'text', text: systemText }] })
    }

    const contents = Array.isArray(params.contents) ? params.contents.map(normalizeContent) : []

    // Pre-collect explicit functionCall IDs so Pass 1 can assign final synthetic IDs once and
    // label relocated tool-response media with the exact call ID emitted for the paired call.
    const explicitCallIds = new Set<string>()
    for (const content of contents) {
      if (!Array.isArray(content.parts)) continue
      for (const part of content.parts) {
        if (part.functionCall?.id !== undefined) explicitCallIds.add(part.functionCall.id)
      }
    }

    // Pair responses against already-seen pending calls in document order so a later explicit id
    // cannot steal an earlier client-backfilled response, while avoiding synthetic toolCallId collisions.
    type PendingCall = { partKey: string; toolCallId: string }
    const pendingCallsById = new Map<string, PendingCall[]>()
    const pendingIdlessCallsByName = new Map<string, PendingCall[]>()
    const assignedCallIds = new Map<string, string>()
    const usedCallIds = new Set<string>()
    const matchedOutputs = new Map<string, string>()
    const responseConversions = new Map<string, FunctionResponseConversion>()
    const responseSequenceByName = new Map<string, number>()
    const enqueueCall = (map: Map<string, PendingCall[]>, key: string, call: PendingCall) => {
      const queue = map.get(key)
      if (queue) queue.push(call)
      else map.set(key, [call])
    }
    let toolCallSeq = 0
    const nextSyntheticCallId = (toolName: string): string => {
      let candidate: string
      do {
        candidate = `${toolName}-${toolCallSeq++}`
      } while (explicitCallIds.has(candidate))
      return candidate
    }

    for (const [contentIndex, content] of contents.entries()) {
      if (!Array.isArray(content.parts)) continue
      const nameOnlyIds = callIdsForNameOnlyResponses(contents, contentIndex, content.parts)
      for (const [partIndex, part] of content.parts.entries()) {
        const partKey = `${contentIndex}:${partIndex}`
        const functionCall = part.functionCall
        if (functionCall) {
          const toolName =
            typeof functionCall.name === 'string' && !isBlankToolName(functionCall.name)
              ? functionCall.name.trim()
              : 'unknown'
          const toolCallId =
            functionCall.id !== undefined && !usedCallIds.has(functionCall.id)
              ? functionCall.id
              : nextSyntheticCallId(toolName)
          usedCallIds.add(toolCallId)
          assignedCallIds.set(partKey, toolCallId)
          if (functionCall.id !== undefined) {
            enqueueCall(pendingCallsById, functionCall.id, { partKey, toolCallId })
          } else if (typeof functionCall.name === 'string' && !isBlankToolName(functionCall.name)) {
            enqueueCall(pendingIdlessCallsByName, functionCall.name.trim(), { partKey, toolCallId })
          }
        }
        const functionResponse = part.functionResponse
        if (!functionResponse) continue
        const name = functionResponse.name ?? 'unknown'
        const responseIndex = (responseSequenceByName.get(name) ?? 0) + 1
        responseSequenceByName.set(name, responseIndex)
        /**
         * @quirk gemini-orphan-function-response-id: pre-May-2026 gemini-cli ids responses only
         * @why Client-generated functionResponse.id misses id-less functionCall; fall back to name FIFO
         * @revisit All supported Gemini CLI clients echo consistent ids on both call and response
         */
        const responseId = functionResponse.id ?? nameOnlyIds.get(name)?.shift()
        const matchedCall =
          (responseId !== undefined ? pendingCallsById.get(responseId)?.shift() : undefined) ??
          (functionResponse.name !== undefined
            ? pendingIdlessCallsByName.get(functionResponse.name)?.shift()
            : undefined)
        const association =
          matchedCall !== undefined
            ? `call_id=${JSON.stringify(matchedCall.toolCallId)}`
            : functionResponse.id !== undefined
              ? `call_id=${JSON.stringify(functionResponse.id)}`
              : `call_name=${JSON.stringify(name)} response_index=${responseIndex}`
        const conversion = functionResponseToConversion(functionResponse, association)
        responseConversions.set(partKey, conversion)
        if (matchedCall !== undefined) matchedOutputs.set(matchedCall.partKey, conversion.output)
      }
    }

    for (const [contentIndex, content] of contents.entries()) {
      const role = content.role === 'model' ? 'assistant' : 'user'
      if (!Array.isArray(content.parts)) continue

      const parts: CherryUIMessage['parts'] = []
      for (const [partIndex, part] of content.parts.entries()) {
        // Gemini 3 attaches an opaque `thoughtSignature` (and `thought: true` on
        // interim preview media) to the model's thought / text / file / functionCall
        // parts and requires it echoed back verbatim on the next turn (missing it →
        // HTTP 400). Carry it through AI SDK provider metadata so the Google provider
        // re-sends it (mirrors AnthropicMessageConverter).
        const signatureMetadata = part.thoughtSignature
          ? { google: { thoughtSignature: part.thoughtSignature } }
          : undefined
        const file = mediaToFilePart(part)
        const fileMetadata =
          part.thought === true || part.thoughtSignature
            ? {
                google: {
                  ...(part.thought === true ? { thought: true } : {}),
                  ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {})
                }
              }
            : undefined
        if (typeof part.text === 'string' && part.text.length > 0) {
          if (part.thought) {
            const reasoning: ReasoningUIPart = { type: 'reasoning', text: part.text }
            if (signatureMetadata) reasoning.providerMetadata = signatureMetadata
            parts.push(reasoning)
          } else {
            const text: TextUIPart = { type: 'text', text: part.text }
            if (signatureMetadata) text.providerMetadata = signatureMetadata
            parts.push(text)
          }
        } else if (file) {
          // Text payloads are normalized at this protocol boundary — see
          // textFileInlining.ts. Remote-URL files stay file parts.
          const text = inlineTextFileContent(file.mediaType, file.url)
          if (text !== undefined) {
            parts.push({ type: 'text', text })
          } else {
            if (fileMetadata) file.providerMetadata = fileMetadata
            parts.push(file)
          }
        } else if (part.functionCall) {
          const partKey = `${contentIndex}:${partIndex}`
          const toolName =
            typeof part.functionCall.name === 'string' && !isBlankToolName(part.functionCall.name)
              ? part.functionCall.name.trim()
              : 'unknown'
          const toolCallId = assignedCallIds.get(partKey)!
          const output = matchedOutputs.get(partKey)
          const base = {
            type: 'dynamic-tool' as const,
            toolName,
            toolCallId,
            ...(signatureMetadata ? { callProviderMetadata: signatureMetadata } : {})
          }
          const toolPart: DynamicToolUIPart =
            output !== undefined
              ? { ...base, state: 'output-available', input: part.functionCall.args ?? {}, output }
              : { ...base, state: 'input-available', input: part.functionCall.args ?? {} }
          parts.push(toolPart)
        } else if (part.functionResponse) {
          // The string output is absorbed into the matching functionCall part above;
          // relocated media surface here with a stable call/response anchor.
          parts.push(...(responseConversions.get(`${contentIndex}:${partIndex}`)?.relocatedParts ?? []))
        }
      }

      if (parts.length > 0) {
        messages.push({ id: nextUIMessageId(), role, parts })
      }
    }

    return messages
  }

  /**
   * Convert Gemini `tools[].functionDeclarations` to an AI SDK `ToolSet` (client
   * tools, no `execute`). Built-in Gemini tools (googleSearch, codeExecution, …)
   * carry no `functionDeclarations` and are skipped.
   */
  toAiSdkTools(params: GeminiGenerateContentRequest): ToolSet | undefined {
    const tools = params.tools
    if (!Array.isArray(tools) || tools.length === 0) return undefined

    const aiSdkTools: ToolSet = {}
    for (const geminiTool of tools) {
      const declarations = geminiTool.functionDeclarations
      if (!Array.isArray(declarations)) continue
      for (const declaration of declarations) {
        if (typeof declaration.name !== 'string' || isBlankToolName(declaration.name)) continue
        const rawSchema =
          declaration.parametersJsonSchema !== undefined
            ? (declaration.parametersJsonSchema as JsonSchemaLike)
            : geminiSchemaToJsonSchema(declaration.parameters)
        aiSdkTools[declaration.name] = tool({
          description: declaration.description || '',
          ...(params.toolConfig?.functionCallingConfig?.mode === 'VALIDATED' && { strict: true }),
          inputSchema: jsonSchema(rawSchema)
        })
      }
    }
    return Object.keys(aiSdkTools).length > 0 ? aiSdkTools : undefined
  }

  /** Extract standard AI SDK generation and function-selection options. */
  extractStreamOptions(params: GeminiGenerateContentRequest): StreamTextOptions {
    const config = params.generationConfig ?? {}
    if (config.responseMimeType && !['text/plain', 'application/json'].includes(config.responseMimeType)) {
      throw new UnsupportedFunctionalityError({ functionality: `Gemini responseMimeType: ${config.responseMimeType}` })
    }
    const schema =
      config.responseJsonSchema ??
      (config.responseSchema !== undefined ? geminiSchemaToJsonSchema(config.responseSchema) : undefined)
    const selection = params.toolConfig?.functionCallingConfig
    const allowed = selection?.allowedFunctionNames
    const restricted = allowed?.length && ['ANY', 'VALIDATED'].includes(selection?.mode ?? '') ? allowed : undefined
    const names = new Set(params.tools?.flatMap((tool) => tool.functionDeclarations?.map((fn) => fn.name) ?? []))
    if (restricted?.some((name) => !names.has(name))) {
      throw new UnsupportedFunctionalityError({ functionality: 'Gemini allowedFunctionNames must name declared tools' })
    }
    let toolChoice: StreamTextOptions['toolChoice']
    switch (selection?.mode) {
      case undefined:
      case 'MODE_UNSPECIFIED':
        break
      case 'AUTO':
      case 'VALIDATED':
        toolChoice = 'auto'
        break
      case 'NONE':
        toolChoice = 'none'
        break
      case 'ANY':
        toolChoice = restricted?.length === 1 ? { type: 'tool', toolName: restricted[0] } : 'required'
        break
      default:
        throw new UnsupportedFunctionalityError({ functionality: `Gemini function calling mode: ${selection?.mode}` })
    }
    return {
      maxOutputTokens: config.maxOutputTokens,
      temperature: config.temperature,
      topP: config.topP,
      topK: config.topK,
      stopSequences: config.stopSequences,
      ...(config.presencePenalty !== undefined && { presencePenalty: config.presencePenalty }),
      ...(config.frequencyPenalty !== undefined && { frequencyPenalty: config.frequencyPenalty }),
      ...(config.seed !== undefined && { seed: config.seed }),
      ...(toolChoice && { toolChoice }),
      ...(restricted && (selection?.mode === 'VALIDATED' || restricted.length > 1) && { activeTools: restricted }),
      ...(schema !== undefined
        ? { output: Output.object({ schema: jsonSchema(schema) }) }
        : config.responseMimeType === 'application/json'
          ? { output: Output.json() }
          : {})
    }
  }

  extractProviderOptions(
    provider: Provider,
    model: Model,
    params: GeminiGenerateContentRequest,
    maxOutputTokens?: number,
    overrideReasoning = false
  ): ProviderOptions | undefined {
    const config = params.generationConfig ?? {}
    const reasoning =
      !overrideReasoning && config.thinkingConfig
        ? mapGeminiThinkingToProviderOptions(provider, model, config.thinkingConfig, maxOutputTokens)
        : undefined
    if (!model.endpointTypes?.includes(ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)) return reasoning
    const options = {
      ...(params.safetySettings !== undefined && { safetySettings: params.safetySettings }),
      ...(params.cachedContent !== undefined && { cachedContent: params.cachedContent }),
      ...(params.labels !== undefined && { labels: params.labels }),
      ...(params.serviceTier !== undefined && { serviceTier: params.serviceTier }),
      ...(params.continuationToken !== undefined && { continuationToken: params.continuationToken }),
      ...(config.responseModalities !== undefined && { responseModalities: config.responseModalities }),
      ...(config.imageConfig !== undefined && { imageConfig: config.imageConfig }),
      ...(config.mediaResolution !== undefined && { mediaResolution: config.mediaResolution }),
      ...(config.audioTimestamp !== undefined && { audioTimestamp: config.audioTimestamp }),
      ...(params.toolConfig?.retrievalConfig !== undefined && { retrievalConfig: params.toolConfig.retrievalConfig }),
      ...(params.toolConfig?.functionCallingConfig?.streamFunctionCallArguments !== undefined && {
        streamFunctionCallArguments: params.toolConfig.functionCallingConfig.streamFunctionCallArguments
      }),
      ...reasoning?.google
    }
    return Object.keys(options).length > 0 ? { ...reasoning, google: options } : reasoning
  }
}

export default GeminiMessageConverter
