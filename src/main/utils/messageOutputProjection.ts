/**
 * Projects stored and live message tool outputs before they cross into the renderer.
 * Full oversized values remain addressable through `ai.tool.get_result`.
 */

import type { UIMessageChunk } from 'ai'
import { isToolUIPart } from 'ai'

import {
  CITATION_SNIPPET_MAX_CHARS,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  type KbGrepMatch,
  type KbGrepOutput,
  type KbReadOutput,
  type KbSearchOutput,
  kbGrepOutputSchema,
  kbReadOutputSchema,
  kbSearchOutputSchema,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  type WebSearchOutput,
  webSearchOutputSchema
} from '@shared/ai/builtinTools'
import type { LivePartPatch, NonTextPartWrite, PartPlacement } from '@shared/ai/messageProjection'
import {
  type DeferredToolOutput,
  type DeferredToolResultRef,
  envelopeDisplayExcerpt,
  isDeferredToolOutput,
  isPersistedToolOutput,
  toolResultValue
} from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { hasMcpAppResult } from '@shared/types/mcpApp'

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

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Live and historical tool envelopes have opaque extensions; attribution checks and citation schemas validate displayable fields.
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
function toCitationPayloadSkeleton(
  // oxlint-disable-next-line quality/no-unknown-parameters -- Live and stored tool outputs have tool-specific shapes; only the matching citation schema may supply a bounded preview.
  output: unknown
): WebSearchOutput | KbSearchOutput | KbReadOutput | KbGrepOutput | undefined {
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
// oxlint-disable-next-line quality/no-unknown-parameters -- Historical MCP envelopes and builtin outputs differ; check attribution fields and validate their payload before retaining citation content.
function toCitationSkeleton(output: unknown) {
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

  // oxlint-disable-next-line quality/no-known-value-widening -- Publish only individually checked metadata fields, preserving omission of optional identifiers.
  const projectedMetadata: { type: 'mcp'; name?: string; serverId?: string; serverName?: string } = { type: 'mcp' }

  if (toolName) projectedMetadata.name = toolName

  if (typeof metadata.serverId === 'string') projectedMetadata.serverId = metadata.serverId

  if (typeof metadata.serverName === 'string') projectedMetadata.serverName = metadata.serverName

  return { content, metadata: projectedMetadata }
}

/**
 * Whether the strings and kept keys alone exceed `limit` characters; JSON spends at least one UTF-8 byte on each.
 * Undefined when a cycle or `toJSON` leaves the answer to serialization.
 */
// oxlint-disable-next-line quality/no-unknown-parameters -- Raw tool outputs can be arbitrary objects; inspect string/key size up to the byte limit before serializing.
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
// oxlint-disable-next-line quality/no-unknown-parameters -- SDK outputs may contain cycles or custom serializers; measure the actual serialized payload and leave nonserializable values inline.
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
// oxlint-disable-next-line quality/no-unknown-parameters -- Raw tool outputs expose opaque payloads; inspect structural size before deciding renderer transport.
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

// oxlint-disable-next-line quality/no-unknown-parameters -- Raw outputs and persisted skeletons reach this projection; citation schemas and the transport byte budget govern what may be retained.
function withCitationSkeleton(deferred: DeferredToolOutput, output: unknown): DeferredToolOutput {
  const skeleton = toCitationSkeleton(output)

  if (skeleton === undefined) return deferred

  const projected = { ...deferred, skeleton } satisfies DeferredToolOutput
  if (!exceedsToolOutputTransportLimit(projected)) return projected

  const entities = Array.isArray(skeleton)
    ? skeleton
    : 'content' in skeleton && Array.isArray(skeleton.content)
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

// oxlint-disable-next-line quality/no-unknown-parameters -- Stored message parts and live SDK chunks expose opaque outputs; recognize persisted/deferred envelopes before serializing and hashing a reference.
function createDeferredToolOutput(
  output: unknown,
  ref: DeferredToolResultRef,
  acceptedSerialized?: string
): DeferredToolOutput | undefined {
  if (isDeferredToolOutput(output)) {
    const stored = output.$deferredToolResult
    return ref.partId &&
      (stored.topicId !== ref.topicId ||
        stored.messageId !== ref.messageId ||
        stored.partId !== ref.partId ||
        stored.toolCallId !== ref.toolCallId)
      ? { ...output, $deferredToolResult: ref }
      : undefined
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
  if (!oversized) return undefined
  return withCitationSkeleton({ $deferredToolResult: ref, ...(hasMcpAppResult(output) && { hasMcpApp: true }) }, output)
}

export function isAgentToolResult(part: CherryMessagePart): part is ToolResult {
  return part.type === 'dynamic-tool' && (part.state === 'output-available' || part.state === 'output-error')
}

export interface ProjectedAgentNonTextPart<P extends PartPlacement> {
  patch: PublishedPartPatch<P>
  ref?: DeferredToolResultRef
}

export function projectAgentNonTextPart<P extends PartPlacement>(
  topicId: string,
  change: NonTextPartWrite<P> & { partId: string; archiveMessageId: string; part: ToolResultPatch['part'] }
): ProjectedAgentNonTextPart<P> {
  const { partId, part, archiveMessageId } = change
  const operation: NonTextPartWrite<P> =
    change.type === 'part-add' ? { type: 'part-add', placement: change.placement } : { type: 'part-put' }
  if (!isAgentToolResult(part)) return { patch: { ...operation, partId, part } }
  const ref = { topicId, messageId: archiveMessageId, partId, toolCallId: part.toolCallId }
  return { patch: { ...operation, partId, part: projectResult(part, ref), [rendererToolResult]: true }, ref }
}

function projectResult<T extends Extract<CherryMessagePart, { state: 'output-error' | 'output-available' }>>(
  part: T,
  ref: DeferredToolResultRef,
  serialized?: string
): T {
  if (part.state === 'output-available') {
    const deferred = createDeferredToolOutput(part.output, ref, serialized)
    const output = deferred ?? part.output
    if (
      part.resultProviderMetadata &&
      ref.topicId.startsWith('agent-session:') &&
      exceedsToolOutputTransportLimit({ output, resultProviderMetadata: part.resultProviderMetadata })
    ) {
      return {
        ...part,
        resultProviderMetadata: undefined,
        output: {
          ...(deferred ??
            (isDeferredToolOutput(output) ? output : withCitationSkeleton({ $deferredToolResult: ref }, output))),
          archivedProviderMetadata: true
        }
      }
    }
    return deferred === undefined ? part : { ...part, output: deferred }
  }
  const body = toolResultValue(part)
  if (
    !isDeferredToolOutput(body) &&
    !(serialized === undefined
      ? exceedsToolOutputTransportLimit(body)
      : Buffer.byteLength(serialized) > DEFER_TOOL_OUTPUT_BYTES)
  )
    return part
  if (
    isDeferredToolOutput(body) &&
    body.$deferredToolResult.messageId === ref.messageId &&
    body.$deferredToolResult.topicId === ref.topicId &&
    body.$deferredToolResult.partId === ref.partId &&
    body.$deferredToolResult.toolCallId === ref.toolCallId
  )
    return part
  const summary =
    part.errorText.length > 512 ? part.errorText.slice(0, 511).replace(/[\uD800-\uDBFF]$/, '') + '…' : part.errorText
  return {
    ...part,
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
  if (!isToolUIPart(part) || (part.state !== 'output-available' && part.state !== 'output-error')) return part
  if (part.state === 'output-error' && !topicId.startsWith('agent-session:')) return part
  return projectResult(
    part,
    { topicId, messageId, toolCallId: part.toolCallId, ...(partId && { partId }) },
    acceptedSerialized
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

  const output = createDeferredToolOutput(chunk.output, {
    topicId,
    messageId,
    toolCallId: chunk.toolCallId
  })

  if (output === undefined) return chunk

  return { ...chunk, output }
}
