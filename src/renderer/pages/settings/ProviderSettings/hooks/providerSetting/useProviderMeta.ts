import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { useProvider } from '@renderer/hooks/useProvider'
import { hasVisibleProviderApiOptions } from '@renderer/pages/settings/ProviderSettings/utils/providerApiOptions'
import { getFancyProviderName } from '@renderer/pages/settings/ProviderSettings/utils/providerDisplay'
import { getCherryInApiKeyWebsite } from '@renderer/utils/cherryin'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import { isAwsBedrockProvider, isAzureOpenAIProvider, isVertexProvider, matchesPreset } from '@shared/utils/provider'

/** Exposes read-only provider presentation metadata used across provider settings. */
export function useProviderMeta(providerId: string) {
  const { provider } = useProvider(providerId)
  const { i18n } = useTranslation()

  return useMemo(() => {
    const hideApiInput = provider ? isAwsBedrockProvider(provider) : false
    const hideApiKeyInput = provider ? matchesPreset(provider, 'copilot') || isVertexProvider(provider) : false
    const isDmxapi = provider ? matchesPreset(provider, 'dmxapi') : false
    const isCherryIN = provider ? matchesPreset(provider, 'cherryin') : false

    return {
      provider,
      fancyProviderName: provider ? getFancyProviderName(provider) : '',
      officialWebsite: provider?.websites?.official,
      // CherryIN's registry apiKey URL is a static .ai link; derive it from
      // the selected host so every "Get API Key" entry opens the same
      // console as the OAuth card.
      apiKeyWebsite: getCherryInApiKeyWebsite(provider) ?? provider?.websites?.apiKey,
      docsWebsite: provider?.websites?.docs,
      modelsWebsite: provider?.websites?.models,
      isAzureOpenAI: provider ? isAzureOpenAIProvider(provider) : false,
      isCherryIN,
      isDmxapi,
      isChineseUser: i18n.language.startsWith('zh'),
      showApiOptionsButton:
        provider && provider.id !== LOCAL_LLM_PROVIDER_ID ? hasVisibleProviderApiOptions(provider) : false,
      isApiKeyFieldVisible: !hideApiInput && !hideApiKeyInput,
      isConnectionFieldVisible: !hideApiInput && !isDmxapi
    }
  }, [i18n.language, provider])
}
