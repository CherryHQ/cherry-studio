import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'
import React, { useCallback, useMemo, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ErrorNotice, type ErrorNoticeAction } from '@renderer/components/ErrorNotice'
import { useProviderDisplayName } from '@renderer/hooks/useProvider'
import { useTimer } from '@renderer/hooks/useTimer'
import { getProviderLabelKey } from '@renderer/i18n/label'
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
  isClaudeCodeNotLoggedIn,
  isUnattributedClaudeCodeExit
} from '@renderer/utils/errorClassifier'
import { isLikelyInLanguage } from '@renderer/utils/errorLanguage'
import { isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { isIncompleteMaxOutputTokensError, parseInsufficientCreditMaxTokens } from '@shared/utils/errorCategory'

import { useMessageListActions } from '../MessageListProvider'
import type { MessageListItem } from '../types'
import { getMessageAttemptKey, getMessageListItemModel } from '../utils/messageListItem'

const logger = loggerService.withContext('ErrorBlock')

/** Short conclusion + one-sentence cause/next step; `unknown` has no fixed info (AI diagnosis or raw text). */
const NOTICE_KEYS: Record<ErrorCategory, { readonly title: string; readonly info?: string }> = {
  auth: { title: 'error.notice.auth.title', info: 'error.notice.auth.info' },
  bad_request: { title: 'error.notice.bad_request.title', info: 'error.notice.bad_request.info' },
  permission: { title: 'error.notice.permission.title', info: 'error.notice.permission.info' },
  region: { title: 'error.notice.region.title', info: 'error.notice.region.info' },
  model: { title: 'error.notice.model.title', info: 'error.notice.model.info' },
  quota: { title: 'error.notice.quota.title', info: 'error.notice.quota.info' },
  rate_limit: { title: 'error.notice.rate_limit.title', info: 'error.notice.rate_limit.info' },
  context_length: { title: 'error.notice.context_length.title', info: 'error.notice.context_length.info' },
  payload: { title: 'error.notice.payload.title', info: 'error.notice.payload.info' },
  prefill_memory: { title: 'settings.doctor.error_category.prefill_memory', info: 'error.diagnosis.prefill_memory' },
  network: { title: 'error.notice.network.title', info: 'error.notice.network.info' },
  proxy: { title: 'error.notice.proxy.title', info: 'error.notice.proxy.info' },
  stream: { title: 'error.notice.stream.title', info: 'error.notice.stream.info' },
  content: { title: 'error.notice.content.title', info: 'error.notice.content.info' },
  server: { title: 'error.notice.server.title', info: 'error.notice.server.info' },
  deprecated: { title: 'error.notice.deprecated.title', info: 'error.notice.deprecated.info' },
  knowledge: { title: 'error.diagnosis.knowledge', info: 'error.notice.knowledge.info' },
  ocr: { title: 'error.notice.ocr.title', info: 'error.notice.ocr.info' },
  mcp: { title: 'error.notice.mcp.title', info: 'error.notice.mcp.info' },
  parse: { title: 'error.notice.parse.title', info: 'error.notice.parse.info' },
  // The diagnosis already says what failed and to retry or restart.
  dsh: { title: 'error.diagnosis.dsh' },
  unknown: { title: 'error.diagnosis.unknown' }
}
const CODEX_MODEL_UNSUPPORTED_KEY = 'error.diagnosis.codex_model_unsupported'
const RETRY_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>(['server', 'stream', 'parse'])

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

/** Built-in providers show their localized label; a custom one shows the name the user gave it while it exists. */
function useProviderLabel(providerId: string | undefined): string {
  const { t } = useTranslation()
  const displayName = useProviderDisplayName(providerId)
  const labelKey = providerId ? getProviderLabelKey(providerId, '') : ''
  return labelKey ? t(labelKey) : displayName || t('error.notice.provider_fallback')
}

/** An app-owned key interpolating `<provider>` renders the provider name as a settings link. */
const ProviderLinkedErrorText: React.FC<{ i18nKey: string; providerId: string }> = ({ i18nKey, providerId }) => {
  const { navigateToRoute } = useMessageListActions()
  const providerName = useProviderLabel(providerId)
  // Trans parses interpolated text as markup, so a name like `Backup <strong>QA</strong>` would
  // render as elements. An empty value plus element children keeps the configured name literal.
  const providerLabelNode = <React.Fragment key="provider-name">{providerName}</React.Fragment>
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
    regenerateMessage,
    renderLocalAgentUpgrade,
    renderCompactionRecoveryActions
  } = useMessageListActions()
  const { setTimeoutTimer } = useTimer()
  const { t, i18n } = useTranslation()
  const [dataCollectionEnabled] = usePreference('app.privacy.data_collection.enabled')
  const [diagnosis, setDiagnosis] = useState<
    { readonly fault: string; readonly status: 'loading' | 'done' | 'failed'; readonly text: string } | undefined
  >(undefined)

  const errorBag = error as Record<string, unknown> | undefined
  const errorMessage = error?.message ?? undefined
  const errorProviderId =
    typeof errorBag?.providerId === 'string' && errorBag.providerId ? errorBag.providerId : undefined
  const errorI18nKey = errorBag?.i18nKey
  const claudeCodeExitCategory = getClaudeCodeExitCategory(error)
  const claudeCodeExitMessage = getClaudeCodeExitMessage(error, t)
  const unattributedClaudeCodeExit = isUnattributedClaudeCodeExit(error)
  const claudeCodeLogin = isClaudeCodeNotLoggedIn(error)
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
  // A key that names an explicit provider or interpolates <provider> stays in the info (link form).
  const useAppOwnedHeading =
    hasAppOwnedI18nKey &&
    (isOutputTruncation || isToolCallStreamEnded || (!errorProviderId && !t(appOwnedErrorKey).includes('<provider>')))
  const messageErrorKey = errorMessage ? `error.${errorMessage}` : ''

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
  const classification = useMemo(() => classifyError(error, providerId), [error, providerId])
  // A numbered 402 names the affordable budget, unlike a bare exhausted-quota rejection.
  const creditReservation = useMemo(() => {
    if (classification.category !== 'quota') return undefined
    const responseBodyText = typeof errorBag?.responseBody === 'string' ? errorBag.responseBody : ''
    let dataText = ''
    if (errorBag?.data !== undefined && errorBag.data !== null) {
      try {
        dataText = typeof errorBag.data === 'string' ? errorBag.data : JSON.stringify(errorBag.data)
      } catch {
        // Ignore non-serializable provider data.
      }
    }
    return parseInsufficientCreditMaxTokens([errorMessage ?? '', responseBodyText, dataText].filter(Boolean).join('\n'))
  }, [classification.category, errorBag, errorMessage])
  const providerName = useProviderLabel(providerId)
  const category = classification.category
  const localModelFailure = useMemo(() => getLocalModelResolutionFailure(error), [error])
  const cloudPresentation = getCherryCloudErrorPresentation(error, providerId, category)
  const cherryCloudQuotaRejection = cloudPresentation.quota

  // An app-owned i18nKey is the throwing code's own conclusion — prefer it over a pattern-matched
  // category, which can name the wrong subsystem. `<provider>` keys stay as the info (link form).
  const title = cherryCloudQuotaRejection
    ? t('models.detail.quota_insufficient_for_request')
    : claudeCodeLogin
      ? t('error.notice.claude_code_login.title')
      : authentication
        ? // The sign-in sentence names the provider and the fix; the auth category would blame an API key.
          t(classification.i18nKey, { provider: providerName })
        : useAppOwnedHeading
          ? t(appOwnedErrorKey)
          : localModelFailure
            ? t(NOTICE_KEYS.model.title)
            : unattributedClaudeCodeExit && claudeCodeExitMessage
              ? claudeCodeExitMessage
              : creditReservation
                ? t('error.diagnosis.quota_insufficient_credit_max_tokens', {
                    requested: String(creditReservation.requested),
                    affordable: String(creditReservation.affordable)
                  })
                : t(NOTICE_KEYS[category].title)

  const diagnosisFault = [
    message.id,
    partId,
    getMessageAttemptKey(message, error?.traceAttemptId),
    error?.name ?? '',
    errorMessage ?? '',
    i18n.language
  ].join('\0')
  const canDiagnose =
    !!dataCollectionEnabled &&
    claudeCodeExitCategory === undefined &&
    !localModelFailure &&
    !hasAppOwnedI18nKey &&
    category === 'unknown' &&
    !!errorMessage &&
    !!error &&
    !!diagnoseMessageError
  // A new occurrence or UI language drops the previous answer; turning data collection off hides it.
  const currentDiagnosis = canDiagnose && diagnosis?.fault === diagnosisFault ? diagnosis : undefined
  const isDiagnosing = currentDiagnosis?.status === 'loading'

  const onDiagnose = async () => {
    if (!canDiagnose || !error || !diagnoseMessageError || isDiagnosing) return
    const fault = diagnosisFault
    const settle = (status: 'done' | 'failed', text: string) =>
      setDiagnosis((previous) => (previous?.fault === fault ? { fault, status, text } : previous))
    setDiagnosis({ fault, status: 'loading', text: '' })
    try {
      const result = await diagnoseMessageError({ message, partId, error, language: i18n.language })
      settle('done', typeof result === 'string' ? result : (result?.summary ?? ''))
    } catch (diagnosisFailure) {
      settle(
        'failed',
        diagnosisFailure instanceof Error ? diagnosisFailure.message : t('error.diagnosis.free_model_unavailable')
      )
    }
  }

  const info = ((): ReactNode => {
    if (cherryCloudQuotaRejection) return cloudPresentation.text
    // An unattributed exit already names its status and reference in the title.
    if (unattributedClaudeCodeExit) return undefined
    if (claudeCodeExitMessage) return claudeCodeExitMessage
    if (claudeCodeLogin) return t('error.notice.claude_code_login.info')
    if (authentication) return undefined
    if (hasAppOwnedI18nKey) {
      // The output cutoff and open-tool-call headings already say what happened and how to recover.
      if (isOutputTruncation || isToolCallStreamEnded) return undefined
      const linkedProviderId = useAppOwnedHeading ? undefined : (errorProviderId ?? providerId)
      if (linkedProviderId) {
        return <ProviderLinkedErrorText i18nKey={appOwnedErrorKey} providerId={linkedProviderId} />
      }
      // The detail key carries the localized "why" (e.g. which OCR path failed).
      const detailKey = typeof errorBag?.detailI18nKey === 'string' ? `error.${errorBag.detailI18nKey}` : ''
      return detailKey && i18n.exists(detailKey)
        ? t(detailKey, errorBag?.detailI18nValues as Record<string, string> | undefined)
        : undefined
    }
    if (messageErrorKey && i18n.exists(messageErrorKey)) return t(messageErrorKey)
    if (localModelFailure) {
      const { providerId: failedProviderId, modelId } = localModelFailure
      if (modelId) {
        return t('error.diagnosis.model_unavailable', {
          model: failedProviderId ? `${failedProviderId}/${modelId}` : modelId
        })
      }
      if (failedProviderId) {
        const labelKey = getProviderLabelKey(failedProviderId, '')
        return t('error.diagnosis.provider_unavailable', { provider: labelKey ? t(labelKey) : failedProviderId })
      }
      return t('code.select_provider_model')
    }
    // A specific diagnosis (e.g. a local agent that needs sign-in) is more precise than the category info.
    if (classification.i18nKey !== `error.diagnosis.${category}` && i18n.exists(classification.i18nKey)) {
      return t(classification.i18nKey, { provider: providerName })
    }
    const infoKey = NOTICE_KEYS[category].info
    if (infoKey) {
      return t(infoKey, { provider: providerName })
    }
    if (currentDiagnosis?.status === 'done' && currentDiagnosis.text) return currentDiagnosis.text
    if (currentDiagnosis?.status === 'failed') return <span role="status">{currentDiagnosis.text}</span>
    const original = providerErrorText(error)
    return original && !isLikelyInLanguage(original, i18n.language)
      ? t('error.notice.unknown.original', { message: original })
      : original
  })()

  const onRemoveErrorPart = useCallback(() => {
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
  }, [message.id, notifyError, partId, removeMessageErrorPart, setTimeoutTimer, t])

  const showErrorDetail = () => {
    void openErrorDetail?.({
      message,
      error,
      partId,
      localizedErrorMessage: title
    })
  }

  const retry = async () => {
    try {
      await regenerateMessage?.(message.id)
    } catch (error) {
      logger.error('Failed to retry message from its error card:', error as Error, { messageId: message.id })
      notifyError?.(formatErrorMessageWithPrefix(error, t('common.error')))
    }
  }

  const navTarget = cherryCloudQuotaRejection || useAppOwnedHeading ? null : classification.navTarget
  const canRetry = !!regenerateMessage && RETRY_CATEGORIES.has(category) && message.status !== 'pending'
  let action: ErrorNoticeAction | undefined
  if (navTarget && navigateErrorTarget) {
    action = {
      label: claudeCodeLogin ? t('error.notice.claude_code_login.action') : t('error.diagnosis.go_to_settings'),
      onClick: () => void navigateErrorTarget(navTarget)
    }
  } else if (canRetry) {
    action = { label: t('common.retry'), onClick: () => void retry() }
  } else if (canDiagnose) {
    action = {
      label: t(isDiagnosing ? 'error.diagnosis.ai_loading' : 'error.diagnosis.ai_button'),
      disabled: isDiagnosing,
      onClick: () => void onDiagnose()
    }
  }

  return (
    <ErrorNotice
      className="my-2"
      role="group"
      title={title}
      info={info}
      wrapInfo={currentDiagnosis?.status === 'failed'}
      action={action}
      extra={
        classification.i18nKey === CODEX_MODEL_UNSUPPORTED_KEY
          ? renderLocalAgentUpgrade?.()
          : classification.i18nKey === 'error.diagnosis.compaction_content_filtered'
            ? renderCompactionRecoveryActions?.(message)
            : undefined
      }
      onOpenDetail={openErrorDetail ? showErrorDetail : undefined}
      onDismiss={removeMessageErrorPart ? onRemoveErrorPart : undefined}
    />
  )
}

export default React.memo(ErrorBlock)
