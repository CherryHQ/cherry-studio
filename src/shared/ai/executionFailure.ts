import {
  executionFailureSchema,
  type AiFailureReason,
  type ExecutionFailure
} from '@cherrystudio/remote-protocol/failure'

import type { SerializedError } from '../types/error'
import { classifyErrorCategory, extractHttpStatus, isErrorCategory, type ErrorCategory } from '../utils/errorCategory'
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
  network: 'network',
  proxy: 'proxy_tls',
  stream: 'stream_interrupted',
  busy: 'internal',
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

export function toExecutionFailure(
  error: SerializedError,
  modelId?: string,
  layer?: ExecutionFailure['failure']['source']['layer']
): ExecutionFailure {
  const stored = executionFailureSchema.safeParse(error.executionFailure)
  if (stored.success && !layer) return stored.data
  const raw = typeof error.message === 'string' ? error.message : ''
  const status = typeof error.statusCode === 'number' ? error.statusCode : extractHttpStatus(raw)
  let dataText = ''
  try {
    dataText =
      error.data !== undefined && error.data !== null
        ? typeof error.data === 'string'
          ? error.data
          : JSON.stringify(error.data)
        : ''
  } catch {
    dataText = ''
  }
  const codeText = error.code !== undefined && error.code !== null ? String(error.code) : ''
  const taggedCategory = isErrorCategory(error.providerErrorCategory)
    ? error.providerErrorCategory
    : isErrorCategory(error.claudeCodeExitCategory)
      ? error.claudeCodeExitCategory
      : undefined
  // A `busy` tag beside an authoritative HTTP status is provider prose, not a
  // native busy rejection: let the status classify it (429 → rate_limit, …).
  const category =
    taggedCategory === 'busy' && status !== undefined
      ? classifyErrorCategory({
          text: [raw, codeText, dataText].filter(Boolean).join('\n'),
          status,
          finishReason: typeof error.finishReason === 'string' ? error.finishReason : undefined
        })
      : (taggedCategory ??
        classifyErrorCategory({
          text: [raw, codeText, dataText].filter(Boolean).join('\n'),
          status,
          finishReason: typeof error.finishReason === 'string' ? error.finishReason : undefined
        }))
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
      // A statusless native busy tag is runtime provenance, not provider
      // evidence: only a real status or a non-busy provider category is.
      source: {
        layer:
          layer ??
          (status || (error.providerErrorCategory && error.providerErrorCategory !== 'busy') ? 'provider' : 'runtime')
      },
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
