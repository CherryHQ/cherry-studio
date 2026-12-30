import type { FailureFacts } from '@shared/types/errorReporting'

import { classifyAiSdkFailure } from './aiSdk'
import { ClaudeCodeResultError, classifyClaudeFailure } from './claudeCode'

export function classifyStreamFailure(error: unknown): FailureFacts {
  if (error instanceof ClaudeCodeResultError) {
    return classifyClaudeFailure(error)
  }
  return classifyAiSdkFailure(error)
}
