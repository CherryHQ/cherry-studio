import { formatAcpError } from '@cherrystudio/agent-runtime-acp/v1'
import { t } from '@main/i18n'
import { isInvalidRequestHeaderMessage } from '@shared/ai/providerError'
import { redactSecretText, redactSecretTokens } from '@shared/utils/redaction'

const DIAGNOSTIC_TAIL_CHARS = 4_000

function keepDiagnosticTail(text: string): string {
  const start = Math.max(0, text.length - DIAGNOSTIC_TAIL_CHARS)
  const first = text.charCodeAt(start)
  // A low surrogate at the cut starts mid-pair; drop it so the tail stays well-formed UTF-16.
  return text.slice(start + (start > 0 && first >= 0xdc00 && first <= 0xdfff ? 1 : 0))
}

export function acpError(error: unknown, stderr?: string): unknown {
  let invalidRequestHeader = false
  const failure = formatAcpError(error, stderr, (originalMessage, detail) => {
    invalidRequestHeader = isInvalidRequestHeaderMessage(detail.trim())
    const diagnostic = keepDiagnosticTail(redactSecretTokens(redactSecretText(detail)))
    const message =
      /no model selected|(?:no|missing|provide|didn't provide).*api.?key|api.?key.*(?:missing|required|not set)/i.test(
        detail
      )
        ? t('local_agent.configuration_required')
        : originalMessage
    return `${message}\n${diagnostic}`
  })
  return invalidRequestHeader && failure instanceof Error
    ? Object.assign(failure, { i18nKey: 'provider_request_headers_invalid' })
    : failure
}
