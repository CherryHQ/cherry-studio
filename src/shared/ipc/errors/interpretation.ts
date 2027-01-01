/** Interpretation-domain IpcApi error codes. Import directly from this module on both sides. */
export const interpretationErrorCodes = {
  plugin_disabled: 'INTERPRETATION_PLUGIN_DISABLED',
  busy: 'INTERPRETATION_BUSY',
  invalid_request: 'INTERPRETATION_INVALID_REQUEST',
  engine_not_found: 'INTERPRETATION_ENGINE_NOT_FOUND',
  model_required: 'INTERPRETATION_MODEL_REQUIRED',
  model_installing: 'INTERPRETATION_MODEL_INSTALLING',
  insufficient_memory: 'INTERPRETATION_INSUFFICIENT_MEMORY',
  key_required: 'INTERPRETATION_KEY_REQUIRED',
  unsupported: 'INTERPRETATION_UNSUPPORTED',
  language_unsupported: 'INTERPRETATION_LANGUAGE_UNSUPPORTED',
  connection_lost: 'INTERPRETATION_CONNECTION_LOST',
  engine_failed: 'INTERPRETATION_ENGINE_FAILED',
  microphone_permission: 'INTERPRETATION_MICROPHONE_PERMISSION',
  system_sound_permission: 'INTERPRETATION_SYSTEM_SOUND_PERMISSION',
  system_sound_unsupported: 'INTERPRETATION_SYSTEM_SOUND_UNSUPPORTED',
  service_stopped: 'INTERPRETATION_SERVICE_STOPPED'
} as const

export type InterpretationErrorReason = keyof typeof interpretationErrorCodes
