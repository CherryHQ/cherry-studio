import type { TFunction } from 'i18next'

import type { MinutesErrorReason, MinutesRefusalReason } from '@shared/ai/interpretationMinutes'
import { minutesErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

/** Why the main process did not do something. `failed` is anything unexpected. */
export type MinutesProblem = MinutesRefusalReason | 'failed'

export function problemOf(error: unknown): MinutesProblem {
  const reasons = Object.keys(minutesErrorCodes) as MinutesRefusalReason[]
  const code = error instanceof IpcError ? error.code : undefined
  return reasons.find((reason) => minutesErrorCodes[reason] === code) ?? 'failed'
}

/** What is missing before anything can be written. */
export const MODEL_PROBLEMS = {
  model_required: 'interpretation.minutes.problem.model_required',
  model_disabled: 'interpretation.minutes.problem.model_disabled',
  model_cannot_chat: 'interpretation.minutes.problem.model_cannot_chat'
} as const satisfies Partial<Record<MinutesProblem, string>>

const REFUSALS = {
  ...MODEL_PROBLEMS,
  busy: 'interpretation.minutes.problem.busy',
  receiver_changed: 'interpretation.minutes.problem.receiver_changed',
  minutes_replaced: 'interpretation.minutes.problem.minutes_replaced',
  transcript_unreadable: 'interpretation.settings.transcript.unreadable'
} as const satisfies Partial<Record<MinutesProblem, string>>

export const refusalText = (t: TFunction, problem: MinutesProblem) =>
  t(problem in REFUSALS ? REFUSALS[problem as keyof typeof REFUSALS] : 'interpretation.minutes.problem.failed')

const FAILURES = {
  answer_invalid: 'interpretation.minutes.failure.answer_invalid',
  cancelled: 'interpretation.minutes.failure.cancelled',
  key_rejected: 'interpretation.minutes.failure.key_rejected',
  model_failed: 'interpretation.minutes.failure.model_failed',
  model_unavailable: 'interpretation.minutes.failure.model_unavailable',
  no_credit: 'interpretation.minutes.failure.no_credit',
  offline: 'interpretation.minutes.failure.offline',
  service_busy: 'interpretation.minutes.failure.service_busy',
  too_long: 'interpretation.minutes.failure.too_long'
} as const satisfies Record<MinutesErrorReason, string>

export const failureText = (t: TFunction, reason: MinutesErrorReason, service: string) =>
  t(FAILURES[reason], { service })
