/**
 * Projects stored and live message tool outputs before they cross into the renderer.
 * Full oversized values remain addressable through `ai.tool.get_result`.
 */

import type { UIMessageChunk } from 'ai'
import { isToolUIPart } from 'ai'

import { stripCanonicalToolOutput } from '@cherrystudio/agent-runtime/tools'
import {
  CITATION_SNIPPET_MAX_CHARS,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  type KbGrepMatch,
  kbGrepOutputSchema,
  kbReadOutputSchema,
  kbSearchOutputSchema,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  webSearchOutputSchema
} from '@shared/ai/builtinTools'
import type { LivePartPatch, NonTextPartWrite, PartPlacement } from '@shared/ai/messageProjection'
import { hasPersistedToolMediaRef } from '@shared/ai/toolMediaRef'
import {
  type DeferredCanonicalEdit,
  type DeferredCanonicalEditHunk,
  type DeferredCanonicalEditPayload,
  type DeferredToolInput,
  type DeferredToolOutput,
  type DeferredToolResultRef,
  envelopeDisplayExcerpt,
  isDeferredCanonicalEdit,
  isDeferredToolInput,
  isDeferredToolOutput,
  isPersistedToolOutput,
  toolResultValue
} from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryCallMeta } from '@shared/data/types/uiParts'
import { hasMcpAppResult } from '@shared/types/mcpApp'
import { getEditLineStats } from '@shared/utils/diffStats'
import { clampSurrogateBoundary } from '@shared/utils/text'
import { isPlainRecord } from '@shared/utils/type'

import { getFailedTaskPlanCanonicalTool } from './taskPlanProjection'
import { hasProjectableInlineToolMedia, projectToolResultMediaForRenderer } from './toolResultMediaProjection'

/** Serialized UTF-8 size at or below which tool inputs, canonical edit payloads, and outputs travel inline. */
export const DEFER_TOOL_PAYLOAD_BYTES = 16 * 1024

/** Serialized UTF-8 size at or below which a result travels inline. */
export const DEFER_TOOL_OUTPUT_BYTES = DEFER_TOOL_PAYLOAD_BYTES

type ToolResultPatch<P extends PartPlacement = PartPlacement> = Extract<
  LivePartPatch<P>,
  { type: 'part-add' | 'part-put' }
>
const rendererToolResult = Symbol('rendererToolResult')
type ToolResult = Extract<ToolResultPatch['part'], { type: 'dynamic-tool'; state: 'output-available' | 'output-error' }>
export type PublishedPartPatch<P extends PartPlacement = PartPlacement> =
  | Exclude<LivePartPatch<P>, { type: 'part-put' | 'part-add' }>
  | (NonTextPartWrite<P> & { partId: string } & (
        | { readonly part: Exclude<ToolResultPatch['part'], ToolResult> }
        | { readonly part: ToolResult; readonly [rendererToolResult]: true }
      ))

const CHERRY_TOOLS_MCP_SERVER = 'cherry-tools'
const CITABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  KB_READ_TOOL_NAME
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toCitationSnippet(content: string): string {
  const trimmed = content.trim()
  if (trimmed.length <= CITATION_SNIPPET_MAX_CHARS) return trimmed
  return `${trimmed.slice(0, clampSurrogateBoundary(trimmed, CITATION_SNIPPET_MAX_CHARS))}…`
}

/** Keep grep matches in order until their joined citation preview reaches its text budget. */
function toCitationGrepMatches(matches: KbGrepMatch[]): KbGrepMatch[] {
  const projected: KbGrepMatch[] = []
  let remainingChars = CITATION_SNIPPET_MAX_CHARS

  for (const match of matches) {
    const separatorChars = projected.length === 0 ? 0 : ' … '.length
    if (remainingChars <= separatorChars) {
      const last = projected.at(-1)
      if (last) last.snippet = `${last.snippet}…`
      break
    }

    remainingChars -= separatorChars
    const snippet = match.snippet.trim()
    if (snippet.length > remainingChars) {
      projected.push({
        ...match,
        snippet: `${snippet.slice(0, clampSurrogateBoundary(snippet, remainingChars))}…`
      })
      break
    }

    projected.push({ ...match, snippet })
    remainingChars -= snippet.length
  }

  return projected
}

/** Keep only the schema-valid fields and bounded snippets needed to render citations. */
function toCitationPayloadSkeleton(output: unknown): unknown | undefined {
  if (Array.isArray(output)) {
    const web = webSearchOutputSchema.safeParse(output)
    if (web.success) {
      return web.data.map((item) => ({ ...item, content: toCitationSnippet(item.content) }))
    }

    const knowledgeSearch = kbSearchOutputSchema.safeParse(output)
    if (knowledgeSearch.success) {
      return knowledgeSearch.data.map((item) => ({ ...item, content: toCitationSnippet(item.content) }))
    }

    return undefined
  }

  if (!isRecord(output) || typeof output.conceptId !== 'string') return undefined

  const knowledgeRead = kbReadOutputSchema.safeParse(output)
  if (knowledgeRead.success) {
    return { ...knowledgeRead.data, content: toCitationSnippet(knowledgeRead.data.content) }
  }

  const knowledgeGrep = kbGrepOutputSchema.safeParse(output)
  if (knowledgeGrep.success) {
    return {
      ...knowledgeGrep.data,
      matches: toCitationGrepMatches(knowledgeGrep.data.matches)
    }
  }

  return undefined
}

/**
 * Extract a citation skeleton from schema-valid builtin output or an MCP envelope
 * attributed to Cherry Tools by its server id or user-visible server name.
 */
function toCitationSkeleton(output: unknown): unknown | undefined {
  if (!isRecord(output) || !isRecord(output.metadata)) return toCitationPayloadSkeleton(output)

  const metadata = output.metadata
  const toolName = typeof metadata.name === 'string' ? metadata.name : undefined
  const belongsToCherryTools =
    metadata.serverId === CHERRY_TOOLS_MCP_SERVER || metadata.serverName === CHERRY_TOOLS_MCP_SERVER
  // Older agent messages predate MCP output names. Their Cherry Tools server id or name plus
  // a citable payload schema is sufficient; the renderer still gates on the part's tool name.
  if (metadata.type !== 'mcp' || !belongsToCherryTools || (toolName && !CITABLE_TOOL_NAMES.has(toolName))) {
    return undefined
  }

  const content = toCitationPayloadSkeleton(output.content)
  if (content === undefined) return undefined

  return {
    content,
    metadata: {
      type: 'mcp',
      ...(toolName ? { name: toolName } : {}),
      ...(typeof metadata.serverId === 'string' ? { serverId: metadata.serverId } : {}),
      ...(typeof metadata.serverName === 'string' ? { serverName: metadata.serverName } : {})
    }
  }
}

/**
 * Whether the strings and kept keys alone exceed `limit` characters; JSON spends at least one UTF-8 byte on each.
 * Undefined when a cycle or `toJSON` leaves the answer to serialization.
 */
function textExceeds(value: unknown, limit: number): boolean | undefined {
  let remaining = limit
  const path = new Set<object>()
  const visit = (node: unknown): boolean | undefined => {
    if (typeof node === 'string') return (remaining -= node.length) < 0
    if (node === null || typeof node !== 'object') return false
    if (path.has(node) || typeof (node as { toJSON?: unknown }).toJSON === 'function') return undefined
    path.add(node)
    try {
      if (Array.isArray(node)) {
        for (const item of node) {
          const exceeds = visit(item)
          if (exceeds !== false) return exceeds
        }
        return false
      }
      for (const [key, child] of Object.entries(node)) {
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue
        if ((remaining -= key.length) < 0) return true
        const exceeds = visit(child)
        if (exceeds !== false) return exceeds
      }
      return false
    } finally {
      path.delete(node)
    }
  }
  return visit(value)
}

/** Serialize an oversized payload for reuse in transport checks and revision hashing. */
function serializeOversizedToolOutput(output: unknown): string | undefined {
  if (output === undefined || output === null) return undefined
  try {
    const serialized = JSON.stringify(output)
    if (serialized === undefined) return undefined
    // UTF-16 code units are a lower bound on UTF-8 bytes, so this short-circuits without encoding.
    if (serialized.length > DEFER_TOOL_OUTPUT_BYTES) return serialized
    return new TextEncoder().encode(serialized).length > DEFER_TOOL_OUTPUT_BYTES ? serialized : undefined
  } catch {
    return undefined
  }
}

/** Whether a payload exceeds the renderer transport budget. */
function exceedsToolOutputTransportLimit(output: unknown): boolean {
  try {
    // Decides large payloads without serializing them; only small ones are measured exactly.
    if (textExceeds(output, DEFER_TOOL_OUTPUT_BYTES)) return true
  } catch {
    // Nesting too deep to walk is too deep to serialize, so the output stays inline.
    return false
  }
  return serializeOversizedToolOutput(output) !== undefined
}

function withCitationSkeleton(deferred: DeferredToolOutput, output: unknown): DeferredToolOutput {
  const skeleton = toCitationSkeleton(output)
  if (skeleton === undefined) return deferred

  const projected = { ...deferred, skeleton } satisfies DeferredToolOutput
  if (!exceedsToolOutputTransportLimit(projected)) return projected

  const entities = Array.isArray(skeleton)
    ? skeleton
    : isRecord(skeleton) && Array.isArray(skeleton.content)
      ? skeleton.content
      : undefined
  if (!entities || entities.length <= 1) return deferred

  // Citation order defines display numbering, so retain the longest prefix that fits.
  let low = 1
  let high = entities.length - 1
  let best: DeferredToolOutput | undefined
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const trimmedSkeleton = Array.isArray(skeleton)
      ? entities.slice(0, mid)
      : { ...skeleton, content: entities.slice(0, mid) }
    const candidate = { ...deferred, skeleton: trimmedSkeleton } satisfies DeferredToolOutput
    if (!exceedsToolOutputTransportLimit(candidate)) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  return best ?? deferred
}

function projectToolOutputForRenderer(
  output: unknown,
  ref: DeferredToolResultRef,
  acceptedSerialized?: string,
  projectInlineMedia = true
): unknown {
  if (isDeferredToolOutput(output)) {
    const stored = output.$deferredToolResult
    return ref.partId &&
      (stored.topicId !== ref.topicId ||
        stored.messageId !== ref.messageId ||
        stored.partId !== ref.partId ||
        stored.toolCallId !== ref.toolCallId)
      ? { ...output, $deferredToolResult: ref }
      : output
  }
  if (isPersistedToolOutput(output)) {
    const persisted = output.$persistedToolOutput
    const deferred = {
      $deferredToolResult: ref,
      ...(hasMcpAppResult(output) && { hasMcpApp: true }),
      excerpt: envelopeDisplayExcerpt(persisted)
    } satisfies DeferredToolOutput
    return persisted.shape === 'entities' ? withCitationSkeleton(deferred, persisted.skeleton) : deferred
  }

  const oversized =
    acceptedSerialized === undefined
      ? exceedsToolOutputTransportLimit(output)
      : Buffer.byteLength(acceptedSerialized) > DEFER_TOOL_OUTPUT_BYTES
  if (!oversized) {
    return hasPersistedToolMediaRef(output) ? projectToolResultMediaForRenderer(output, ref) : output
  }
  const hasMedia = hasProjectableInlineToolMedia(output)
  if (projectInlineMedia && hasMedia) {
    const projectedMedia = projectToolResultMediaForRenderer(output, ref)
    if (!exceedsToolOutputTransportLimit(projectedMedia)) {
      return projectedMedia
    }
  }
  return withCitationSkeleton(
    {
      $deferredToolResult: ref,
      ...(hasMcpAppResult(output) && { hasMcpApp: true }),
      ...(hasMedia && { hasToolMedia: true })
    },
    output
  )
}

export function isAgentToolResult(part: CherryMessagePart): part is ToolResult {
  return part.type === 'dynamic-tool' && (part.state === 'output-available' || part.state === 'output-error')
}

const DUPLICATE_EDIT_INPUT_KEYS = ['old_string', 'new_string', 'oldText', 'newText', 'content', 'edits'] as const
const SUMMARY_INPUT_SCALAR_KEYS = [
  'file_path',
  'filePath',
  'path',
  'replace_all',
  'pattern',
  'glob',
  'cwd',
  'url',
  'query',
  'description',
  'title',
  'command'
] as const
const INPUT_SUMMARY_MAX_STRING_CHARS = 256

function serializeOversizedPayload(value: unknown, limit: number): string | undefined {
  if (value === undefined || value === null) return undefined
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return undefined
    // UTF-16 code units are a lower bound on UTF-8 bytes, so this short-circuits without encoding.
    if (serialized.length > limit) return serialized
    return Buffer.byteLength(serialized) > limit ? serialized : undefined
  } catch {
    return undefined
  }
}

function measureOversizedBytes(value: unknown, limit: number): number | undefined {
  try {
    const fastExceeds = textExceeds(value, limit)
    if (fastExceeds === false) {
      const serialized = serializeOversizedPayload(value, limit)
      return serialized === undefined ? undefined : Buffer.byteLength(serialized)
    }
    const serialized = serializeOversizedPayload(value, limit)
    return serialized === undefined ? undefined : Buffer.byteLength(serialized)
  } catch {
    return undefined
  }
}

function extractInputSummary(input: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(input)) return undefined
  const summary: Record<string, unknown> = {}
  let hasKeys = false
  for (const key of SUMMARY_INPUT_SCALAR_KEYS) {
    const val = input[key]
    if (typeof val === 'boolean' || typeof val === 'number') {
      summary[key] = val
      hasKeys = true
    } else if (typeof val === 'string') {
      summary[key] =
        val.length <= INPUT_SUMMARY_MAX_STRING_CHARS
          ? val
          : `${val.slice(0, clampSurrogateBoundary(val, INPUT_SUMMARY_MAX_STRING_CHARS))}…`
      hasKeys = true
    }
  }
  return hasKeys ? summary : undefined
}

function stripDuplicateEditInput(input: unknown, canonical: Record<string, unknown>): unknown {
  if (!isPlainRecord(input)) return input
  const kind = canonical.kind
  if (kind !== 'edit' && kind !== 'multi_edit' && kind !== 'write') return input
  let hasDuplicate = false
  for (const key of DUPLICATE_EDIT_INPUT_KEYS) {
    if (key in input) {
      hasDuplicate = true
      break
    }
  }
  if (!hasDuplicate) return input
  const stripped: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if ((DUPLICATE_EDIT_INPUT_KEYS as readonly string[]).includes(key)) continue
    stripped[key] = value
  }
  return stripped
}

function readCanonicalFromPart(part: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(part)) return undefined
  const meta = part.callProviderMetadata
  if (!isPlainRecord(meta) || !isPlainRecord(meta.cherry) || !isPlainRecord(meta.cherry.canonicalTool)) {
    return undefined
  }
  return meta.cherry.canonicalTool
}

/**
 * Extracts normalized edit/write hunks and full content from a stored/live tool part.
 * Shared between renderer projection (budget check + stats) and `ai.tool.get_result` (`section: 'canonicalEdit'`).
 */
export function extractCanonicalEditPayload(part: unknown): DeferredCanonicalEditPayload | undefined {
  if (!isPlainRecord(part)) return undefined
  const canonical = readCanonicalFromPart(part)
  if (canonical) {
    const kind = canonical.kind
    const editStats = isPlainRecord(canonical.editStats) ? canonical.editStats : undefined
    if ((kind === 'edit' || kind === 'multi_edit') && editStats?.inOutput === true) {
      return undefined
    }
    if (kind === 'edit') {
      const filePath = typeof canonical.filePath === 'string' ? canonical.filePath.trim() : undefined
      if (!filePath) return undefined
      const rawHunks = Array.isArray(canonical.hunks) ? canonical.hunks : undefined
      const hunks: DeferredCanonicalEditHunk[] = rawHunks?.length
        ? rawHunks.filter(isPlainRecord).map((h) => ({
            oldString: typeof h.oldString === 'string' ? h.oldString : '',
            newString: typeof h.newString === 'string' ? h.newString : '',
            ...(typeof h.oldStartLine === 'number' && h.oldStartLine >= 1 && { oldStartLine: h.oldStartLine }),
            ...(typeof h.newStartLine === 'number' && h.newStartLine >= 1 && { newStartLine: h.newStartLine })
          }))
        : typeof canonical.oldString === 'string' || typeof canonical.newString === 'string'
          ? [
              {
                oldString: typeof canonical.oldString === 'string' ? canonical.oldString : '',
                newString: typeof canonical.newString === 'string' ? canonical.newString : '',
                ...(typeof canonical.oldStartLine === 'number' &&
                  canonical.oldStartLine >= 1 && { oldStartLine: canonical.oldStartLine }),
                ...(typeof canonical.newStartLine === 'number' &&
                  canonical.newStartLine >= 1 && { newStartLine: canonical.newStartLine })
              }
            ]
          : []
      const partial =
        Boolean(canonical.partial) ||
        (!rawHunks?.length &&
          Boolean(canonical.replaceAll ?? (isPlainRecord(part.input) && part.input.replace_all === true)))
      return hunks.length || partial
        ? { filePath, changeKind: 'modified', hunks, ...(partial && { partial }) }
        : undefined
    }
    if (kind === 'multi_edit') {
      const filePath = typeof canonical.filePath === 'string' ? canonical.filePath.trim() : undefined
      if (!filePath || !Array.isArray(canonical.edits)) return undefined
      const hunks: DeferredCanonicalEditHunk[] = canonical.edits.filter(isPlainRecord).map((entry) => ({
        oldString: typeof entry.oldString === 'string' ? entry.oldString : '',
        newString: typeof entry.newString === 'string' ? entry.newString : '',
        ...(typeof entry.oldStartLine === 'number' && entry.oldStartLine >= 1 && { oldStartLine: entry.oldStartLine }),
        ...(typeof entry.newStartLine === 'number' && entry.newStartLine >= 1 && { newStartLine: entry.newStartLine }),
        ...(entry.replaceAll === true && { replaceAll: true })
      }))
      const partial = Boolean(canonical.partial) || hunks.some((entry) => entry.replaceAll)
      return hunks.length || partial
        ? { filePath, changeKind: 'modified', hunks, ...(partial && { partial }) }
        : undefined
    }
    if (kind === 'write') {
      const filePath = typeof canonical.filePath === 'string' ? canonical.filePath.trim() : undefined
      if (!filePath) return undefined
      const content = typeof canonical.content === 'string' ? canonical.content : undefined
      const rawHunks = Array.isArray(canonical.hunks) ? canonical.hunks : undefined
      if (rawHunks?.length) {
        const hunks: DeferredCanonicalEditHunk[] = rawHunks.filter(isPlainRecord).map((h) => ({
          oldString: typeof h.oldString === 'string' ? h.oldString : '',
          newString: typeof h.newString === 'string' ? h.newString : '',
          ...(typeof h.oldStartLine === 'number' && h.oldStartLine >= 1 && { oldStartLine: h.oldStartLine }),
          ...(typeof h.newStartLine === 'number' && h.newStartLine >= 1 && { newStartLine: h.newStartLine })
        }))
        return {
          filePath,
          changeKind: 'modified',
          hunks,
          ...(content !== undefined && { fullContent: content })
        }
      }
      if (canonical.created === true && content !== undefined) {
        return {
          filePath,
          changeKind: 'added',
          hunks: [{ oldString: '', newString: content, newStartLine: 1 }],
          fullContent: content
        }
      }
      if (content !== undefined) {
        return { filePath, changeKind: 'modified', hunks: [], partial: true, fullContent: content }
      }
      return undefined
    }
    const target = kind === 'custom' && isPlainRecord(canonical.fallback) ? canonical.fallback : canonical
    if (target.kind === 'generic' && Array.isArray(target.blocks)) {
      const diffBlocks = target.blocks.filter(
        (block): block is Record<string, unknown> =>
          isPlainRecord(block) &&
          block.type === 'diff' &&
          typeof block.path === 'string' &&
          block.path.trim().length > 0
      )
      if (diffBlocks.length > 0) {
        const filePath = String(diffBlocks[0].path).trim()
        const hunks: DeferredCanonicalEditHunk[] = diffBlocks.map((block) => ({
          oldString: typeof block.oldText === 'string' ? block.oldText : '',
          newString: typeof block.newText === 'string' ? block.newText : '',
          ...(typeof block.oldStartLine === 'number' &&
            block.oldStartLine >= 1 && { oldStartLine: block.oldStartLine }),
          ...(typeof block.newStartLine === 'number' && block.newStartLine >= 1 && { newStartLine: block.newStartLine })
        }))
        const changeKind: 'added' | 'modified' | 'deleted' = diffBlocks.every((b) => b.changeKind === 'added')
          ? 'added'
          : diffBlocks.every((b) => b.changeKind === 'deleted')
            ? 'deleted'
            : 'modified'
        return { filePath, changeKind, hunks }
      }
    }
  }
  return undefined
}

function stripHeavyFieldsFromCanonical(
  canonical: Record<string, unknown>,
  stats: { additions: number; deletions: number } | null
): Record<string, unknown> {
  const kind = canonical.kind
  if (kind === 'edit') {
    const next = { ...canonical }
    delete next.oldString
    delete next.newString
    delete next.hunks
    delete next.oldStartLine
    delete next.newStartLine
    if (stats && !isPlainRecord(next.editStats)) {
      next.editStats = { additions: stats.additions, deletions: stats.deletions }
    }
    return next
  }
  if (kind === 'multi_edit') {
    const next: Record<string, unknown> = { ...canonical, edits: [] }
    if (stats && !isPlainRecord(next.editStats)) {
      next.editStats = { additions: stats.additions, deletions: stats.deletions }
    }
    return next
  }
  if (kind === 'write') {
    const next: Record<string, unknown> = { ...canonical }
    delete next.content
    delete next.hunks
    return next
  }
  if (kind === 'generic' && Array.isArray(canonical.blocks)) {
    return {
      ...canonical,
      blocks: canonical.blocks.map((block) => {
        if (!isPlainRecord(block) || block.type !== 'diff') return block
        const nextBlock: Record<string, unknown> = { ...block, newText: '' }
        delete nextBlock.oldText
        return nextBlock
      })
    }
  }
  if (kind === 'custom' && isPlainRecord(canonical.fallback) && Array.isArray(canonical.fallback.blocks)) {
    return {
      ...canonical,
      fallback: stripHeavyFieldsFromCanonical(canonical.fallback, stats)
    }
  }
  return canonical
}

function projectToolInputAndCanonical<T extends CherryMessagePart>(part: T, ref: DeferredToolResultRef): T {
  if (!isToolUIPart(part)) return part
  const meta: unknown = 'callProviderMetadata' in part ? part.callProviderMetadata : undefined
  const cherry = isPlainRecord(meta) && isPlainRecord(meta.cherry) ? meta.cherry : undefined
  const canonical = cherry && isPlainRecord(cherry.canonicalTool) ? cherry.canonicalTool : undefined

  let nextInput: unknown = part.input
  if (canonical) {
    nextInput = stripDuplicateEditInput(nextInput, canonical)
  }
  if (nextInput !== undefined && !isDeferredToolInput(nextInput)) {
    const inputBytes = measureOversizedBytes(nextInput, DEFER_TOOL_PAYLOAD_BYTES)
    if (inputBytes !== undefined) {
      const summary = extractInputSummary(nextInput)
      nextInput = {
        $deferredToolInput: ref,
        ...(summary && { summary }),
        byteLength: inputBytes
      } satisfies DeferredToolInput
    }
  }

  let nextCallMeta: unknown = meta
  if (canonical && cherry && isPlainRecord(meta)) {
    const existingDeferred = cherry.deferredEdit
    const alreadyDeferred = isDeferredCanonicalEdit(existingDeferred)
    if (alreadyDeferred) {
      const stored = existingDeferred.$deferredToolResult
      if (
        ref.partId &&
        (stored.topicId !== ref.topicId ||
          stored.messageId !== ref.messageId ||
          stored.partId !== ref.partId ||
          stored.toolCallId !== ref.toolCallId)
      ) {
        nextCallMeta = {
          ...meta,
          cherry: {
            ...cherry,
            deferredEdit: { ...existingDeferred, $deferredToolResult: ref }
          }
        }
      }
    } else {
      const editPayload = extractCanonicalEditPayload(part)
      if (editPayload) {
        const editBytes = measureOversizedBytes(editPayload, DEFER_TOOL_PAYLOAD_BYTES)
        if (editBytes !== undefined) {
          const existingStats =
            isPlainRecord(canonical.editStats) &&
            typeof canonical.editStats.additions === 'number' &&
            typeof canonical.editStats.deletions === 'number'
              ? { additions: canonical.editStats.additions, deletions: canonical.editStats.deletions }
              : undefined
          const stats = existingStats ?? getEditLineStats(editPayload)
          const strippedCanonical = stripHeavyFieldsFromCanonical(canonical, stats)
          const deferredEdit: DeferredCanonicalEdit = {
            $deferredToolResult: ref,
            stats,
            ...(editPayload.filePath && { filePath: editPayload.filePath }),
            ...(editPayload.changeKind && { changeKind: editPayload.changeKind }),
            ...(editPayload.partial && { partial: true }),
            byteLength: editBytes
          }
          nextCallMeta = {
            ...meta,
            cherry: {
              ...cherry,
              canonicalTool: strippedCanonical,
              deferredEdit
            }
          }
        }
      }
    }
  }

  if (nextInput === part.input && nextCallMeta === meta) return part
  return {
    ...part,
    ...(nextInput !== part.input && { input: nextInput }),
    ...(nextCallMeta !== meta && { callProviderMetadata: nextCallMeta })
  }
}

export function projectAgentNonTextPart<P extends PartPlacement>(
  topicId: string,
  change: NonTextPartWrite<P> & { partId: string; archiveMessageId: string; part: ToolResultPatch['part'] }
): { patch: PublishedPartPatch<P>; ref?: DeferredToolResultRef } {
  const { partId, part, archiveMessageId } = change
  const operation: NonTextPartWrite<P> =
    change.type === 'part-add' ? { type: 'part-add', placement: change.placement } : { type: 'part-put' }
  if (!isAgentToolResult(part)) {
    if (isToolUIPart(part) && part.state === 'input-available') {
      const ref = { topicId, messageId: archiveMessageId, partId, toolCallId: part.toolCallId }
      const projectedInput = projectToolInputAndCanonical(part, ref) as Exclude<ToolResultPatch['part'], ToolResult>
      return { patch: { ...operation, partId, part: projectedInput } }
    }
    return { patch: { ...operation, partId, part } }
  }
  const ref = { topicId, messageId: archiveMessageId, partId, toolCallId: part.toolCallId }
  const projected = projectToolInputAndCanonical(projectResult(part, ref), ref)
  return { patch: { ...operation, partId, part: projected, [rendererToolResult]: true }, ref }
}

function stripCanonicalOutputFromRecord<T extends Record<string, unknown>>(value: T): T {
  if (!('output' in value)) return value
  const copy = { ...value }
  delete copy.output
  return copy
}

function stripCanonicalOutputFromMeta<T>(meta: T): T {
  if (!isPlainRecord(meta) || !isPlainRecord(meta.cherry) || !isPlainRecord(meta.cherry.canonicalTool)) return meta
  const canonical = meta.cherry.canonicalTool
  const hasTopOutput = 'output' in canonical
  const fallback = canonical.kind === 'custom' && isPlainRecord(canonical.fallback) ? canonical.fallback : undefined
  const hasFallbackOutput = Boolean(fallback && 'output' in fallback)
  if (!hasTopOutput && !hasFallbackOutput) return meta
  const strippedCanonical = stripCanonicalOutputFromRecord(canonical)
  const nextCanonical =
    fallback && hasFallbackOutput
      ? { ...strippedCanonical, fallback: stripCanonicalOutputFromRecord(fallback) }
      : strippedCanonical
  return {
    ...meta,
    cherry: {
      ...meta.cherry,
      canonicalTool: nextCanonical
    }
  }
}

function projectResult<T extends Extract<CherryMessagePart, { state: 'output-error' | 'output-available' }>>(
  part: T,
  ref: DeferredToolResultRef,
  serialized?: string,
  projectInlineMedia = true
): T {
  const callMeta = stripCanonicalOutputFromMeta(part.callProviderMetadata)
  const resultMeta = stripCanonicalOutputFromMeta(part.resultProviderMetadata)
  const metaChanged = callMeta !== part.callProviderMetadata || resultMeta !== part.resultProviderMetadata
  const metaPatch = metaChanged
    ? {
        ...(callMeta !== part.callProviderMetadata && { callProviderMetadata: callMeta }),
        ...(resultMeta !== part.resultProviderMetadata && { resultProviderMetadata: resultMeta })
      }
    : undefined

  if (part.state === 'output-available') {
    const output = projectToolOutputForRenderer(part.output, ref, serialized, projectInlineMedia)
    const archiveMeta =
      resultMeta &&
      ref.topicId.startsWith('agent-session:') &&
      exceedsToolOutputTransportLimit({ output, resultProviderMetadata: resultMeta })
    const nextOutput = archiveMeta
      ? {
          ...(isDeferredToolOutput(output) ? output : withCitationSkeleton({ $deferredToolResult: ref }, output)),
          archivedProviderMetadata: true
        }
      : output
    if (nextOutput === part.output && !metaPatch) return part
    const becomesDeferred = isDeferredToolOutput(nextOutput) && !isDeferredToolOutput(part.output)
    let nextPart = {
      ...part,
      ...metaPatch,
      ...(archiveMeta && { resultProviderMetadata: undefined }),
      ...(nextOutput !== part.output && { output: nextOutput })
    }
    if (becomesDeferred) {
      const failedCanonical = getFailedTaskPlanCanonicalTool(part)
      if (failedCanonical && failedCanonical.status !== 'failed') {
        nextPart = withCherryCallMeta(nextPart, {
          canonicalTool: { ...stripCanonicalToolOutput(failedCanonical), status: 'failed' }
        })
      }
    }
    return nextPart
  }
  const body = toolResultValue(part)
  if (
    !isDeferredToolOutput(body) &&
    !(serialized === undefined
      ? exceedsToolOutputTransportLimit(body)
      : Buffer.byteLength(serialized) > DEFER_TOOL_OUTPUT_BYTES)
  )
    return metaPatch ? { ...part, ...metaPatch } : part
  if (
    isDeferredToolOutput(body) &&
    body.$deferredToolResult.messageId === ref.messageId &&
    body.$deferredToolResult.topicId === ref.topicId &&
    body.$deferredToolResult.partId === ref.partId &&
    body.$deferredToolResult.toolCallId === ref.toolCallId
  )
    return metaPatch ? { ...part, ...metaPatch } : part
  const summary =
    part.errorText.length > 512 ? part.errorText.slice(0, 511).replace(/[\uD800-\uDBFF]$/, '') + '…' : part.errorText
  return {
    ...part,
    ...metaPatch,
    errorText: summary,
    resultProviderMetadata: { cherry: { deferredToolOutput: { $deferredToolResult: { ...ref } } } }
  }
}

/** Projects a stored or finalized message part. Returns the same object when nothing changed. */
export function projectMessagePartForRenderer(
  part: CherryMessagePart,
  topicId: string,
  messageId: string,
  acceptedSerialized?: string,
  partId?: string
): CherryMessagePart {
  if (!isToolUIPart(part)) return part
  const ref: DeferredToolResultRef = { topicId, messageId, toolCallId: part.toolCallId, ...(partId && { partId }) }
  if (part.state === 'input-available') {
    return projectToolInputAndCanonical(part, ref)
  }
  if (part.state !== 'output-available' && part.state !== 'output-error') return part
  if (part.state === 'output-error' && !topicId.startsWith('agent-session:')) {
    return projectToolInputAndCanonical(part, ref)
  }
  return projectToolInputAndCanonical(projectResult(part, ref, acceptedSerialized), ref)
}

/**
 * Projects a tool part for SQLite sidecar offloading without replacing inline media
 * with `cherry-media://` links, so raw oversized media still offloads and externalizes.
 */
export function projectMessagePartForStorageOffload(
  part: CherryMessagePart,
  topicId: string,
  messageId: string,
  acceptedSerialized?: string,
  partId?: string
): CherryMessagePart {
  if (!isToolUIPart(part) || (part.state !== 'output-available' && part.state !== 'output-error')) return part
  if (part.state === 'output-error' && !topicId.startsWith('agent-session:')) return part
  return projectResult(
    part,
    { topicId, messageId, toolCallId: part.toolCallId, ...(partId && { partId }) },
    acceptedSerialized,
    false
  )
}

/** Projects every part of a message. Returns the same array when nothing changed. */
export function projectMessagePartsForRenderer(
  parts: CherryMessagePart[],
  topicId: string,
  messageId: string,
  partIds?: readonly string[]
): CherryMessagePart[] {
  let projected: CherryMessagePart[] | undefined
  for (let index = 0; index < parts.length; index += 1) {
    const part = projectMessagePartForRenderer(parts[index], topicId, messageId, undefined, partIds?.[index])
    if (part === parts[index]) continue
    projected ??= [...parts]
    projected[index] = part
  }
  return projected ?? parts
}

/** Projects a live stream chunk. Returns the same object when nothing changed. */
export function projectStreamChunkForRenderer(
  chunk: UIMessageChunk,
  topicId: string,
  messageId: string | undefined
): UIMessageChunk {
  if (chunk.type !== 'tool-output-available' || !messageId) return chunk

  const output = projectToolOutputForRenderer(chunk.output, {
    topicId,
    messageId,
    toolCallId: chunk.toolCallId
  })
  if (output === chunk.output) return chunk
  return { ...chunk, output }
}
