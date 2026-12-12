/**
 * `UIMessage[]` → provider-ready `ModelMessage[]` for `Agent.stream`, plus its steps.
 *
 * Kept as one exported pipeline (`toModelMessages`) so the whole chain is testable
 * end-to-end. Each step is pure and preserves element references when it changes nothing.
 */

import { createHash } from 'node:crypto'

import { convertToModelMessages, isToolUIPart, type ModelMessage, type ToolSet, type UIMessage } from 'ai'

import { withUserDenialFeedback } from '@shared/ai/toolDenialFeedback'

import { isSignedGeminiWhitespace } from './geminiTextSignature'
import { ALL_MEDIA, type MediaCapabilities, routeToolResultMedia, stripUnsupportedMedia } from './messageCapabilities'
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
      if (!part.toolName) {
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
    if (typeof name === 'string' && name.length > 0) return name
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
 * calls parked on an unanswered approval → drop tool parts with non-object replay inputs →
 * restore inferable legacy step boundaries →
 * rewrite renderer-edited signed reasoning as `<think>` text →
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
  options: { preserveEmptyAnthropicThinking?: boolean; preserveSignedGeminiWhitespace?: boolean } = {}
): Promise<ModelMessage[]> {
  const repaired = repairToolNames(renderPersistedToolOutputs(messages), tools)
  const rendered = attributeUserDenialReasons(sanitizeDynamicToolNames(repaired, tools))
  const shaped = restoreLegacyToolStepBoundaries(
    deduplicateLocalToolParts(
      dropNonObjectToolInputs(dropUnansweredApprovals(stripUnsupportedMedia(rendered, caps ?? ALL_MEDIA)))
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
  const model = await convertToModelMessages(renderEditedReasoningAsThinkText(replayable), {
    ignoreIncompleteToolCalls: true,
    tools
  })
  const gated = routeToolResultMedia(model, caps ?? ALL_MEDIA, toolResultCaps ?? caps ?? ALL_MEDIA)
  return ensureNonEmptyAssistantContent(coalesceConsecutiveSameRole(gated))
}
