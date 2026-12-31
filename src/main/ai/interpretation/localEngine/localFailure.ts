import { TranslationError, type TranslationErrorReason } from '@main/ai/localModel'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'

import { interpretationErrorReason } from '../InterpretationRuntimeError'

const TRANSLATION_REASONS: Partial<Record<TranslationErrorReason, InterpretationErrorReason>> = {
  unsupported: 'unsupported',
  not_installed: 'model_required',
  busy: 'busy',
  insufficient_memory: 'insufficient_memory'
}

export function localFailureReason(error: unknown): InterpretationErrorReason {
  const reason = error instanceof TranslationError ? TRANSLATION_REASONS[error.reason] : undefined
  return reason ?? interpretationErrorReason(error)
}
