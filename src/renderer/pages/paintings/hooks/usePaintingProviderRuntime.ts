import { useMemo } from 'react'

import { useProvider, useProviderApiKeys, useProviderPreset } from '@renderer/hooks/useProvider'
import { vaultAddress, revealCredential } from '@renderer/utils/vaultCredentials'

import { createPaintingProviderRuntime, type PaintingProviderRuntime } from '../model/types/paintingProviderRuntime'

const ENDPOINT_CONFIG_PRESET_FIELDS = ['endpointConfigs'] as const

export function usePaintingProviderRuntime(providerId: string): {
  provider: PaintingProviderRuntime
  isLoading: boolean
  error?: unknown
} {
  const { provider, isLoading, error } = useProvider(providerId)
  const { data: apiKeysData } = useProviderApiKeys(providerId)
  const {
    data: preset,
    isLoading: isPresetLoading,
    error: presetError
  } = useProviderPreset(providerId, ENDPOINT_CONFIG_PRESET_FIELDS)

  const apiKey = apiKeysData?.keys.find((item) => item.hasKey && item.isEnabled)

  const runtimeProvider = useMemo(
    () =>
      createPaintingProviderRuntime(
        provider,
        providerId,
        async () => (apiKey ? revealCredential(vaultAddress('providers', providerId, 'api-keys', apiKey.id)) : ''),
        preset?.endpointConfigs
      ),
    [provider, providerId, apiKey, preset?.endpointConfigs]
  )

  return {
    provider: runtimeProvider,
    isLoading: isLoading || isPresetLoading,
    error: error ?? presetError
  }
}
