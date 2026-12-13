import type { APICallError } from 'ai'

import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

export function resolveDeepSeekOutputBudget(
  error: APICallError,
  modelId: unknown,
  wireBudget: number,
  errorBody: string
): number | undefined {
  if (
    modelId !== 'deepseek-flash' ||
    error.statusCode !== 422 ||
    wireBudget <= 0xffff_ffff ||
    !/\bmax_tokens:\s*invalid value:\s*integer `?\d+`?,\s*expected u32\b/i.test(errorBody || error.message)
  ) {
    return undefined
  }

  const request = URL.parse(error.url)
  if (!request) return undefined

  try {
    const { endpointConfigs } = providerRegistryService.getProviderPreset(SystemProviderIds.deepseek, [
      'endpointConfigs'
    ])
    const baseUrl = endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl
    const endpoint = baseUrl ? URL.parse(baseUrl) : null
    if (!endpoint || request.origin !== endpoint.origin) return undefined

    const basePath = endpoint.pathname.replace(/\/$/, '')
    if (
      request.pathname !== `${basePath}/chat/completions` &&
      (basePath || request.pathname !== '/v1/chat/completions')
    ) {
      return undefined
    }

    const ceiling = providerRegistryService.findPresetModel(modelId)?.maxOutputTokens
    if (typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 && ceiling < wireBudget)
      return ceiling
  } catch {
    // Unavailable registry metadata must not replace the provider's original rejection.
    return undefined
  }
  return undefined
}
