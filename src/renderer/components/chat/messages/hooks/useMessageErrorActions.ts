import { useCallback, useMemo } from 'react'

import type { MessageListActions } from '@renderer/components/chat/messages/types'
import type { ErrorDetailContentProps } from '@renderer/components/ErrorDetailModal'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import type { SerializedError } from '@renderer/types/error'
import type { DoctorSubjectRef } from '@shared/types/doctor'

import type { MessageListItem } from '../types'
import { resolveMessageErrorTarget } from '../utils/messageErrorTarget'

type MessageErrorActions = Pick<MessageListActions, 'diagnoseMessageError' | 'openErrorDetail' | 'navigateErrorTarget'>

interface MessageErrorActionOptions {
  diagnosticReport?: ErrorDetailContentProps['diagnosticReport']
  getDoctorSubject: (message: MessageListItem, error?: SerializedError) => DoctorSubjectRef | undefined
}

export function useMessageErrorActions(options: MessageErrorActionOptions): MessageErrorActions {
  const { diagnosticReport, getDoctorSubject } = options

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
      const { providerId, modelId } = resolveMessageErrorTarget(input.message, input.error)
      const traceAttemptId = input.error?.traceAttemptId
      showErrorDetailPopup({
        error: input.error,
        subject: getDoctorSubject(input.message, input.error),
        incident: {
          topicId: input.message.topicId,
          messageId: input.message.sourceMessageId ?? input.message.id,
          ...(typeof traceAttemptId === 'string' && { traceAttemptId })
        },
        diagnosisContext: { providerId, modelId },
        localizedErrorMessage: input.localizedErrorMessage,
        diagnosticReport
      })
    },
    [diagnosticReport, getDoctorSubject]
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
