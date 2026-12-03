import type { TFunction } from 'i18next'
import { AlertTriangle, ChevronRight, X } from 'lucide-react'
import React, { useCallback, useMemo, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useTimer } from '@renderer/hooks/useTimer'
import { getHttpMessageLabelKey, getProviderLabelKey } from '@renderer/i18n/label'
import { ipcApi } from '@renderer/ipc'
import type { SerializedError } from '@renderer/types/error'
import { getCherryCloudErrorPresentation } from '@renderer/utils/cherryCloudErrorPresentation'
import { formatErrorMessageWithPrefix, providerErrorText } from '@renderer/utils/error'
import {
  classifyError,
  type ErrorCategory,
  getClaudeCodeExitCategory,
  getClaudeCodeExitInfo,
  getLocalModelResolutionFailure,
  getProviderAuthenticationFailure,
  isUnattributedClaudeCodeExit
} from '@renderer/utils/errorClassifier'
import { resolveUniqueModelId } from '@renderer/utils/message/modelIdentity'
import { suggestReducedOllamaNumCtx } from '@shared/ai/ollamaNumCtx'
import { isUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { useMessageListActions } from '../MessageListProvider'
import type { MessageListItem } from '../types'
import { getMessageListItemModel } from '../utils/messageListItem'

const logger = loggerService.withContext('ErrorBlock')
const HTTP_ERROR_CODES = [400, 401, 402, 403, 404, 413, 429, 500, 502, 503, 504]

function readOllamaRetryNumCtx(error: SerializedError | undefined): number | undefined {
  const bag = error as Record<string, unknown> | undefined
  if (typeof bag?.ollamaEffectiveNumCtx === 'number') return bag.ollamaEffectiveNumCtx
  if (typeof bag?.ollamaTrainedNumCtx === 'number') return bag.ollamaTrainedNumCtx
  return undefined
}

function readOllamaRetryModelId(error: SerializedError | undefined): UniqueModelId | undefined {
  const bag = error as Record<string, unknown> | undefined
  const modelId = bag?.ollamaNumCtxModelId
  return isUniqueModelId(modelId) ? modelId : undefined
}
const ERROR_DESCRIPTION_COLOR = 'var(--muted-foreground)'
const ERROR_DETAIL_COLOR = 'var(--foreground-tertiary)'

interface Props {
  partId: string
  error: SerializedError | undefined
  message: MessageListItem
}

const ErrorBlock: React.FC<Props> = ({ partId, error, message }) => {
  return <MessageErrorInfo partId={partId} error={error} message={message} />
}

function getClaudeCodeExitMessage(error: Props['error'], t: TFunction): string | undefined {
  const exit = getClaudeCodeExitInfo(error)
  if (!exit) return undefined
  const { reference, exitCode, exitSignal } = exit
  if (exitCode !== undefined) return t('error.claude_code_exit.code', { code: exitCode, reference })
  if (exitSignal !== undefined) return t('error.claude_code_exit.signal', { signal: exitSignal, reference })
  return t('error.claude_code_exit.start', { reference })
}

const ErrorMessage: React.FC<{ error: Props['error']; category: ErrorCategory }> = ({ error, category }) => {
  const { t, i18n } = useTranslation()
  const { navigateToRoute } = useMessageListActions()

  if (getProviderAuthenticationFailure(error) || isUnattributedClaudeCodeExit(error)) return null
  const claudeCodeExitMessage = getClaudeCodeExitMessage(error, t)
  if (claudeCodeExitMessage !== undefined) return claudeCodeExitMessage

  const i18nKey = error && 'i18nKey' in error ? `error.${(error as Record<string, unknown>).i18nKey}` : ''
  const errorKey = `error.${error?.message}`
  const localModelFailure = getLocalModelResolutionFailure(error)
  const errorStatus =
    error && ('status' in error || 'statusCode' in error)
      ? ((error as Record<string, unknown>).status as number | undefined) ||
        ((error as Record<string, unknown>).statusCode as number | undefined)
      : undefined

  if (i18n.exists(i18nKey)) {
    if (i18nKey === 'error.ollama_context_memory') {
      const detail = providerErrorText(error)
      return detail ? detail : null
    }
    const providerId =
      error && 'providerId' in error ? ((error as Record<string, unknown>).providerId as string | undefined) : undefined
    if (providerId && typeof providerId === 'string') {
      return (
        <Trans
          i18nKey={i18nKey}
          values={{ provider: t(getProviderLabelKey(providerId)) }}
          components={{
            provider: navigateToRoute ? (
              <button
                type="button"
                className="cursor-pointer text-link hover:underline focus-visible:underline focus-visible:outline-none"
                onClick={(event) => {
                  event.stopPropagation()
                  void navigateToRoute({ path: '/settings/provider', query: { id: providerId } })
                }}
              />
            ) : (
              <span />
            )
          }}
        />
      )
    }
    // An app-owned detail key carries the localized "why" (e.g. which OCR path failed);
    // its values may embed a verbatim provider diagnostic.
    const detailKey = (error as Record<string, unknown> | undefined)?.detailI18nKey
    if (typeof detailKey === 'string' && detailKey) {
      const detailFullKey = `error.${detailKey}`
      if (i18n.exists(detailFullKey)) {
        const detailValues = (error as Record<string, unknown> | undefined)?.detailI18nValues as
          | Record<string, string>
          | undefined
        return (
          <span>
            {t(i18nKey)} {t(detailFullKey, detailValues)}
          </span>
        )
      }
    }
    return t(i18nKey)
  }

  if (i18n.exists(errorKey)) {
    return t(errorKey)
  }

  // The headline supplies either the missing model or configuration guidance; the raw local
  // resolution message adds no useful recovery detail.
  if (localModelFailure) return null

  if (
    typeof errorStatus === 'number' &&
    HTTP_ERROR_CODES.includes(errorStatus) &&
    !(errorStatus === 429 && category === 'quota')
  ) {
    return (
      <span>
        {t(getHttpMessageLabelKey(errorStatus.toString()))} {providerErrorText(error)}
      </span>
    )
  }

  return providerErrorText(error)
}

const MessageErrorInfo: React.FC<{
  partId: string
  error: Props['error']
  message: MessageListItem
}> = ({ partId, error, message }) => {
  const {
    diagnoseMessageError,
    removeMessageErrorPart,
    openErrorDetail,
    navigateErrorTarget,
    notifyError,
    notifyInfo,
    regenerateMessage,
    regenerateMessageUsingModel,
    renderLocalAgentUpgrade
  } = useMessageListActions()
  const { setTimeoutTimer } = useTimer()
  const { t, i18n } = useTranslation()
  const [dataCollectionEnabled] = usePreference('app.privacy.data_collection.enabled')
  const [aiSummary, setAiSummary] = useState('')
  const [diagnosisError, setDiagnosisError] = useState('')
  const [isDiagnosing, setIsDiagnosing] = useState(false)

  const errorMessage = error?.message ?? undefined
  const errorProviderId = (error as Record<string, unknown> | undefined)?.providerId as string | undefined
  const errorI18nKey = (error as Record<string, unknown> | undefined)?.i18nKey
  const claudeCodeExitCategory = getClaudeCodeExitCategory(error)
  const appOwnedErrorKey = typeof errorI18nKey === 'string' ? `error.${errorI18nKey}` : ''
  const hasAppOwnedI18nKey = appOwnedErrorKey !== '' && i18n.exists(appOwnedErrorKey)

  const authentication = getProviderAuthenticationFailure(error)
  const providerId = authentication?.providerId ?? getMessageListItemModel(message)?.provider ?? errorProviderId
  const classification = useMemo(() => classifyError(error, providerId), [error, providerId])
  const localModelFailure = useMemo(() => getLocalModelResolutionFailure(error), [error])
  const cloudPresentation = getCherryCloudErrorPresentation(error, providerId, classification.category)
  const cherryCloudQuotaRejection = cloudPresentation.quota
  const cherryCloudQuotaText = cherryCloudQuotaRejection ? cloudPresentation.text : ''
  // An app-owned i18nKey is the throwing code's own display text — prefer it over a
  // pattern-matched category heading, which can name the wrong subsystem entirely (an
  // OCR-fallback failure must not present as a chat-provider auth error). Keys that
  // interpolate <provider> still go through the classification branch: plain `t()`
  // would render the raw tags, and the provider branch needs the <Trans> link form.
  const localizedErrorMessage = useMemo(() => {
    if (cherryCloudQuotaRejection) return t('models.detail.quota_insufficient_for_request')
    if (errorI18nKey === 'ollama_context_memory' && i18n.exists('error.ollama_context_memory')) {
      const bag = error as Record<string, unknown> | undefined
      const trained = typeof bag?.ollamaTrainedNumCtx === 'number' ? bag.ollamaTrainedNumCtx : '—'
      const effective = typeof bag?.ollamaEffectiveNumCtx === 'number' ? bag.ollamaEffectiveNumCtx : '—'
      return t('error.ollama_context_memory', { trained, effective })
    }
    if (hasAppOwnedI18nKey && !providerId) return t(appOwnedErrorKey)
    if (localModelFailure) {
      const { providerId: failedProviderId, modelId } = localModelFailure
      if (modelId) {
        return t('error.diagnosis.model_unavailable', {
          model: failedProviderId ? `${failedProviderId}/${modelId}` : modelId
        })
      }
      if (failedProviderId) {
        const labelKey = getProviderLabelKey(failedProviderId, '')
        return t('error.diagnosis.provider_unavailable', {
          provider: labelKey ? t(labelKey) : failedProviderId
        })
      }
      return t('code.select_provider_model')
    }
    if (isUnattributedClaudeCodeExit(error)) return getClaudeCodeExitMessage(error, t)
    return t(classification.i18nKey, providerId ? { provider: t(getProviderLabelKey(providerId)) } : undefined)
  }, [
    appOwnedErrorKey,
    classification.i18nKey,
    error,
    errorI18nKey,
    cherryCloudQuotaRejection,
    hasAppOwnedI18nKey,
    i18n,
    localModelFailure,
    providerId,
    t
  ])

  const canDiagnose =
    dataCollectionEnabled &&
    claudeCodeExitCategory === undefined &&
    !hasAppOwnedI18nKey &&
    classification.category === 'unknown' &&
    !!errorMessage &&
    !!diagnoseMessageError

  const onDiagnose = async (event: React.MouseEvent) => {
    event.stopPropagation()
    if (!canDiagnose || !error || !diagnoseMessageError || isDiagnosing) return

    setIsDiagnosing(true)
    setAiSummary('')
    setDiagnosisError('')
    try {
      const result = await diagnoseMessageError({ message, partId, error, language: i18n.language })
      setAiSummary(typeof result === 'string' ? result : (result?.summary ?? ''))
    } catch (diagnosisFailure) {
      setDiagnosisError(
        diagnosisFailure instanceof Error ? diagnosisFailure.message : t('error.diagnosis.free_model_unavailable')
      )
    } finally {
      setIsDiagnosing(false)
    }
  }

  const onRemoveErrorPart = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      setTimeoutTimer(
        'onRemoveErrorPart',
        async () => {
          try {
            await removeMessageErrorPart?.({ messageId: message.id, partId })
          } catch (error) {
            logger.error('Failed to dismiss message error part:', error as Error, { messageId: message.id, partId })
            notifyError?.(formatErrorMessageWithPrefix(error, t('message.error.dismiss_failed')))
          }
        },
        350
      )
    },
    [message.id, notifyError, partId, removeMessageErrorPart, setTimeoutTimer, t]
  )

  const showErrorDetail = () => {
    void openErrorDetail?.({
      message,
      error,
      partId,
      localizedErrorMessage
    })
  }

  const onNavigate = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (classification.navTarget) {
      void navigateErrorTarget?.(classification.navTarget)
    }
  }

  const canOpenDetail = !!openErrorDetail
  const canRemoveErrorPart = !!removeMessageErrorPart
  const canNavigate = !!classification.navTarget && !!navigateErrorTarget && !cherryCloudQuotaRejection
  const modelForRetry = getMessageListItemModel(message)
  const ollamaRetryCurrentCtx = readOllamaRetryNumCtx(error)
  const ollamaRetryReducedCtx =
    ollamaRetryCurrentCtx != null ? suggestReducedOllamaNumCtx(ollamaRetryCurrentCtx) : undefined
  const canRecoverOllamaContext = Boolean(regenerateMessageUsingModel || regenerateMessage || notifyInfo)
  const canRetryOllamaContext =
    canRecoverOllamaContext &&
    errorI18nKey === 'ollama_context_memory' &&
    ollamaRetryCurrentCtx != null &&
    ollamaRetryReducedCtx != null &&
    ollamaRetryReducedCtx < ollamaRetryCurrentCtx

  const onRetryOllamaReducedContext = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      // The cap keys to the model that actually failed — a cross-model fallback's
      // OOM error carries its own model id, not the message's primary model.
      const uniqueModelId = readOllamaRetryModelId(error) ?? resolveUniqueModelId(message.modelId, modelForRetry)
      const current = readOllamaRetryNumCtx(error)
      if (!uniqueModelId || current == null) return
      const cap = suggestReducedOllamaNumCtx(current)
      if (cap >= current) return
      setTimeoutTimer(
        'retryOllamaReducedContext',
        async () => {
          try {
            await ipcApi.request('ai.ollama.set_num_ctx_cap', { uniqueModelId, numCtxCap: cap })
            if (regenerateMessageUsingModel) {
              await regenerateMessageUsingModel(message.id, uniqueModelId)
            } else if (regenerateMessage) {
              await regenerateMessage(message.id)
            } else {
              notifyInfo?.(t('error.ollama_context_retry_toast'))
              await removeMessageErrorPart?.({ messageId: message.id, partId })
            }
          } catch (retryError) {
            logger.error('Failed to retry with reduced Ollama context', retryError as Error, {
              messageId: message.id,
              partId
            })
            notifyError?.(formatErrorMessageWithPrefix(retryError, t('message.error.unknown')))
          }
        },
        0
      )
    },
    [
      error,
      message.id,
      message.modelId,
      modelForRetry,
      notifyError,
      notifyInfo,
      partId,
      regenerateMessage,
      regenerateMessageUsingModel,
      removeMessageErrorPart,
      setTimeoutTimer,
      t
    ]
  )

  return (
    <div
      className={cn(
        'group relative my-2 rounded-lg border border-border border-l-[3px] border-l-error-border bg-transparent px-3.5 py-3 text-[13px] transition-all duration-200',
        canOpenDetail && 'cursor-pointer'
      )}
      onClick={canOpenDetail ? showErrorDetail : undefined}>
      {/* Close button */}
      {canRemoveErrorPart && (
        <button
          type="button"
          className="absolute top-2 right-2 flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded border-none bg-transparent text-muted-foreground opacity-0 transition-all duration-150 group-hover:opacity-100 hover:bg-error/12 hover:text-error"
          onClick={onRemoveErrorPart}
          aria-label="close"
          title={t('common.close')}>
          <X size={14} />
        </button>
      )}

      {/* Header: icon + title */}
      <div className="mb-1.5 flex items-center gap-2">
        <div className="flex shrink-0 items-center justify-center text-error">
          <AlertTriangle size={15} className="lucide-custom" />
        </div>
        <div className="pr-5 font-medium text-[13px] leading-[1.4]">
          {(canDiagnose && aiSummary) || localizedErrorMessage}
        </div>
      </div>

      {/* Description */}
      <div
        className="ml-5.75 line-clamp-3 text-xs leading-normal [overflow-wrap:anywhere] [&_a]:text-link"
        style={{ color: ERROR_DESCRIPTION_COLOR }}>
        {cherryCloudQuotaText || <ErrorMessage error={error} category={classification.category} />}
      </div>

      {canDiagnose && diagnosisError && (
        <p role="status" className="mt-2 ml-5.75 text-xs text-muted-foreground">
          {diagnosisError}
        </p>
      )}

      {/* Footer */}
      <div className="mt-2.5 ml-5.75 flex flex-wrap items-center gap-2">
        {classification.i18nKey === 'error.diagnosis.codex_model_unsupported' && renderLocalAgentUpgrade?.()}
        {canRetryOllamaContext && (
          <Button
            size="sm"
            type="button"
            variant="outline"
            className="rounded-[5px] text-muted-foreground hover:border-border-strong hover:bg-accent hover:text-foreground"
            onClick={onRetryOllamaReducedContext}>
            {t('error.ollama_context_retry')}
          </Button>
        )}
        {canDiagnose && (
          <Button size="sm" type="button" variant="outline" disabled={isDiagnosing} onClick={onDiagnose}>
            {t(isDiagnosing ? 'error.diagnosis.ai_loading' : 'error.diagnosis.ai_button')}
          </Button>
        )}
        {canNavigate && (
          <Button
            size="sm"
            type="button"
            variant="outline"
            className="rounded-[5px] text-muted-foreground hover:border-border-strong hover:bg-accent hover:text-foreground"
            onClick={onNavigate}>
            {t('error.diagnosis.go_to_settings')}
          </Button>
        )}
        {canOpenDetail && (
          <div
            className="ml-auto inline-flex items-center gap-0.5 text-xs transition-colors duration-150 group-hover:text-foreground"
            style={{ color: ERROR_DETAIL_COLOR }}>
            {t('common.detail')}
            <ChevronRight size={14} />
          </div>
        )}
      </div>
    </div>
  )
}

export default React.memo(ErrorBlock)
