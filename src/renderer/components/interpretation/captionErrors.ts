import type { InterpretationEngineIdentity } from '@shared/ai/interpretation'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import type { SettingsPath } from '@shared/data/types/settingsPath'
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

/** A page of Cherry's settings, and what a button that leads there says. */
export interface SettingsPlace {
  readonly path: SettingsPath
  readonly label:
    | 'interpretation.caption.action.open_provider_settings'
    | 'interpretation.caption.action.choose_translation_model'
}

export const TRANSLATION_MODEL_SETTINGS: SettingsPlace = {
  path: '/settings/model?focus=translate',
  label: 'interpretation.caption.action.choose_translation_model'
}

/** The address and the key of a provider. */
export const providerSettings = (providerId: string): SettingsPlace => ({
  path: `/settings/provider?id=${encodeURIComponent(providerId)}`,
  label: 'interpretation.caption.action.open_provider_settings'
})

/** Where someone can put it right. Undefined when no setting would help. */
export function settingsFor(
  reason: InterpretationErrorReason,
  engine: InterpretationEngineIdentity | undefined
): SettingsPlace | undefined {
  const { providerId, translator } = engine?.kind === 'cloud' ? engine : {}
  switch (reason) {
    case 'translation_model_required':
      return TRANSLATION_MODEL_SETTINGS
    case 'translation_refused':
      return (
        translator &&
        (isManagedCherryProviderId(translator.providerId)
          ? TRANSLATION_MODEL_SETTINGS
          : providerSettings(translator.providerId))
      )
    case 'key_required':
    case 'key_invalid':
    case 'provider_unsupported':
      return providerId === undefined ? undefined : providerSettings(providerId)
    default:
      return undefined
  }
}

/** Why the main process refused a command. */
export function refusalReason(error: unknown): InterpretationErrorReason {
  const reasons = Object.keys(interpretationErrorCodes) as InterpretationErrorReason[]
  const code = error instanceof IpcError ? error.code : undefined
  return reasons.find((reason) => interpretationErrorCodes[reason] === code) ?? 'engine_failed'
}
