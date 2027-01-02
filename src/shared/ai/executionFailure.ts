import {
  executionFailureSchema,
  type AiFailureReason,
  type ExecutionFailure
} from '@cherrystudio/remote-protocol/failure'

import type { SerializedError } from '../types/error'
import { classifyErrorCategory, isErrorCategory, type ErrorCategory } from '../utils/errorCategory'
import { getSafeProviderErrorMessage } from './providerError'

const reasons: Partial<Record<ErrorCategory, AiFailureReason>> = {
  auth: 'auth',
  permission: 'permission',
  region: 'region',
  model: 'model_not_found',
  quota: 'quota',
  rate_limit: 'rate_limit',
  context_length: 'context_length',
  payload: 'payload_too_large',
  launch_size: 'invalid_input',
  network: 'network',
  proxy: 'proxy_tls',
  stream: 'stream_interrupted',
  content: 'content_filter',
  server: 'provider_unavailable',
  mcp: 'mcp',
  parse: 'parse',
  unknown: 'unknown'
}

function safeText(value: unknown, limit: number): string | undefined {
  const text = getSafeProviderErrorMessage({ message: value }).replace(
    /(?:\/(?:Users|home|private|tmp|var|Volumes)\/|[A-Za-z]:\\)[^\s"']+/g,
    '<path>'
  )
  return text ? Array.from(text).slice(0, limit).join('') : undefined
}

/**
 * A status from the error text only when the text states it as one (`503: ...`, `429 null`, `HTTP 502`,
 * `status code 500`, `API error (401)`, `Error code: 400 - ...`). A bare number in prose ("exceeds the limit by 500 tokens") is not status evidence.
 */
function explicitHttpStatus(text: string): number | undefined {
  const leading =
    /^\s*(?:API Error:\s*)?([45]\d\d)(?::|\s+(?:null|undefined|\[object Object\]|rate limit)(?=[\s(]|$))/i.exec(text)
  const labelled = /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?)\s*[:=]?\s*([45]\d\d)\b/i.exec(text)
  const prefixed = /\bAPI Error:\s*([45]\d\d)\b/i.exec(text)
  const parenthesized = /\b(?:Request rejected|API error) \(([45]\d\d)\)/i.exec(text)
  // The SDK prefix is the leading marker, so it resolves before any later mention, and the code must
  // stand alone: `\b` would accept composite provider codes such as `400-01`, `400.1` or `400/abc`.
  const sdkPrefixed = /^\s*Error code:\s*([45]\d\d)(?=\s|:|$)/i.exec(text)
  const match = leading ?? sdkPrefixed ?? labelled ?? prefixed ?? parenthesized
  return match ? Number(match[1]) : undefined
}

export function toExecutionFailure(
  error: SerializedError,
  modelId?: string,
  layer?: ExecutionFailure['failure']['source']['layer']
): ExecutionFailure {
  const stored = executionFailureSchema.safeParse(error.executionFailure)
  if (stored.success && !layer) return stored.data
  const raw = typeof error.message === 'string' ? error.message : ''
  const status = typeof error.statusCode === 'number' ? error.statusCode : explicitHttpStatus(raw)
  const category = isErrorCategory(error.providerErrorCategory)
    ? error.providerErrorCategory
    : isErrorCategory(error.claudeCodeExitCategory)
      ? error.claudeCodeExitCategory
      : classifyErrorCategory({
          text: raw,
          status,
          finishReason: typeof error.finishReason === 'string' ? error.finishReason : undefined
        })
  const message =
    safeText(
      getSafeProviderErrorMessage({
        message: raw,
        responseBody: error.responseBody ?? raw.replace(/^\s*\d{3}:\s*/, ''),
        data: error.data
      }),
      500
    ) ?? 'Execution failed'
  const reasonCode = layer === 'host' ? 'internal' : (reasons[category] ?? 'unknown')
  const executionProviderId = modelId?.split('::')[0]
  const errorProviderId = typeof error.providerId === 'string' && error.providerId ? error.providerId : undefined
  const errorModelId = typeof error.modelId === 'string' && error.modelId ? error.modelId : undefined
  const providerMatchesExecution = !errorProviderId || !executionProviderId || errorProviderId === executionProviderId
  const providerId = safeText(errorProviderId ?? executionProviderId, 128)
  const model = safeText(errorModelId ?? (providerMatchesExecution ? modelId : undefined), 128)
  const value: ExecutionFailure = {
    message,
    retryable: error.isRetryable === true && !['auth', 'permission', 'quota', 'internal'].includes(reasonCode),
    failure: {
      version: 1,
      reasonCode,
      source: { layer: layer ?? (status || error.providerErrorCategory ? 'provider' : 'runtime') },
      context: {
        ...(status && status >= 100 && status <= 599 ? { statusCode: status } : {}),
        ...(providerId ? { providerId } : {}),
        ...(model ? { modelId: model } : {})
      }
    }
  }
  while (new TextEncoder().encode(JSON.stringify(value)).length > 4096)
    value.message = Array.from(value.message)
      .slice(0, Math.floor(Array.from(value.message).length / 2))
      .join('')
  return value
}
