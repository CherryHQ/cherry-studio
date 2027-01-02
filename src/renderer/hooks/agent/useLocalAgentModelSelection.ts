import { useTranslation } from 'react-i18next'

import { CURSOR_AUTO_MODEL_ID, cursorPreset, resolveCursorModelId } from '@cherrystudio/agent-runtime-cursor/cli'
import { usePreference } from '@data/hooks/usePreference'
import { useUpdateAgent } from '@renderer/hooks/agent/useAgent'
import { useApiGatewayProvider } from '@renderer/hooks/useApiGatewayProvider'
import { useCherryCloudModelAvailability } from '@renderer/hooks/useCherryCloudModelAvailability'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import { getGatewayProviderIds, isCliGatewayModel } from '@renderer/services/cliConfig'
import { getModelDisplayCapabilityTags, getModelDisplayTags, type ModelDisplayTag } from '@renderer/utils/model'
import { getProviderDisplayName, getProviderDisplayNameById } from '@renderer/utils/naming'
import type { LocalAgentConfiguration, LocalAgentModelCatalog } from '@shared/ai/localAgent'
import {
  extractLocalAgentGatewayModelAddress,
  getLocalAgentLaunchBinding,
  getLocalAgentModelStorage,
  supportsManagedDeepSeekHarnessGateway
} from '@shared/ai/localAgentModel'
import type { LocalRuntimeEntity } from '@shared/data/api/schemas/localRuntimes'
import { isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import type { AgentEntity } from '@shared/data/types/agent'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { isPublicGatewayRoutableModel } from '@shared/utils/model'

export type LocalAgentModelOption = LocalAgentModelCatalog['models'][number] & {
  group?: string
  providerId?: string
  presetProviderId?: string
  apiModelId?: string
  source?: 'native' | 'gateway'
  tags?: readonly ModelDisplayTag[]
  restriction?: string
}

const GATEWAY_MODEL_PREFIX = 'gateway-model:'

export type LocalAgentModelSourceRestrictions = Partial<Record<'native' | 'gateway', string>>

export function useLocalAgentModelSelection(
  config: LocalAgentConfiguration | undefined,
  nativeModels: LocalAgentModelCatalog['models'],
  activeNativeModelId?: string,
  selectionOptions?: { bindingScoped?: boolean; profileEnv?: Readonly<Record<string, string>> }
) {
  const { t } = useTranslation()
  const { updateNativeModel } = useUpdateAgent()
  const bindingScoped = Boolean(selectionOptions?.bindingScoped)
  const gateway = useApiGatewayProvider()
  const storage = getLocalAgentModelStorage(config?.presetId)
  const native = storage?.type === 'cli' ? storage : undefined
  const gatewayAtLaunch =
    !config?.executableOverride &&
    ((storage?.type === 'agent' && !!storage.gatewayModelEndpoint) || !!getLocalAgentLaunchBinding(config?.presetId))
  const isCursor = config?.presetId === cursorPreset.id
  const isDeepSeekHarness = config?.presetId === CodeCli.DEEPSEEK_HARNESS
  const followCliLabel = isCursor
    ? undefined
    : t(native?.nativeSelection === 'agent' ? 'local_agents.follow_native_model_config' : 'local_agents.follow_cli')
  const managedDeepSeekHarness = supportsManagedDeepSeekHarnessGateway(config, selectionOptions?.profileEnv)
  const supportsGateway = managedDeepSeekHarness || gatewayAtLaunch
  const [cliConfigs] = usePreference('feature.code_cli.configs')
  const dshState = managedDeepSeekHarness ? cliConfigs?.[CodeCli.DEEPSEEK_HARNESS] : undefined
  const dshModelId = dshState?.current ? dshState.providers[dshState.current]?.modelId : undefined
  const dshSessionAddress =
    managedDeepSeekHarness && activeNativeModelId
      ? extractLocalAgentGatewayModelAddress(config?.presetId, activeNativeModelId, DEEPSEEK_HARNESS_GATEWAY_ROUTE)
      : undefined
  const sourceRestrictions: LocalAgentModelSourceRestrictions | undefined = supportsGateway
    ? undefined
    : {
        native: storage?.type === 'agent' || native ? undefined : t('local_agents.global_model_unavailable'),
        gateway: t('local_agents.model_sources.gateway_not_integrated')
      }
  const { models, isLoading: modelsLoading } = useModels({ enabled: true }, { fetchEnabled: supportsGateway })
  const { providers, isLoading: providersLoading } = useProviders(undefined, {
    enabled: supportsGateway
  })
  const providerById = new Map(providers.map((provider) => [provider.id, provider]))
  const gatewayProviders = getGatewayProviderIds(providers)
  const { isModelGatewayAvailable } = useCherryCloudModelAvailability(
    supportsGateway && [...gatewayProviders].some(isManagedCherryCloudModel)
  )
  const gatewayModels =
    gatewayAtLaunch || (gateway && managedDeepSeekHarness)
      ? models.filter((model) => isCliGatewayModel(gatewayProviders, model) && isModelGatewayAvailable(model))
      : []
  const gatewayModelId = isDeepSeekHarness
    ? bindingScoped
      ? config?.sourceModelViaGateway
        ? config.sourceModelId
        : undefined
      : dshSessionAddress
        ? models.find(
            (model) =>
              isPublicGatewayRoutableModel(model) &&
              formatGatewayModelId(model.providerId, model.apiModelId ?? parseUniqueModelId(model.id).modelId) ===
                dshSessionAddress
          )?.id
        : !config?.nativeModel && dshState?.current === CLI_API_GATEWAY_PROVIDER_ID
          ? dshModelId
          : undefined
    : config?.sourceModelViaGateway
      ? config.sourceModelId
      : undefined
  const nativeModel = isCursor ? resolveCursorModelId(config?.nativeModel) : config?.nativeModel
  const cursorAuto = isCursor
    ? nativeModels.find((model) => resolveCursorModelId(model.id) === CURSOR_AUTO_MODEL_ID)
    : undefined
  const options: LocalAgentModelOption[] = [
    ...nativeModels
      .filter((model) => !isCursor || resolveCursorModelId(model.id) !== CURSOR_AUTO_MODEL_ID)
      .filter(
        (model) =>
          !managedDeepSeekHarness ||
          !extractLocalAgentGatewayModelAddress(config?.presetId, model.id, DEEPSEEK_HARNESS_GATEWAY_ROUTE)
      )
      .filter((model) => !gatewayModelId || model.id !== nativeModel)
      .map((model) => {
        const tags: ModelDisplayTag[] = model.registryModel ? getModelDisplayCapabilityTags(model.registryModel) : []
        if (/free/i.test(`${model.id} ${model.name}`)) tags.push('free')
        return { ...model, source: 'native' as const, tags }
      }),
    ...gatewayModels.map((model) => {
      const sourceProvider = providerById.get(model.providerId)
      return {
        id: `${GATEWAY_MODEL_PREFIX}${model.id}`,
        name: model.name,
        providerId: model.providerId,
        presetProviderId: sourceProvider?.presetProviderId,
        apiModelId: model.apiModelId,
        group: getProviderDisplayName(sourceProvider) || getProviderDisplayNameById(model.providerId),
        source: 'gateway' as const,
        tags: getModelDisplayTags(model, undefined, sourceProvider)
      }
    })
  ]
  if (isCursor) {
    options.unshift({
      ...cursorAuto,
      id: CURSOR_AUTO_MODEL_ID,
      name: t('local_agents.cursor_auto_model'),
      source: 'native'
    })
  }
  const value = gatewayModelId ? `${GATEWAY_MODEL_PREFIX}${gatewayModelId}` : nativeModel
  if (value && !options.some((model) => model.id === value)) {
    const providerId = isUniqueModelId(gatewayModelId) ? parseUniqueModelId(gatewayModelId).providerId : undefined
    const sourceProvider = providerId ? providerById.get(providerId) : undefined
    options.unshift({
      id: value,
      name: (gatewayModelId && models.find((model) => model.id === gatewayModelId)?.name) || nativeModel || value,
      providerId,
      presetProviderId: sourceProvider?.presetProviderId,
      group: providerId ? getProviderDisplayName(sourceProvider) || getProviderDisplayNameById(providerId) : undefined,
      source: gatewayModelId ? 'gateway' : 'native',
      restriction:
        providerId && isManagedCherryCloudModel(providerId) ? t('settings.doctor.error_category.model') : undefined
    })
  }
  const select = async (agent: AgentEntity, id?: string) => {
    const model = gatewayModels.find((model) => `${GATEWAY_MODEL_PREFIX}${model.id}` === id)
    if (managedDeepSeekHarness && model) {
      if (bindingScoped) {
        return updateNativeModel(agent.id, undefined, { sourceModelId: model.id, sourceModelViaGateway: true })
      }
      await ipcApi.request('deepseek_harness.select_gateway_model', { uniqueModelId: model.id })
      return config?.nativeModel ? updateNativeModel(agent.id) : agent
    }
    if (gatewayAtLaunch && model) {
      return updateNativeModel(agent.id, undefined, { sourceModelId: model.id, sourceModelViaGateway: true })
    }
    if (isCursor && id === CURSOR_AUTO_MODEL_ID) return updateNativeModel(agent.id)
    if (model || id?.startsWith(GATEWAY_MODEL_PREFIX)) throw new Error(t('local_agents.models_unavailable'))
    if (!storage) throw new Error(t('local_agents.global_model_unavailable'))
    if (id && !nativeModels.some((model) => model.id === id)) throw new Error(t('local_agents.models_unavailable'))
    return updateNativeModel(agent.id, id)
  }
  const selectRuntime = async (runtime: LocalRuntimeEntity, id?: string): Promise<LocalRuntimeEntity> => {
    const model = gatewayModels.find((model) => `${GATEWAY_MODEL_PREFIX}${model.id}` === id)
    if (managedDeepSeekHarness && model) {
      await ipcApi.request('deepseek_harness.select_gateway_model', { uniqueModelId: model.id })
      return config?.nativeModel ? ipcApi.request('ai.local_runtimes.select_model', { runtimeId: runtime.id }) : runtime
    }
    if (gatewayAtLaunch && model) {
      return ipcApi.request('ai.local_runtimes.select_model', {
        runtimeId: runtime.id,
        sourceModelId: model.id,
        sourceModelViaGateway: true
      })
    }
    if (isCursor && id === CURSOR_AUTO_MODEL_ID) {
      return ipcApi.request('ai.local_runtimes.select_model', { runtimeId: runtime.id })
    }
    if (model || id?.startsWith(GATEWAY_MODEL_PREFIX)) throw new Error(t('local_agents.models_unavailable'))
    if (!storage) throw new Error(t('local_agents.global_model_unavailable'))
    if (id && !nativeModels.some((model) => model.id === id)) throw new Error(t('local_agents.models_unavailable'))
    return ipcApi.request('ai.local_runtimes.select_model', {
      runtimeId: runtime.id,
      ...(id ? { nativeModel: id } : {})
    })
  }
  return {
    models: options,
    value,
    followCliLabel,
    select,
    selectRuntime,
    sourceRestrictions,
    activeGatewayModel: !!dshSessionAddress && !!gatewayModelId,
    gatewayLoading: modelsLoading || providersLoading
  }
}
