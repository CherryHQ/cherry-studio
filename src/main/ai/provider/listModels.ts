/**
 * Model listing service for Main process (v2 types).
 *
 * Delegates portable HTTP listing, schemas, and shared fetchers to `@cherrystudio/model-runtime/runtime`
 * while keeping Desktop network stack (`customFetch`), `Preference`/`ProviderService` credentials,
 * and Desktop-only provider fetchers (Vertex IAM, Copilot OAuth, OVMS, ComfyUI workflows).
 */

import type { FetchFunction } from '@ai-sdk/provider-utils'
import type * as z from 'zod'

import {
  CopilotModelsResponseSchema,
  createPortableModelListGetFromApi,
  dedupListedItems,
  listing,
  listPortableModels,
  OVMSConfigResponseSchema,
  pickPreferredString,
  type PortableModelFetcher,
  probePortableOllamaModel,
  toPortableModel,
  VertexPublisherModelsResponseSchema
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { providerRegistryService } from '@main/data/services/ProviderRegistryService'
import { providerService } from '@main/data/services/ProviderService'
import { copilotService } from '@main/services/CopilotService'
import { mergeHeaders } from '@main/utils/http'
import type { ListedModels, Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { formatApiHost, withoutTrailingApiVersion, withoutTrailingSlash } from '@shared/utils/api'
import { isVertexProvider, matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { customFetch } from '../utils/customFetch'
import { defaultHeaders, getBaseUrl, getProviderAppHeaders, headersWithoutCredentials } from '../utils/provider'
import { COPILOT_DEFAULT_HEADERS } from './constants'
import { listWorkflows } from './custom/comfyui/comfyuiWorkflowDiscovery'
import { partitionListableWorkflows } from './custom/comfyui/comfyuiWorkflows'
import {
  createVertexModelListRequest,
  DEFAULT_VERTEX_MODEL_PUBLISHERS,
  getVertexModelId,
  getVertexModelPublisher,
  isSupportedVertexPublisherModel
} from './listModels/vertex'
import { isVertexMaasModelId } from './vertex'

const logger = loggerService.withContext('ModelListService')

const modelListFetch: FetchFunction = (input, init) => customFetch(input, { ...init, cache: 'no-store' })
const getFromApi = createPortableModelListGetFromApi(modelListFetch)

type ModelFetcher = PortableModelFetcher<Provider, Partial<Model>>

const vertexFetcher: ModelFetcher = {
  match: (p) => isVertexProvider(p),
  fetch: async (provider, signal, options) => {
    const request = await createVertexModelListRequest(provider, { throwOnError: options?.throwOnError })
    if (!request) return listing([])

    type PublisherGroup = z.infer<typeof VertexPublisherModelsResponseSchema>['publisherModels'] | null
    let firstPublisherError: unknown
    const publisherModelGroups = await Promise.all(
      DEFAULT_VERTEX_MODEL_PUBLISHERS.map(async (publisher): Promise<PublisherGroup> => {
        try {
          const publisherModels: z.infer<typeof VertexPublisherModelsResponseSchema>['publisherModels'] = []
          let pageToken: string | undefined
          do {
            const searchParams = new URLSearchParams({
              pageSize: '100',
              listAllVersions: 'true'
            })
            if (pageToken) searchParams.set('pageToken', pageToken)
            const response = await getFromApi({
              url: `${request.baseUrl}/v1beta1/publishers/${publisher}/models?${searchParams.toString()}`,
              headers: request.headers,
              responseSchema: VertexPublisherModelsResponseSchema,
              abortSignal: signal
            })
            publisherModels.push(...response.publisherModels)
            pageToken = response.nextPageToken
          } while (pageToken)
          return publisherModels
        } catch (error) {
          if (firstPublisherError === undefined) {
            firstPublisherError = error
          }
          logger.warn('Skipping Vertex publisher model listing after request failure', {
            providerId: provider.id,
            publisher,
            error: error instanceof Error ? error.message : String(error)
          })
          return null
        }
      })
    )

    if (options?.throwOnError && publisherModelGroups.some((g) => g === null)) {
      if (firstPublisherError instanceof Error) {
        throw firstPublisherError
      }
      if (firstPublisherError !== undefined) {
        throw new Error(String(firstPublisherError))
      }
      throw new Error('One or more Vertex AI publisher requests failed')
    }

    const publisherModels = publisherModelGroups.filter((g) => g !== null).flat()

    const listedModels = dedupListedItems(publisherModels, (model) => model.name).map((model) => {
      const bareId = getVertexModelId(model.name)
      const ownedBy = getVertexModelPublisher(model.name)
      const publisherModelId = `${ownedBy}/${bareId}`
      const apiModelId = isVertexMaasModelId(publisherModelId) ? publisherModelId : bareId
      return toPortableModel(apiModelId, provider, {
        name: pickPreferredString([model.displayName, bareId]) || bareId,
        description: model.description,
        ownedBy
      })
    })

    const filteredModels = listedModels.filter((model) => {
      const modelId = model.apiModelId ?? ''
      return isSupportedVertexPublisherModel(modelId) && (model.ownedBy === 'google' || isVertexMaasModelId(modelId))
    })

    if (filteredModels.length !== listedModels.length) {
      logger.info('Filtered unsupported Vertex publisher models from model list', {
        providerId: provider.id,
        filteredCount: listedModels.length - filteredModels.length,
        returnedCount: filteredModels.length
      })
    }

    return listing(filteredModels)
  }
}

const copilotFetcher: ModelFetcher = {
  match: (p) => matchesPreset(p, SystemProviderIds.copilot),
  fetch: async (provider, signal) => {
    const copilotHeaders = mergeHeaders(COPILOT_DEFAULT_HEADERS, provider.settings.extraHeaders)
    // getToken exchanges the stored GitHub OAuth token for a Copilot session token.
    // It must NOT carry the provider's `Authorization: Bearer <apiKey>` (added by
    // defaultHeaders) — GitHub's token endpoint rejects the conflicting header with 401.
    const { token } = await copilotService.getToken(copilotHeaders)
    const response = await getFromApi({
      url: `${withoutTrailingSlash(getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS))}/models`,
      headers: mergeHeaders(copilotHeaders, { Authorization: `Bearer ${token}` }),
      responseSchema: CopilotModelsResponseSchema,
      abortSignal: signal
    })

    const filtered = response.data.filter((m) => {
      const modelId = m.id.toLowerCase()
      return (
        m.policy?.state !== 'disabled' &&
        !/^accounts\/[^/]+\/routers\//.test(modelId) &&
        !/^(tts|whisper|speech)/.test(modelId.split('/').pop() || '')
      )
    })

    return listing(
      dedupListedItems(filtered, (m) => m.id).map((m) => toPortableModel(m.id, provider, { ownedBy: m.owned_by }))
    )
  }
}

const ovmsFetcher: ModelFetcher = {
  match: (p) => p.id === SystemProviderIds.ovms,
  fetch: async (provider, signal) => {
    const baseUrl = formatApiHost(withoutTrailingApiVersion(getBaseUrl(provider)), true, 'v1')
    const response = await getFromApi({
      url: `${baseUrl}/config`,
      headers: defaultHeaders(provider),
      responseSchema: OVMSConfigResponseSchema,
      abortSignal: signal
    })
    return listing(
      dedupListedItems(Object.entries(response), ([name]) => name).map(([name]) =>
        toPortableModel(name, provider, { ownedBy: 'ovms' })
      )
    )
  }
}

const comfyuiFetcher: ModelFetcher = {
  match: (p) => matchesPreset(p, SystemProviderIds.comfyui),
  fetch: async (provider, signal) => {
    const baseUrl = withoutTrailingSlash(getBaseUrl(provider))
    const workflows = await listWorkflows(baseUrl, signal, {
      headers: headersWithoutCredentials(provider),
      fetch: modelListFetch
    })
    const { listed, skipped } = partitionListableWorkflows(provider.id, workflows)
    const models = dedupListedItems(listed, (workflow) => workflow).map((workflow) =>
      toPortableModel(workflow, provider, {
        name: workflow.split('/').pop() ?? workflow,
        ownedBy: 'comfyui',
        supportsStreaming: false,
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
        inputModalities: [MODALITY.TEXT],
        outputModalities: [MODALITY.IMAGE]
      })
    )
    return skipped.length > 0 ? { models, skippedModels: skipped } : listing(models)
  }
}

export async function probeOllamaModel(
  provider: Provider,
  modelApiId: string | undefined,
  signal?: AbortSignal,
  apiKeyOverride?: string
): Promise<{ latency: number }> {
  const resolved = providerService.resolveApiKey(provider.id, apiKeyOverride)
  return probePortableOllamaModel(provider, modelApiId, {
    apiKey: resolved.value,
    isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id),
    signal
  })
}

export async function listModels(
  provider: Provider,
  abortSignal?: AbortSignal,
  options?: { throwOnError?: boolean }
): Promise<ListedModels> {
  return listPortableModels<Provider, Partial<Model>>(
    provider,
    {
      fetch: modelListFetch,
      logger,
      getRotatedApiKey: (providerId) => providerService.getRotatedApiKey(providerId),
      getDefaultHeaders: (p) => defaultHeaders(p),
      getAppHeaders: (p) => getProviderAppHeaders(p),
      isCanonicalProvider: (id) => providerRegistryService.isRegistryProvider(id),
      resolveHuggingFaceRouterBaseUrl: () =>
        providerRegistryService.getProviderPreset(SystemProviderIds.huggingface, ['endpointConfigs']).endpointConfigs?.[
          ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        ]?.baseUrl,
      resolveRegistryModelEndpointTypes: (p, modelId) =>
        providerRegistryService.resolveModel(p, modelId).registryOverride?.endpointTypes,
      extraFetchers: [vertexFetcher, copilotFetcher, ovmsFetcher, comfyuiFetcher]
    },
    abortSignal,
    options
  )
}
