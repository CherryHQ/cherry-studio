import {
  type CanonicalReasoningSelection,
  encodeReasoningInvocation,
  normalizeRequestedSelection,
  type ResolvedReasoningEmission,
  type ResolvedReasoningInvocation,
  type ResolvedReasoningKind,
  type ResolveReasoningInvocationInput,
  resolveReasoningInvocation as resolvePortableReasoningInvocation,
  resolveSelection
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { DEFAULT_MAX_TOKENS } from '@main/ai/constants'

const logger = loggerService.withContext('reasoningSerializers')

export {
  type CanonicalReasoningSelection,
  encodeReasoningInvocation,
  normalizeRequestedSelection,
  type ResolvedReasoningEmission,
  type ResolvedReasoningInvocation,
  type ResolvedReasoningKind,
  type ResolveReasoningInvocationInput,
  resolveSelection
}

export function resolveReasoningInvocation(input: ResolveReasoningInvocationInput): ResolvedReasoningInvocation {
  return resolvePortableReasoningInvocation(input, logger, DEFAULT_MAX_TOKENS)
}
