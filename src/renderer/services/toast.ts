import { getToastUtilities, type ToastLabels } from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { getCherryCloudErrorPresentation } from '@renderer/utils/cherryCloudErrorPresentation'
import { isAbortError, providerErrorText } from '@renderer/utils/error'
import { classifyError, type ErrorCategory } from '@renderer/utils/errorClassifier'
import {
  type ErrorToastAction,
  type ErrorToastPresentation,
  errorToastPresentations,
  resolveErrorProviderAttribution,
  serializeToastError
} from '@renderer/utils/errorToast'
import { getProviderDisplayNameById } from '@renderer/utils/naming'
import { isManagedCherryProviderId } from '@shared/data/presets/cherryai'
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
  details: i18n.t('error.diagnosis.view_details'),
  error: i18n.t('common.error'),
  errorDescription: i18n.t('error.unknown'),
  loading: i18n.t('common.loading'),
  success: i18n.t('common.success')
})

const notifications = getToastUtilities(resolveToastLabels)

export interface ErrorToastContext {
  key?: string
  /** Names the failed operation; the localized diagnosis then becomes the description. */
  title?: string
  category?: ErrorCategory
  provider?: Pick<Provider, 'id' | 'name' | 'websites'>
  modelName?: string
  mcpServer?: { id: string; name: string }
  retryAfterSeconds?: number
  actions?: Partial<Record<ErrorToastAction, () => void | boolean | Promise<void | boolean>>>
  onActionError?: (error: unknown, info: { key: string; canUpdate: () => boolean }) => void | Promise<void>
  isCurrent?: () => boolean
}

function errorFromException(error: unknown, context: ErrorToastContext = {}): string {
  const serialized = serializeToastError(error)
  const { providerId, explicitProviderId, modelId } = resolveErrorProviderAttribution(serialized, context.provider?.id)
  let { provider, modelName } = context
  // A retry can fail on a different provider. Its settings must not inherit the previous billing URL.
  if (providerId && providerId !== provider?.id) {
    provider = { id: providerId, name: getProviderDisplayNameById(providerId) }
    modelName = explicitProviderId || context.provider ? modelId : (modelName ?? modelId)
  }
  const classification = classifyError(serialized, provider?.id)
  const category = context.category ?? classification.category
  const cloudPresentation = getCherryCloudErrorPresentation(serialized, provider?.id, category)
  const planQuota = cloudPresentation.quota
  const outputLimit = serialized.i18nKey === 'output_token_limit_reached'
  const presentation: ErrorToastPresentation =
    planQuota || outputLimit ? { type: 'warning' } : errorToastPresentations[category]
  const details = planQuota ? cloudPresentation.text : providerErrorText(serialized)
  const opensAccountSettings = classification.navTarget === '/settings/profile'
  const configureLabelKey = opensAccountSettings ? 'toast.error.account' : 'toast.error.configure'
  const settingsTarget = opensAccountSettings
    ? '/settings/profile'
    : provider && !isManagedCherryProviderId(provider.id)
      ? (`/settings/provider?id=${encodeURIComponent(provider.id)}` as const)
      : undefined
  const configure = settingsTarget ? () => openSettingsTab(settingsTarget) : undefined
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
  // Without a caller title, an unrecognized error's own text is the most useful heading.
  const rawHeading = category === 'unknown' && !outputLimit && context.title === undefined
  const summary = outputLimit
    ? i18n.t('error.output_token_limit_reached')
    : planQuota
      ? i18n.t('models.detail.quota_insufficient_for_request')
      : rawHeading
        ? details || i18n.t('error.unknown')
        : i18n.t(diagnosisKey)
  const repeatsSignInPrompt = diagnosisKey === 'chat.input.quota_notice.sign_in_required' && details === summary
  const run = actionKind ? actions[actionKind] : undefined
  let running = false
  const key = notifications[presentation.type]({
    key: context.key,
    title: context.title ?? summary,
    description:
      [
        context.title !== undefined ? summary : undefined,
        context.mcpServer?.name ?? provider?.name,
        modelName,
        category === 'rate_limit' && context.retryAfterSeconds !== undefined
          ? i18n.t('toast.error.retry_after', { seconds: context.retryAfterSeconds })
          : undefined
      ]
        .filter(Boolean)
        .join(' · ') || undefined,
    details: rawHeading || repeatsSignInPrompt ? undefined : details,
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
                else if (tracksCompletion && context.onActionError) {
                  await context.onActionError(failure, { key, canUpdate })
                } else {
                  errorFromException(failure, {
                    ...context,
                    key,
                    category: undefined,
                    actions: tracksCompletion ? context.actions : {}
                  })
                }
              } finally {
                running = false
              }
            }
          }
        : undefined
  })
  return key
}

export const toast = { ...notifications, errorFromException }
