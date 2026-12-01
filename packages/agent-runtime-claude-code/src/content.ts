import { isJSONArray, isJSONValue, type JSONArray, type JSONObject } from '@ai-sdk/provider'
import type { SDKAssistantMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

import { immutable, type RuntimeMessage } from '@cherrystudio/agent-runtime'

export type NativeBlock =
  | SDKAssistantMessage['message']['content'][number]
  | Exclude<SDKUserMessage['message']['content'], string>[number]

type Part = RuntimeMessage['parts'][number]

type Metadata = NonNullable<Extract<Part, { type: 'text' }>['providerMetadata']>
type ToolPart = Extract<Part, { type: 'dynamic-tool' }>
export type ToolResult =
  | Pick<Extract<ToolPart, { state: 'output-available' }>, 'toolCallId' | 'state' | 'output'>
  | Pick<Extract<ToolPart, { state: 'output-error' }>, 'toolCallId' | 'state' | 'errorText' | 'resultProviderMetadata'>
export type ProjectedBlock = { type: NativeBlock['type']; part: Part } | { result: ToolResult }

type NativeCitation = NonNullable<Extract<NativeBlock, { type: 'text' }>['citations']>[number]

export function citationMetadata(citation: Readonly<NativeCitation>): JSONObject {
  return immutable(citation)
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Archived blocks are raw JSON; this only checks the container, leaving consumed field validation to each decoder.
function object(value: unknown):
  | {
      type?: unknown
      id?: unknown
      content?: unknown
      text?: unknown
      citations?: unknown
      thinking?: unknown
      signature?: unknown
      data?: unknown
      name?: unknown
      input?: unknown
      server_name?: unknown
      tool_use_id?: unknown
      is_error?: unknown
      source?: unknown
      media_type?: unknown
      url?: unknown
    }
  | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function textPart(text: string, partial: boolean, citations?: JSONArray): Part {
  return {
    type: 'text',
    text,
    state: partial ? 'streaming' : 'done',
    ...(citations && { providerMetadata: { anthropic: { citations } } })
  }
}

function reasoningPart(text: string, partial: boolean, metadata: Metadata['anthropic']): Part {
  return { type: 'reasoning', text, state: partial ? 'streaming' : 'done', providerMetadata: { anthropic: metadata } }
}

function toolPart(
  type: Extract<NativeBlock, { id: string }>['type'],
  id: string,
  name: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Tool schemas own their input shape; live and archived tool calls retain the original payload here.
  input: unknown,
  partial: boolean,
  serverName?: string
): Part {
  return {
    type: 'dynamic-tool',
    toolCallId: id,
    toolName: name,
    input: input ?? {},
    state: partial ? 'input-streaming' : 'input-available',
    callProviderMetadata: { anthropic: { type, ...(serverName !== undefined && { serverName }) } }
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Native and archived tool results have tool-specific bodies; only checked text fields become error text.
function toolResult(toolCallId: string, output: unknown, isError = false): ToolResult {
  const errorType = object(output)?.type
  if (!isError && !(typeof errorType === 'string' && errorType.endsWith('_error'))) {
    return { toolCallId, state: 'output-available', output }
  }
  let errorText: string
  if (typeof output === 'string') errorText = output
  else if (Array.isArray(output)) {
    const parts: readonly unknown[] = output
    const texts: string[] = []

    for (const part of parts) {
      const block = object(part)

      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    }

    errorText = texts.join('\n')
  } else errorText = JSON.stringify(output)
  return {
    toolCallId,
    state: 'output-error',
    errorText,
    ...(isJSONValue(output) && { resultProviderMetadata: { anthropic: { result: immutable(output) } } })
  }
}

function filePart(mediaType: string, url: string): Part {
  return { type: 'file', mediaType, url }
}

export function projectBlock(block: NativeBlock, partial: boolean): ProjectedBlock | undefined {
  const type = block.type

  switch (block.type) {
    case 'text':
      return { type, part: textPart(block.text, partial, block.citations?.map(citationMetadata)) }
    case 'thinking':
      return { type, part: reasoningPart(block.thinking, partial, { signature: block.signature }) }
    case 'redacted_thinking':
      return { type, part: reasoningPart('', partial, { redactedData: block.data }) }
    case 'tool_use':
    case 'server_tool_use':
    case 'mcp_tool_use':
      return {
        type,
        part: toolPart(
          block.type,
          block.id,
          block.name,
          block.input,
          partial,
          'server_name' in block ? block.server_name : undefined
        )
      }
    case 'tool_result':
    case 'mcp_tool_result':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
    case 'advisor_tool_result':
    case 'code_execution_tool_result':
    case 'bash_code_execution_tool_result':
    case 'text_editor_code_execution_tool_result':
    case 'tool_search_tool_result':
      return {
        type: block.type,
        result: toolResult(block.tool_use_id, block.content ?? '', 'is_error' in block && block.is_error === true)
      }
    case 'image':
    case 'document': {
      const source = block.source

      const mediaType =
        'media_type' in source ? source.media_type : block.type === 'image' ? 'image/*' : 'application/pdf'

      switch (source.type) {
        case 'url':
          return { type, part: filePart(mediaType, source.url) }
        case 'base64':
          return { type, part: filePart(mediaType, `data:${mediaType};base64,${source.data}`) }
        case 'text':
          return {
            type,
            part: filePart(mediaType, `data:${mediaType};base64,${Buffer.from(source.data).toString('base64')}`)
          }
        case 'content':
          return undefined
        default: {
          const exhaustive: never = source
          void exhaustive

          return undefined
        }
      }
    }

    // These native references/control blocks have no resolved public display part.
    case 'search_result':
    case 'container_upload':
    case 'compaction':
      return undefined
    default: {
      const exhaustive: never = block
      void exhaustive

      return undefined
    }
  }
}

/** Decode only fields the projection consumes; do not assert an archive payload is a complete SDK message. */
export function decodeArchiveContent(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Native archive message bodies are unvalidated; decode only supported block fields and skip malformed entries.
  value: unknown,
  partial: boolean
):
  | {
      id?: string
      blocks: (ProjectedBlock | undefined)[]
    }
  | undefined {
  const body = object(value)

  if (!body) return undefined
  const content = typeof body.content === 'string' ? [{ type: 'text', text: body.content }] : body.content

  if (!Array.isArray(content)) return undefined

  return {
    id: typeof body.id === 'string' ? body.id : undefined,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- An archive content array may mix malformed and supported blocks; validate each consumed field below.
    blocks: content.map((value: unknown): ProjectedBlock | undefined => {
      const block = object(value)

      if (!block) return undefined

      switch (block.type) {
        case 'text':
          return typeof block.text === 'string'
            ? {
                type: block.type,
                part: textPart(
                  block.text,
                  partial,
                  isJSONArray(block.citations) ? immutable(block.citations) : undefined
                )
              }
            : undefined
        case 'thinking':
          return typeof block.thinking === 'string'
            ? {
                type: block.type,
                part: reasoningPart(
                  block.thinking,
                  partial,
                  typeof block.signature === 'string' ? { signature: block.signature } : {}
                )
              }
            : undefined
        case 'redacted_thinking':
          return typeof block.data === 'string'
            ? { type: block.type, part: reasoningPart('', partial, { redactedData: block.data }) }
            : undefined
        case 'tool_use':
        case 'server_tool_use':
        case 'mcp_tool_use':
          return typeof block.id === 'string' && typeof block.name === 'string'
            ? {
                type: block.type,
                part: toolPart(
                  block.type,
                  block.id,
                  block.name,
                  block.input,
                  partial,
                  typeof block.server_name === 'string' ? block.server_name : undefined
                )
              }
            : undefined
        case 'tool_result':
        case 'mcp_tool_result':
        case 'web_search_tool_result':
        case 'web_fetch_tool_result':
        case 'advisor_tool_result':
        case 'code_execution_tool_result':
        case 'bash_code_execution_tool_result':
        case 'text_editor_code_execution_tool_result':
        case 'tool_search_tool_result':
          return typeof block.tool_use_id === 'string'
            ? { result: toolResult(block.tool_use_id, block.content ?? '', block.is_error === true) }
            : undefined
        case 'image':
        case 'document': {
          const source = object(block.source)

          if (!source) return undefined

          const mediaType =
            typeof source.media_type === 'string'
              ? source.media_type
              : block.type === 'image'
                ? 'image/*'
                : 'application/pdf'

          if (source.type === 'url' && typeof source.url === 'string')
            return { type: block.type, part: filePart(mediaType, source.url) }

          if ((source.type === 'base64' || source.type === 'text') && typeof source.data === 'string') {
            const data = source.type === 'base64' ? source.data : Buffer.from(source.data).toString('base64')

            return { type: block.type, part: filePart(mediaType, `data:${mediaType};base64,${data}`) }
          }

          return undefined
        }

        case 'search_result':
        case 'container_upload':
        case 'compaction':
          return undefined
        default:
          return undefined
      }
    })
  }
}
