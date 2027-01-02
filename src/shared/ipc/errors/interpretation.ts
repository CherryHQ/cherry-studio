/** Interpretation-domain IpcApi error codes. Import directly from this module on both sides. */
export const interpretationErrorCodes = {
  busy: 'INTERPRETATION_BUSY',
  invalid_request: 'INTERPRETATION_INVALID_REQUEST',
  engine_not_found: 'INTERPRETATION_ENGINE_NOT_FOUND',
  model_required: 'INTERPRETATION_MODEL_REQUIRED',
  model_installing: 'INTERPRETATION_MODEL_INSTALLING',
  insufficient_memory: 'INTERPRETATION_INSUFFICIENT_MEMORY',
  key_required: 'INTERPRETATION_KEY_REQUIRED',
  key_invalid: 'INTERPRETATION_KEY_INVALID',
  no_credit: 'INTERPRETATION_NO_CREDIT',
  access_denied: 'INTERPRETATION_ACCESS_DENIED',
  rate_limited: 'INTERPRETATION_RATE_LIMITED',
  provider_unsupported: 'INTERPRETATION_PROVIDER_UNSUPPORTED',
  translation_model_required: 'INTERPRETATION_TRANSLATION_MODEL_REQUIRED',
  translation_refused: 'INTERPRETATION_TRANSLATION_REFUSED',
  translation_unavailable: 'INTERPRETATION_TRANSLATION_UNAVAILABLE',
  unsupported: 'INTERPRETATION_UNSUPPORTED',
  language_unsupported: 'INTERPRETATION_LANGUAGE_UNSUPPORTED',
  connection_lost: 'INTERPRETATION_CONNECTION_LOST',
  engine_failed: 'INTERPRETATION_ENGINE_FAILED',
  service_stopped: 'INTERPRETATION_SERVICE_STOPPED'
} as const

export type InterpretationErrorReason = keyof typeof interpretationErrorCodes
