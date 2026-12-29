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
  getLocalAgentModelStorage
} from '@shared/ai/localAgentModel'
import { isManagedCherryCloudModel, isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import type { AgentEntity } from '@shared/data/types/agent'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { isPublicGatewayRoutableModel } from '@shared/utils/model'

export type LocalAgentModelOption = LocalAgentModelCatalog['models'][number] & {
  group?: string
  providerId?: string
  apiModelId?: string
  source?: 'native' | 'gateway'
  tags?: readonly ModelDisplayTag[]
  restriction?: string
}

const GATEWAY_MODEL_PREFIX = 'gateway-model:'

export type LocalAgentModelSourceRestrictions = Partial<Record<'native' | 'gateway', string>>

/** Bare Cherry-written gateway profile aliases (`cherry-gateway`, Grok's `-session-summary` twin). */
const GATEWAY_PROFILE_ALIASES = new Set(['cherry-gateway', 'cherry-gateway-session-summary'])

/**
 * Whether an id is only a Cherry gateway profile alias with no underlying provider
 * segment — Grok Build's launch binding advertises its bound model by profile name
 * (`cherry-gateway`, Junie as `custom:cherry-gateway`) instead of embedding the
 * gateway address, so such a row cannot be classified from the id alone beyond
 * "Cherry-written profile". `useLocalAgentModelSelection` annotates these rows with
 * the bound gateway model's `providerId`, which the classifier below treats as
 * authoritative, so an alias bound to a non-Cherry model stays visible.
 */
function isCherryGatewayProfileAliasId(id: string): boolean {
  const rawId = id.startsWith(GATEWAY_MODEL_PREFIX) ? id.slice(GATEWAY_MODEL_PREFIX.length) : id
  const segments = rawId.split(/[^A-Za-z0-9-]+/).filter(Boolean)
  return (
    segments.length > 0 &&
    segments.every((segment) => segment === 'custom' || GATEWAY_PROFILE_ALIASES.has(segment)) &&
    segments.some((segment) => GATEWAY_PROFILE_ALIASES.has(segment))
  )
}

/** Cherry-written direct profile for a managed provider, keyed by its display name (`cherry-CherryAI`). */
function isManagedCherryProfileSegment(segment: string): boolean {
  return /^cherry-cherryai(?:-subscription)?(?:-session-summary)?$/i.test(segment)
}

/**
 * Whether a local-agent picker option belongs to a built-in CherryAI provider.
 * Gateway options carry `providerId` directly; persisted gateway selections use the
 * `gateway-model:`-prefixed unique id. Session receipts instead advertise the gateway
 * address `providerId:apiModelId` embedded in preset-specific ids — Pi as
 * `provider/model` (a bound Cherry model arrives as
 * `cherry-gateway/cherryai-subscription:<model>`), DeepSeek Harness as a JSON
 * `[route, address]` pair, Qwen with an `(openai)` suffix, Antigravity as
 * `gemini-api://<provider>/models/<model>` — so the bare-address prefix check misses
 * them. Matching a whole managed-provider segment split on every separator those
 * shapes use covers them all while a non-Cherry gateway model
 * (`cherry-gateway/openai:<model>`) stays visible. A bare gateway profile alias
 * (`cherry-gateway`, Grok's launch-bound row) carries no provider segment at all;
 * with no annotated `providerId` it is treated as Cherry-written, and the hook
 * annotates it with the bound model's provider so a non-Cherry alias stays visible.
 */
export function isManagedCherryLocalAgentModel(model: Pick<LocalAgentModelOption, 'id' | 'providerId'>): boolean {
  if (model.providerId) return isManagedCherryProviderId(model.providerId)
  const rawId = model.id.startsWith(GATEWAY_MODEL_PREFIX) ? model.id.slice(GATEWAY_MODEL_PREFIX.length) : model.id
  if (isUniqueModelId(rawId)) return isManagedCherryProviderId(parseUniqueModelId(rawId).providerId)
  if (isCherryGatewayProfileAliasId(model.id)) return true
  return rawId
    .split(/[^A-Za-z0-9-]+/)
    .some((segment) => isManagedCherryProviderId(segment) || isManagedCherryProfileSegment(segment))
}

export function useLocalAgentModelSelection(
  config: LocalAgentConfiguration | undefined,
  nativeModels: LocalAgentModelCatalog['models'],
  activeNativeModelId?: string
) {
  const { t } = useTranslation()
  const { updateNativeModel } = useUpdateAgent()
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
  const managedDeepSeekHarness = isDeepSeekHarness && !config?.env.DSH_HOME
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
    ? dshSessionAddress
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
  const gatewayProviderId =
    gatewayModelId && isUniqueModelId(gatewayModelId) ? parseUniqueModelId(gatewayModelId).providerId : undefined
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
        // A launch-bound gateway selection reaches Grok/Junie session receipts only as
        // the bare profile alias; annotate it with the bound model's provider so the
        // CherryAI visibility filter can classify that duplicate native row precisely.
        const boundGatewayProviderId =
          gatewayProviderId && isCherryGatewayProfileAliasId(model.id) ? gatewayProviderId : undefined
        return {
          ...model,
          ...(boundGatewayProviderId ? { providerId: boundGatewayProviderId } : {}),
          source: 'native' as const,
          tags
        }
      }),
    ...gatewayModels.map((model) => {
      const sourceProvider = providerById.get(model.providerId)
      return {
        id: `${GATEWAY_MODEL_PREFIX}${model.id}`,
        name: model.name,
        providerId: model.providerId,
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
    options.unshift({
      id: value,
      name: (gatewayModelId && models.find((model) => model.id === gatewayModelId)?.name) || nativeModel || value,
      providerId,
      group: providerId
        ? getProviderDisplayName(providerById.get(providerId)) || getProviderDisplayNameById(providerId)
        : undefined,
      source: gatewayModelId ? 'gateway' : 'native',
      restriction:
        providerId && isManagedCherryCloudModel(providerId) ? t('settings.doctor.error_category.model') : undefined
    })
  }
  const select = async (agent: AgentEntity, id?: string) => {
    const model = gatewayModels.find((model) => `${GATEWAY_MODEL_PREFIX}${model.id}` === id)
    if (managedDeepSeekHarness && model) {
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
  return {
    models: options,
    value,
    followCliLabel,
    select,
    sourceRestrictions,
    activeGatewayModel: !!dshSessionAddress && !!gatewayModelId,
    gatewayLoading: modelsLoading || providersLoading
  }
}
