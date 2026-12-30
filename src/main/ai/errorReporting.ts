import type { LoggerService } from '@logger'
import { chatErrorContext } from '@main/ai/utils/chatErrorContext'
import type { FailureFacts } from '@shared/types/errorReporting'
import { classifyErrorCategory, isErrorCategory } from '@shared/utils/errorCategory'
import { hasReportingOwner, markReportingHandled } from '@shared/utils/errorReporting'

export function providerFailureFacts(error: unknown): FailureFacts | undefined {
  if (!error || typeof error !== 'object') return
  const value = error as Record<string, unknown>
  const status = typeof value.statusCode === 'number' ? value.statusCode : undefined
  const explicitCategory =
    isErrorCategory(value.providerErrorCategory) && value.providerErrorCategory !== 'unknown'
      ? value.providerErrorCategory
      : undefined
  const category =
    explicitCategory ??
    classifyErrorCategory({
      text: typeof value.message === 'string' ? value.message : '',
      status,
      finishReason: typeof value.finishReason === 'string' ? value.finishReason : undefined
    })
  if (
    ![
      'auth',
      'permission',
      'quota',
      'rate_limit',
      'region',
      'model',
      'deprecated',
      'context_length',
      'prefill_memory',
      'payload',
      'content',
      'network',
      'stream',
      'proxy',
      'server'
    ].includes(category)
  )
    return
  return { source: 'provider', kind: 'expected', reason: category, outcome: 'failed' }
}

export function logAiFailure(
  logger: Pick<LoggerService, 'error' | 'warn' | 'debug'>,
  message: string,
  error: unknown,
  operation: string,
  failure: FailureFacts,
  context: Record<string, unknown> = {},
  level: 'error' | 'warn' | 'debug' = 'error'
): void {
  logger[level](message, {
    ...chatErrorContext(error),
    ...context,
    operation,
    failure,
    reportingHandled: hasReportingOwner(error)
  })
  // Preserve capture ownership when the same failure crosses IPC or reaches the global handler.
  markReportingHandled(error)
}
