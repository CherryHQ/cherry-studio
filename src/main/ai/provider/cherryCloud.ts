import { application } from '@application'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type EndpointType, type UniqueModelId } from '@shared/data/types/model'
import type { ErrorCategory } from '@shared/utils/errorCategory'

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

export class ModelUnavailableError extends Error {
  declare readonly statusCode?: number
  declare readonly providerErrorCategory?: ErrorCategory

  constructor(
    message: string,
    options?: ErrorOptions & { statusCode?: number; providerErrorCategory?: ErrorCategory }
  ) {
    super(message, options)
    this.name = 'ModelUnavailableError'
    if (options?.statusCode !== undefined) this.statusCode = options.statusCode
    if (options?.providerErrorCategory !== undefined) this.providerErrorCategory = options.providerErrorCategory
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
        const unauthorized =
          typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 401
        throw new ModelUnavailableError('Cherry Cloud model availability could not be refreshed', {
          cause: error,
          ...(unauthorized && { statusCode: 401, providerErrorCategory: 'auth' })
        })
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
