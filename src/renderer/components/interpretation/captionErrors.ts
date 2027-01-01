import { interpretationErrorCodes, type InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

export const ERROR_KEYS = {
  plugin_disabled: 'interpretation.error.plugin_disabled',
  busy: 'interpretation.error.busy',
  invalid_request: 'interpretation.error.engine_failed',
  engine_not_found: 'interpretation.error.engine_not_found',
  model_required: 'interpretation.error.model_required',
  model_installing: 'interpretation.error.model_installing',
  insufficient_memory: 'interpretation.error.insufficient_memory',
  key_required: 'interpretation.error.key_required',
  key_invalid: 'interpretation.error.key_invalid',
  no_credit: 'interpretation.error.no_credit',
  access_denied: 'interpretation.error.access_denied',
  rate_limited: 'interpretation.error.rate_limited',
  provider_unsupported: 'interpretation.error.provider_unsupported',
  translation_model_required: 'interpretation.error.translation_model_required',
  translation_refused: 'interpretation.error.translation_refused',
  translation_unavailable: 'interpretation.error.translation_unavailable',
  unsupported: 'interpretation.error.unsupported',
  language_unsupported: 'interpretation.error.language_unsupported',
  connection_lost: 'interpretation.error.connection_lost',
  engine_failed: 'interpretation.error.engine_failed',
  microphone_permission: 'interpretation.error.microphone_permission',
  service_stopped: 'interpretation.error.service_stopped'
} as const satisfies Record<InterpretationErrorReason, string>

/** What someone can put right in the settings of the provider. */
export const PROVIDER_REASONS: ReadonlySet<InterpretationErrorReason> = new Set([
  'key_required',
  'key_invalid',
  'provider_unsupported'
])

/** Why the main process refused a command. */
export function refusalReason(error: unknown): InterpretationErrorReason {
  const reasons = Object.keys(interpretationErrorCodes) as InterpretationErrorReason[]
  const code = error instanceof IpcError ? error.code : undefined
  return reasons.find((reason) => interpretationErrorCodes[reason] === code) ?? 'engine_failed'
}
