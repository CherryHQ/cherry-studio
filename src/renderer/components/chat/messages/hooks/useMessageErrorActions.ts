import { useCallback, useMemo } from 'react'

import { loggerService } from '@logger'
import type { MessageListActions } from '@renderer/components/chat/messages/types'
import type { ErrorDetailContentProps } from '@renderer/components/ErrorDetailModal'
import { contextFromUnknown } from '@renderer/services/AppErrorContextService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import type { AppErrorContext } from '@shared/types/appError'
import type { DoctorSubjectRef } from '@shared/types/doctor'

import type { MessageListItem } from '../types'
import { getMessageAttemptKey, getMessageListItemModel } from '../utils/messageListItem'

const logger = loggerService.withContext('MessageErrorActions')
export const MESSAGE_FAULT_LIMIT = 50
const messageFaults = new Map<string, AppErrorContext>()

/** When the reply failed; rows without runtime timing only know when they were created. */
function failureTime(message: Pick<MessageListItem, 'createdAt' | 'stats'>): string | undefined {
  const time = new Date(message.stats?.runtimeTiming?.completedAt ?? message.createdAt)
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString()
}

function messageFaultKey(
  message: MessageListItem,
  partId: string,
  error:
    | {
        readonly name?: string | null
        readonly message?: string | null
        readonly statusCode?: number | null
        readonly responseBody?: unknown
        readonly traceAttemptId?: unknown
      }
    | undefined
): string {
  const response = typeof error?.responseBody === 'string' ? error.responseBody.slice(0, 240) : ''
  return [
    message.id,
    partId,
    getMessageAttemptKey(message, error?.traceAttemptId),
    error?.name ?? '',
    error?.message ?? '',
    error?.statusCode ?? '',
    response
  ].join('\0')
}

function rememberMessageFault(key: string, create: () => AppErrorContext): AppErrorContext {
  const cached = messageFaults.get(key)
  if (cached) {
    messageFaults.delete(key)
    messageFaults.set(key, cached)
    return cached
  }
  const created = create()
  messageFaults.set(key, created)
  while (messageFaults.size > MESSAGE_FAULT_LIMIT) {
    const oldest = messageFaults.keys().next().value
    if (oldest === undefined) break
    messageFaults.delete(oldest)
  }
  return created
}

type MessageErrorActions = Pick<MessageListActions, 'diagnoseMessageError' | 'openErrorDetail' | 'navigateErrorTarget'>

interface MessageErrorActionOptions {
  diagnosticReport?: ErrorDetailContentProps['diagnosticReport']
  /** Which conversation kind this list shows; recorded as the fault's source. */
  errorSource: 'agent' | 'chat'
  getDoctorSubject: (message: MessageListItem) => DoctorSubjectRef | undefined
}

export function useMessageErrorActions(options: MessageErrorActionOptions): MessageErrorActions {
  const { diagnosticReport, errorSource, getDoctorSubject } = options

  const diagnoseMessageError = useCallback<NonNullable<MessageListActions['diagnoseMessageError']>>(
    async ({ error, language }) => {
      if (!error.message) return null
      const { classifyErrorByAI } = await import('@renderer/utils/errorDiagnosis')
      return classifyErrorByAI(error, language)
    },
    []
  )

  const openErrorDetail = useCallback<NonNullable<MessageListActions['openErrorDetail']>>(
    async (input) => {
      const { showErrorDetailPopup } = await import('@renderer/components/ErrorDetailModal')
      const model = getMessageListItemModel(input.message)
      const occurredAt = failureTime(input.message)
      const message = input.error?.message || input.localizedErrorMessage || ''
      const subject = getDoctorSubject(input.message)
      const faultKey = messageFaultKey(input.message, input.partId, input.error)
      const modelId = model?.id
      // A segment row records the fault against its durable owner message.
      const recordId = input.message.sourceMessageId ?? input.message.id
      const traceAttemptId = input.error?.traceAttemptId
      const errorContext = rememberMessageFault(faultKey, () =>
        contextFromUnknown(input.error ?? message, {
          source: errorSource,
          operation: 'message.error',
          message,
          ...(occurredAt ? { occurredAt } : {}),
          ...(model?.provider ? { providerId: model.provider } : {}),
          ...(modelId ? { modelId } : {}),
          recordId,
          params: { partId: input.partId, topicId: input.message.topicId }
        })
      )
      try {
        await showErrorDetailPopup({
          error: input.error,
          errorContext,
          subject,
          incident: {
            topicId: input.message.topicId,
            messageId: recordId,
            errorId: errorContext.id,
            ...(typeof traceAttemptId === 'string' && { traceAttemptId })
          },
          diagnosisContext: { providerId: model?.provider, modelId: model?.id },
          localizedErrorMessage: input.localizedErrorMessage,
          diagnosticReport
        })
      } catch (error) {
        logger.error('Failed to open the message error detail', error as Error)
      }
    },
    [diagnosticReport, errorSource, getDoctorSubject]
  )

  const navigateErrorTarget = useCallback<NonNullable<MessageListActions['navigateErrorTarget']>>((target) => {
    openRoute(target)
  }, [])

  return useMemo(
    () => ({
      diagnoseMessageError,
      openErrorDetail,
      navigateErrorTarget
    }),
    [diagnoseMessageError, navigateErrorTarget, openErrorDetail]
  )
}
