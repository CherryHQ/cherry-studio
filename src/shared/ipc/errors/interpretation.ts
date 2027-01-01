import type { MinutesRefusalReason } from '@shared/ai/interpretationMinutes'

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
  key_invalid: 'INTERPRETATION_KEY_INVALID',
  no_credit: 'INTERPRETATION_NO_CREDIT',
  access_denied: 'INTERPRETATION_ACCESS_DENIED',
  rate_limited: 'INTERPRETATION_RATE_LIMITED',
  provider_unsupported: 'INTERPRETATION_PROVIDER_UNSUPPORTED',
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

/** Why a kept transcript cannot be read. No session fails for these reasons. */
export const transcriptErrorCodes = {
  transcript_not_found: 'INTERPRETATION_TRANSCRIPT_NOT_FOUND',
  transcript_unreadable: 'INTERPRETATION_TRANSCRIPT_UNREADABLE'
} as const

/** Why minutes were not written, read or changed. */
export const minutesErrorCodes = {
  busy: 'INTERPRETATION_MINUTES_BUSY',
  invalid_request: 'INTERPRETATION_MINUTES_INVALID_REQUEST',
  minutes_not_found: 'INTERPRETATION_MINUTES_NOT_FOUND',
  minutes_replaced: 'INTERPRETATION_MINUTES_REPLACED',
  minutes_unreadable: 'INTERPRETATION_MINUTES_UNREADABLE',
  model_cannot_chat: 'INTERPRETATION_MINUTES_MODEL_CANNOT_CHAT',
  model_disabled: 'INTERPRETATION_MINUTES_MODEL_DISABLED',
  model_required: 'INTERPRETATION_MINUTES_MODEL_REQUIRED',
  plugin_disabled: 'INTERPRETATION_MINUTES_PLUGIN_DISABLED',
  receiver_changed: 'INTERPRETATION_MINUTES_RECEIVER_CHANGED',
  receiver_unconfirmed: 'INTERPRETATION_MINUTES_RECEIVER_UNCONFIRMED',
  session_active: 'INTERPRETATION_MINUTES_SESSION_ACTIVE',
  transcript_empty: 'INTERPRETATION_MINUTES_TRANSCRIPT_EMPTY',
  transcript_not_found: 'INTERPRETATION_MINUTES_TRANSCRIPT_NOT_FOUND',
  transcript_short: 'INTERPRETATION_MINUTES_TRANSCRIPT_SHORT',
  transcript_unreadable: 'INTERPRETATION_MINUTES_TRANSCRIPT_UNREADABLE'
} as const satisfies Record<MinutesRefusalReason, string>

export type TranscriptErrorReason = keyof typeof transcriptErrorCodes
