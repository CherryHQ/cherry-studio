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

/**
 * ACP tool-call content entries (`ToolCallContent`): text/media content
 * wrappers, diffs, terminal references, and subagent session links. A list
 * made entirely of these (plus MCP blocks) is rendered per-entry below, so
 * mixed lists (e.g. an image wrapper beside a diff) never fall through to a
 * whole-value JSON dump that would inline media bytes.
 */
function isAcpContentEntry(item: unknown): boolean {
  if (!isRecord(item)) return false
  if (item.type === 'terminal' && typeof item.terminalId === 'string') return true
  if (item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string') return true
  if (item.type === 'session' && typeof item.sessionId === 'string') return true
  const inner = unwrapAcpContent(item)
  return inner !== undefined && typeof inner.type === 'string' && inner.type.trim() !== ''
}

function isContentListEntry(item: unknown): boolean {
  return isMcpContentBlock(item) || isAcpContentEntry(item)
}

function omittedBlockLabels(
  content: readonly unknown[],
  resolvedTerminalIds: ReadonlySet<string> = new Set()
): string[] {
  const counts = new Map<string, number>()
  const addLabel = (label: string) => counts.set(label, (counts.get(label) ?? 0) + 1)
  for (const item of content) {
    if (!isRecord(item)) continue
    // Diff/session entries are rendered structurally (as JSON) by the caller.
    if (item.type === 'diff' || item.type === 'session') continue
    const block = unwrapAcpContent(item) ?? item
    if (block.type === 'diff' || block.type === 'session') continue
    const type = typeof block.type === 'string' && block.type.trim() ? block.type.trim() : 'unknown'
    if (type === 'text' && typeof block.text === 'string') continue
    const resource = isRecord(block.resource) ? block.resource : undefined
    // Embedded resources carrying plain text are included as text by the caller.
    if (type === 'resource' && typeof resource?.text === 'string') continue
    if (type === 'terminal') {
      const terminalId =
        typeof block.terminalId === 'string' && block.terminalId.trim() ? block.terminalId.trim() : undefined
      // A terminal whose captured output was resolved from canonical metadata
      // (or carried inline) is rendered as text, not omitted.
      if (terminalId && resolvedTerminalIds.has(terminalId)) continue
      addLabel(terminalId ? `terminal (${terminalId})` : 'terminal')
      continue
    }
    const mimeType =
      typeof block.mimeType === 'string' && block.mimeType.trim()
        ? block.mimeType.trim()
        : typeof resource?.mimeType === 'string' && resource.mimeType.trim()
          ? resource.mimeType.trim()
          : undefined
    const name = typeof block.name === 'string' && block.name.trim() ? block.name.trim() : undefined
    const detail = mimeType ?? name
    addLabel(detail ? `${type} (${detail})` : type)
  }
  return [...counts.entries()].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
}

/** Captured terminal state carried in canonical tool metadata, not in `part.output`. */
interface CanonicalTerminal {
  id?: string
  output?: string
  truncated?: boolean
  exitCode?: number
  signal?: string
}

interface ExtractedOutput {
  text: string
  omittedBlocks: string[]
  notes: string[]
}

function readCanonicalToolRecord(part: CherryMessagePart): Record<string, unknown> | undefined {
  // Mirrors the raw identity scan in `describeToolPart`: canonical metadata can
  // arrive under call/result/provider metadata depending on the transport,
  // and historical shapes may not pass the current zod schema — read raw.
  const sources = [
    (part as { callProviderMetadata?: unknown }).callProviderMetadata,
    (part as { providerMetadata?: unknown }).providerMetadata,
    (part as { toolMetadata?: unknown }).toolMetadata,
    (part as { resultProviderMetadata?: unknown }).resultProviderMetadata
  ]
  for (const source of sources) {
    if (!isRecord(source)) continue
    const cherry = isRecord(source.cherry) ? source.cherry : undefined
    if (isRecord(cherry?.canonicalTool)) return cherry.canonicalTool
  }
  return undefined
}

function toCanonicalTerminal(value: Record<string, unknown>, idKeys: readonly string[]): CanonicalTerminal | undefined {
  let id: string | undefined
  for (const key of idKeys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim()) {
      id = candidate.trim()
      break
    }
  }
  const terminal: CanonicalTerminal = {
    ...(id && { id }),
    ...(typeof value.output === 'string' && { output: value.output }),
    ...(value.truncated === true && { truncated: true }),
    ...(typeof value.exitCode === 'number' && { exitCode: value.exitCode }),
    ...(typeof value.signal === 'string' && value.signal.trim() && { signal: value.signal.trim() })
  }
  return terminal.id !== undefined ||
    terminal.output !== undefined ||
    terminal.truncated !== undefined ||
    terminal.exitCode !== undefined ||
    terminal.signal !== undefined
    ? terminal
    : undefined
}

/**
 * ACP `execute` calls complete with `content: [{ type: 'terminal', terminalId }]`
 * as `part.output` — a reference only. The captured stdout (plus truncation /
 * exit state) lives in canonical metadata: `shell` tools carry it as
 * `terminal: { id, output, truncated, exitCode, signal }`, generic tools as
 * `blocks[]` terminal entries (also under a custom tool's generic fallback).
 */
function collectCanonicalTerminals(part: CherryMessagePart): CanonicalTerminal[] {
  const canonical = readCanonicalToolRecord(part)
  if (!canonical) return []
  const terminals: CanonicalTerminal[] = []
  const push = (value: unknown, idKeys: readonly string[]) => {
    if (!isRecord(value)) return
    const terminal = toCanonicalTerminal(value, idKeys)
    if (!terminal) return
    if (terminal.id && terminals.some((existing) => existing.id === terminal.id)) return
    terminals.push(terminal)
  }
  const collectFrom = (tool: Record<string, unknown>) => {
    push(tool.terminal, ['id', 'terminalId'])
    if (Array.isArray(tool.blocks)) {
      for (const block of tool.blocks) {
        if (isRecord(block) && block.type === 'terminal') push(block, ['terminalId', 'id'])
      }
    }
  }
  collectFrom(canonical)
  if (isRecord(canonical.fallback)) collectFrom(canonical.fallback)
  return terminals
}

function resolveCanonicalTerminal(
  terminals: readonly CanonicalTerminal[],
  terminalId?: string
): CanonicalTerminal | undefined {
  if (terminalId) {
    const byId = terminals.find((terminal) => terminal.id === terminalId)
    if (byId) return byId
  }
  return terminals.length === 1 ? terminals[0] : undefined
}

function isTerminalReferenceItem(value: unknown): boolean {
  return isRecord(value) && value.type === 'terminal' && typeof value.terminalId === 'string'
}

function isTerminalReferenceOnlyOutput(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === 'completed' || value === 'failed') return true
  if (isTerminalReferenceItem(value)) return true
  if (Array.isArray(value) && value.length > 0 && value.every(isTerminalReferenceItem)) return true
  if (
    isRecord(value) &&
    Array.isArray(value.content) &&
    value.content.length > 0 &&
    value.content.every(isTerminalReferenceItem)
  ) {
    // An envelope carrying siblings alongside the references is not reference-only.
    return Object.keys(value).every((key) => key === 'content')
  }
  return false
}

function isTerminalReferenceOnlyText(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === 'completed' || trimmed === 'failed') return true
  try {
    return isTerminalReferenceOnlyOutput(JSON.parse(trimmed) as unknown)
  } catch {
    return false
  }
}

function terminalNotesFor(terminal: CanonicalTerminal): string[] {
  const notes: string[] = []
  if (terminal.truncated === true)
    notes.push(`_Terminal output truncated by the tool — the captured output is incomplete._`)
  if (terminal.signal) notes.push(`_Terminal terminated by signal ${inlineText(terminal.signal)}._`)
  if (terminal.exitCode !== undefined && terminal.exitCode !== 0)
    notes.push(`_Terminal exited with code ${terminal.exitCode}._`)
  return notes
}

const MEDIA_BLOCK_TYPES = new Set(['image', 'audio', 'video', 'blob', 'file'])
const MEDIA_BINARY_KEYS = ['data', 'base64', 'b64_json', 'bytes', 'blob'] as const

function isMediaLikeRecord(record: Record<string, unknown>): boolean {
  const type = typeof record.type === 'string' ? record.type : undefined
  if (type && MEDIA_BLOCK_TYPES.has(type)) return true
  if (type === 'resource') {
    const resource = isRecord(record.resource) ? record.resource : undefined
    if (typeof resource?.blob === 'string') return true
    if (typeof record.blob === 'string') return true
  }
  // A mime-typed record carrying a data payload is a media block even when
  // the transport does not type it as one.
  return (
    typeof record.mimeType === 'string' &&
    MEDIA_BINARY_KEYS.some((key) => typeof record[key] === 'string') &&
    type !== 'text'
  )
}

function mediaLabelForRecord(record: Record<string, unknown>): string {
  const type = typeof record.type === 'string' && record.type.trim() ? record.type.trim() : 'unknown'
  const resource = isRecord(record.resource) ? record.resource : undefined
  const mimeType =
    typeof record.mimeType === 'string' && record.mimeType.trim()
      ? record.mimeType.trim()
      : typeof resource?.mimeType === 'string' && resource.mimeType.trim()
        ? resource.mimeType.trim()
        : undefined
  return mimeType ? `${type} (${mimeType})` : type
}

/**
 * Deep-clone a value with inline media payloads (base64 etc.) replaced by an
 * explicit placeholder, collecting omission labels. Used before any JSON
 * rendering so mixed results can never dump binary data into the export.
 */
function sanitizeMediaForJson(value: unknown, omittedCounts: Map<string, number>, depth = 0): unknown {
  if (depth > 8) return value
  if (Array.isArray(value)) return value.map((item) => sanitizeMediaForJson(item, omittedCounts, depth + 1))
  if (!isRecord(value)) return value
  const inner = unwrapAcpContent(value)
  if (inner && isMediaLikeRecord(inner)) {
    return { ...value, content: sanitizeMediaForJson(inner, omittedCounts, depth + 1) }
  }
  if (isMediaLikeRecord(value)) {
    const label = mediaLabelForRecord(value)
    omittedCounts.set(label, (omittedCounts.get(label) ?? 0) + 1)
    const sanitized: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if ((MEDIA_BINARY_KEYS as readonly string[]).includes(key) && typeof entry === 'string') continue
      sanitized[key] = sanitizeMediaForJson(entry, omittedCounts, depth + 1)
    }
    sanitized.data = '[media data omitted]'
    return sanitized
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, sanitizeMediaForJson(entry, omittedCounts, depth + 1)])
  )
}

function omittedLabelsFromCounts(counts: ReadonlyMap<string, number>): string[] {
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

function extractOutputText(output: unknown, canonicalTerminals: readonly CanonicalTerminal[] = []): ExtractedOutput {
  if (output === undefined || output === null || output === '') return { text: '', omittedBlocks: [], notes: [] }
  if (typeof output === 'string') return { text: output, omittedBlocks: [], notes: [] }

  // `{ content: [...] }` envelopes (MCP results, ACP tool content) carry their
  // payload as content blocks. Non-text blocks (image/audio/resource) are
  // never dumped — their payloads can be large base64 — instead they surface
  // as omission markers.
  let content: unknown =
    isRecord(output) && 'content' in output
      ? (output as { content?: unknown }).content
      : Array.isArray(output)
        ? output
        : undefined
  // A lone content/terminal entry as the whole output, or as a single
  // `content` value, gets the same per-entry rendering as a one-item list.
  if (content === undefined && isContentListEntry(output)) content = [output]
  if (!Array.isArray(content) && isContentListEntry(content)) content = [content]

  // Only arrays made entirely of recognizable content entries (MCP blocks,
  // ACP content wrappers, diffs, terminal references, session links) get
  // per-entry extraction. Ordinary result arrays — e.g. `web_search`/
  // `web_fetch` entities with id/title/url/content — fall through to the
  // JSON rendering below so nothing is silently dropped.
  if (Array.isArray(content) && content.length > 0 && content.every(isContentListEntry)) {
    const texts: string[] = []
    const notes: string[] = []
    const resolvedTerminalIds = new Set<string>()
    const extraOmittedCounts = new Map<string, number>()
    for (const item of content) {
      if (isRecord(item) && item.type === 'terminal' && typeof item.terminalId === 'string') {
        // Terminal references carry no stdout themselves; the captured
        // output lives in canonical metadata (or inline on mapped blocks).
        const inlineOutput = typeof item.output === 'string' && item.output ? item.output : undefined
        const canonical =
          inlineOutput === undefined ? resolveCanonicalTerminal(canonicalTerminals, item.terminalId) : undefined
        const terminal: CanonicalTerminal =
          inlineOutput !== undefined
            ? {
                id: item.terminalId,
                output: inlineOutput,
                ...(item.truncated === true && { truncated: true }),
                ...(typeof item.exitCode === 'number' && { exitCode: item.exitCode }),
                ...(typeof item.signal === 'string' && item.signal.trim() && { signal: item.signal.trim() })
              }
            : (canonical ?? { id: item.terminalId })
        if (inlineOutput !== undefined || canonical) resolvedTerminalIds.add(item.terminalId)
        if (typeof terminal.output === 'string' && terminal.output) texts.push(terminal.output)
        notes.push(...terminalNotesFor(terminal))
        continue
      }
      if (isRecord(item) && (item.type === 'diff' || item.type === 'session')) {
        try {
          const json = JSON.stringify(sanitizeMediaForJson(item, extraOmittedCounts), null, 2)
          if (json) texts.push(json)
        } catch {
          // Keep the other entries; this payload is not renderable.
        }
        continue
      }
      const text = contentBlockText(item)
      if (text !== undefined) texts.push(text)
    }
    let text = texts.join('\n\n')
    const appendJson = (value: unknown) => {
      try {
        const json = JSON.stringify(sanitizeMediaForJson(value, extraOmittedCounts), null, 2)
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
    return {
      text,
      omittedBlocks: [
        ...omittedBlockLabels(content, resolvedTerminalIds),
        ...omittedLabelsFromCounts(extraOmittedCounts)
      ],
      notes: [...new Set(notes)]
    }
  }

  // JSON fallback for everything else — sanitized first so a mixed result
  // that is not a pure content list can never inline media bytes.
  const omittedCounts = new Map<string, number>()
  const sanitized = sanitizeMediaForJson(output, omittedCounts)
  try {
    return {
      text: JSON.stringify(sanitized, null, 2) ?? '',
      omittedBlocks: omittedLabelsFromCounts(omittedCounts),
      notes: []
    }
  } catch {
    return { text: String(sanitized), omittedBlocks: omittedLabelsFromCounts(omittedCounts), notes: [] }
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
  // ACP terminal references carry no stdout in `part.output` — the captured
  // output lives in canonical metadata. Surface it whenever the inline
  // output is missing (or only a `completed`/`failed` ref placeholder).
  const canonicalTerminals = collectCanonicalTerminals(part)
  const usableCanonicalTerminals = canonicalTerminals.filter(
    (terminal) =>
      (typeof terminal.output === 'string' && terminal.output.trim()) ||
      terminal.truncated === true ||
      terminal.signal ||
      (terminal.exitCode !== undefined && terminal.exitCode !== 0)
  )
  const pushCanonicalTerminalOutput = (): boolean => {
    if (usableCanonicalTerminals.length === 0) return false
    const terminalText = usableCanonicalTerminals
      .map((terminal) => terminal.output)
      .filter((value): value is string => typeof value === 'string' && !!value.trim())
      .join('\n\n')
    if (terminalText.trim()) {
      const { text, truncated, originalLength } = truncateText(terminalText)
      lines.push(`**Output:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Output truncated — showing ${text.length} of ${originalLength} characters._`)
      }
    } else {
      lines.push(`**Output:**`)
    }
    for (const note of [...new Set(usableCanonicalTerminals.flatMap(terminalNotesFor))]) {
      lines.push(note)
    }
    // Failed ACP calls put `JSON.stringify(content)` (the terminal
    // reference) in `errorText` — that adds nothing once the captured
    // output above is rendered, so only surface a distinct diagnostic.
    if (
      status === 'error' &&
      missingErrorText &&
      missingErrorText.trim() !== terminalText.trim() &&
      !isTerminalReferenceOnlyText(missingErrorText)
    ) {
      const { text, truncated, originalLength } = truncateText(missingErrorText)
      lines.push(`**Error:**`)
      lines.push(formatFencedBlock(text, 'text'))
      if (truncated) {
        lines.push(`_Error truncated — showing ${text.length} of ${originalLength} characters._`)
      }
    }
    return true
  }
  const isMissingOutput =
    rawOutput === undefined ||
    ((rawOutput === 'completed' || rawOutput === 'failed') && usableCanonicalTerminals.length > 0)
  if (isMissingOutput && !deferredOutput) {
    if (pushCanonicalTerminalOutput()) return lines.join('\n')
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
      skeleton !== undefined
        ? extractOutputText(skeleton, canonicalTerminals)
        : { text: '', omittedBlocks: [] as string[] }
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
      const { text, omittedBlocks } = extractOutputText(ref.skeleton, canonicalTerminals)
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
  const { text: outputText, omittedBlocks, notes: extractedNotes } = extractOutputText(rawOutput, canonicalTerminals)
  const selfTruncatedNote = getSelfTruncatedNote(rawOutput)
  // A resolved terminal already discloses its own truncation; don't repeat
  // the generic self-truncation note that an inline `truncated: true` on
  // the same terminal entry would also produce.
  const effectiveSelfTruncatedNote =
    extractedNotes.some((note) => note.includes('Terminal output truncated')) &&
    selfTruncatedNote?.startsWith('_Output truncated by the tool')
      ? undefined
      : selfTruncatedNote
  const errorText = getErrorText(part)
  const omittedNote = omittedBlocks.length > 0 ? `_Non-text content omitted: ${omittedBlocks.join(', ')}._` : undefined

  if (!outputText.trim()) {
    if (omittedNote || effectiveSelfTruncatedNote || extractedNotes.length > 0) {
      lines.push(`**Output:**`)
      if (omittedNote) lines.push(omittedNote)
      if (effectiveSelfTruncatedNote) lines.push(effectiveSelfTruncatedNote)
      for (const note of extractedNotes) lines.push(note)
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
  if (effectiveSelfTruncatedNote) {
    lines.push(effectiveSelfTruncatedNote)
  }
  for (const note of extractedNotes) {
    lines.push(note)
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
