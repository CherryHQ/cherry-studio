import { dshModelAddress } from '@cherrystudio/agent-runtime-deepseek-harness-acp/cli'
import { agentProviderService, type LocalAgentProviderPrecondition } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { modelRouterRegistry } from '@main/ai/routing'
import { acpPreset } from '@main/ai/runtime/acp/acpPresets'
import { listLocalAgentModels } from '@main/ai/runtime/LocalRuntimeDriver'
import { resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import {
  getLocalAgentPreset,
  getLocalAgentProtocol,
  type LocalAgentModelCatalog,
  type LocalAgentRuntime,
  localAgentModelConfig
} from '@shared/ai/localAgent'
import { getLocalAgentLaunchBinding } from '@shared/ai/localAgentModel'
import { type Model, parseUniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import type { createCherryCloudModelAccess } from '@shared/utils/cherryCloudModelAvailability'
import { isGatewayRoutableModel } from '@shared/utils/model'
import { isAgentOnlyProvider } from '@shared/utils/provider'

const logger = loggerService.withContext('RemoteLocalAgentModels')

/** Disjoint from Cherry providers because `isGatewayRoutableModel` rejects any providerId containing `:`. */
export const LOCAL_NATIVE_PROVIDER_PREFIX = 'local-agent:'

const NATIVE_CATALOG_TTL_MS = 30_000
const NATIVE_CATALOG_MAX_ENTRIES = 64

type CachedCatalog = {
  expiresAt: number
  models: LocalAgentModelCatalog['models']
}

const nativeCatalogCache = new Map<string, CachedCatalog>()
const inFlightNativeProbes = new Map<string, Promise<LocalAgentModelCatalog['models']>>()

export const localNativeProviderId = (providerId: string): string => `${LOCAL_NATIVE_PROVIDER_PREFIX}${providerId}`

export const isLocalNativeProviderId = (providerId: string): boolean =>
  providerId.startsWith(LOCAL_NATIVE_PROVIDER_PREFIX)

export function clearLocalAgentModelCache(): void {
  nativeCatalogCache.clear()
  inFlightNativeProbes.clear()
}

export function supportsLocalAgentGatewayModels(
  config: Pick<LocalAgentRuntime, 'presetId' | 'executableOverride' | 'args' | 'env'>
): boolean {
  if (config.executableOverride) return false
  const preset = getLocalAgentPreset(config.presetId)
  if (!preset || preset.retired) return false
  if (getLocalAgentLaunchBinding(preset.id)) return true
  const acp = acpPreset(preset.id)
  if (preset.gatewayModelEndpoint && acp?.applyGatewayModel) return true
  return acp?.supportsManagedGateway?.(config) ?? false
}

export function isLocalAgentGatewayModelEligible(
  binding: Pick<LocalAgentRuntime, 'presetId'>,
  model: Model,
  provider: Provider | undefined,
  cloud: Pick<ReturnType<typeof createCherryCloudModelAccess>, 'isSelectable'>
): boolean {
  if (
    !provider?.isEnabled ||
    isAgentOnlyProvider(provider) ||
    !model.isEnabled ||
    // External CLI agents keep a real model: only in-process Agent sessions route a registered model.
    modelRouterRegistry.get(model.id) ||
    !isGatewayRoutableModel(model) ||
    !cloud.isSelectable(model, true)
  ) {
    return false
  }
  if (binding.presetId === 'codex') {
    const address = formatGatewayModelId(provider.id, model.apiModelId ?? parseUniqueModelId(model.id).modelId)
    // `codex-overrides` passes TOML `-c` single-quoted literals; reject values that cannot be quoted cleanly.
    if (/['\r\n]/.test(address)) return false
  }
  return true
}

export function filterSelectableLocalNativeModels(
  binding: Pick<LocalAgentRuntime, 'presetId' | 'env'>,
  catalog: LocalAgentModelCatalog
): LocalAgentModelCatalog['models'] {
  const seen = new Set<string>()
  const isManagedDsh = binding.presetId === CodeCli.DEEPSEEK_HARNESS && !binding.env.DSH_HOME
  const deduped = catalog.models.filter((model) => {
    if (!model.id.trim() || seen.has(model.id)) return false
    if (isManagedDsh && dshModelAddress(model.id, DEEPSEEK_HARNESS_GATEWAY_ROUTE)) return false
    seen.add(model.id)
    return true
  })
  if (getLocalAgentProtocol(binding.presetId) === 'acp') {
    if (deduped.length === 0) return []
    const activeId = catalog.activeModel?.id
    if (activeId && !deduped.some((model) => model.id !== activeId)) return []
  }
  return deduped
}

function nativeProbeKey(binding: LocalAgentRuntime & LocalAgentProviderPrecondition): string {
  return JSON.stringify([
    binding.providerId,
    binding.providerCatalogFingerprint ?? null,
    binding.presetId ?? null,
    binding.executableOverride ?? null,
    binding.args,
    binding.env
  ])
}

async function runNativeProbe(
  binding: LocalAgentRuntime & LocalAgentProviderPrecondition
): Promise<LocalAgentModelCatalog['models']> {
  const probeConfig = {
    ...resolveLocalAgentCredentials(binding),
    ...localAgentModelConfig({ kind: 'native-default' })
  }
  const catalog = await listLocalAgentModels(probeConfig)
  return filterSelectableLocalNativeModels(binding, catalog)
}

export function peekCachedLocalNativeModels(
  binding: LocalAgentRuntime & LocalAgentProviderPrecondition
): LocalAgentModelCatalog['models'] | undefined {
  const key = nativeProbeKey(binding)
  const cached = nativeCatalogCache.get(key)
  if (!cached || cached.expiresAt <= Date.now()) return undefined
  return cached.models
}

export type NativeModelProbeResult = { ok: true; models: LocalAgentModelCatalog['models'] } | { ok: false }

export async function probeLocalNativeModels(
  binding: LocalAgentRuntime & LocalAgentProviderPrecondition,
  options: { bypassCache: boolean }
): Promise<NativeModelProbeResult> {
  const key = nativeProbeKey(binding)
  if (!options.bypassCache) {
    const cached = nativeCatalogCache.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      nativeCatalogCache.delete(key)
      nativeCatalogCache.set(key, cached)
      return { ok: true, models: cached.models }
    }
    if (cached) nativeCatalogCache.delete(key)
    const pending = inFlightNativeProbes.get(key)
    if (pending) {
      try {
        return { ok: true, models: await pending }
      } catch {
        return { ok: false }
      }
    }
  }

  const probe = runNativeProbe(binding)
  if (!options.bypassCache) inFlightNativeProbes.set(key, probe)
  try {
    const models = await probe
    if (nativeCatalogCache.has(key)) nativeCatalogCache.delete(key)
    else if (nativeCatalogCache.size >= NATIVE_CATALOG_MAX_ENTRIES) {
      const oldestKey = nativeCatalogCache.keys().next().value
      if (oldestKey !== undefined) nativeCatalogCache.delete(oldestKey)
    }
    nativeCatalogCache.set(key, { expiresAt: Date.now() + NATIVE_CATALOG_TTL_MS, models })
    return { ok: true, models }
  } catch (error) {
    if (options.bypassCache) nativeCatalogCache.delete(key)
    logger.debug('Failed to probe Local Agent native models', {
      presetId: binding.presetId,
      error: error instanceof Error ? error.message : String(error)
    })
    return { ok: false }
  } finally {
    if (!options.bypassCache && inFlightNativeProbes.get(key) === probe) {
      inFlightNativeProbes.delete(key)
    }
  }
}

export type VerifiedLocalNativeModel =
  | {
      status: 'ok'
      providerId: string
      catalogFingerprint: string | undefined
      modelId: string
    }
  | { status: 'unavailable' }

export async function verifyLocalNativeModel(
  agentId: string,
  selected: { providerId: string; modelId: string }
): Promise<VerifiedLocalNativeModel> {
  const agent = agentService.getAgent(agentId)
  const binding = agent?.type === 'local' ? agentProviderService.getBinding(agentId) : undefined
  if (!binding?.enabled || localNativeProviderId(binding.providerId) !== selected.providerId) {
    return { status: 'unavailable' }
  }
  const probe = await probeLocalNativeModels(binding, { bypassCache: true })
  if (!probe.ok || !probe.models.some((model) => model.id === selected.modelId)) {
    return { status: 'unavailable' }
  }
  return {
    status: 'ok',
    providerId: binding.providerId,
    catalogFingerprint: binding.providerCatalogFingerprint,
    modelId: selected.modelId
  }
}
