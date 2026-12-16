import { application } from '@application'
import { t } from '@main/i18n'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type EndpointType, type UniqueModelId } from '@shared/data/types/model'
import { classifyErrorCategory } from '@shared/utils/errorCategory'

import type { ProviderConfig } from '../types'

const CHERRY_CLOUD_MESSAGES_PATH = '/v1/messages'
const CHERRY_CLOUD_CHAT_COMPLETIONS_PATH = '/v1/chat/completions'
const SDK_API_KEY_PLACEHOLDER = 'managed-by-cherry-cloud'
const UNSAFE_FORWARD_HEADERS = new Set([
  'authorization',
  'connection',
  'content-encoding',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-api-key',
  'x-cherry-agent-session-id',
  'x-cherry-fast-mode',
  'x-cherry-internal-request-token',
  'x-cherry-internal-usage-token'
])

const RETRYABLE_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])

function hasHttpStatus(
  error: Error & { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }
): boolean {
  return (
    typeof error.status === 'number' ||
    typeof error.statusCode === 'number' ||
    typeof error.response?.status === 'number'
  )
}

function isSyncTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { cause } = error
  for (const candidate of [error, cause]) {
    if (!(candidate instanceof Error)) continue
    if (candidate.name === 'AbortError' || candidate.message === 'net::ERR_ABORTED' || hasHttpStatus(candidate))
      return false
    const code = 'code' in candidate && typeof candidate.code === 'string' ? candidate.code : ''
    if (classifyErrorCategory({ text: code ? `${candidate.message}\n${code}` : candidate.message }) === 'proxy')
      return false
  }
  if (error.name === 'TimeoutError') return true
  if (error.name === 'TypeError' && /^(?:fetch failed|failed to fetch)$/i.test(error.message)) return true

  const isTransport = (candidate: Error) =>
    (candidate.name === 'Error' && /^net::ERR_[A-Z0-9_]+$/.test(candidate.message)) ||
    ('code' in candidate && typeof candidate.code === 'string' && RETRYABLE_TRANSPORT_CODES.has(candidate.code))

  return isTransport(error) || (cause instanceof Error && isTransport(cause))
}

export class ModelUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ModelUnavailableError'
  }
}

function forwardedHeaders(source: Headers): Headers {
  const headers = new Headers()
  for (const [name, value] of source) {
    const normalizedName = name.toLowerCase()
    if (UNSAFE_FORWARD_HEADERS.has(normalizedName) || normalizedName.startsWith('sec-fetch-')) continue
    headers.append(name, value)
  }
  return headers
}

export function buildCherryCloudProviderConfig(
  endpointType: EndpointType | undefined,
  endpoint: string | undefined,
  uniqueModelId: UniqueModelId
): ProviderConfig {
  const service = application.get('CherryCloudService')
  const apiOrigin = new URL(service.getApiOrigin()).origin
  const requestPath =
    endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      ? CHERRY_CLOUD_MESSAGES_PATH
      : endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        ? CHERRY_CLOUD_CHAT_COMPLETIONS_PATH
        : undefined
  if (!requestPath) throw new Error(`Unsupported Cherry Cloud endpoint type: ${endpointType ?? 'undefined'}`)

  const providerSettings = {
    apiKey: SDK_API_KEY_PLACEHOLDER,
    baseURL: new URL('/v1', `${apiOrigin}/`).toString(),
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.origin !== apiOrigin || url.pathname !== requestPath) {
        throw new Error('Cherry Cloud requests must stay on the configured Cherry Cloud API origin')
      }

      let availability
      try {
        availability = await service.syncEntitledModelsIfStale()
      } catch (error) {
        if (isSyncTransportError(error)) {
          throw Object.assign(new ModelUnavailableError(t('chat.cherry_cloud.unreachable'), { cause: error }), {
            statusCode: 503,
            providerErrorCategory: 'network' as const
          })
        }
        throw new ModelUnavailableError('Cherry Cloud model availability could not be refreshed', { cause: error })
      }
      // Quota is left to the server: its refusal carries the plan's wording and recovery time.
      if (!availability.entitledModelIds.includes(uniqueModelId)) {
        throw new ModelUnavailableError('Cherry Cloud model is unavailable')
      }

      return service.modelFetch(`${url.pathname}${url.search}`, {
        method: request.method,
        headers: forwardedHeaders(request.headers),
        body: request.body ? await request.text() : undefined,
        signal: request.signal
      })
    }
  }

  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    return { providerId: 'anthropic', endpoint, providerSettings }
  }
  return {
    providerId: 'openai-compatible',
    endpoint,
    providerSettings: { ...providerSettings, name: CHERRY_CLOUD_PROVIDER_ID, includeUsage: true }
  }
}
