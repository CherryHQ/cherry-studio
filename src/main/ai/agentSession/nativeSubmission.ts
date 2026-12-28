import { application } from '@application'
import {
  runtimeId,
  type LookupInput,
  type InputLookup,
  type OperationResult,
  type InputDraft,
  type InputState,
  type SubmitResult
} from '@cherrystudio/agent-runtime'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import type { AgentSessionMessageData, AgentSessionMessageRecord } from '@data/services/agentSessionMessageTree'
import { toProviderTransportError } from '@main/ai/utils/customFetch'
import { isCompactionContentFilterError } from '@shared/ai/providerError'
import {
  classifyErrorCategory,
  extractHttpStatus,
  isIncompleteMaxOutputTokensError,
  type ErrorCategory
} from '@shared/utils/errorCategory'
import { hasReportingOwner, markReportingHandled } from '@shared/utils/errorReporting'

const outputLimit = { finishReason: 'length', i18nKey: 'output_token_limit_reached' }
// Cross-IPC classification tag only; intentionally omitted from renderer `error.*` locales
// so ErrorBlock shows the diagnosis title while keeping the raw provider message as detail.
const compactionContentFiltered = { i18nKey: 'compaction_content_filtered' }

export function normalizeWorkOutputTruncationError(error: unknown): unknown {
  if (!isIncompleteMaxOutputTokensError(error) || ('i18nKey' in error && error.i18nKey)) return error
  const copy = new Error(error.message, { cause: 'cause' in error ? error.cause : undefined })
  if (error instanceof Error) {
    copy.name = error.name
    copy.stack = error.stack
  }
  Object.assign(copy, error, outputLimit, {
    reason: 'reason' in error && error.reason != null ? error.reason : 'output-truncated'
  })
  if (hasReportingOwner(error)) markReportingHandled(copy)
  return copy
}

/**
 * Categories where an automatic retry on the next turn is safe. Mirrors
 * `RETRYABLE_OBSERVATION_CATEGORIES` in piObservationError so a terminal
 * provider failure (e.g. HTTP 503) keeps its retry policy instead of
 * settling with `retryable: false`.
 */
const RETRYABLE_NATIVE_OUTCOME_CATEGORIES: ReadonlySet<ErrorCategory> = new Set([
  'stream',
  'network',
  'server',
  'rate_limit'
])

export function normalizeCompactionContentFilterError(error: unknown, compactionError = false): unknown {
  if (typeof error === 'object' && error !== null && 'i18nKey' in error && error.i18nKey) return error
  if (!isCompactionContentFilterError(error, compactionError)) return error
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error || (typeof error === 'object' && error !== null && 'message' in error)
        ? String((error as { message?: unknown }).message ?? '')
        : String(error)
  const cause = typeof error === 'object' && error !== null && 'cause' in error ? error.cause : undefined
  const copy = new Error(message, { cause })
  if (error instanceof Error) {
    copy.name = error.name
    copy.stack = error.stack
  }
  if (typeof error === 'object' && error !== null) {
    Object.assign(copy, error)
    if (hasReportingOwner(error)) markReportingHandled(copy)
  }
  Object.assign(copy, compactionContentFiltered)
  return copy
}

function submissionDraft(message: AgentSessionMessageRecord, preparedText?: string): InputDraft {
  if (preparedText !== undefined) return { inputId: runtimeId(message.id), text: preparedText }
  if (!message.data.parts?.length) throw new Error('Native submission requires message content')
  const text = message.data.parts
    .map((part) => {
      if (part.type !== 'text') throw new Error('Native submission currently requires text-only message content')
      return part.text
    })
    .join('\n')
  return { inputId: runtimeId(message.id), text }
}

function assertInputContent(message: AgentSessionMessageRecord, parts: AgentSessionMessageData['parts']): void {
  if (JSON.stringify(message.data.parts) !== JSON.stringify(parts))
    throw new Error('Native input content changed during preparation')
}

export function prepareNativeSubmission(
  sessionId: string,
  messageId: string,
  contextId: string,
  prepared?: { text: string; parts: AgentSessionMessageData['parts'] }
): InputDraft {
  return application.get('DbService').withWriteTx((tx) => {
    const message = messages.bindInputContextTx(tx, sessionId, messageId, contextId)
    if (prepared) assertInputContent(message, prepared.parts)
    return submissionDraft(message, prepared?.text)
  })
}

export function bindNativeInput(
  sessionId: string,
  contextId: string,
  input: { id: string; data: { parts?: AgentSessionMessageData['parts'] } }
): void {
  application.get('DbService').withWriteTx((tx) => {
    const message = messages.bindInputContextTx(tx, sessionId, input.id, contextId)
    assertInputContent(message, input.data.parts)
  })
}

export function markLocalInput(sessionId: string, contextId: string, inputId: string): void {
  application
    .get('DbService')
    .withWriteTx((tx) => messages.markInputLocallyHandledTx(tx, sessionId, inputId, contextId))
}

/**
 * The product terminal for a Durable input outcome; the live turn and every host settle path share it.
 * @returns `undefined` while the input has no outcome.
 */
export function nativeOutcomeTerminal(
  input: Pick<InputState, 'outcome' | 'error'>
): { status: 'success' | 'paused' } | { status: 'error'; error: Error } | undefined {
  switch (input.outcome) {
    case 'completed':
      return { status: 'success' }
    case 'aborted':
      return { status: 'paused' }
    case 'failed':
    case 'unanswered': {
      const message = input.error?.message ?? input.outcome
      const outputLimited = input.error?.code === 'output-truncated' || isIncompleteMaxOutputTokensError(input.error)
      const compactionFiltered = !outputLimited && isCompactionContentFilterError(input.error)
      const failure = new Error(message)
      const transport = outputLimited || compactionFiltered ? undefined : toProviderTransportError(failure)
      // Preserve the provider diagnosis/retry policy on the terminal error:
      // a terminal HTTP 503 must not settle with `retryable: false` just
      // because the native converter dropped the classification. Transport
      // errors keep their own `reason` provenance untouched.
      const status = extractHttpStatus(message)
      const category = classifyErrorCategory({ text: message, status })
      if (transport) {
        const classified = transport as typeof transport & {
          providerErrorCategory?: ErrorCategory
          isRetryable?: boolean
        }
        if (category !== 'unknown') classified.providerErrorCategory = category
        classified.isRetryable = RETRYABLE_NATIVE_OUTCOME_CATEGORIES.has(category)
        return { status: 'error', error: transport }
      }
      const error = Object.assign(failure, {
        reason: input.error?.code,
        ...(outputLimited && outputLimit),
        ...(compactionFiltered && compactionContentFiltered)
      }) as Error & { statusCode?: number; providerErrorCategory?: ErrorCategory; isRetryable?: boolean }
      if (status !== undefined) error.statusCode = status
      // Leave `unknown` unset so downstream (`toExecutionFailure`, renderer
      // `classifyError`) can still recover via its own status/text fallback
      // instead of being suppressed by an explicit `unknown`.
      if (category !== 'unknown') error.providerErrorCategory = category
      error.isRetryable = RETRYABLE_NATIVE_OUTCOME_CATEGORIES.has(category)
      return { status: 'error', error }
    }
    default:
      return undefined
  }
}

export function releaseNativeInputBinding(sessionId: string, contextId: string, inputId: string): void {
  application.get('DbService').withWriteTx((tx) => messages.releaseInputBindingTx(tx, sessionId, inputId, contextId))
}

export function applyNativeSubmissionResult(
  sessionId: string,
  contextId: string,
  result: SubmitResult
): AgentSessionContextRow | undefined {
  if (result.status === 'acknowledged' && result.facts.includes('locally-handled'))
    markLocalInput(sessionId, contextId, result.inputId)
  else if (result.status === 'rejected' || result.status === 'unsupported')
    releaseNativeInputBinding(sessionId, contextId, result.inputId)
  else if (result.status === 'acknowledged') {
    return contexts.confirmNativeAdmission(contextId)?.activated
  }
  return undefined
}

/** Read only the original native binding; absence is not proof of non-admission. */
export async function lookupNativeInput(
  sessionId: string,
  contextId: string,
  inputId: string,
  live?: { backendId: string; lookupInput: LookupInput }
): Promise<OperationResult<InputLookup>> {
  const unknown = (): OperationResult<InputLookup> => ({
    status: 'unknown',
    error: { operation: 'lookup-input', code: 'unavailable', message: 'The original native input is not observable' }
  })
  const target = messages.inputTarget(sessionId, inputId)
  if (target?.contextId !== contextId) return unknown()
  const id = runtimeId<'input'>(inputId)
  if (target.locallyHandled)
    return { status: 'confirmed', value: { found: true, input: { inputId: id, facts: ['locally-handled'] } } }
  if (!target.threadId) return unknown()
  const backendId = target.durableStoreId ?? target.localProviderId ?? target.runtimeMeta?.configDir ?? target.kind
  const thread = { backendId: runtimeId<'backend'>(backendId), id: runtimeId<'thread'>(target.threadId) }
  const legacyId = target.nativeInputId ? runtimeId<'native-input'>(target.nativeInputId) : undefined
  let input
  try {
    if (live?.backendId === backendId) input = await live.lookupInput(thread, id, legacyId)
    else if (target.kind === 'pi-durable') {
      const { lookupStoredDurableInput } = await import('./durableNativeContext')
      input = await lookupStoredDurableInput(thread, id, legacyId)
    }
  } catch {
    return unknown()
  }
  return input ? { status: 'confirmed', value: { found: true, input } } : unknown()
}
