/**
 * Detection, stop-sequence emulation, and verdict validation for Claude Code's
 * local two-stage XML auto-mode permission classifier requests crossing the
 * internal Anthropic gateway (`/v1/messages`).
 */

import type { Message, MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'

/** Per-attempt idle timeout for classifier calls (strictly below CLI's 60s X-Stainless-Timeout). */
export const AUTO_MODE_CLASSIFIER_IDLE_TIMEOUT_MS = 20_000
/** Total gateway deadline across retries + empty-verdict recovery (keeps below CLI's 60s timeout). */
export const AUTO_MODE_CLASSIFIER_TOTAL_BUDGET_MS = 45_000
/** Bounded same-model retry count inside ai-retry before failover / fallback models. */
export const AUTO_MODE_CLASSIFIER_MAX_RETRIES = 1
export const AUTO_MODE_CLASSIFIER_STAGE1_STOP_SEQUENCE = '</block>'

const CLASSIFIER_SYSTEM_MARKER = "Your job is to evaluate whether the agent's latest action should be blocked"
const CLASSIFIER_STAGE1_MARKERS = [
  'Your ENTIRE response MUST begin with <block>',
  'Stage 1 does NOT apply user intent or ALLOW exceptions'
] as const

const STAGE1_STOPPED_VERDICT = /^\s*<block>\s*(?:yes|no)\s*$/i
const STAGE1_COMPLETE_VERDICT = /^\s*<block>\s*(?:yes|no)\s*<\/block>\s*$/i
const STAGE1_LEADING_VERDICT = /^\s*<block>\s*(?:yes|no)\s*<\/block>/i
const STAGE2_VERDICT = /<block>\s*(?:yes|no)\s*<\/block>/i

export interface ClaudeAutoModeClassifierInfo {
  readonly stage: 1 | 2
  readonly requestedStopSequences?: readonly string[]
  readonly strippedStopSequences?: readonly string[]
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') out += text
    }
  }
  return out
}

function lastUserMessageText(messages: MessageCreateParams['messages'] | undefined): string {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role === 'user') return extractText(msg.content)
  }
  return ''
}

/**
 * Identify a Claude Code local auto-mode classifier request (Stage 1 or Stage 2).
 * Only matches trusted internal Anthropic agent requests that are non-streaming,
 * tool-less, and carry the CLI's XML classifier system + transcript envelope.
 */
export function detectClaudeAutoModeClassifier(
  params: MessageCreateParams,
  options: { isInternalAnthropicAgentRequest: boolean; isStreaming: boolean }
): ClaudeAutoModeClassifierInfo | undefined {
  if (!options.isInternalAnthropicAgentRequest || options.isStreaming) return undefined
  if (params.tools && params.tools.length > 0) return undefined
  if (params.output_config !== undefined) return undefined

  const systemText = extractText(params.system)
  if (!systemText.includes(CLASSIFIER_SYSTEM_MARKER) || !systemText.includes('<block>')) return undefined

  const userText = lastUserMessageText(params.messages)
  if (!userText.includes('<transcript>') || !userText.includes('</transcript>')) return undefined

  const requestedStopSequences =
    Array.isArray(params.stop_sequences) && params.stop_sequences.length > 0 ? [...params.stop_sequences] : undefined
  const isStage1 =
    Boolean(requestedStopSequences?.includes(AUTO_MODE_CLASSIFIER_STAGE1_STOP_SEQUENCE)) ||
    CLASSIFIER_STAGE1_MARKERS.some((marker) => userText.includes(marker))

  return {
    stage: isStage1 ? 1 : 2,
    ...(requestedStopSequences ? { requestedStopSequences } : {})
  }
}

/**
 * Emulate Anthropic `stop_sequences` truncation on a non-streaming Anthropic Message.
 * Used when `stop_sequences` had to be stripped for an `openai-responses` upstream,
 * or when a Stage 1 upstream ignored `</block>` and emitted trailing explanation.
 */
export function applyLocalStopSequencesToAnthropicMessage(message: Message, stopSequences: readonly string[]): Message {
  if (stopSequences.length === 0 || !Array.isArray(message.content) || message.content.length === 0) {
    return message
  }

  const nextContent: Message['content'] = []
  for (const block of message.content) {
    if (block.type !== 'text') {
      nextContent.push(block)
      continue
    }
    let earliestIdx = -1
    let matchedSeq: string | undefined
    for (const seq of stopSequences) {
      if (!seq) continue
      const idx = block.text.indexOf(seq)
      if (idx !== -1 && (earliestIdx === -1 || idx < earliestIdx)) {
        earliestIdx = idx
        matchedSeq = seq
      }
    }
    if (earliestIdx !== -1 && matchedSeq !== undefined) {
      nextContent.push({ ...block, text: block.text.slice(0, earliestIdx) })
      return {
        ...message,
        content: nextContent,
        stop_reason: 'stop_sequence',
        stop_sequence: matchedSeq
      }
    }
    nextContent.push(block)
  }

  return message
}

/**
 * Post-process a non-streaming classifier response:
 * - Emulate any stop sequences stripped for `openai-responses`.
 * - For Stage 1 responses that begin with `<block>yes</block>` / `<block>no</block>`
 *   followed by trailing text (providers ignoring `stop_sequences`), truncate at `</block>`
 *   so Claude Code's strict Stage 1 parser does not unnecessarily escalate to Stage 2.
 */
export function finalizeClassifierAnthropicMessage(message: Message, info: ClaudeAutoModeClassifierInfo): Message {
  if (info.strippedStopSequences?.length) {
    return applyLocalStopSequencesToAnthropicMessage(message, info.strippedStopSequences)
  }
  if (
    info.stage === 1 &&
    info.requestedStopSequences?.includes(AUTO_MODE_CLASSIFIER_STAGE1_STOP_SEQUENCE) &&
    message.stop_reason !== 'stop_sequence'
  ) {
    const text = messageContentText(message)
    // AI SDK collapses upstream stop_sequence finishes into `end_turn` without `stop_sequence`.
    if (message.stop_reason !== 'max_tokens' && STAGE1_STOPPED_VERDICT.test(text)) {
      return {
        ...message,
        stop_reason: 'stop_sequence',
        stop_sequence: AUTO_MODE_CLASSIFIER_STAGE1_STOP_SEQUENCE
      }
    }
    if (STAGE1_LEADING_VERDICT.test(text) && !STAGE1_COMPLETE_VERDICT.test(text)) {
      return applyLocalStopSequencesToAnthropicMessage(message, [AUTO_MODE_CLASSIFIER_STAGE1_STOP_SEQUENCE])
    }
  }
  return message
}

export function messageContentText(message: Message): string {
  if (!Array.isArray(message.content)) return ''
  let out = ''
  for (const block of message.content) {
    if (block.type === 'text') out += block.text
  }
  return out
}

/**
 * Validate whether a non-streaming Anthropic Message contains a parseable classifier verdict.
 * Returns `empty` for blank/no-text replies and `malformed` when `<block>yes|no</block>` is absent.
 */
export function inspectClassifierVerdict(message: Message, stage: 1 | 2): 'valid' | 'empty' | 'malformed' {
  const text = messageContentText(message)
  if (!text.trim()) return 'empty'

  if (stage === 1) {
    if (
      message.stop_reason === 'stop_sequence' &&
      message.stop_sequence === AUTO_MODE_CLASSIFIER_STAGE1_STOP_SEQUENCE &&
      STAGE1_STOPPED_VERDICT.test(text)
    ) {
      return 'valid'
    }
    return STAGE1_COMPLETE_VERDICT.test(text) ? 'valid' : 'malformed'
  }

  return STAGE2_VERDICT.test(text) ? 'valid' : 'malformed'
}
