import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import { classifyErrorCategory, extractHttpStatus, type ErrorCategory } from '@shared/utils/errorCategory'
import { redactSecretText, redactSecretTokens } from '@shared/utils/redaction'

export type PiObservationFailureKind = 'gap' | 'closed' | 'diagnostic'
export type PiObservationRuntime = 'pi-durable'

export interface PiObservationErrorDetails {
  runtime: PiObservationRuntime
  kind: PiObservationFailureKind
  reason: string
  sessionId: string
  backendId?: string
  nativeThreadId?: string
  /** Original native diagnostic/outcome text, when one was reported. */
  causeMessage?: string
}

/** Categories where an automatic retry on the next turn is safe. */
const RETRYABLE_OBSERVATION_CATEGORIES: ReadonlySet<ErrorCategory> = new Set([
  'stream',
  'network',
  'server',
  'rate_limit'
])

function isObservationLoss(kind: PiObservationFailureKind): boolean {
  return kind === 'gap' || kind === 'closed'
}

/**
 * Bounded redaction for log context: provider text can carry credentials
 * (`api_key = "secret"`, bare tokens) that must not reach disk verbatim.
 * Keeps runtime/session identity while stripping secrets and bounding length.
 * Credential shapes (e.g. PEM blocks) are redacted on the full text before
 * bounding: truncating first can split a block so its END delimiter is lost
 * and recoverable key material remains in the log context.
 */
export function safeObservationLogText(text: string): string {
  const preRedacted = redactSecretTokens(redactSecretText(text))
  const safe = getSafeProviderErrorMessage({ message: preRedacted })
  // No raw fallback: `getSafeProviderErrorMessage` deliberately returns ''
  // for provider containers whose actionable message is empty (e.g. an
  // envelope `{"message":"{}","echo":"<submitted prompt>"}`). Falling back
  // to the pre-redacted text would persist that echo to rotating logs, so
  // an empty safe result logs as empty and identity/status fields carry
  // the diagnosis instead.
  return Array.from(redactSecretTokens(safe)).slice(0, 500).join('')
}

/**
 * Structured mid-turn observation failure for the Pi Durable runtime.
 *
 * Gap/closed events are transport observation loss: they name the runtime
 * component, stay retryable with the stream diagnosis, and carry localized
 * recovery copy plus the session/backend/thread identity for diagnostics.
 *
 * Diagnostic events carry the provider's own failure text. They keep
 * the structured runtime identity for logging/rebuild but preserve the
 * provider classification (e.g. auth stays auth with provider-settings
 * navigation, not stream) and its retry policy instead of forcing the stream
 * diagnosis.
 */
export class PiObservationError extends Error {
  override name = 'PiObservationError'
  readonly runtime: PiObservationRuntime
  readonly kind: PiObservationFailureKind
  readonly reason: string
  readonly sessionId: string
  readonly backendId?: string
  readonly nativeThreadId?: string
  readonly causeMessage?: string
  readonly isRetryable: boolean
  readonly providerErrorCategory?: ErrorCategory
  readonly statusCode?: number
  readonly i18nKey?: string
  readonly detailI18nKey?: string
  readonly detailI18nValues?: Record<string, string>

  constructor(details: PiObservationErrorDetails) {
    super(
      isObservationLoss(details.kind) ? describePiObservationFailure(details) : (details.causeMessage ?? details.reason)
    )
    this.runtime = details.runtime
    this.kind = details.kind
    this.reason = details.reason
    this.sessionId = details.sessionId
    this.backendId = details.backendId
    this.nativeThreadId = details.nativeThreadId
    this.causeMessage = details.causeMessage
    if (details.causeMessage) this.cause = details.causeMessage
    if (isObservationLoss(details.kind)) {
      this.providerErrorCategory = 'stream'
      this.isRetryable = true
      this.i18nKey = 'pi_durable_observation_interrupted'
      this.detailI18nKey = 'pi_observation_interrupted_detail'
      this.detailI18nValues = { reason: details.reason }
    } else {
      const combinedText = [details.causeMessage, details.reason].filter(Boolean).join('\n')
      const status = extractHttpStatus(combinedText)
      if (status !== undefined) this.statusCode = status
      const category = classifyErrorCategory({ text: combinedText, status })
      // Leave `unknown` unset so downstream (`toExecutionFailure`, renderer
      // `classifyError`) can still recover via its own status/text fallback
      // instead of being suppressed by an explicit `unknown`.
      if (category !== 'unknown') this.providerErrorCategory = category
      this.isRetryable = RETRYABLE_OBSERVATION_CATEGORIES.has(category)
    }
  }

  toLogContext(): Record<string, unknown> {
    return {
      runtime: this.runtime,
      kind: this.kind,
      reason: safeObservationLogText(this.reason),
      sessionId: this.sessionId,
      ...(this.statusCode !== undefined ? { statusCode: this.statusCode } : {}),
      ...(this.providerErrorCategory ? { providerErrorCategory: this.providerErrorCategory } : {}),
      ...(this.backendId ? { backendId: this.backendId } : {}),
      ...(this.nativeThreadId ? { nativeThreadId: this.nativeThreadId } : {}),
      ...(this.causeMessage ? { causeMessage: safeObservationLogText(this.causeMessage) } : {})
    }
  }
}

export function isPiObservationError(error: unknown): error is PiObservationError {
  return error instanceof PiObservationError
}

export function describePiObservationFailure(details: PiObservationErrorDetails): string {
  const base =
    details.kind === 'gap'
      ? `Pi durable runtime observation interrupted (gap: ${details.reason})`
      : details.kind === 'closed'
        ? `Pi durable runtime observation ended (${details.reason})`
        : `Pi durable runtime reported an error (${details.reason})`
  // Durable can resume a placed input on reopen, so a fresh submission would
  // run twice: report the outcome as unknown and only resend when the original
  // does not resume instead of unconditionally asking for a resubmission.
  const recovery =
    'The turn stopped with an unknown outcome; if the original message does not resume automatically, send it again — the session reconnects automatically.'
  const cause = details.causeMessage ? ` Detail: ${details.causeMessage}` : ''
  return `${base}. ${recovery}${cause}`
}
