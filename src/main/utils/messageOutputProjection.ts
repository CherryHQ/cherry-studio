/**
 * Projects stored and live message tool outputs before they cross into the renderer.
 * Full oversized values remain addressable through `ai.tool.get_result`.
 */

import { createHash } from 'node:crypto'

import type { ProviderMetadata, UIMessageChunk } from 'ai'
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
  type DeferredToolOutput,
  type DeferredToolResultRef,
  envelopeDisplayExcerpt,
  isDeferredToolOutput,
  isPersistedToolOutput,
  toolResultValue
} from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { withCherryCallMeta } from '@shared/data/types/uiParts'
import { hasMcpAppResult } from '@shared/types/mcpApp'
import { isPlainRecord } from '@shared/utils/type'

import { getFailedTaskPlanCanonicalTool } from './taskPlanProjection'
import { projectToolResultMediaForRenderer } from './toolResultMediaProjection'

/** Serialized UTF-8 size at or below which a result travels inline. */
export const DEFER_TOOL_OUTPUT_BYTES = 32 * 1024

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
  return `${trimmed.slice(0, CITATION_SNIPPET_MAX_CHARS)}…`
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
      projected.push({ ...match, snippet: `${snippet.slice(0, remainingChars)}…` })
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

export function computePersistedToolPartDigest(part: CherryMessagePart): string | undefined {
  if (!isToolUIPart(part) || part.state !== 'output-available') return undefined
  try {
    const toolName = part.type === 'dynamic-tool' ? part.toolName : null
    const fields = [part.type, toolName, part.toolCallId, part.state, part.input ?? null, part.output ?? null]
    const serialized = JSON.stringify(fields, (_, value: unknown) =>
      isPlainRecord(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]])
          )
        : value
    )
    return createHash('sha256').update(serialized).digest('hex').slice(0, 32)
  } catch {
    return undefined
  }
}

function projectToolOutputForRenderer(
  output: unknown,
  ref: DeferredToolResultRef,
  acceptedSerialized?: string,
  getDeferredRef: () => DeferredToolResultRef = () => ref
): unknown {
  if (isDeferredToolOutput(output)) {
    const bound = getDeferredRef()
    const stored = output.$deferredToolResult
    return (bound.partId || bound.partIndex !== undefined) &&
      (stored.topicId !== bound.topicId ||
        stored.messageId !== bound.messageId ||
        stored.partIndex !== bound.partIndex ||
        stored.partDigest !== bound.partDigest ||
        stored.partId !== bound.partId ||
        stored.toolCallId !== bound.toolCallId)
      ? { ...output, $deferredToolResult: bound }
      : output
  }
  if (isPersistedToolOutput(output)) {
    const persisted = output.$persistedToolOutput
    const deferred = {
      $deferredToolResult: getDeferredRef(),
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
  return withCitationSkeleton(
    { $deferredToolResult: getDeferredRef(), ...(hasMcpAppResult(output) && { hasMcpApp: true }) },
    output
  )
}

export function isAgentToolResult(part: CherryMessagePart): part is ToolResult {
  return part.type === 'dynamic-tool' && (part.state === 'output-available' || part.state === 'output-error')
}

export function projectAgentNonTextPart<P extends PartPlacement>(
  topicId: string,
  change: NonTextPartWrite<P> & { partId: string; archiveMessageId: string; part: ToolResultPatch['part'] }
): { patch: PublishedPartPatch<P>; ref?: DeferredToolResultRef } {
  const { partId, part, archiveMessageId } = change
  const operation: NonTextPartWrite<P> =
    change.type === 'part-add' ? { type: 'part-add', placement: change.placement } : { type: 'part-put' }
  if (!isAgentToolResult(part)) return { patch: { ...operation, partId, part } }
  const ref = { topicId, messageId: archiveMessageId, partId, toolCallId: part.toolCallId }
  return { patch: { ...operation, partId, part: projectResult(part, ref), [rendererToolResult]: true }, ref }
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

function stripProjectedToolMediaRefFromMeta(meta: ProviderMetadata | undefined): ProviderMetadata | undefined {
  if (!isPlainRecord(meta?.cherry) || !('projectedToolMediaRef' in meta.cherry)) return meta
  const cherry = { ...meta.cherry }
  delete cherry.projectedToolMediaRef
  const cleaned = { ...meta }
  if (Object.keys(cherry).length) cleaned.cherry = cherry
  else delete cleaned.cherry
  return Object.keys(cleaned).length ? cleaned : undefined
}

export function stripProjectedToolMediaRefsFromParts(parts: CherryMessagePart[]): CherryMessagePart[] {
  let cleaned: CherryMessagePart[] | undefined
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (!isToolUIPart(part) || (part.state !== 'output-available' && part.state !== 'output-error')) continue
    const resultProviderMetadata = stripProjectedToolMediaRefFromMeta(part.resultProviderMetadata)
    if (resultProviderMetadata === part.resultProviderMetadata) continue
    cleaned ??= [...parts]
    cleaned[index] = { ...part, resultProviderMetadata }
  }
  return cleaned ?? parts
}

function projectResult<T extends Extract<CherryMessagePart, { state: 'output-error' | 'output-available' }>>(
  part: T,
  ref: DeferredToolResultRef,
  serialized?: string,
  partIndex?: number
): T {
  const callMeta = stripCanonicalOutputFromMeta(part.callProviderMetadata)
  const resultMeta = stripProjectedToolMediaRefFromMeta(stripCanonicalOutputFromMeta(part.resultProviderMetadata))
  const metaChanged = callMeta !== part.callProviderMetadata || resultMeta !== part.resultProviderMetadata
  const metaPatch = metaChanged
    ? {
        ...(callMeta !== part.callProviderMetadata && { callProviderMetadata: callMeta }),
        ...(resultMeta !== part.resultProviderMetadata && { resultProviderMetadata: resultMeta })
      }
    : undefined

  if (part.state === 'output-available') {
    // Only deferred outputs and projected media need a persisted slot identity.
    const resultRef = (): DeferredToolResultRef => {
      if (ref.partId || partIndex === undefined) return ref
      const partDigest = computePersistedToolPartDigest(part)
      return partDigest ? { ...ref, partIndex, partDigest } : ref
    }
    const output = projectToolOutputForRenderer(part.output, ref, serialized, resultRef)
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
    const projectedMedia =
      nextOutput !== part.output && !isDeferredToolOutput(nextOutput) && hasPersistedToolMediaRef(part.output)
    const becomesDeferred = isDeferredToolOutput(nextOutput) && !isDeferredToolOutput(part.output)
    let nextPart = {
      ...part,
      ...metaPatch,
      ...(archiveMeta && { resultProviderMetadata: undefined }),
      ...(projectedMedia && {
        resultProviderMetadata: {
          ...resultMeta,
          cherry: { ...resultMeta?.cherry, projectedToolMediaRef: { ...resultRef() } }
        }
      }),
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
    body.$deferredToolResult.partIndex === ref.partIndex &&
    body.$deferredToolResult.partDigest === ref.partDigest &&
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
  partId?: string,
  partIndex?: number
): CherryMessagePart {
  if (!isToolUIPart(part) || (part.state !== 'output-available' && part.state !== 'output-error')) return part
  if (part.state === 'output-error' && !topicId.startsWith('agent-session:')) return part
  return projectResult(
    part,
    {
      topicId,
      messageId,
      toolCallId: part.toolCallId,
      ...(partId && { partId })
    },
    acceptedSerialized,
    partIndex
  )
}

/** Projects every part of a message. Returns the same array when nothing changed. */
export function projectMessagePartsForRenderer(
  parts: CherryMessagePart[],
  topicId: string,
  messageId: string,
  partIds?: readonly string[],
  options?: { bindChatSlots?: boolean }
): CherryMessagePart[] {
  let projected: CherryMessagePart[] | undefined
  for (let index = 0; index < parts.length; index += 1) {
    const partId = partIds?.[index]
    const partIndex =
      (options?.bindChatSlots ?? true) && !partId && !topicId.startsWith('agent-session:') ? index : undefined
    const part = projectMessagePartForRenderer(parts[index], topicId, messageId, undefined, partId, partIndex)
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
