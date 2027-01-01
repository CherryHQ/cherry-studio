import { getToastUtilities, type ToastLabels } from '@cherrystudio/ui'
import { getProviderLabelKey } from '@renderer/i18n/label'
import i18n from '@renderer/i18n/resolver'
import type { SerializedError } from '@renderer/types/error'
import { getCherryCloudErrorPresentation } from '@renderer/utils/cherryCloudErrorPresentation'
import { isAbortError } from '@renderer/utils/error'
import { classifyError, type ErrorCategory, getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import {
  type ErrorToastAction,
  type ErrorToastPresentation,
  errorToastPresentations,
  LocalizedToastError,
  serializeToastError
} from '@renderer/utils/errorToast'
import type { Provider } from '@shared/data/types/provider'

import { openRoute, openSettingsTab } from './mainWindowNavigation'
import { openExternalWebsite } from './website'

/**
 * services/toast — the notification track: non-blocking, auto-dismissing, no return
 * value. Reach for a toast to tell the user something happened. If you need them to
 * acknowledge before anything continues, that is a dialog — use services/popup
 * (confirm) instead; toasts never take focus and are easy to miss.
 *
 * Labels are supplied as a getter so every toast resolves the current language at
 * fire time (see @cherrystudio/ui ToastLabelsInput). Every toast renders in the one
 * shared `defaultToastStore`, drained by each window's <ToastHost/>.
 */
const resolveToastLabels = (): Partial<ToastLabels> => ({
  close: i18n.t('common.close'),
  error: i18n.t('common.error'),
  errorDescription: i18n.t('error.unknown'),
  loading: i18n.t('common.loading'),
  success: i18n.t('common.success')
})

const notifications = getToastUtilities(resolveToastLabels)

export interface ErrorToastContext {
  key?: string
  /**
   * Names the failed operation; the localized diagnosis then becomes the description. Without it, an
   * unclassified error is titled generically and its raw text stays in details.
   */
  title?: string
  category?: ErrorCategory
  provider?: Pick<Provider, 'id' | 'name' | 'websites'>
  modelName?: string
  mcpServer?: { id: string; name: string }
  retryAfterSeconds?: number
  actions?: Partial<Record<ErrorToastAction, () => void | boolean | Promise<void | boolean>>>
  isCurrent?: () => boolean
}

/** The provider a sign-in prompt names; the error can name another one than the caller's context. */
function signInProviderName(error: SerializedError, provider: ErrorToastContext['provider']): string | undefined {
  const providerId = getProviderAuthenticationFailure(error)?.providerId
  if (!providerId || providerId === provider?.id) return provider?.name
  const labelKey = getProviderLabelKey(providerId, '')
  return labelKey ? i18n.t(labelKey) : providerId
}

function errorFromException(error: unknown, context: ErrorToastContext = {}): string {
  if (error instanceof LocalizedToastError) return errorFromException(error.cause, { ...context, title: error.message })
  const serialized = serializeToastError(error)
  const classification = classifyError(serialized, context.provider?.id)
  const category = context.category ?? classification.category
  const provider = context.provider
  const cloudPresentation = getCherryCloudErrorPresentation(serialized, provider?.id, category)
  const planQuota = cloudPresentation.quota
  const outputLimit = serialized.i18nKey === 'output_token_limit_reached'
  const presentation: ErrorToastPresentation =
    planQuota || outputLimit ? { type: 'warning' } : errorToastPresentations[category]
  const opensAccountSettings = classification.navTarget === '/settings/profile'
  const configureLabelKey = opensAccountSettings ? 'toast.error.account' : 'toast.error.configure'
  const configure = provider
    ? () =>
        openSettingsTab(
          opensAccountSettings ? '/settings/profile' : `/settings/provider?id=${encodeURIComponent(provider.id)}`
        )
    : undefined
  const billing = provider?.websites?.billing
  const actions = {
    configure,
    billing: billing ? () => openExternalWebsite(billing) : configure,
    mcp: context.mcpServer
      ? () => openRoute(`/app/marketplace/mcp/${encodeURIComponent(context.mcpServer!.id)}`)
      : undefined,
    ...context.actions
  }
  const actionKind = presentation.action
  const diagnosisKey =
    context.category && context.category !== classification.category
      ? `error.diagnosis.${context.category}`
      : classification.i18nKey
  const run = actionKind ? actions[actionKind] : undefined
  // Raw error text never titles a toast; it stays reachable through the detail (cause).
  const diagnosis = outputLimit
    ? i18n.t('error.output_token_limit_reached')
    : planQuota
      ? i18n.t('models.detail.quota_insufficient_for_request')
      : category === 'unknown'
        ? undefined
        : i18n.t(diagnosisKey, { provider: signInProviderName(serialized, provider) })
  const title = context.title ?? diagnosis ?? i18n.t('toast.error.unexpected')
  const operationDiagnosis = context.title !== undefined ? (diagnosis ?? i18n.t(diagnosisKey)) : undefined
  let running = false
  const config = {
    key: context.key,
    title,
    // Plan-quota text is Cherry's own localized wording (plan name, when it resets), not provider text.
    description: planQuota
      ? [operationDiagnosis, cloudPresentation.text].filter(Boolean).join(' · ') || undefined
      : [
          operationDiagnosis,
          context.mcpServer?.name ?? provider?.name,
          context.modelName,
          category === 'rate_limit' && context.retryAfterSeconds !== undefined
            ? i18n.t('toast.error.retry_after', { seconds: context.retryAfterSeconds })
            : undefined,
          category === 'unknown' && !context.title && !outputLimit ? i18n.t('toast.error.interrupted') : undefined
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
    cause: error,
    data: {
      ...(context.mcpServer ? { source: 'mcp' } : provider ? { source: 'provider' } : {}),
      operation: `toast.${category}`,
      localizedErrorMessage: title,
      ...(provider ? { providerId: provider.id } : {}),
      ...(context.mcpServer ? { recordId: context.mcpServer.id } : {})
    },
    action:
      run && actionKind
        ? {
            label: i18n.t(run === configure ? configureLabelKey : `toast.error.${actionKind}`),
            onClick: async () => {
              if (running || context.isCurrent?.() === false) return
              running = true
              const tracksCompletion = actionKind === 'retry' || actionKind === 'trimContext'
              if (tracksCompletion) notifications.loading({ key })
              const pending = notifications.getToastQueue().toasts.find((item) => item.key === key)
              const canUpdate = () =>
                context.isCurrent?.() !== false &&
                (!tracksCompletion || notifications.getToastQueue().toasts.find((item) => item.key === key) === pending)
              try {
                const result = await run()
                if (!canUpdate()) return
                if (tracksCompletion) {
                  if (result === false) notifications.closeToast(key)
                  else notifications.success({ key, title: i18n.t('common.success') })
                }
              } catch (failure) {
                if (!canUpdate()) return
                if (isAbortError(failure)) notifications.closeToast(key)
                else
                  errorFromException(failure, {
                    ...context,
                    key,
                    category: undefined,
                    title: undefined,
                    actions: tracksCompletion ? context.actions : {}
                  })
              } finally {
                running = false
              }
            }
          }
        : undefined
  }
  const key = notifications[presentation.type](config)
  return key
}

/** An error toast that must not open another error-detail dialog. */
export function toastInlineError(message: string): string {
  return notifications.error({
    title: message,
    data: { suppressDetail: true }
  })
}

export const toast = { ...notifications, errorFromException }
