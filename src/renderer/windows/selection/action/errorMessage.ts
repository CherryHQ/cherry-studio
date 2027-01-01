import { getProviderLabelKey } from '@renderer/i18n/label'
import { serializeHealthCheckError } from '@renderer/utils/error'
import { classifyError, getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'

type Translate = (key: string, values?: { provider: string }) => string
const TRANSLATE_ERROR_KEY_PATTERN = /^translate\.error\.[a-zA-Z0-9_.-]+$/

export function getSelectionActionErrorMessage(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message : String(error)
  if (!(error instanceof Error)) return message
  if (TRANSLATE_ERROR_KEY_PATTERN.test(message)) return t(message)

  const serialized = serializeHealthCheckError(error)
  if (serialized.i18nKey === 'output_token_limit_reached') return t('error.output_token_limit_reached')
  const failedProviderId = typeof serialized.providerId === 'string' ? serialized.providerId : undefined
  const classification = classifyError(serialized, failedProviderId)
  if (classification.category === 'unknown') return message
  const providerId = getProviderAuthenticationFailure(serialized)?.providerId
  if (!providerId) return t(classification.i18nKey)
  const labelKey = getProviderLabelKey(providerId, '')
  return t(classification.i18nKey, { provider: labelKey ? t(labelKey) : providerId })
}
