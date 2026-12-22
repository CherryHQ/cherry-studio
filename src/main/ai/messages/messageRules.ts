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
  compactOutboundImageBase64,
  computeBudgetOmissionTargets,
  currentTurnMaxImageBytesFor,
  formatBudgetOmittedMediaPlaceholder,
  formatUnavailableMediaPlaceholder,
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
      if (part.type !== 'dynamic-tool') {
        parts?.push(part)
        return
      }
      if (part.toolName.length === 0) {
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
  const groups = new Map<string, { messageIndex: number; partIndex: number; priority: number }>()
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
          priority
        })
      } else {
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
      return group.messageIndex === messageIndex && group.partIndex === partIndex
    })
    if (parts.length !== message.parts.length) {
      out ??= [...messages]
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? messages
}

export class DuplicateToolCallIdError extends Error {
  readonly i18nKey = 'duplicate_tool_call_id'
  readonly detailI18nKey = 'duplicate_tool_call_id_detail'
  readonly detailI18nValues: { toolCallId: string; locations: string }

  constructor(toolCallId: string, locations: string) {
    super(`Duplicate tool call id '${toolCallId}' in replayed history at ${locations}.`)
    this.name = 'DuplicateToolCallIdError'
    this.detailI18nValues = { toolCallId, locations }
  }
}

export function assertNoDuplicateToolCallIds(messages: ModelMessage[]): void {
  const calls = new Map<string, string>()
  const results = new Map<string, string>()
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return
    message.content.forEach((part, contentIndex) => {
      if (part.type !== 'tool-call' && part.type !== 'tool-result') return
      const seen = part.type === 'tool-call' ? calls : results
      const location = `messages[${messageIndex}].content[${contentIndex}]`
      const firstLocation = seen.get(part.toolCallId)
      if (firstLocation !== undefined) {
        throw new DuplicateToolCallIdError(part.toolCallId, `${firstLocation}, ${location}`)
      }
      seen.set(part.toolCallId, location)
    })
  })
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

async function hydratePersistedToolMediaForModel<T extends UIMessage>(
  messages: T[],
  toolResultCaps: MediaCapabilities,
  mediaBudget?: { bodyLimit: number; budget: OutboundMediaBudget }
): Promise<{ messages: T[]; transformedToolCallIds: Set<string> }> {
  const transformedToolCallIds = new Set<string>()
  const hasAnyRef = messages.some((message) =>
    message.parts.some(
      (part) => isToolUIPart(part) && part.state === 'output-available' && hasHydratableMediaRef(part.output)
    )
  )
  if (!hasAnyRef) return { messages, transformedToolCallIds }

  const protectedIndex = resolveProtectedMessageIndex(messages)
  let totalBytes = 0
  let totalImages = 0
  const candidates: Array<{
    messageIndex: number
    partIndex: number
    blockIndex: number
    wireBytes: number
    isImage: boolean
  }> = []

  messages.forEach((message, messageIndex) => {
    message.parts.forEach((part, partIndex) => {
      totalBytes += inlineMediaWireBytes(part)
      if (isInlineImagePart(part)) totalImages++
      if (!isToolUIPart(part) || part.state !== 'output-available') return

      let blockIndex = 0
      forEachRecognizedToolMediaNode(part.output, (node) => {
        const currentBlock = blockIndex++
        const inlineDirect =
          inlineToolImageSchema.safeParse(node).data ??
          inlineToolAudioSchema.safeParse(node).data ??
          inlineToolVideoSchema.safeParse(node).data
        if (inlineDirect) {
          totalBytes += inlineDirect.data.length
          if (inlineDirect.type === 'image') totalImages++
          return
        }
        const ref = parseHydratableMediaRef(node)
        if (!ref || !isSupportedRefModality(ref, toolResultCaps)) return
        const wireBytes = Math.ceil(ref.bytes / 3) * 4
        totalBytes += wireBytes
        const isImage = ref.type === 'image_ref'
        if (isImage) totalImages++
        candidates.push({ messageIndex, partIndex, blockIndex: currentBlock, wireBytes, isImage })
      })
    })
  })

  const omittedKeys = new Set<string>()
  if (mediaBudget && (totalBytes > mediaBudget.budget.highBytes || totalImages > mediaBudget.budget.highImages)) {
    const { toOmitBytes, toOmitImages } = computeBudgetOmissionTargets(totalBytes, totalImages, mediaBudget.budget)
    let omittedBytes = 0
    let omittedImages = 0
    for (const candidate of candidates) {
      if (candidate.messageIndex >= protectedIndex) break
      if (omittedBytes >= toOmitBytes && omittedImages >= toOmitImages) break
      if (omittedBytes >= toOmitBytes && !candidate.isImage) continue
      omittedKeys.add(`${candidate.messageIndex}:${candidate.partIndex}:${candidate.blockIndex}`)
      omittedBytes += candidate.wireBytes
      if (candidate.isImage) omittedImages++
    }
  }

  let out: T[] | undefined
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]
    const mode: OutboundImageVariantMode = messageIndex >= protectedIndex ? 'current-turn' : 'historical'
    const currentTurnThreshold = mediaBudget ? currentTurnMaxImageBytesFor(mediaBudget.bodyLimit) : 0
    let parts: T['parts'] | undefined

    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      const part = message.parts[partIndex]
      if (!isToolUIPart(part) || part.state !== 'output-available' || !hasHydratableMediaRef(part.output)) continue

      let blockIndex = 0
      const { output: nextOutput, changed } = await mapRecognizedToolMediaBlocksAsync(part.output, async (block) => {
        const currentBlock = blockIndex++
        const ref = parseHydratableMediaRef(block)
        if (!ref || !isSupportedRefModality(ref, toolResultCaps)) return block

        if (omittedKeys.has(`${messageIndex}:${partIndex}:${currentBlock}`)) {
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
          const inlineType = ref.type === 'image_ref' ? 'image' : ref.type === 'audio_ref' ? 'audio' : 'video'
          return {
            ...omit(ref, ['type', 'fileEntryId', 'mimeType', 'bytes', 'sourcePath', 'width', 'height']),
            type: inlineType,
            data,
            mimeType
          }
        } catch {
          // Persisted media file is missing or unreadable; emit an unavailable notice
          // instead of falling back to a non-vision placeholder or raw ref JSON.
          const modality = ref.type === 'image_ref' ? 'image' : ref.type === 'audio_ref' ? 'audio' : 'video'
          return {
            type: 'text',
            text: formatUnavailableMediaPlaceholder({
              modality,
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
 * attribute a user's denial reason to the user → make legacy v1 tool names wire-legal →
 * strip media the model can't accept → drop tool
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
    mediaBudget?: { bodyLimit: number; budget: OutboundMediaBudget }
  } = {}
): Promise<ModelMessage[]> {
  const rendered = attributeUserDenialReasons(sanitizeDynamicToolNames(renderPersistedToolOutputs(messages), tools))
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
  const final = ensureNonEmptyAssistantContent(coalesceConsecutiveSameRole(gated))
  assertNoDuplicateToolCallIds(final)
  return final
}
