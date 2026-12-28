import { useMemo } from 'react'

import { useProvider, useProviderPreset } from '@renderer/hooks/useProvider'

import { createPaintingProviderRuntime, type PaintingProviderRuntime } from '../model/types/paintingProviderRuntime'

const ENDPOINT_CONFIG_PRESET_FIELDS = ['endpointConfigs'] as const

export function usePaintingProviderRuntime(providerId: string): {
  provider: PaintingProviderRuntime
  isLoading: boolean
  error?: unknown
} {
  const { provider, isLoading, error } = useProvider(providerId)
  const {
    data: preset,
    isLoading: isPresetLoading,
    error: presetError
  } = useProviderPreset(providerId, ENDPOINT_CONFIG_PRESET_FIELDS)

  const runtimeProvider = useMemo(
    () => createPaintingProviderRuntime(provider, providerId, preset?.endpointConfigs),
    [provider, providerId, preset?.endpointConfigs]
  )

  return {
    provider: runtimeProvider,
    isLoading: isLoading || isPresetLoading,
    error: error ?? presetError
  }
}
