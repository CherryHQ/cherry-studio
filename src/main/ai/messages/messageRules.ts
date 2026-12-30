/**
 * `UIMessage[]` → provider-ready `ModelMessage[]` for `Agent.stream`, plus its steps.
 *
 * Kept as one exported pipeline (`toModelMessages`) so the whole chain is testable
 * end-to-end. Each step is pure and preserves element references when it changes nothing.
 */

import { createHash } from 'node:crypto'
import path from 'node:path'

import { convertToModelMessages, isToolUIPart, type ModelMessage, type ToolSet, type UIMessage } from 'ai'
import { omit } from 'es-toolkit'

import { readToolMediaAsBase64 } from '@main/ai/contextBuild/toolMediaStore'
import { withUserDenialFeedback } from '@shared/ai/toolDenialFeedback'
import {
  forEachRecognizedToolMediaNode,
  inlineToolAudioSchema,
  inlineToolImageSchema,
  inlineToolVideoSchema,
  mapRecognizedToolMediaBlocksAsync,
  persistedToolAudioRefSchema,
  persistedToolImageRefSchema,
  persistedToolVideoRefSchema
} from '@shared/ai/toolMediaRef'

import { isSignedGeminiWhitespace } from './geminiTextSignature'
import {
  ALL_MEDIA,
  type MediaCapabilities,
  normalizeUnformattedToolMediaOutputs,
  routeToolResultMedia,
  stripUnsupportedMedia
} from './messageCapabilities'
import {
  allocateImageWireBudgets,
  compactOutboundImageBase64,
  computeBudgetOmissionTargets,
  computeShortSha256,
  currentTurnMaxImageBytesFor,
  extractPathFromToolArgs,
  fitOutboundImageBase64,
  fitOutboundImageSameDimensionsBase64,
  formatBudgetOmittedMediaPlaceholder,
  formatRejectedMediaPlaceholder,
  formatUnavailableMediaPlaceholder,
  hardOutboundPayloadCapFor,
  hasAutomationObservationInToolOutput,
  HISTORICAL_IMAGE_COMPACT_THRESHOLD,
  inlineMediaWireBytes,
  isInlineImagePart,
  type OutboundImageVariantMode,
  type OutboundMediaBudget,
  resolveProtectedMessageIndex
} from './outboundMediaBudget'
import { renderPersistedToolOutputs } from './persistedOutputRendering'

/** A string/array `content` → a flat parts array (`[]` for an empty string). */
function contentToParts(content: unknown): unknown[] {
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : []
  return Array.isArray(content) ? content : []
}

const TERMINAL_LOCAL_TOOL_STATES = new Set(['output-available', 'output-error', 'output-denied'])

function isCompletedLocalTool(part: UIMessage['parts'][number]): boolean {
  return isToolUIPart(part) && part.providerExecuted !== true && TERMINAL_LOCAL_TOOL_STATES.has(part.state)
}

function isAssistantContinuation(part: UIMessage['parts'][number]): boolean {
  return part.type === 'text' || part.type === 'reasoning' || part.type === 'file'
}

/** Restore inferable step boundaries that the v1 flat-block migration could not persist. */
function restoreLegacyToolStepBoundaries(messages: UIMessage[]): UIMessage[] {
  let out: UIMessage[] | undefined
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant' || message.parts.some((part) => part.type === 'step-start')) return

    let parts: UIMessage['parts'] | undefined
    let completedToolGroup = false
    message.parts.forEach((part, partIndex) => {
      if (completedToolGroup && isAssistantContinuation(part)) {
        parts ??= message.parts.slice(0, partIndex)
        parts.push({ type: 'step-start' })
        completedToolGroup = false
      }
      parts?.push(part)
      if (isCompletedLocalTool(part)) completedToolGroup = true
    })

    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

/**
 * Merge adjacent same-role messages into one (concatenate content). Cleans up the
 * adjacency left when `convertToModelMessages` drops an empty turn.
 *
 * A normalization, not a validation — never throws, never merges across roles (so
 * assistant↔tool stays intact). `@ai-sdk/anthropic` merges same-role anyway (so this
 * is idempotent there); `@ai-sdk/google` does not (so this is what makes it safe).
 */
export function coalesceConsecutiveSameRole(messages: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = []
  for (const message of messages) {
    const prev = out.at(-1)
    if (!prev || prev.role !== message.role || prev.providerOptions || message.providerOptions) {
      out.push(message)
      continue
    }
    if (prev.role === 'system') {
      out[out.length - 1] = { ...prev, content: `${prev.content}\n\n${(message as typeof prev).content}` }
      continue
    }
    out[out.length - 1] = {
      ...prev,
      content: [
        ...contentToParts((prev as { content: unknown }).content),
        ...contentToParts((message as { content: unknown }).content)
      ]
    } as ModelMessage
  }
  return out
}

/**
 * Replace an assistant message that converted to empty content with a placeholder.
 *
 * `convertToModelMessages` emits `{ role: 'assistant', content: [] }` for a turn whose
 * only parts don't convert to model content (e.g. a persisted `data-error`), which
 * Gemini rejects (HTTP 400). Observing the converted shape covers every non-content
 * part type (`data-*`, `source-*`, …) without predicting the SDK's conversion. See #16195.
 */
export function ensureNonEmptyAssistantContent(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((m) =>
    m.role === 'assistant' &&
    ((Array.isArray(m.content) && m.content.length === 0) ||
      (typeof m.content === 'string' && m.content.trim().length === 0))
      ? { ...m, content: [{ type: 'text', text: '...' }] }
      : m
  )
}

/** Opaque provider replay state that makes an otherwise blank reasoning block meaningful on replay. */
function hasOpaqueReasoningReplayState(metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false
  const anthropic = metadata.anthropic as Record<string, unknown> | undefined
  if (typeof anthropic?.redactedData === 'string' && anthropic.redactedData.length > 0) return true
  const openrouter = metadata.openrouter as Record<string, unknown> | undefined
  if (Array.isArray(openrouter?.reasoning_details) && openrouter.reasoning_details.length > 0) return true
  return Object.values(metadata).some((entry) => {
    if (!entry || typeof entry !== 'object') return false
    const record = entry as Record<string, unknown>
    return (
      (typeof record.reasoningEncryptedContent === 'string' && record.reasoningEncryptedContent.length > 0) ||
      (typeof record.itemId === 'string' && record.itemId.length > 0)
    )
  })
}

/** Intersection of the provider rules: OpenAI `^[a-zA-Z0-9_-]{1,64}$`, Gemini's leading letter/underscore. */
const WIRE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const NAME_DIGEST_LENGTH = 8

/**
 * Sanitizing and truncating are both many-to-one, so a digest of the original name is what
 * keeps two legacy names distinct — `@ai-sdk/google` serializes `functionCall`/`functionResponse`
 * history by name with no tool-call id, so a collision there mispairs calls with results.
 */
function toWireToolName(name: string): string {
  const digest = createHash('sha1').update(name).digest('hex').slice(0, NAME_DIGEST_LENGTH)
  const sanitized = name.replace(/[^A-Za-z0-9_-]/g, '_')
  const head = (/^[A-Za-z_]/.test(sanitized) ? sanitized : `_${sanitized}`).slice(0, 63 - NAME_DIGEST_LENGTH)
  return `${head}_${digest}`
}

/**
 * Make an illegal `dynamic-tool` name wire-legal and drop nameless parts. The v1 migrator joins
 * `"{server}: {tool}"` into `toolName` for display (`ChatMappings`), and unlike v1 — which never
 * replayed tool blocks — v2 sends that field as `function_call.name`, which providers reject
 * (#18199). Call and result share one part, so the pair stays consistent.
 *
 * A name this request declares is never rewritten: the API Gateway shares this path and keys its
 * `ToolSet` by the client's own function name (which Gemini allows to hold `.` / `:`), so
 * rewriting it would desync history from the declaration and skip the tool's `toModelOutput`.
 */
export function sanitizeDynamicToolNames<T extends UIMessage>(messages: T[], tools?: ToolSet): T[] {
  let out: T[] | undefined
  messages.forEach((message, messageIndex) => {
    let parts: T['parts'] | undefined
    message.parts.forEach((part, partIndex) => {
      // Drop malformed static tool parts whose stripped tool name is empty or whitespace-only (e.g. `tool-`).
      if (part.type.startsWith('tool-') && part.type.slice('tool-'.length).trim().length === 0) {
        parts ??= message.parts.slice(0, partIndex)
        return
      }
      if (part.type !== 'dynamic-tool') {
        parts?.push(part)
        return
      }
      if (typeof part.toolName !== 'string' || part.toolName.trim().length === 0) {
        parts ??= message.parts.slice(0, partIndex)
        return
      }
      if (WIRE_TOOL_NAME.test(part.toolName) || tools?.[part.toolName]) {
        parts?.push(part)
        return
      }
      parts ??= message.parts.slice(0, partIndex)
      parts.push({ ...part, toolName: toWireToolName(part.toolName) })
    })
    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

/** A name a `dynamic-tool` part can still carry outside its (possibly missing) `toolName`. */
function recoveredToolName(part: Extract<UIMessage['parts'][number], { type: 'dynamic-tool' }>): string | undefined {
  // `callProviderMetadata.cherry.toolName` is the approval bridge's pre-finalize copy; a migrated
  // v1 part instead carries the real name under `cherry.tool.name` and a display-join `toolName`,
  // but those always present a `toolName` of their own, so they never reach the cherry fallback.
  const cherry = (part.callProviderMetadata?.cherry as { toolName?: unknown } | undefined)?.toolName
  for (const name of [part.toolName, cherry]) {
    if (typeof name === 'string' && name.trim().length > 0) return name
  }
  return undefined
}

/**
 * Give every replayed tool part a name, and keep a tool call paired with its result by that name.
 *
 * `@ai-sdk/google` names each `functionCall` / `functionResponse` after the *same* part and has no
 * tool-call id it can match on, so the two halves are already consistent for a stored part: a name
 * that is absent makes the provider reject the whole turn ("missing name"), and a name that is not
 * wire-legal makes it reject with `name "kb_list" does not match …` (#22577). The name is recovered
 * from the part's `toolName` first, then its `callProviderMetadata.cherry.toolName` (the approval
 * bridge's pre-finalize copy). A part with nothing recoverable stays nameless so
 * {@link sanitizeDynamicToolNames} drops it: an invented placeholder could not match a tool
 * declaration (#23233's accepted tradeoff). A dynamic name that is not a declared tool is rewritten exactly as
 * {@link sanitizeDynamicToolNames} does, so this is idempotent. A name already present on the part
 * wins over `cherry.toolName`, because for a migrated v1 part that field holds the original tool
 * name while `toolName` is the persisted display join — overwriting it would desync the wire name
 * from the rest of the history. A truly cross-part mismatch (a call with no matching result) is a
 * missing-result problem a naming fix cannot repair.
 */
export function repairToolNames<T extends UIMessage>(messages: T[], tools?: ToolSet): T[] {
  let out: T[] | undefined
  messages.forEach((message, messageIndex) => {
    let parts: T['parts'] | undefined
    message.parts.forEach((part, partIndex) => {
      if (!isToolUIPart(part) || part.type !== 'dynamic-tool') return
      const name = recoveredToolName(part)
      // Nothing recoverable: leave the part nameless for the sanitizer to drop.
      if (name === undefined) return
      // A recoverable name keeps the sanitizer's legal rewrite, so this is idempotent with it.
      const toolName = WIRE_TOOL_NAME.test(name) || tools?.[name] ? name : toWireToolName(name)
      if (part.toolName === toolName) return
      parts ??= [...message.parts]
      parts[partIndex] = { ...part, toolName }
    })
    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

/**
 * Drop tool parts still parked on an unanswered approval card.
 *
 * A turn that ends `awaiting-approval` persists its `approval-requested` parts, and
 * `convertToModelMessages` turns those into a `tool-call` with no tool result —
 * `ignoreIncompleteToolCalls` only covers `input-streaming`/`input-available`. Once the
 * card is abandoned (app restart, branch switch) every later turn replays that dangling
 * call and strict providers reject it (DeepSeek Responses: "No tool output found for tool
 * call …", #17936). `approval-responded` is kept: the continue-conversation turn replays
 * exactly that to resume execution.
 */
export function dropUnansweredApprovals<T extends UIMessage>(messages: T[]): T[] {
  return messages.map((message) => {
    if (!message.parts?.some((part) => isToolUIPart(part) && part.state === 'approval-requested')) return message
    return {
      ...message,
      parts: message.parts.filter((part) => !isToolUIPart(part) || part.state !== 'approval-requested')
    }
  })
}

function hasEncryptedWebSearchResult(output: unknown): boolean {
  if (!Array.isArray(output)) return false
  return output.some((result) => {
    if (typeof result !== 'object' || result === null) return false
    const block = result as { type?: unknown; encryptedContent?: unknown; encrypted_content?: unknown }
    return (
      block.type === 'web_search_result' &&
      (typeof block.encryptedContent === 'string' || typeof block.encrypted_content === 'string')
    )
  })
}

/**
 * @quirk anthropic-encrypted-web-search-replay: Omit completed provider-executed webSearch parts containing encrypted web_search_result blocks during outbound shaping
 * @why Anthropic rejects replayed opaque encrypted web-search payloads with HTTP 400 after prior conversation history edits
 * @revisit Remove if Anthropic stops rejecting stale encrypted web_search_result payloads or exposes validity metadata
 */
function isEncryptedProviderWebSearch(part: UIMessage['parts'][number]): boolean {
  if (!isToolUIPart(part) || part.providerExecuted !== true || part.state !== 'output-available') return false
  const toolName = part.type === 'dynamic-tool' ? part.toolName : part.type.slice('tool-'.length)
  return toolName === 'webSearch' && hasEncryptedWebSearchResult(part.output)
}

/** Drop opaque provider search payloads because history edits can invalidate them. */
function dropEncryptedProviderWebSearchResults<T extends UIMessage>(messages: T[]): T[] {
  let out: T[] | undefined
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant') return
    const parts = message.parts.filter((part) => !isEncryptedProviderWebSearch(part))
    if (parts.length === message.parts.length) return
    out ??= [...messages]
    out[messageIndex] = { ...message, parts }
  })
  return out ?? messages
}

/** Replay input that is not a JSON object reaches providers as tool_use.input; Anthropic rejects it: "Input should be an object" (#22503).
 * Drop the whole part (call, result and approval) from replay; the stored/UI part stays untouched.
 */
function dropNonObjectToolInputs(messages: UIMessage[]): UIMessage[] {
  let out: UIMessage[] | undefined
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant') return
    let parts: UIMessage['parts'] | undefined
    message.parts.forEach((part, partIndex) => {
      if (
        isToolUIPart(part) &&
        (part.state === 'output-error' ||
          part.state === 'output-available' ||
          part.state === 'output-denied' ||
          part.state === 'approval-responded')
      ) {
        const input =
          part.state === 'output-error' ? (part.input ?? ('rawInput' in part ? part.rawInput : undefined)) : part.input
        const isObject = input !== null && typeof input === 'object' && !Array.isArray(input)
        if (!isObject) {
          parts ??= message.parts.slice(0, partIndex)
          return
        }
      }
      parts?.push(part)
    })
    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

/**
 * Two persisted parts can share one wire id (#22441). Strict providers require exactly
 * one call and one result per id, so keep the strongest local evidence in its own slot.
 */
export function deduplicateLocalToolParts<T extends UIMessage>(messages: T[]): T[] {
  const groups = new Map<
    string,
    { messageIndex: number; partIndex: number; priority: number; providerExecuted: boolean }
  >()
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant') return
    message.parts.forEach((part, partIndex) => {
      if (!isToolUIPart(part)) return
      const priority =
        part.state === 'output-error' ||
        part.state === 'output-denied' ||
        (part.state === 'output-available' && part.preliminary !== true)
          ? 2
          : part.state === 'approval-responded'
            ? 1
            : 0
      const group = groups.get(part.toolCallId)
      if (!group) {
        groups.set(part.toolCallId, {
          messageIndex,
          partIndex,
          priority,
          providerExecuted: part.providerExecuted === true
        })
      } else {
        group.providerExecuted ||= part.providerExecuted === true
        if (priority > group.priority) Object.assign(group, { messageIndex, partIndex, priority })
      }
    })
  })

  let out: T[] | undefined
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant') return
    const parts = message.parts.filter((part, partIndex) => {
      if (!isToolUIPart(part)) return true
      const group = groups.get(part.toolCallId)!
      return group.providerExecuted || (group.messageIndex === messageIndex && group.partIndex === partIndex)
    })
    if (parts.length !== message.parts.length) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

/**
 * Give the model the same attributed wording the runtimes send. Rewrites the copy handed to
 * `convertToModelMessages`, covering both the answered (`approval-responded`) and the terminal
 * (`output-denied`) shapes; the stored part keeps the raw reason for the card and the DB.
 */
export function attributeUserDenialReasons<T extends UIMessage>(messages: T[]): T[] {
  let out: T[] | undefined
  messages.forEach((message, messageIndex) => {
    let parts: T['parts'] | undefined
    message.parts.forEach((part, partIndex) => {
      if (!isToolUIPart(part)) return
      const approval = (part as { approval?: { approved?: boolean; reason?: string } }).approval
      if (approval?.approved !== false) return
      const reason = withUserDenialFeedback(approval.reason)
      if (reason === approval.reason) return
      parts ??= [...message.parts]
      parts[partIndex] = { ...part, approval: { ...approval, reason } } as T['parts'][number]
    })
    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

/**
 * Reasoning edited in the renderer keeps a `cherry.editedReasoningReplay`
 * marker instead of its provider signature. Signed reasoning cannot be replayed
 * natively after the text changed (the signature covers the original text), so
 * the marker is rendered into a plain `<think>` text part; the model still sees
 * the corrected thought without an invalid signature. Unsigned reasoning has no
 * marker and keeps its native replay.
 */
export function renderEditedReasoningAsThinkText<T extends UIMessage>(messages: T[]): T[] {
  let out: T[] | undefined
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'assistant') return
    let parts: T['parts'] | undefined
    message.parts.forEach((part, partIndex) => {
      if (part.type !== 'reasoning') return
      const marker = (part as { providerMetadata?: { cherry?: { editedReasoningReplay?: unknown } } }).providerMetadata
        ?.cherry?.editedReasoningReplay
      if (marker !== 'think') return
      parts ??= [...message.parts]
      parts[partIndex] = { type: 'text', text: `<think>\n${part.text}\n</think>` }
    })
    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** `2026-11-05 13:04:05 +08:00` — local wall time with its UTC offset. */
function formatMessageTimestamp(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  )
}

/**
 * Prepend each user message's creation time (`metadata.createdAt`) as a leading
 * text part so the model can anchor the current date and elapsed time. Operates
 * on the conversion input only; messages without a valid timestamp pass through.
 */
export function prefixUserMessageTimestamps<T extends UIMessage>(messages: T[]): T[] {
  return messages.map((message) => {
    if (message.role !== 'user') return message
    const createdAt = (message.metadata as { createdAt?: unknown } | undefined)?.createdAt
    const date = typeof createdAt === 'string' ? new Date(createdAt) : undefined
    if (!date || Number.isNaN(date.getTime())) return message
    return {
      ...message,
      parts: [{ type: 'text', text: `<message-time>${formatMessageTimestamp(date)}</message-time>` }, ...message.parts]
    }
  })
}

function hasHydratableMediaRef(output: unknown): boolean {
  let found = false
  forEachRecognizedToolMediaNode(output, (node) => {
    if (found) return
    if (
      persistedToolImageRefSchema.safeParse(node).success ||
      persistedToolAudioRefSchema.safeParse(node).success ||
      persistedToolVideoRefSchema.safeParse(node).success
    ) {
      found = true
    }
  })
  return found
}

type PersistedMediaRefBlock =
  | ReturnType<typeof persistedToolImageRefSchema.parse>
  | ReturnType<typeof persistedToolAudioRefSchema.parse>
  | ReturnType<typeof persistedToolVideoRefSchema.parse>

function parseHydratableMediaRef(block: unknown): PersistedMediaRefBlock | undefined {
  return (
    persistedToolImageRefSchema.safeParse(block).data ??
    persistedToolAudioRefSchema.safeParse(block).data ??
    persistedToolVideoRefSchema.safeParse(block).data
  )
}

function isSupportedRefModality(ref: PersistedMediaRefBlock, caps: MediaCapabilities): boolean {
  if (ref.type === 'image_ref') return caps.image
  if (ref.type === 'audio_ref') return caps.audio
  return caps.video
}

type PreloadedRefPayload = { status: 'ok'; rawData: string; data: string; mimeType: string } | { status: 'unavailable' }

function estimateHydrationNonMediaBytes(messages: readonly UIMessage[]): number {
  let bytes = 64
  for (const message of messages) {
    bytes += 96
    for (const part of message.parts) {
      if (inlineMediaWireBytes(part) > 0) {
        bytes += 128
        continue
      }
      if (part.type === 'text') {
        bytes += Buffer.byteLength(part.text, 'utf8') + 32
        continue
      }
      if (isToolUIPart(part) && part.state === 'output-available') {
        try {
          bytes += Buffer.byteLength(JSON.stringify(part.input ?? {}), 'utf8') + 64
        } catch {
          bytes += 128
        }
        forEachRecognizedToolMediaNode(part.output, (node) => {
          if (
            inlineToolImageSchema.safeParse(node).success ||
            inlineToolAudioSchema.safeParse(node).success ||
            inlineToolVideoSchema.safeParse(node).success ||
            parseHydratableMediaRef(node) !== undefined
          ) {
            bytes += 128
          } else if (
            typeof node === 'object' &&
            node !== null &&
            (node as { type?: unknown }).type === 'text' &&
            typeof (node as { text?: unknown }).text === 'string'
          ) {
            bytes += Buffer.byteLength((node as { text: string }).text, 'utf8') + 32
          } else {
            try {
              bytes += Buffer.byteLength(JSON.stringify(node), 'utf8') + 16
            } catch {
              bytes += 128
            }
          }
        })
        continue
      }
      try {
        bytes += Buffer.byteLength(JSON.stringify(part), 'utf8') + 16
      } catch {
        bytes += 128
      }
    }
  }
  return bytes
}

function refModalityOf(ref: PersistedMediaRefBlock): 'image' | 'audio' | 'video' {
  return ref.type === 'image_ref' ? 'image' : ref.type === 'audio_ref' ? 'audio' : 'video'
}

async function hydratePersistedToolMediaForModel<T extends UIMessage>(
  messages: T[],
  toolResultCaps: MediaCapabilities,
  mediaBudget?: { bodyLimit: number; hardBodyLimit?: number; budget: OutboundMediaBudget }
): Promise<{ messages: T[]; transformedToolCallIds: Set<string> }> {
  const transformedToolCallIds = new Set<string>()
  const hasAnyRef = messages.some((message) =>
    message.parts.some(
      (part) => isToolUIPart(part) && part.state === 'output-available' && hasHydratableMediaRef(part.output)
    )
  )
  if (!hasAnyRef) return { messages, transformedToolCallIds }

  const protectedIndex = resolveProtectedMessageIndex(messages)
  const currentTurnThreshold = mediaBudget ? currentTurnMaxImageBytesFor(mediaBudget.bodyLimit) : 0
  const hardCap =
    mediaBudget?.hardBodyLimit !== undefined ? hardOutboundPayloadCapFor(mediaBudget.hardBodyLimit) : undefined
  const maxRasterDecodeBytes =
    mediaBudget?.hardBodyLimit !== undefined
      ? Math.max(20 * 1024 * 1024, mediaBudget.hardBodyLimit * 4)
      : Number.POSITIVE_INFINITY

  const omittedKeys = new Set<string>()
  const rejectedRefKeys = new Set<string>()
  const omittedInlineToolParts = new Set<string>()
  const resolvedRefPayloads = new Map<string, PreloadedRefPayload>()

  if (mediaBudget) {
    const preloadCache = new Map<string, Promise<PreloadedRefPayload>>()
    const preloadRasterImage = (
      ref: Extract<PersistedMediaRefBlock, { type: 'image_ref' }>,
      mode: OutboundImageVariantMode
    ): Promise<PreloadedRefPayload> => {
      const cacheKey = `${ref.fileEntryId}:${mode}`
      let pending = preloadCache.get(cacheKey)
      if (!pending) {
        pending = (async (): Promise<PreloadedRefPayload> => {
          try {
            const rawData = await readToolMediaAsBase64(ref.fileEntryId)
            const threshold = mode === 'current-turn' ? currentTurnThreshold : HISTORICAL_IMAGE_COMPACT_THRESHOLD
            const compacted = await compactOutboundImageBase64(rawData, ref.mimeType, mode, threshold)
            return {
              status: 'ok',
              rawData,
              data: compacted?.base64 ?? rawData,
              mimeType: compacted?.mimeType ?? ref.mimeType
            }
          } catch {
            return { status: 'unavailable' }
          }
        })()
        preloadCache.set(cacheKey, pending)
      }
      return pending
    }

    const nonMediaBytes = hardCap !== undefined ? estimateHydrationNonMediaBytes(messages) : 0
    let totalBytes = 0
    let totalImages = 0
    const historicalSlots: Array<{
      key: string
      toolPartKey?: string
      wireBytes: number
      isImage: boolean
    }> = []
    const currentFixedInlineSizes: number[] = []
    const currentRefSlots: Array<{
      key: string
      ref: PersistedMediaRefBlock
      wireBytes: number
      isRasterImage: boolean
      preserveGeometry: boolean
      rawData?: string
    }> = []

    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      const message = messages[messageIndex]
      const isHistorical = messageIndex < protectedIndex

      for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
        const part = message.parts[partIndex]
        const inlineFileBytes = inlineMediaWireBytes(part)
        if (inlineFileBytes > 0) {
          const isImage = isInlineImagePart(part)
          totalBytes += inlineFileBytes
          if (isImage) totalImages++
          if (isHistorical) {
            historicalSlots.push({
              key: `file:${messageIndex}:${partIndex}`,
              wireBytes: inlineFileBytes,
              isImage
            })
          } else if (!isImage || (part.type === 'file' && part.mediaType === 'image/svg+xml')) {
            currentFixedInlineSizes.push(inlineFileBytes)
          }
        }

        if (!isToolUIPart(part) || part.state !== 'output-available') continue
        const partHasObservation = hasAutomationObservationInToolOutput(part.output)
        const blocks: unknown[] = []
        forEachRecognizedToolMediaNode(part.output, (node) => blocks.push(node))

        for (let currentBlock = 0; currentBlock < blocks.length; currentBlock++) {
          const node = blocks[currentBlock]
          const inlineDirect =
            inlineToolImageSchema.safeParse(node).data ??
            inlineToolAudioSchema.safeParse(node).data ??
            inlineToolVideoSchema.safeParse(node).data
          if (inlineDirect) {
            const wireBytes = inlineDirect.data.length
            const isImage = inlineDirect.type === 'image'
            totalBytes += wireBytes
            if (isImage) totalImages++
            if (isHistorical) {
              historicalSlots.push({
                key: `tool:${messageIndex}:${partIndex}:${currentBlock}`,
                toolPartKey: `${messageIndex}:${partIndex}`,
                wireBytes,
                isImage
              })
            } else if (!isImage || inlineDirect.mimeType === 'image/svg+xml') {
              currentFixedInlineSizes.push(wireBytes)
            }
            continue
          }

          const ref = parseHydratableMediaRef(node)
          if (!ref || !isSupportedRefModality(ref, toolResultCaps)) continue
          const refKey = `ref:${messageIndex}:${partIndex}:${currentBlock}`
          const isUncompressibleRef = ref.type !== 'image_ref' || ref.mimeType === 'image/svg+xml'
          const rawWireBytes = Math.ceil(ref.bytes / 3) * 4

          if (isHistorical) {
            if (!isUncompressibleRef && ref.type === 'image_ref') {
              // Measure deterministic post-compaction historical wire bytes so `#28714` step convergence holds.
              const loaded = await preloadRasterImage(ref, 'historical')
              resolvedRefPayloads.set(refKey, loaded)
              if (loaded.status === 'unavailable') continue
              const wireBytes = loaded.data.length
              totalBytes += wireBytes
              totalImages++
              historicalSlots.push({ key: refKey, wireBytes, isImage: true })
            } else {
              totalBytes += rawWireBytes
              if (ref.type === 'image_ref') totalImages++
              historicalSlots.push({ key: refKey, wireBytes: rawWireBytes, isImage: ref.type === 'image_ref' })
            }
            continue
          }

          // Current-turn ref: reject impossible oversized uncompressible payloads before touching disk.
          if (
            hardCap !== undefined &&
            (isUncompressibleRef ? rawWireBytes + nonMediaBytes > hardCap : ref.bytes > maxRasterDecodeBytes)
          ) {
            rejectedRefKeys.add(refKey)
            continue
          }

          if (!isUncompressibleRef && ref.type === 'image_ref') {
            const loaded = await preloadRasterImage(ref, 'current-turn')
            resolvedRefPayloads.set(refKey, loaded)
            if (loaded.status === 'unavailable') continue
            const wireBytes = loaded.data.length
            totalBytes += wireBytes
            totalImages++
            currentRefSlots.push({
              key: refKey,
              ref,
              wireBytes,
              isRasterImage: true,
              preserveGeometry: partHasObservation,
              rawData: loaded.rawData
            })
          } else {
            totalBytes += rawWireBytes
            if (ref.type === 'image_ref') totalImages++
            currentRefSlots.push({
              key: refKey,
              ref,
              wireBytes: rawWireBytes,
              isRasterImage: false,
              preserveGeometry: false
            })
          }
        }
      }
    }

    const prunableBytes = historicalSlots.reduce((sum, slot) => sum + slot.wireBytes, 0)
    const prunableImages = historicalSlots.reduce((sum, slot) => sum + (slot.isImage ? 1 : 0), 0)
    const exceedsSoft = totalBytes > mediaBudget.budget.highBytes || totalImages > mediaBudget.budget.highImages
    const exceedsHard = hardCap !== undefined && totalBytes + nonMediaBytes > hardCap
    let omittedBytes = 0
    let omittedImages = 0

    if (exceedsSoft || exceedsHard) {
      const { toOmitBytes: softOmitBytes, toOmitImages } = computeBudgetOmissionTargets(
        totalBytes,
        totalImages,
        mediaBudget.budget,
        { bytes: prunableBytes, images: prunableImages }
      )
      const hardExcessBytes = hardCap !== undefined ? Math.max(0, totalBytes + nonMediaBytes - hardCap) : 0
      const toOmitBytes = Math.max(softOmitBytes, hardExcessBytes)

      for (const slot of historicalSlots) {
        if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) break
        if (omittedBytes >= toOmitBytes && !slot.isImage) continue
        omittedKeys.add(slot.key)
        if (slot.toolPartKey) omittedInlineToolParts.add(slot.toolPartKey)
        omittedBytes += slot.wireBytes
        if (slot.isImage) omittedImages++
      }
    }

    // Enforce `hardCap` on remaining current-turn refs: fit raster `image_ref`s, then reject excess before reading uncompressible files.
    if (hardCap !== undefined && totalBytes - omittedBytes + nonMediaBytes > hardCap) {
      let remainingTotal = totalBytes - omittedBytes + nonMediaBytes
      const geometryRefs = currentRefSlots.filter((slot) => slot.isRasterImage && slot.preserveGeometry)
      const resizableRefs = currentRefSlots.filter((slot) => slot.isRasterImage && !slot.preserveGeometry)
      const uncompressibleCurrentBytes =
        currentFixedInlineSizes
          .filter((bytes) => bytes + nonMediaBytes <= hardCap)
          .reduce((sum, bytes) => sum + bytes, 0) +
        currentRefSlots
          .filter((slot) => !slot.isRasterImage && slot.wireBytes + nonMediaBytes <= hardCap)
          .reduce((sum, slot) => sum + slot.wireBytes, 0)
      const availableForRasterRefs = Math.max(0, hardCap - nonMediaBytes - uncompressibleCurrentBytes)

      if (geometryRefs.length > 0) {
        const jointTargets = allocateImageWireBudgets(
          [...geometryRefs.map((slot) => slot.wireBytes), ...resizableRefs.map((slot) => slot.wireBytes)],
          availableForRasterRefs
        )
        for (let i = 0; i < geometryRefs.length; i++) {
          const target = jointTargets.get(i)
          if (target === undefined) continue
          const slot = geometryRefs[i]
          if (!slot.rawData) continue
          const fitted = await fitOutboundImageSameDimensionsBase64(slot.rawData, slot.ref.mimeType, target)
          if (fitted && fitted.base64.length < slot.wireBytes) {
            remainingTotal -= slot.wireBytes - fitted.base64.length
            slot.wireBytes = fitted.base64.length
            resolvedRefPayloads.set(slot.key, {
              status: 'ok',
              rawData: slot.rawData,
              data: fitted.base64,
              mimeType: fitted.mimeType
            })
          }
        }
      }

      if (remainingTotal > hardCap && resizableRefs.length > 0) {
        const currentGeometryBytes = geometryRefs.reduce((sum, slot) => sum + slot.wireBytes, 0)
        const availableForResizable = Math.max(0, availableForRasterRefs - currentGeometryBytes)
        const targets = allocateImageWireBudgets(
          resizableRefs.map((slot) => slot.wireBytes),
          availableForResizable
        )
        for (let i = 0; i < resizableRefs.length; i++) {
          const target = targets.get(i)
          if (target === undefined) continue
          const slot = resizableRefs[i]
          if (!slot.rawData) continue
          const fitted = await fitOutboundImageBase64(slot.rawData, slot.ref.mimeType, target)
          if (fitted && fitted.base64.length < slot.wireBytes) {
            remainingTotal -= slot.wireBytes - fitted.base64.length
            slot.wireBytes = fitted.base64.length
            resolvedRefPayloads.set(slot.key, {
              status: 'ok',
              rawData: slot.rawData,
              data: fitted.base64,
              mimeType: fitted.mimeType
            })
          }
        }
      }

      if (remainingTotal > hardCap) {
        for (const slot of currentRefSlots) {
          if (remainingTotal <= hardCap) break
          if (rejectedRefKeys.has(slot.key)) continue
          rejectedRefKeys.add(slot.key)
          remainingTotal -= slot.wireBytes
        }
      }
    }
  }

  let out: T[] | undefined
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]
    const mode: OutboundImageVariantMode = messageIndex >= protectedIndex ? 'current-turn' : 'historical'
    let parts: T['parts'] | undefined

    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      const part = message.parts[partIndex]
      if (part.type === 'file' && omittedKeys.has(`file:${messageIndex}:${partIndex}`)) {
        parts ??= [...message.parts]
        parts[partIndex] = {
          type: 'text',
          text: formatBudgetOmittedMediaPlaceholder({
            name: part.filename,
            mimeType: part.mediaType,
            sha256: computeShortSha256(part.url)
          })
        } as T['parts'][number]
        continue
      }

      const hasOmittedInlineToolMedia = omittedInlineToolParts.has(`${messageIndex}:${partIndex}`)
      if (
        !isToolUIPart(part) ||
        part.state !== 'output-available' ||
        (!hasHydratableMediaRef(part.output) && !hasOmittedInlineToolMedia)
      ) {
        continue
      }

      const toolSourcePath = extractPathFromToolArgs(part.input)
      let blockIndex = 0
      const { output: nextOutput, changed } = await mapRecognizedToolMediaBlocksAsync(part.output, async (block) => {
        const currentBlock = blockIndex++
        if (omittedKeys.has(`tool:${messageIndex}:${partIndex}:${currentBlock}`)) {
          const inlineDirect =
            inlineToolImageSchema.safeParse(block).data ??
            inlineToolAudioSchema.safeParse(block).data ??
            inlineToolVideoSchema.safeParse(block).data
          if (inlineDirect) {
            return {
              type: 'text',
              text: formatBudgetOmittedMediaPlaceholder({
                name: toolSourcePath ? path.basename(toolSourcePath) : undefined,
                mimeType: inlineDirect.mimeType,
                sha256: computeShortSha256(inlineDirect.data),
                sourcePath: toolSourcePath,
                recoveryHint: 'tool'
              })
            }
          }
        }

        const ref = parseHydratableMediaRef(block)
        if (!ref || !isSupportedRefModality(ref, toolResultCaps)) return block
        const refKey = `ref:${messageIndex}:${partIndex}:${currentBlock}`

        if (omittedKeys.has(refKey)) {
          return {
            type: 'text',
            text: formatBudgetOmittedMediaPlaceholder({
              name: ref.sourcePath ? path.basename(ref.sourcePath) : undefined,
              mimeType: ref.mimeType,
              sourcePath: ref.sourcePath,
              recoveryHint: 'tool'
            })
          }
        }

        if (rejectedRefKeys.has(refKey)) {
          const preloaded = resolvedRefPayloads.get(refKey)
          return {
            type: 'text',
            text: formatRejectedMediaPlaceholder({
              modality: refModalityOf(ref),
              reason: 'exceeds provider payload limit',
              name: ref.sourcePath ? path.basename(ref.sourcePath) : undefined,
              mimeType: ref.mimeType,
              ...(preloaded?.status === 'ok' ? { sha256: computeShortSha256(preloaded.rawData) } : {})
            })
          }
        }

        const preloaded = resolvedRefPayloads.get(refKey)
        if (preloaded) {
          if (preloaded.status === 'unavailable') {
            return {
              type: 'text',
              text: formatUnavailableMediaPlaceholder({
                modality: refModalityOf(ref),
                name: ref.sourcePath ? path.basename(ref.sourcePath) : undefined,
                mimeType: ref.mimeType,
                width: ref.type === 'image_ref' ? ref.width : undefined,
                height: ref.type === 'image_ref' ? ref.height : undefined,
                sourcePath: ref.sourcePath
              })
            }
          }
          const inlineType = refModalityOf(ref)
          return {
            ...omit(ref, ['type', 'fileEntryId', 'mimeType', 'bytes', 'sourcePath', 'width', 'height']),
            type: inlineType,
            data: preloaded.data,
            mimeType: preloaded.mimeType
          }
        }

        try {
          let data = await readToolMediaAsBase64(ref.fileEntryId)
          let mimeType = ref.mimeType
          if (mediaBudget && ref.type === 'image_ref') {
            const threshold = mode === 'current-turn' ? currentTurnThreshold : HISTORICAL_IMAGE_COMPACT_THRESHOLD
            const compacted = await compactOutboundImageBase64(data, mimeType, mode, threshold)
            if (compacted) {
              data = compacted.base64
              mimeType = compacted.mimeType
            }
          }
          const inlineType = refModalityOf(ref)
          return {
            ...omit(ref, ['type', 'fileEntryId', 'mimeType', 'bytes', 'sourcePath', 'width', 'height']),
            type: inlineType,
            data,
            mimeType
          }
        } catch {
          // Persisted media file is missing or unreadable; emit an unavailable notice
          // instead of falling back to a non-vision placeholder or raw ref JSON.
          return {
            type: 'text',
            text: formatUnavailableMediaPlaceholder({
              modality: refModalityOf(ref),
              name: ref.sourcePath ? path.basename(ref.sourcePath) : undefined,
              mimeType: ref.mimeType,
              width: ref.type === 'image_ref' ? ref.width : undefined,
              height: ref.type === 'image_ref' ? ref.height : undefined,
              sourcePath: ref.sourcePath
            })
          }
        }
      })

      if (changed) {
        transformedToolCallIds.add(part.toolCallId)
        parts ??= [...message.parts]
        parts[partIndex] = { ...part, output: nextOutput }
      }
    }

    if (parts) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  }

  return { messages: out ?? messages, transformedToolCallIds }
}

/**
 * The message-shaping pipeline `Agent.stream` runs on its conversion input
 * (`originalMessages` stays un-shaped upstream, so none of this leaks to the UI):
 *
 * render persisted tool-output envelopes back into their <persisted-output> markers →
 * repair recoverable tool-call names so a call and its result pair up (recovery first: rewriting
 * an empty name before the real one is read would shadow the name still carried in provider
 * metadata, and conversion would skip the declared tool's `toModelOutput`) →
 * make remaining undeclared dynamic names wire-legal, dropping any still nameless →
 * attribute a user's denial reason to the user → strip media the model can't accept → drop tool
 * calls parked on an unanswered approval → drop provider search results with opaque encrypted
 * payloads → drop tool parts with non-object replay inputs → restore inferable legacy step boundaries →
 * rewrite renderer-edited signed reasoning as `<think>` text →
 * hydrate eligible externalized tool-result media (respecting caps and outbound budget) →
 * convert, dropping incomplete tool calls that would otherwise dangle without a result →
 * gate media inside tool-result outputs by `toolResultCaps` (wire-aware, see
 * `resolveToolResultMediaCapabilities`; defaults to `caps`) → merge adjacent same-role turns
 * left by drops → placeholder any turn that still converted to empty content. See #16195.
 */
export async function toModelMessages(
  messages: UIMessage[],
  caps?: MediaCapabilities,
  tools?: ToolSet,
  toolResultCaps?: MediaCapabilities,
  options: {
    preserveEmptyAnthropicThinking?: boolean
    preserveSignedGeminiWhitespace?: boolean
    mediaBudget?: { bodyLimit: number; hardBodyLimit?: number; budget: OutboundMediaBudget }
  } = {}
): Promise<ModelMessage[]> {
  const repaired = repairToolNames(renderPersistedToolOutputs(messages), tools)
  const rendered = attributeUserDenialReasons(sanitizeDynamicToolNames(repaired, tools))
  const shaped = restoreLegacyToolStepBoundaries(
    deduplicateLocalToolParts(
      dropNonObjectToolInputs(
        dropEncryptedProviderWebSearchResults(
          dropUnansweredApprovals(stripUnsupportedMedia(rendered, caps ?? ALL_MEDIA))
        )
      )
    )
  )
  // Anthropic Messages needs signed blocks even without display text. Keep the existing
  // blank-reasoning filter for other adapters, which can reject those blocks.
  const replayable = shaped.map((message) => {
    const parts = message.parts.filter((part) => {
      if (message.role === 'assistant' && part.type === 'text') {
        return (
          part.text.trim().length > 0 ||
          (options.preserveSignedGeminiWhitespace && isSignedGeminiWhitespace(part.text, part.providerMetadata))
        )
      }
      if (part.type !== 'reasoning' || part.text.trim().length > 0) return true
      return (
        (options.preserveEmptyAnthropicThinking && !!part.providerMetadata?.anthropic?.signature) ||
        (options.preserveSignedGeminiWhitespace && isSignedGeminiWhitespace(part.text, part.providerMetadata)) ||
        hasOpaqueReasoningReplayState(part.providerMetadata)
      )
    })
    return parts.length === message.parts.length ? message : { ...message, parts }
  })
  const modelCaps = caps ?? ALL_MEDIA
  const effectiveToolCaps = toolResultCaps ?? modelCaps
  // routeToolResultMedia lifts image-data into a user message when the model supports vision
  // even on wires (e.g. OpenAI/Ollama) whose tool messages cannot carry images directly.
  const hydrationCaps: MediaCapabilities = {
    ...effectiveToolCaps,
    image: effectiveToolCaps.image || modelCaps.image
  }
  const { messages: prepared, transformedToolCallIds } = await hydratePersistedToolMediaForModel(
    renderEditedReasoningAsThinkText(replayable),
    hydrationCaps,
    options.mediaBudget
  )
  const model = await convertToModelMessages(prepared, {
    ignoreIncompleteToolCalls: true,
    tools
  })
  const normalized = normalizeUnformattedToolMediaOutputs(model, transformedToolCallIds)
  const gated = routeToolResultMedia(normalized, modelCaps, effectiveToolCaps)
  return ensureNonEmptyAssistantContent(coalesceConsecutiveSameRole(gated))
}
