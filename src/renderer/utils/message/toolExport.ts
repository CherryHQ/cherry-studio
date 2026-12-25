import { getToolName, isToolUIPart } from 'ai'
import type { DynamicToolUIPart, ToolUIPart, UIMessagePart, UIDataTypes, UITools } from 'ai'

import { envelopeDisplayExcerpt, isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { isMcpContentBlock } from '@shared/utils/mcp'
import { clampSurrogateBoundary } from '@shared/utils/text'

type ToolResponsePart = ToolUIPart<UITools> | DynamicToolUIPart

const TOOL_TEXT_BUDGET = 50_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** ACP tool content wraps the real block: `{ type: 'content', content: { type: 'text', text } }`. */
function unwrapAcpContent(item: Record<string, unknown>): Record<string, unknown> | undefined {
  if (item.type !== 'content') return undefined
  return isRecord(item.content) ? item.content : undefined
}

function contentBlockText(item: unknown): string | undefined {
  if (!isRecord(item)) return undefined
  const block = unwrapAcpContent(item) ?? item
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'resource' && isRecord(block.resource) && typeof block.resource.text === 'string')
    return block.resource.text
  return undefined
}

function isRecognizableContentBlock(item: unknown): boolean {
  if (!isRecord(item)) return false
  if (isMcpContentBlock(item)) return true
  const inner = unwrapAcpContent(item)
  return inner !== undefined && typeof inner.type === 'string' && inner.type.trim() !== ''
}

function omittedBlockLabels(content: readonly unknown[]): string[] {
  const counts = new Map<string, number>()
  for (const item of content) {
    if (!isRecord(item)) continue
    const block = unwrapAcpContent(item) ?? item
    const type = typeof block.type === 'string' && block.type.trim() ? block.type.trim() : 'unknown'
    if (type === 'text' && typeof block.text === 'string') continue
    const resource = isRecord(block.resource) ? block.resource : undefined
    // Embedded resources carrying plain text are included as text by the caller.
    if (type === 'resource' && typeof resource?.text === 'string') continue
    const mimeType =
      typeof block.mimeType === 'string' && block.mimeType.trim()
        ? block.mimeType.trim()
        : typeof resource?.mimeType === 'string' && resource.mimeType.trim()
          ? resource.mimeType.trim()
          : undefined
    const name = typeof block.name === 'string' && block.name.trim() ? block.name.trim() : undefined
    const detail = mimeType ?? name
    const label = detail ? `${type} (${detail})` : type
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts.entries()].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
}

/**
 * Some tools truncate their own result and say so in-band (e.g. `kb_read`
 * returns `{ content: slice, charStart, charEnd, totalChars, truncated: true }`).
 * Surface that as an explicit note so a partial slice never reads as complete.
 */
function getSelfTruncatedNote(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const note = getSelfTruncatedNote(item, depth + 1)
      if (note) return note
    }
    return undefined
  }
  if (!isRecord(value)) return undefined
  const totalChars = typeof value.totalChars === 'number' ? value.totalChars : undefined
  const charStart = typeof value.charStart === 'number' ? value.charStart : undefined
  const charEnd = typeof value.charEnd === 'number' ? value.charEnd : undefined
  if (value.truncated === true) {
    if (totalChars !== undefined && charStart !== undefined && charEnd !== undefined)
      return `_Output truncated by the tool — showing characters ${charStart}–${charEnd} of ${totalChars}._`
    if (totalChars !== undefined) return `_Output truncated by the tool — the full output is ${totalChars} characters._`
    return `_Output truncated by the tool._`
  }
  // A paged read's final slice reports `truncated: false` yet still covers
  // only part of the document — the range fields are the disclosure.
  if (
    totalChars !== undefined &&
    charStart !== undefined &&
    charEnd !== undefined &&
    (charStart > 0 || charEnd < totalChars)
  )
    return `_Output is a slice — showing characters ${charStart}–${charEnd} of ${totalChars}._`
  // Paged reads (`read_file` / `mcp_resource_read`) return
  // `{ text, totalChars, nextOffset? }` — a page shorter than the total is a
  // slice, including a final page reached by offset (no `nextOffset`).
  const body =
    typeof value.text === 'string' ? value.text : typeof value.content === 'string' ? value.content : undefined
  if (totalChars !== undefined && body !== undefined && body.length < totalChars)
    return `_Output is a slice — showing ${body.length} of ${totalChars} characters._`
  // Capped match lists (e.g. `kb_read` grep mode) report the full count
  // alongside the returned subset.
  if (
    typeof value.totalMatches === 'number' &&
    Array.isArray(value.matches) &&
    value.matches.length < value.totalMatches
  )
    return `_Output truncated by the tool — showing ${value.matches.length} of ${value.totalMatches} matches._`
  for (const nested of Object.values(value)) {
    const note = getSelfTruncatedNote(nested, depth + 1)
    if (note) return note
  }
  return undefined
}

function extractOutputText(output: unknown): { text: string; omittedBlocks: string[] } {
  if (output === undefined || output === null || output === '') return { text: '', omittedBlocks: [] }
  if (typeof output === 'string') return { text: output, omittedBlocks: [] }

  // `{ content: [...] }` envelopes (MCP results, ACP tool content) carry their
  // payload as content blocks. Non-text blocks (image/audio/resource) are
  // never dumped — their payloads can be large base64 — instead they surface
  // as omission markers.
  const content =
    isRecord(output) && 'content' in output
      ? (output as { content?: unknown }).content
      : Array.isArray(output)
        ? output
        : undefined

  // Only arrays made entirely of recognizable content blocks (MCP blocks, or
  // ACP `{ type: 'content', content: <block> }` wrappers) get block extraction.
  // Ordinary result arrays — e.g. `web_search`/`web_fetch` entities with
  // id/title/url/content — and mixed ACP lists (diff/terminal entries) fall
  // through to the JSON rendering below so nothing is silently dropped.
  if (Array.isArray(content) && content.length > 0 && content.every(isRecognizableContentBlock)) {
    const texts: string[] = []
    for (const item of content) {
      const text = contentBlockText(item)
      if (text !== undefined) texts.push(text)
    }
    let text = texts.join('\n\n')
    const appendJson = (value: unknown) => {
      try {
        const json = JSON.stringify(value, null, 2)
        if (json) text = text ? `${text}\n\n${json}` : json
      } catch {
        // Keep the text blocks; this payload is not renderable.
      }
    }
    // Preserve structured MCP payloads that live outside the content blocks,
    // plus any non-envelope sibling fields (e.g. a tool's own truncation
    // range) that block extraction would otherwise drop silently.
    if (isRecord(output) && output.structuredContent !== undefined) appendJson(output.structuredContent)
    if (isRecord(output)) {
      const siblings = Object.fromEntries(
        Object.entries(output).filter(
          ([key]) => key !== 'content' && key !== 'structuredContent' && key !== 'isError' && key !== 'metadata'
        )
      )
      if (Object.keys(siblings).length > 0) appendJson(siblings)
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
  const end = lastNewline > maxLength * 0.8 ? lastNewline : maxLength
  // Never split a surrogate pair at the cut — the exported file would carry a
  // lone surrogate half where an astral character straddles the budget.
  const data = text.slice(0, clampSurrogateBoundary(text, end))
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

/** Identifiers rendered inline (title line, status, approval reason) must not
 *  be able to break out into new Markdown blocks via embedded backticks/newlines. */
function inlineText(value: string): string {
  return value
    .replace(/[`\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Head/tail excerpt rendering, mirroring the renderer preview (`head … tail`). */
function headTailText(excerpt: { head: string; tail: string }): string {
  return [excerpt.head, '…', excerpt.tail].filter(Boolean).join('\n')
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
  const serverLabel = desc.serverLabel ? inlineText(desc.serverLabel) : ''
  const titleSuffix = serverLabel ? ` · ${serverLabel}` : ''
  lines.push(
    `#### ${index + 1}. \`${inlineText(desc.displayName) || 'unknown'}\`${titleSuffix} — \`${inlineText(desc.toolCallId)}\``
  )
  lines.push(`**Status:** ${inlineText(status) || 'unknown'}`)

  const approval = (part as { approval?: { approved?: boolean; reason?: string } }).approval
  if (approval && typeof approval.approved === 'boolean') {
    const reason = approval.reason ? inlineText(approval.reason) : ''
    lines.push(`**Approval:** ${approval.approved ? 'approved' : 'denied'}${reason ? ` — ${reason}` : ''}`)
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
  // A metadata-carried deferred reference only stands in for a missing
  // output; a real inline output always wins over the reference.
  const deferredOutput = isDeferredToolOutput(rawOutput)
    ? rawOutput
    : rawOutput === undefined && isDeferredToolOutput(deferredMeta)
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
    // The deferred envelope carries a bounded preview (skeleton and/or
    // head/tail excerpt — the same preview the renderer shows). Export it
    // under an explicit excerpt marker instead of discarding it.
    const skeleton = deferredOutput.skeleton
    const { text: skeletonText, omittedBlocks: skeletonOmitted } =
      skeleton !== undefined ? extractOutputText(skeleton) : { text: '', omittedBlocks: [] as string[] }
    const excerpt = deferredOutput.excerpt
    if (skeletonText.trim() || skeletonOmitted.length > 0) {
      if (skeletonText.trim()) {
        const { text, truncated, originalLength } = truncateText(skeletonText)
        lines.push(`**Output:**`)
        lines.push(formatFencedBlock(text, 'text'))
        if (truncated) {
          lines.push(`_Output truncated — showing ${text.length} of ${originalLength} characters._`)
        }
      } else {
        lines.push(`**Output:**`)
      }
      if (skeletonOmitted.length > 0) {
        lines.push(`_Non-text content omitted: ${skeletonOmitted.join(', ')}._`)
      }
      lines.push(`_Deferred excerpt — full output stored externally — see the app for full content._`)
    } else if (excerpt && (excerpt.head || excerpt.tail)) {
      const { text, truncated, originalLength } = truncateText(headTailText(excerpt))
      lines.push(`**Output:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Output truncated — showing ${text.length} of ${originalLength} characters._`)
      }
      lines.push(
        `_Deferred excerpt — showing head and tail of ${excerpt.totalChars} characters; full output stored externally._`
      )
    } else {
      lines.push(`**Output:** _stored externally (deferred) — see the app for full content._`)
    }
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
    // Single-blob shapes (`text` / `mcp-content`) carry a bounded head/tail
    // excerpt in the envelope — export it (marked) instead of discarding it.
    // `envelopeDisplayExcerpt` also covers an entities envelope whose
    // skeleton rendered no text.
    const excerpt = envelopeDisplayExcerpt(ref)
    if (excerpt.head || excerpt.tail) {
      const { text, truncated, originalLength } = truncateText(headTailText(excerpt))
      lines.push(`**Output:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Output truncated — showing ${text.length} of ${originalLength} characters._`)
      }
      lines.push(
        `_Persisted excerpt — showing head and tail of ${excerpt.totalChars} characters; full output stored externally — see the app for full content._`
      )
      return lines.join('\n')
    }
    lines.push(`**Output:** _stored externally (persisted blob) — see the app for full content._`)
    return lines.join('\n')
  }

  // Do not collapse the output through `extractOutputMetadata`: it unwraps any
  // record with a `content` field down to just that field, discarding siblings
  // such as `kb_read`'s `truncated`/`totalChars`/`charStart`/`charEnd`.
  // `extractOutputText` already understands MCP `{ content, … }` envelopes
  // (including `structuredContent`); anything else renders as JSON of the
  // whole value, preserving every field.
  const { text: outputText, omittedBlocks } = extractOutputText(rawOutput)
  const selfTruncatedNote = getSelfTruncatedNote(rawOutput)
  const errorText = getErrorText(part)
  const omittedNote = omittedBlocks.length > 0 ? `_Non-text content omitted: ${omittedBlocks.join(', ')}._` : undefined

  if (!outputText.trim()) {
    if (omittedNote || selfTruncatedNote) {
      lines.push(`**Output:**`)
      if (omittedNote) lines.push(omittedNote)
      if (selfTruncatedNote) lines.push(selfTruncatedNote)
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
  if (selfTruncatedNote) {
    lines.push(selfTruncatedNote)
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
