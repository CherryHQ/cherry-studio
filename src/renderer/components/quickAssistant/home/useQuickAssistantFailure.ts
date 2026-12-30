import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { MessageListActions } from '@renderer/components/chat/messages/types'
import { getMessageListItemModel } from '@renderer/components/chat/messages/utils/messageListItem'
import { useProviders } from '@renderer/hooks/useProvider'
import { getProviderLabelKey } from '@renderer/i18n/label'
import { openLoadedErrorDetail, showDetailOpenFailed } from '@renderer/services/appErrorDetailOpen'
import { classifyError, getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import { serializeToastError } from '@renderer/utils/errorToast'
import { type Model, parseUniqueModelId } from '@shared/data/types/model'

interface FlowError {
  message: string
  cause: unknown
  providerId?: string
  modelId?: string
}

/** Owns the failed-send notice of the quick assistant and the Details of its reply error cards. */
export function useQuickAssistantFailure(currentModel: Model | undefined) {
  const { t } = useTranslation()
  const [flowError, setFlowError] = useState<FlowError | null>(null)
  // Doctor resolves the failed model from the provider and its local model id.
  const failedModel = useMemo<{ providerId?: string; modelId?: string }>(
    () =>
      currentModel ? { providerId: currentModel.providerId, modelId: parseUniqueModelId(currentModel.id).modelId } : {},
    [currentModel]
  )
  // A failure belongs to the model it was sent with, even if settings change while it runs.
  const sentModelRef = useRef(failedModel)
  const { providers } = useProviders()
  // Built-in providers show their localized label; a custom one shows the name the user gave it.
  const providerDisplayName = useCallback(
    (providerId: string | undefined) => {
      if (!providerId) return t('error.notice.provider_fallback')
      const labelKey = getProviderLabelKey(providerId, '')
      if (labelKey) return t(labelKey)
      return providers?.find((provider) => provider.id === providerId)?.name ?? providerId
    },
    [providers, t]
  )
  // The card shows a localized conclusion; the provider's raw text stays in Details.
  const reportFlowError = useCallback(
    (cause: unknown) => {
      const sentModel = sentModelRef.current
      const serialized = serializeToastError(cause)
      const { category, i18nKey } = classifyError(serialized, sentModel.providerId)
      // A sign-in failure names the provider that must re-authenticate, not necessarily the chat model's.
      const provider = providerDisplayName(
        getProviderAuthenticationFailure(serialized)?.providerId ?? sentModel.providerId
      )
      const message = category === 'unknown' ? t('error.diagnosis.unknown') : t(i18nKey, { provider })
      setFlowError({ message, cause, ...sentModel })
    },
    [providerDisplayName, t]
  )

  // The reply's error card records the same quick-assistant occurrence as the flow notice.
  const openReplyErrorDetail = useCallback<NonNullable<MessageListActions['openErrorDetail']>>(
    ({ message, error, localizedErrorMessage }) => {
      // Main may resolve the model itself, so the reply's own model outranks the send-time snapshot.
      const replyModel = getMessageListItemModel(message)
      const failedModel = replyModel
        ? { providerId: replyModel.provider, modelId: replyModel.id }
        : sentModelRef.current
      const open = () => {
        void import('@renderer/services/AppErrorDetailService')
          .then(({ buildInlineErrorDetailRequest }) =>
            openLoadedErrorDetail(
              buildInlineErrorDetailRequest({
                error,
                source: 'quickAssistant',
                operation: 'quick_assistant.send',
                ...(localizedErrorMessage ? { message: localizedErrorMessage } : {}),
                ...failedModel,
                recordId: message.id
              })
            )
          )
          .catch(() => showDetailOpenFailed(open))
      }
      open()
    },
    []
  )

  const clearFlowError = useCallback(() => setFlowError(null), [])
  const rememberSentModel = useCallback(() => {
    sentModelRef.current = failedModel
  }, [failedModel])

  return { flowError, reportFlowError, clearFlowError, rememberSentModel, openReplyErrorDetail }
}
