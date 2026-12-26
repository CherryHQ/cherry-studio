import { AsyncLocalStorage } from 'node:async_hooks'

import type { ProviderOptions } from '@ai-sdk/provider-utils'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { definePlugin } from '@cherrystudio/ai-core'
import { isChatToolsReasoningEffortConflict } from '@shared/ai/providerError'

import { isReasoningRejectionMessage, isStructuredReasoningParam } from '../../../utils/reasoningParamFallback'
import { getTerminalModelError } from '../../../utils/retryError'

const chatRepair = Symbol('chatRepair')
interface ChatRepair {
  useCompletion?: boolean
  disableReasoning?: boolean
  originalToolReasoningError?: APICallError
}
type ChatProviderOptions = ProviderOptions & { [chatRepair]?: ChatRepair }

interface ChatBodyAttempt extends ChatRepair {
  sentToolReasoning?: boolean
  sentToolDefaultReasoning?: boolean
  sentLegacy?: number
  sentCompletion?: number
}

export interface ChatBodyRetryResult {
  modified: boolean
  disabledReasoning: boolean
  deferToolReasoningConflict: boolean
}

const chatBodyAttempt = new AsyncLocalStorage<ChatBodyAttempt>()
const chatBodyRetryScope = new AsyncLocalStorage<() => boolean>()
const failedChatBodies = new WeakMap<APICallError, ChatBodyAttempt>()

export async function withChatBodyRetryScope<T>(canRetry: () => boolean, run: () => PromiseLike<T>): Promise<T> {
  return await chatBodyRetryScope.run(canRetry, run)
}

const MAX_ERROR_LENGTH = 16 * 1024

function positiveBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function readErrorMessage(error: APICallError): string {
  if (error.data != null) return error.message
  const raw = error.responseBody?.slice(0, MAX_ERROR_LENGTH)
  if (!raw) return error.message
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const nested =
        record.error && typeof record.error === 'object' && !Array.isArray(record.error)
          ? (record.error as Record<string, unknown>)
          : undefined
      const text =
        (typeof nested?.message === 'string' && nested.message) ||
        (typeof record.message === 'string' && record.message) ||
        (typeof record.detail === 'string' && record.detail)
      if (text) return text
    }
  } catch {
    // Non-JSON 400 body: fall back to raw text.
  }
  return raw
}

export function applyChatBodyRetry(body: Record<string, unknown>): ChatBodyRetryResult {
  const attempt = chatBodyAttempt.getStore()
  if (!attempt) return { modified: false, disabledReasoning: false, deferToolReasoningConflict: false }
  let modified = false
  let disabledReasoning = false
  let deferToolReasoningConflict = false
  if (attempt.useCompletion && positiveBudget(body.max_tokens)) {
    body.max_completion_tokens ??= body.max_tokens
    delete body.max_tokens
    modified = true
  }
  const hasFunctionTools = Array.isArray(body.tools) && body.tools.some((tool) => tool?.type === 'function')
  const effort = body.reasoning_effort
  const normalizedEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : undefined
  if (hasFunctionTools && normalizedEffort !== 'none') {
    if (effort === undefined) {
      if (attempt.disableReasoning) {
        body.reasoning_effort = 'none'
        modified = true
        disabledReasoning = true
      } else {
        attempt.sentToolDefaultReasoning = true
      }
    } else if (typeof effort === 'string' && effort.trim()) {
      if (attempt.disableReasoning) {
        body.reasoning_effort = 'none'
        modified = true
        disabledReasoning = true
      } else {
        attempt.sentToolReasoning = true
        if (chatBodyRetryScope.getStore()?.() === true) deferToolReasoningConflict = true
      }
    }
  }
  attempt.sentLegacy = positiveBudget(body.max_tokens) ? body.max_tokens : undefined
  attempt.sentCompletion = positiveBudget(body.max_completion_tokens) ? body.max_completion_tokens : undefined
  return { modified, disabledReasoning, deferToolReasoningConflict }
}

const INJECTED_REASONING_NONE_PATTERNS = [
  /\breasoning_effort\b[^.\n]{0,40}\b(?:must\s+be\s+(?:one\s+of|low|medium|high|minimal)|cannot\s+be(?:\s+set\s+to)?\s+none|does\s+not\s+(?:support|allow)\s+none|(?:is\s+)?not\s+(?:one\s+of|valid|allowed|supported)|unknown\s+variant\s+none)\b/,
  /\bnone\s+is\s+not\s+(?:one\s+of\b[^.\n]{0,80}|a\s+valid\s+|allowed\s+for\s+|supported\s+for\s+)(?:[^.\n]{0,40}\b)?reasoning_effort\b/,
  /\b(?:invalid|unsupported|unrecognized|unknown|disallowed)\s+(?:value|option|choice|variant)(?:\s+none)?\s+for\s+(?:(?:request\s+)?(?:parameter|field|argument)\s+)?reasoning_effort\b/
]

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function parseErrorPayload(error: APICallError): Record<string, unknown> | undefined {
  // Prefer raw responseBody because AI SDK Zod schemas strip fields like error.details and error.parameter.
  const raw = error.responseBody?.slice(0, MAX_ERROR_LENGTH)
  if (raw) {
    try {
      const fromBody = asRecord(JSON.parse(raw))
      if (fromBody) return fromBody
    } catch {
      // Fall back to SDK-parsed error.data when responseBody is truncated or non-JSON.
    }
  }
  return asRecord(error.data)
}

function isReasoningEffortLoc(loc: unknown[]): boolean {
  const path = loc[0] === 'body' ? loc.slice(1) : loc
  return (
    (path.length === 1 && path[0] === 'reasoning_effort') ||
    (path.length === 2 && path[0] === 'reasoning' && path[1] === 'effort')
  )
}

function hasStructuredReasoningEffortDetail(
  record: Record<string, unknown>,
  nested: Record<string, unknown> | undefined
): boolean {
  const details = [
    ...(Array.isArray(nested?.details) ? nested.details : []),
    ...(Array.isArray(record.detail) ? record.detail : [])
  ]
  return details.some((item) => {
    const entry = asRecord(item)
    return entry !== undefined && Array.isArray(entry.loc) && isReasoningEffortLoc(entry.loc)
  })
}

function isReasoningNoneValueMessage(message: string): boolean {
  const normalized = message.replace(/['"`‘’“”]/g, '').toLowerCase()
  return INJECTED_REASONING_NONE_PATTERNS.some((pattern) => pattern.test(normalized))
}

function isInjectedReasoningNoneRejection(error: APICallError): boolean {
  const record = parseErrorPayload(error)
  const nested = asRecord(record?.error)
  const message =
    nonEmptyString(nested?.message) ??
    nonEmptyString(nested?.detail) ??
    nonEmptyString(record?.message) ??
    nonEmptyString(record?.detail) ??
    readErrorMessage(error)
  if (isChatToolsReasoningEffortConflict(message)) return true
  if (record) {
    const code = nonEmptyString(nested?.code) ?? nonEmptyString(record.code)
    if (code?.toLowerCase() === 'reasoning_off_unsupported') return true
    const param =
      nonEmptyString(nested?.param) ??
      nonEmptyString(nested?.parameter) ??
      nonEmptyString(record.param) ??
      nonEmptyString(record.parameter)
    if (param !== undefined) return isStructuredReasoningParam(param)
    if (hasStructuredReasoningEffortDetail(record, nested)) return true
  }
  return isReasoningRejectionMessage(message) || isReasoningNoneValueMessage(message)
}

async function observeChatBody<T>(repair: ChatRepair | undefined, run: () => PromiseLike<T>): Promise<T> {
  const attempt: ChatBodyAttempt = { ...repair }
  try {
    return await chatBodyAttempt.run(attempt, run)
  } catch (error) {
    if (
      repair?.disableReasoning &&
      repair.originalToolReasoningError &&
      APICallError.isInstance(error) &&
      (error.statusCode === 400 || error.statusCode === 422) &&
      isInjectedReasoningNoneRejection(error)
    ) {
      // Remove the original error so ai-retry cannot match it again and loop.
      failedChatBodies.delete(repair.originalToolReasoningError)
      throw repair.originalToolReasoningError
    }
    if (APICallError.isInstance(error) && error.statusCode === 400) failedChatBodies.set(error, attempt)
    throw error
  }
}

export const observeChatBodyPlugin = definePlugin({
  name: 'observe-chat-body',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push({
      specificationVersion: 'v3',
      wrapGenerate: ({ params, model, doGenerate }) => {
        const { [chatRepair]: repair, ...providerOptions }: ChatProviderOptions = params.providerOptions ?? {}
        return observeChatBody(repair, () => (repair ? model.doGenerate({ ...params, providerOptions }) : doGenerate()))
      },
      wrapStream: ({ params, model, doStream }) => {
        const { [chatRepair]: repair, ...providerOptions }: ChatProviderOptions = params.providerOptions ?? {}
        return observeChatBody(repair, () => (repair ? model.doStream({ ...params, providerOptions }) : doStream()))
      }
    })
  }
})

export function chatBodyRetry(maxRetries: number): Retryable<LanguageModel> {
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || error.statusCode !== 400) return
    const attempt = failedChatBodies.get(error)
    if (!attempt) return

    const rawMessage = readErrorMessage(error)
    const message = rawMessage.toLowerCase().replace(/['"`]/g, '')
    const requiresCompletion = /\bmax_tokens\b/.test(message) && /\buse max_completion_tokens instead\b/.test(message)
    const rejectsBoth = /\bmax_tokens and max_completion_tokens at the same time is not supported\b/.test(message)
    const previous: ChatProviderOptions = current.options.providerOptions ?? {}
    const repair = { ...previous[chatRepair] }
    if (
      attempt.sentLegacy &&
      !attempt.useCompletion &&
      (requiresCompletion || (rejectsBoth && attempt.sentCompletion !== undefined))
    ) {
      repair.useCompletion = true
    } else if (
      (attempt.sentToolReasoning || attempt.sentToolDefaultReasoning) &&
      !attempt.disableReasoning &&
      !repair.disableReasoning &&
      isChatToolsReasoningEffortConflict(rawMessage)
    ) {
      repair.disableReasoning = true
      repair.originalToolReasoningError = error
    } else return

    const providerOptions: ChatProviderOptions = { ...current.options.providerOptions, [chatRepair]: repair }
    return {
      model: current.model,
      options: { ...current.options, providerOptions },
      maxAttempts: maxRetries + 1
    }
  }
}
