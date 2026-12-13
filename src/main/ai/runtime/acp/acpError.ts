import { formatAcpError } from '@cherrystudio/agent-runtime-acp/v1'
import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { redactSecretText, redactSecretTokens } from '@shared/utils/redaction'

const logger = loggerService.withContext('AcpError')

export function acpError(error: unknown, stderr?: string, presetId?: string): unknown {
  // AcpConnection.finish formats successful turns too, so only real failures are logged.
  if (presetId && error !== undefined) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    logger.warn('ACP operation failed', {
      presetId,
      errorName: error instanceof Error ? error.name : typeof error,
      errorCode: typeof code === 'number' ? code : undefined,
      hasStderr: Boolean(stderr?.trim())
    })
  }
  return formatAcpError(error, stderr, (originalMessage, detail) => {
    const diagnostic = redactSecretTokens(redactSecretText(detail)).slice(-4000)
    const message =
      /no model selected|(?:no|missing|provide|didn't provide).*api.?key|api.?key.*(?:missing|required|not set)/i.test(
        detail
      )
        ? t('local_agent.configuration_required')
        : originalMessage
    return `${message}\n${diagnostic}`
  })
}
