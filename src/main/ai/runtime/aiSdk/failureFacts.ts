import {
  classifyAiSdkFailure as classifyPortableAiSdkFailure,
  isMissingFinishReason,
  MissingFinishReasonError,
  type RecoverableModelTransportFailure,
  recoverableModelTransportFailure
} from '@cherrystudio/model-runtime/errors'
import { providerFailureFacts } from '@main/ai/errorReporting'
import type { FailureFacts } from '@shared/types/errorReporting'

import { OutputTokenLimitTerminalError, ToolLoopTerminalError } from './loop/toolLoopTermination'

export {
  isMissingFinishReason,
  MissingFinishReasonError,
  type RecoverableModelTransportFailure,
  recoverableModelTransportFailure
}

export function classifyAiSdkFailure(error: unknown, depth = 0): FailureFacts {
  return classifyPortableAiSdkFailure(
    error,
    {
      classifyProviderApiError: providerFailureFacts,
      isToolTerminalError: (candidate) => candidate instanceof ToolLoopTerminalError,
      classifyOutputTokenLimitError: (candidate) =>
        candidate instanceof OutputTokenLimitTerminalError ? candidate.i18nKey : undefined
    },
    depth
  )
}
