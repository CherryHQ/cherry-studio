import type { TFunction } from 'i18next'
import { AlertTriangle, ChevronRight, RefreshCw, RotateCcw, X } from 'lucide-react'
import React, { useCallback, useMemo, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { executionFailureSchema } from '@cherrystudio/remote-protocol/failure'
import { Button } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useProviderDisplayName } from '@renderer/hooks/useProvider'
import { useTimer } from '@renderer/hooks/useTimer'
import { getHttpMessageLabelKey, getProviderLabelKey } from '@renderer/i18n/label'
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
  isUnattributedClaudeCodeExit,
  isUpstreamGatewayRejection
} from '@renderer/utils/errorClassifier'
import { isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { isIncompleteMaxOutputTokensError, parseInsufficientCreditMaxTokens } from '@shared/utils/errorCategory'

import { useMessageListActions } from '../MessageListProvider'
import type { MessageListItem } from '../types'
import { getMessageListItemModel, isInPlaceRetryableAssistantMessage } from '../utils/messageListItem'
import { useMessageParts } from './MessagePartsContext'

const logger = loggerService.withContext('ErrorBlock')
const HTTP_ERROR_CODES = [400, 401, 402, 403, 404, 413, 429, 500, 502, 503, 504]
const HTTP_400_CONFLICTING_CATEGORIES: ReadonlySet<ErrorCategory> = new Set([
  'auth',
  'content',
  'context_length',
  'quota',
  'rate_limit'
])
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
  const { reference, exitCode, exitSignal, exitStatusName } = exit
  if (exitCode !== undefined) {
    const code = exitStatusName ? `${exitCode} (${exitStatusName})` : exitCode
    return t('error.claude_code_exit.code', { code, reference })
  }
  if (exitSignal !== undefined) return t('error.claude_code_exit.signal', { signal: exitSignal, reference })
  return t('error.claude_code_exit.start', { reference })
}

const ErrorMessage: React.FC<{
  error: Props['error']
  category: ErrorCategory
  providerId?: string
  headingUsesAppOwnedKey?: boolean
  diagnosisKey: string
}> = ({ error, category, providerId, headingUsesAppOwnedKey, diagnosisKey }) => {
  const { t, i18n } = useTranslation()
  const { navigateToRoute } = useMessageListActions()
  // Custom providers have no built-in label, so fall back to the id only when settings have no name.
  const providerDisplayName = useProviderDisplayName(providerId)

  if (getProviderAuthenticationFailure(error) || isUnattributedClaudeCodeExit(error)) return null
  const claudeCodeExitMessage = getClaudeCodeExitMessage(error, t)
  if (claudeCodeExitMessage !== undefined) return claudeCodeExitMessage

  const i18nKey = error && 'i18nKey' in error ? `error.${(error as Record<string, unknown>).i18nKey}` : ''
  const errorKey = `error.${error?.message}`
  const localModelFailure = getLocalModelResolutionFailure(error)
  const outerStatus =
    error && ('status' in error || 'statusCode' in error)
      ? ((error as Record<string, unknown>).status as number | undefined) ||
        ((error as Record<string, unknown>).statusCode as number | undefined)
      : undefined
  // Older saved error parts keep the HTTP status only in the validated execution failure.
  const storedFailure = error ? executionFailureSchema.safeParse(error.executionFailure) : undefined
  // A retry error carries no status of its own: the terminal attempt's status is the one that applies.
  const retryRecord = error as Record<string, unknown> | undefined
  const retryAttempts = Array.isArray(retryRecord?.errors) ? (retryRecord.errors as unknown[]) : []
  const terminalAttempt = retryRecord?.lastError ?? retryAttempts[retryAttempts.length - 1]
  const terminalStatus =
    typeof terminalAttempt === 'object' && terminalAttempt !== null
      ? ((terminalAttempt as Record<string, unknown>).statusCode as number | undefined)
      : undefined
  const errorStatus =
    outerStatus ??
    (storedFailure?.success ? storedFailure.data.failure.context?.statusCode : undefined) ??
    (typeof terminalStatus === 'number' ? terminalStatus : undefined)

  if (i18n.exists(i18nKey)) {
    const detailKey = (error as Record<string, unknown> | undefined)?.detailI18nKey
    const detailFullKey = typeof detailKey === 'string' && detailKey ? `error.${detailKey}` : ''
    const hasDetailKey = detailFullKey !== '' && i18n.exists(detailFullKey)
    const detailValues = hasDetailKey
      ? ((error as Record<string, unknown> | undefined)?.detailI18nValues as Record<string, string> | undefined)
      : undefined

    // When the heading already displays `t(i18nKey)`, avoid repeating it in the body;
    // only render the supplementary detail line if present.
    if (headingUsesAppOwnedKey) {
      return hasDetailKey ? t(detailFullKey, detailValues) : null
    }

    if (providerId && (error?.providerId || t(i18nKey).includes('<provider>'))) {
      const providerLabel = providerDisplayName || t(getProviderLabelKey(providerId))
      // Trans parses interpolated text as markup, so a name like `Backup <strong>QA</strong>` would
      // render as elements. An empty value plus element children keeps the configured name literal.
      const providerLabelNode = <React.Fragment key="provider-name">{providerLabel}</React.Fragment>
      return (
        <Trans
          i18nKey={i18nKey}
          values={{ provider: '' }}
          components={{
            provider:
              navigateToRoute && !isManagedCherryProviderId(providerId) ? (
                <button
                  type="button"
                  className="cursor-pointer text-link hover:underline focus-visible:underline focus-visible:outline-hidden"
                  onClick={(event) => {
                    event.stopPropagation()
                    void navigateToRoute({ path: '/settings/provider', query: { id: providerId } })
                  }}>
                  {[providerLabelNode]}
                </button>
              ) : (
                <span>{[providerLabelNode]}</span>
              )
          }}
        />
      )
    }
    // An app-owned detail key carries the localized "why" (e.g. which OCR path failed);
    // its values may embed a verbatim provider diagnostic.
    if (hasDetailKey) {
      return (
        <span>
          {t(i18nKey)} {t(detailFullKey, detailValues)}
        </span>
      )
    }
    return t(i18nKey)
  }

  if (i18n.exists(errorKey)) {
    return t(errorKey)
  }

  // The headline supplies either the missing model or configuration guidance; the raw local
  // resolution message adds no useful recovery detail.
  if (localModelFailure) return null

  // Skip generic HTTP advice that conflicts with the provider diagnosis.
  if (
    typeof errorStatus === 'number' &&
    HTTP_ERROR_CODES.includes(errorStatus) &&
    !isUpstreamGatewayRejection(error) &&
    !(errorStatus === 429 && category === 'quota') &&
    !(errorStatus === 400 && HTTP_400_CONFLICTING_CATEGORIES.has(category)) &&
    !(errorStatus === 400 && diagnosisKey === 'error.diagnosis.image_count_limit')
  ) {
    const providerMessage = providerErrorText(error)
    return (
      <span>
        {t(getHttpMessageLabelKey(errorStatus.toString()))}
        {providerMessage ? ` ${providerMessage}` : ''}
      </span>
    )
  }

  return providerErrorText(error) || t('error.unknown')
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
    renderLocalAgentUpgrade,
    renderCompactionRecoveryActions,
    regenerateMessage,
    retryFailedMessage
  } = useMessageListActions()
  const messageParts = useMessageParts(message.id)
  const { setTimeoutTimer } = useTimer()
  const { t, i18n } = useTranslation()
  const [dataCollectionEnabled] = usePreference('app.privacy.data_collection.enabled')
  const [aiSummary, setAiSummary] = useState('')
  const [diagnosisError, setDiagnosisError] = useState('')
  const [isDiagnosing, setIsDiagnosing] = useState(false)
  const [isDispatching, setIsDispatching] = useState(false)

  const errorMessage = error?.message ?? undefined
  const rawErrorProviderId = error?.providerId
  const errorProviderId = typeof rawErrorProviderId === 'string' && rawErrorProviderId ? rawErrorProviderId : undefined
  const errorI18nKey = (error as Record<string, unknown> | undefined)?.i18nKey
  const claudeCodeExitCategory = getClaudeCodeExitCategory(error)
  const isOutputTruncation =
    errorI18nKey === 'output_token_limit_reached' ||
    (!errorI18nKey &&
      (errorMessage === 'Durable response ended: length' ||
        (isAgentSessionTopic(message.topicId) && isIncompleteMaxOutputTokensError(error))))
  // A durable submission only lands here with `stop` when the message ended
  // while a tool call was still open (#27765): the producer classifies it as
  // `no-final-answer` precisely because the final answer never came. The raw
  // string is an internal detail — show the actionable retry heading instead.
  const isToolCallStreamEnded = !errorI18nKey && errorMessage === 'Durable response ended: stop'
  const appOwnedErrorKey = isOutputTruncation
    ? 'error.output_token_limit_reached'
    : isToolCallStreamEnded
      ? 'error.stream_ended_before_tool_completed'
      : typeof errorI18nKey === 'string'
        ? `error.${errorI18nKey}`
        : ''
  const hasAppOwnedI18nKey = appOwnedErrorKey !== '' && i18n.exists(appOwnedErrorKey)
  const useAppOwnedHeading =
    hasAppOwnedI18nKey &&
    (isOutputTruncation || isToolCallStreamEnded || (!errorProviderId && !t(appOwnedErrorKey).includes('<provider>')))

  const authentication = getProviderAuthenticationFailure(error)
  const executionFailure = error?.executionFailure as { failure?: { context?: { providerId?: unknown } } } | undefined
  const failureProviderId = executionFailure?.failure?.context?.providerId
  const attributedFailureProviderId =
    typeof failureProviderId === 'string' && failureProviderId && !failureProviderId.startsWith('runtime:')
      ? failureProviderId
      : undefined
  const providerId =
    authentication?.providerId ??
    errorProviderId ??
    getMessageListItemModel(message)?.provider ??
    attributedFailureProviderId
  // A custom provider id is not a translation key; its configured name comes from settings.
  const providerDisplayName = useProviderDisplayName(providerId)
  const classification = useMemo(() => classifyError(error, providerId), [error, providerId])
  // A numbered 402 names the affordable budget, unlike a bare exhausted-quota
  // rejection; surface both numbers in the heading instead of the generic text.
  const creditReservation = useMemo(() => {
    if (classification.category !== 'quota') return undefined
    const bag = error as Record<string, unknown> | undefined
    const responseBodyText = typeof bag?.responseBody === 'string' ? bag.responseBody : ''
    let dataText = ''
    if (bag?.data !== undefined && bag.data !== null) {
      try {
        dataText = typeof bag.data === 'string' ? bag.data : JSON.stringify(bag.data)
      } catch {
        // Ignore non-serializable provider data.
      }
    }
    return parseInsufficientCreditMaxTokens([errorMessage ?? '', responseBodyText, dataText].filter(Boolean).join('\n'))
  }, [classification.category, error, errorMessage])
  const localModelFailure = useMemo(() => getLocalModelResolutionFailure(error), [error])
  const cloudPresentation = getCherryCloudErrorPresentation(error, providerId, classification.category)
  const cherryCloudQuotaRejection = cloudPresentation.quota
  const cherryCloudQuotaText = cherryCloudQuotaRejection ? cloudPresentation.text : ''
  // An app-owned i18nKey is the throwing code's own display text — prefer it over a
  // pattern-matched category heading even on a message that carries a model providerId
  // (e.g. local durable storage failures during a Work turn). Keys that carry an explicit
  // error.providerId or interpolate <provider> still go through the classification / <Trans>
  // branch so plain `t()` never renders raw tags and the provider link remains available.
  const localizedErrorMessage = useMemo(() => {
    if (cherryCloudQuotaRejection) return t('models.detail.quota_insufficient_for_request')
    if (useAppOwnedHeading) return t(appOwnedErrorKey)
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
    if (creditReservation) {
      return t('error.diagnosis.quota_insufficient_credit_max_tokens', {
        requested: String(creditReservation.requested),
        affordable: String(creditReservation.affordable)
      })
    }
    if (!providerId) return t(classification.i18nKey)
    const labelKey = getProviderLabelKey(providerId, '')
    return t(classification.i18nKey, {
      provider: providerDisplayName || (labelKey ? t(labelKey) : providerId)
    })
  }, [
    cherryCloudQuotaRejection,
    useAppOwnedHeading,
    appOwnedErrorKey,
    classification.i18nKey,
    creditReservation,
    error,
    localModelFailure,
    providerDisplayName,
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

  const canRetry = isInPlaceRetryableAssistantMessage(message, messageParts) && !!retryFailedMessage
  // A failed reply that cannot retry in place safely (partial output, no persisted model) keeps a
  // visible action on retry-capable surfaces: ordinary regenerate with the composer model, which
  // preserves the failed reply as a sibling instead of resetting it. Other surfaces are unchanged.
  const canRegenerate =
    !canRetry &&
    !!retryFailedMessage &&
    !!regenerateMessage &&
    message.role === 'assistant' &&
    message.status === 'error'

  const onRetry = async (event: React.MouseEvent) => {
    event.stopPropagation()
    if (!canRetry || isDispatching) return
    setIsDispatching(true)
    try {
      await retryFailedMessage(message.id)
    } catch (error) {
      logger.error('Failed to retry message:', error as Error, { messageId: message.id })
      notifyError?.(formatErrorMessageWithPrefix(error, t('message.error.unknown')))
    } finally {
      setIsDispatching(false)
    }
  }

  const onRegenerate = async (event: React.MouseEvent) => {
    event.stopPropagation()
    if (!canRegenerate || isDispatching) return
    setIsDispatching(true)
    try {
      await regenerateMessage(message.id)
    } catch (error) {
      logger.error('Failed to regenerate message:', error as Error, { messageId: message.id })
      notifyError?.(formatErrorMessageWithPrefix(error, t('message.error.unknown')))
    } finally {
      setIsDispatching(false)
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
  const canNavigate =
    !useAppOwnedHeading && !!classification.navTarget && !!navigateErrorTarget && !cherryCloudQuotaRejection

  return (
    <div
      className={cn(
        'group relative my-2 rounded-lg border border-l-[3px] border-border border-l-error-border bg-transparent px-3.5 py-3 text-[13px] transition-colors duration-200',
        canOpenDetail && 'cursor-pointer'
      )}
      onClick={canOpenDetail ? showErrorDetail : undefined}>
      {/* Close button */}
      {canRemoveErrorPart && (
        <button
          type="button"
          className="absolute top-2 right-2 flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded border-none bg-transparent text-muted-foreground opacity-0 transition-[color,background-color,opacity] duration-150 group-hover:opacity-100 hover:bg-error/12 hover:text-error focus-visible:opacity-100"
          onClick={onRemoveErrorPart}
          aria-label={t('common.close')}>
          <X size={14} />
        </button>
      )}

      {/* Header: icon + title */}
      <div className="mb-1.5 flex items-center gap-2">
        <div className="flex shrink-0 items-center justify-center text-error">
          <AlertTriangle size={15} className="lucide-custom" />
        </div>
        <div className="pr-5 text-[13px] leading-[1.4] font-medium">
          {(canDiagnose && aiSummary) || localizedErrorMessage}
        </div>
      </div>

      {/* Description */}
      {!(isOutputTruncation && hasAppOwnedI18nKey) && !(isToolCallStreamEnded && hasAppOwnedI18nKey) && (
        <div
          className="ml-5.75 line-clamp-3 text-xs leading-normal [overflow-wrap:anywhere] [&_a]:text-link"
          style={{ color: ERROR_DESCRIPTION_COLOR }}>
          {cherryCloudQuotaText || (
            <ErrorMessage
              error={error}
              providerId={providerId}
              category={classification.category}
              diagnosisKey={classification.i18nKey}
              headingUsesAppOwnedKey={useAppOwnedHeading}
            />
          )}
        </div>
      )}

      {canDiagnose && diagnosisError && (
        <p role="status" className="mt-2 ml-5.75 text-xs text-muted-foreground">
          {diagnosisError}
        </p>
      )}

      {/* Footer */}
      <div className="mt-2.5 ml-5.75 flex flex-wrap items-center gap-2">
        {classification.i18nKey === 'error.diagnosis.codex_model_unsupported' && renderLocalAgentUpgrade?.()}
        {canRetry && (
          <Button size="sm" type="button" variant="outline" disabled={isDispatching} onClick={onRetry}>
            <RotateCcw className="size-3.5" />
            {t('common.retry')}
          </Button>
        )}
        {canRegenerate && (
          <Button size="sm" type="button" variant="outline" disabled={isDispatching} onClick={onRegenerate}>
            <RefreshCw className="size-3.5" />
            {t('common.regenerate')}
          </Button>
        )}
        {classification.i18nKey === 'error.diagnosis.compaction_content_filtered' &&
          renderCompactionRecoveryActions?.(message)}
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
