import { getToolName, isToolUIPart } from 'ai'
import type { DynamicToolUIPart, ToolUIPart, UIMessagePart, UIDataTypes, UITools } from 'ai'

import { extractOutputMetadata } from '@renderer/utils/message/toolOutput'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'

type ToolResponsePart = ToolUIPart<UITools> | DynamicToolUIPart

const TOOL_TEXT_BUDGET = 50_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function omittedBlockLabels(content: readonly unknown[]): string[] {
  const counts = new Map<string, number>()
  for (const item of content) {
    if (!isRecord(item)) continue
    const type = typeof item.type === 'string' && item.type.trim() ? item.type.trim() : 'unknown'
    if (type === 'text' && typeof item.text === 'string') continue
    const resource = isRecord(item.resource) ? item.resource : undefined
    // Embedded resources carrying plain text are included as text by the caller.
    if (type === 'resource' && typeof resource?.text === 'string') continue
    const mimeType =
      typeof item.mimeType === 'string' && item.mimeType.trim()
        ? item.mimeType.trim()
        : typeof resource?.mimeType === 'string' && resource.mimeType.trim()
          ? resource.mimeType.trim()
          : undefined
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined
    const detail = mimeType ?? name
    const label = detail ? `${type} (${detail})` : type
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts.entries()].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
}

function extractOutputText(output: unknown): { text: string; omittedBlocks: string[] } {
  if (output === undefined || output === null || output === '') return { text: '', omittedBlocks: [] }
  if (typeof output === 'string') return { text: output, omittedBlocks: [] }

  // MCP envelope already unwrapped by caller via extractOutputMetadata, but
  // defensively handle `{ content: [...] }` shapes here too. Non-text blocks
  // (image/audio/resource) are never dumped — their payloads can be large
  // base64 — instead they surface as omission markers.
  const content =
    isRecord(output) && 'content' in output
      ? (output as { content?: unknown }).content
      : Array.isArray(output)
        ? output
        : undefined

  if (Array.isArray(content)) {
    const texts: string[] = []
    for (const item of content) {
      if (!isRecord(item)) continue
      if (item.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text)
      } else if (item.type === 'resource' && isRecord(item.resource) && typeof item.resource.text === 'string') {
        texts.push(item.resource.text)
      }
    }
    let text = texts.join('\n\n')
    // Preserve structured MCP payloads that live outside the content blocks.
    if (isRecord(output) && output.structuredContent !== undefined) {
      try {
        const json = JSON.stringify(output.structuredContent, null, 2)
        if (json) text = text ? `${text}\n\n${json}` : json
      } catch {
        // Keep the text blocks; the structured payload is not renderable.
      }
    }
    return { text, omittedBlocks: omittedBlockLabels(content) }
  }

  try {
    return { text: JSON.stringify(output, null, 2) ?? '', omittedBlocks: [] }
  } catch {
    return { text: String(output), omittedBlocks: [] }
  }
}

function truncateText(
  text: string,
  maxLength: number = TOOL_TEXT_BUDGET
): { text: string; truncated: boolean; originalLength: number } {
  if (text.length <= maxLength) return { text, truncated: false, originalLength: text.length }
  const truncated = text.slice(0, maxLength)
  const lastNewline = truncated.lastIndexOf('\n')
  const data = lastNewline > maxLength * 0.8 ? truncated.slice(0, lastNewline) : truncated
  return { text: data, truncated: true, originalLength: text.length }
}

function fenceFor(text: string): string {
  // The payload can be fetched Markdown containing its own fences, so the
  // opener must outlast every backtick run it contains. Closing fences may
  // be at least as long as the opener, so a longer opener cannot be closed
  // early by the payload.
  const runs = text.match(/`+/g)
  let longest = 0
  if (runs) {
    for (const run of runs) longest = Math.max(longest, run.length)
  }
  return '`'.repeat(Math.max(3, longest + 1))
}

function formatFencedBlock(text: string, language: string): string {
  const fence = fenceFor(text)
  return `${fence}${language}\n${text}\n${fence}`
}

function getPartState(part: CherryMessagePart): string {
  return ((part as { state?: unknown }).state as string) ?? 'unknown'
}

function isPreliminary(part: CherryMessagePart): boolean {
  return (part as { preliminary?: unknown }).preliminary === true
}

function getStatusLabel(part: CherryMessagePart): string {
  const state = getPartState(part)
  const approval = (part as { approval?: { approved?: boolean } }).approval
  if (approval?.approved === false) return 'denied'
  switch (state) {
    case 'output-available': {
      // A preliminary part is a live preview of a still-running tool, not a
      // terminal success (mirrors `projectToolCall`).
      if (isPreliminary(part)) return 'running'
      const rawOutput = (part as { output?: unknown }).output
      if (isRecord(rawOutput) && rawOutput.isError === true) return 'error'
      return 'success'
    }
    case 'output-error':
      return 'error'
    case 'output-denied':
      return 'denied'
    case 'cancelled':
      return 'cancelled'
    case 'input-streaming':
    case 'input-available':
    case 'approval-requested':
    case 'approval-responded':
      return 'running'
    default:
      return state
  }
}

function getErrorText(part: CherryMessagePart): string | undefined {
  const errorText = (part as { errorText?: unknown }).errorText
  if (typeof errorText === 'string' && errorText.trim()) return errorText.trim()
  const output = (part as { output?: unknown }).output
  if (typeof output === 'string' && output.trim()) {
    // Plain string outputs that accompany an error state are the error.
    if (getPartState(part) === 'output-error') return output.trim()
  }
  if (isRecord(output)) {
    if (typeof output.error === 'string' && output.error.trim()) return output.error.trim()
    if (typeof output.message === 'string' && output.message.trim() && getStatusLabel(part) === 'error')
      return output.message.trim()
  }
  return undefined
}

function readRawCherryToolIdentity(
  source: unknown
): { name?: string; serverId?: string; serverName?: string } | undefined {
  if (!isRecord(source)) return undefined
  const cherry = isRecord(source.cherry) ? source.cherry : undefined
  if (!cherry) return undefined
  const tool = isRecord(cherry.tool) ? cherry.tool : undefined
  const readString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined
  const name = readString(tool?.name) ?? readString(cherry.toolName)
  const serverId = readString(tool?.serverId)
  const serverName = readString(tool?.serverName)
  return name || serverId || serverName ? { name, serverId, serverName } : undefined
}

function describeToolPart(
  part: CherryMessagePart,
  fallbackIndex: number
): {
  toolCallId: string
  wireName: string
  displayName: string
  serverLabel?: string
} | null {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return null
  const toolPart = part as unknown as {
    toolCallId?: string
    input?: unknown
    output?: unknown
    type: string
  }
  let wireName = ''
  try {
    wireName = getToolName(part as unknown as ToolResponsePart)?.trim() ?? ''
  } catch {
    wireName = ''
  }
  if (!wireName) wireName = part.type.startsWith('tool-') ? part.type.slice(5) : part.type
  const meta = readCherryMeta(part) as { tool?: { serverId?: string; serverName?: string } } | undefined
  // Imported histories write every tool as the generic wire name
  // `historical_tool` and keep the original tool name in
  // `callProviderMetadata.cherry.tool.name` (see `importedHistoryText.ts`).
  // That field is absent from `CherryToolMetaSchema`, so `readCherryCallMeta`
  // would strip it — read the raw metadata instead, mirroring
  // `extractCherryToolMetadataFrom` in the tool renderer.
  const rawIdentity =
    readRawCherryToolIdentity((part as { toolMetadata?: unknown }).toolMetadata) ??
    readRawCherryToolIdentity((part as { callProviderMetadata?: unknown }).callProviderMetadata) ??
    readRawCherryToolIdentity((part as { resultProviderMetadata?: unknown }).resultProviderMetadata)
  const displayName =
    wireName === 'historical_tool' ? (rawIdentity?.name ?? wireName) : wireName || rawIdentity?.name || 'unknown'
  const serverLabel = meta?.tool?.serverName ?? rawIdentity?.serverName ?? meta?.tool?.serverId ?? rawIdentity?.serverId
  const toolCallId = toolPart.toolCallId ?? `${wireName || 'tool'}-${fallbackIndex + 1}`
  return { toolCallId, wireName, displayName, serverLabel }
}

function formatInput(input: unknown): string {
  if (input === undefined || input === null) return ''
  if (typeof input === 'string') {
    return input.trim() ? input : ''
  }
  try {
    return JSON.stringify(input, null, 2) ?? ''
  } catch {
    return String(input)
  }
}

export function formatToolPartAsMarkdown(part: CherryMessagePart, index: number): string | null {
  const desc = describeToolPart(part, index)
  if (!desc) return null
  const toolPart = part as unknown as { input?: unknown; output?: unknown }

  const status = getStatusLabel(part)
  const lines: string[] = []
  const titleSuffix = desc.serverLabel ? ` · ${desc.serverLabel}` : ''
  lines.push(`#### ${index + 1}. \`${desc.displayName}\`${titleSuffix} — \`${desc.toolCallId}\``)
  lines.push(`**Status:** ${status}`)

  const approval = (part as { approval?: { approved?: boolean; reason?: string } }).approval
  if (approval && typeof approval.approved === 'boolean') {
    lines.push(
      `**Approval:** ${approval.approved ? 'approved' : 'denied'}${approval.reason ? ` — ${approval.reason}` : ''}`
    )
  }

  const inputText = formatInput(toolPart.input)
  if (inputText) {
    const { text, truncated, originalLength } = truncateText(inputText)
    lines.push(`**Input:**`)
    lines.push(formatFencedBlock(text, 'json'))
    if (truncated) {
      lines.push(`_Input truncated — showing ${text.length} of ${originalLength} characters._`)
    }
  }

  const rawOutput = toolPart.output
  // AI SDK `output-error` parts carry no `output` (`output?: never`), and
  // large deferred errors keep only a truncated `errorText` plus a reference
  // in `resultProviderMetadata.cherry.deferredToolOutput`. Surface both
  // before the missing-output return so failed calls keep diagnostics.
  const deferredMeta = (part as { resultProviderMetadata?: { cherry?: { deferredToolOutput?: unknown } } })
    .resultProviderMetadata?.cherry?.deferredToolOutput
  const deferredOutput = isDeferredToolOutput(rawOutput)
    ? rawOutput
    : isDeferredToolOutput(deferredMeta)
      ? deferredMeta
      : undefined
  const missingErrorText = getErrorText(part)
  if (rawOutput === undefined && !deferredOutput) {
    if (missingErrorText && (status === 'error' || status === 'denied' || status === 'cancelled')) {
      const { text, truncated, originalLength } = truncateText(missingErrorText)
      lines.push(`**Error:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Error truncated — showing ${text.length} of ${originalLength} characters._`)
      }
      return lines.join('\n')
    }
    if (status === 'running') {
      lines.push(`**Output:** _pending_`)
    } else if (missingErrorText) {
      const { text, truncated, originalLength } = truncateText(missingErrorText)
      lines.push(`**Error:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Error truncated — showing ${text.length} of ${originalLength} characters._`)
      }
    }
    return lines.join('\n')
  }

  if (deferredOutput) {
    if (status === 'error' && missingErrorText) {
      const { text, truncated, originalLength } = truncateText(missingErrorText)
      lines.push(`**Error:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Error truncated — showing ${text.length} of ${originalLength} characters._`)
      }
    }
    lines.push(`**Output:** _stored externally (deferred) — see the app for full content._`)
    return lines.join('\n')
  }

  if (isPersistedToolOutput(rawOutput)) {
    const ref = rawOutput.$persistedToolOutput
    if (ref.shape === 'entities' && ref.skeleton !== undefined) {
      const { text, omittedBlocks } = extractOutputText(ref.skeleton)
      if (text.trim() || omittedBlocks.length > 0) {
        if (text.trim()) {
          const { text: clipped, truncated, originalLength } = truncateText(text)
          lines.push(`**Output:**`)
          lines.push(formatFencedBlock(clipped, 'text'))
          if (truncated) {
            lines.push(`_Output truncated — showing ${clipped.length} of ${originalLength} characters._`)
          }
        } else {
          lines.push(`**Output:**`)
        }
        if (omittedBlocks.length > 0) {
          lines.push(`_Non-text content omitted: ${omittedBlocks.join(', ')}._`)
        }
        // The skeleton holds per-field snippets with the full value kept
        // externally, so it is an excerpt even when it fits the budget.
        lines.push(`_Persisted excerpt — full output stored externally — see the app for full content._`)
        return lines.join('\n')
      }
    }
    lines.push(`**Output:** _stored externally (persisted blob) — see the app for full content._`)
    return lines.join('\n')
  }

  // Unwrap MCP `{ content, metadata }` envelope so the transcript shows the payload.
  const { response } = extractOutputMetadata(rawOutput)
  const { text: outputText, omittedBlocks } = extractOutputText(response ?? rawOutput)
  const errorText = getErrorText(part)
  const omittedNote = omittedBlocks.length > 0 ? `_Non-text content omitted: ${omittedBlocks.join(', ')}._` : undefined

  if (!outputText.trim()) {
    if (omittedNote) {
      lines.push(`**Output:**`)
      lines.push(omittedNote)
    }
    if (errorText) {
      const { text, truncated, originalLength } = truncateText(errorText)
      lines.push(`**Error:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Error truncated — showing ${text.length} of ${originalLength} characters._`)
      }
    }
    return lines.join('\n')
  }

  const { text, truncated, originalLength } = truncateText(outputText)
  lines.push(`**Output:**`)
  lines.push(formatFencedBlock(text, 'text'))
  if (truncated) {
    lines.push(`_Output truncated — showing ${text.length} of ${originalLength} characters._`)
  }
  if (omittedNote) {
    lines.push(omittedNote)
  }
  if (isPreliminary(part)) {
    lines.push(`_Preliminary output — the tool is still running._`)
  }
  if (errorText && status === 'error') {
    const { text: errorFenced, truncated: errorTruncated, originalLength: errorLength } = truncateText(errorText)
    lines.push(`**Error:**`)
    lines.push(formatFencedBlock(errorFenced, 'text'))
    if (errorTruncated) {
      lines.push(`_Error truncated — showing ${errorFenced.length} of ${errorLength} characters._`)
    }
  }
  return lines.join('\n')
}

export function getToolTranscriptMarkdown(message: { parts?: readonly CherryMessagePart[] }): string {
  const parts = message.parts ?? []
  const toolParts = parts.filter((part) => {
    try {
      return isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)
    } catch {
      return false
    }
  })
  if (toolParts.length === 0) return ''
  const blocks = toolParts
    .map((part, i) => formatToolPartAsMarkdown(part, i))
    .filter((block): block is string => !!block)
  if (blocks.length === 0) return ''
  return [`### 🔧 Tool calls (${blocks.length})`, '', ...blocks].join('\n\n').trim()
}
