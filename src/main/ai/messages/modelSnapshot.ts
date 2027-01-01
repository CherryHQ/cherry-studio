import { getDataService } from '@data/services/dataServiceRegistry'
import { providerService } from '@main/data/services/ProviderService'
import { t } from '@main/i18n'
import type { ModelSnapshot } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { parseUniqueModelId } from '@shared/data/types/model'

export function createModelSnapshot(input: {
  id: string
  name: string
  provider: string
  providerName?: string
  group?: string
}): ModelSnapshot {
  return {
    id: input.id,
    name: input.name,
    provider: input.provider,
    ...(input.providerName ? { providerName: input.providerName } : {}),
    ...(input.group !== undefined ? { group: input.group } : {})
  }
}

/** The built-in channel pairs whose label is not the registry's seeded name. */
const PRESET_PROVIDER_LABEL_KEYS = {
  moonshot: 'provider.moonshot',
  'moonshot-global': 'provider.moonshot-global',
  minimax: 'provider.minimax',
  'minimax-global': 'provider.minimax-global'
} as const

/** The registry's seeded name, or undefined when the registry cannot answer. */
function seededProviderName(providerId: string, presetProviderId?: string | null): string | undefined {
  try {
    return getDataService('ProviderRegistryService').getProviderPresetName(providerId, presetProviderId)
  } catch {
    return undefined
  }
}

export function resolveSnapshotProviderName(providerId: string): string | undefined {
  try {
    const provider = providerService.getByProviderId(providerId)
    const name = provider.name.trim()
    const labelKey = PRESET_PROVIDER_LABEL_KEYS[providerId as keyof typeof PRESET_PROVIDER_LABEL_KEYS]
    if (labelKey) {
      // The seeded label describes the built-in channel, so it replaces only the registry's own name:
      // a provider the user renamed keeps that name. Both seeded pairs are labelled, so the CN and
      // global channels never collapse to one label or fall back to a raw slug.
      const seeded = seededProviderName(providerId, provider.presetProviderId)
      if (!seeded || !name || name === seeded) return t(labelKey)
    }
    return name || undefined
  } catch {
    return undefined
  }
}

export function buildModelSnapshotFromRuntimeModel(model: Model): ModelSnapshot {
  return createModelSnapshot({
    id: model.apiModelId ?? parseUniqueModelId(model.id).modelId,
    name: model.name,
    provider: model.providerId,
    providerName: resolveSnapshotProviderName(model.providerId)
  })
}
