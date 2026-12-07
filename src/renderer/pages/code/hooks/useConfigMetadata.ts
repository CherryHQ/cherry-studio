import { useCallback, useMemo } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { useCherryCloudModelAvailability } from '@renderer/hooks/useCherryCloudModelAvailability'
import { useModels } from '@renderer/hooks/useModel'
import {
  filterCliProviders,
  isCliChatModel,
  getGatewayProviderIds,
  isCliGatewayModel
} from '@renderer/services/codeCliConfig'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { isUniqueModelId, type Model, parseUniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { type CodeCli, isApiGatewayProviderId } from '@shared/types/codeCli'

/**
 * Provider/model resolution for the code-CLI page: builds the per-tool enabled
 * provider list and the model filter handed to the edit panel's `ModelSelector`.
 */
export function useConfigMetadata(selectedCliTool: CodeCli, providers: Provider[], isProvidersLoading = false) {
  const { models: allModels, isLoading: isModelsLoading, refetch: refreshModels } = useModels({ enabled: true })
  const [defaultModelId] = usePreference('chat.default_model_id')
  // `gatewayModelsById` is built from both queries, and each yields an empty list while in flight —
  // indistinguishable from "no routable model exists". Expose the combined flag so callers that
  // resolve gateway addresses can wait instead of reading a cold map as an answer.
  const isGatewayModelsLoading = isModelsLoading || isProvidersLoading
  const modelById = useMemo(() => new Map(allModels.map((m) => [m.id, m])), [allModels])
  const gatewayProviderIds = useMemo(() => getGatewayProviderIds(providers), [providers])
  const { isModelGatewayAvailable, isAvailabilityLoading } = useCherryCloudModelAvailability(
    gatewayProviderIds.has(CHERRY_CLOUD_PROVIDER_ID)
  )
  const isDefaultGatewayModelLoading =
    isUniqueModelId(defaultModelId) &&
    parseUniqueModelId(defaultModelId).providerId === CHERRY_CLOUD_PROVIDER_ID &&
    (isGatewayModelsLoading || isAvailabilityLoading)
  const isGatewayModelAvailable = useCallback(
    (model: Model) => isCliGatewayModel(gatewayProviderIds, model) && isModelGatewayAvailable(model),
    [gatewayProviderIds, isModelGatewayAvailable]
  )
  const gatewayModelsById = useMemo(
    () => new Map(allModels.filter(isGatewayModelAvailable).map((model) => [model.id, model])),
    [allModels, isGatewayModelAvailable]
  )
  const defaultGatewayModelId =
    defaultModelId && gatewayModelsById.has(defaultModelId as Model['id']) ? (defaultModelId as Model['id']) : undefined

  const filterProviders = useCallback(
    (providers: Provider[]): Provider[] => filterCliProviders(selectedCliTool, providers),
    [selectedCliTool]
  )

  /** Build a model filter scoped to one provider (for the edit panel's picker). */
  const makeModelFilter = useCallback(
    (providerId: string) =>
      (model: Model): boolean => {
        // The gateway does dialect conversion, so any chat model of any enabled provider is usable
        // regardless of the CLI tool — drop the per-tool endpoint gate and the single-provider scope,
        // keeping only what Code Mate may route through the gateway.
        if (isApiGatewayProviderId(providerId)) {
          return isGatewayModelAvailable(model)
        }
        return model.providerId === providerId && isCliChatModel(selectedCliTool, model)
      },
    [isGatewayModelAvailable, selectedCliTool]
  )

  return {
    refreshModels,
    filterProviders,
    makeModelFilter,
    gatewayModelsById,
    modelById,
    defaultGatewayModelId,
    isDefaultGatewayModelLoading,
    isGatewayModelsLoading
  }
}
