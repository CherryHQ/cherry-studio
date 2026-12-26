import { application } from '@application'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { OAuthAuthenticationRequiredError } from '@main/services/oauth/errors'
import { isManagedCherryAiDefaultModel, isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  buildGatewayProviderSlugMap,
  findGatewayProviderIdByReadableSegmentOwner,
  formatGatewayModelId,
  getGatewayLegacyProviderSegment,
  isGatewayReadableProviderSegment,
  parseGatewayModelAddress
} from '@shared/utils/apiGateway'
import { isGatewayRoutableModel, isPublicGatewayRoutableModel, stripClaudeContextMarker } from '@shared/utils/model'
import { isAgentOnlyProvider, isExternalCliProvider, isLoginBasedProvider } from '@shared/utils/provider'

const logger = loggerService.withContext('ApiGatewayModels')
const CLOUD_CATALOG_WAIT_MS = 1_000

/**
 * OpenAI `/v1/models`-shaped model entry surfaced by the gateway. Defined locally —
 * the renderer's old `ApiModel` type is gone in the new data model.
 */
export interface ApiModel {
  id: string
  object: 'model'
  created: number
  owned_by: string
}

export interface ApiModelsResponse {
  object: 'list'
  data: ApiModel[]
}

/** Optional pagination filter for the gateway `/v1/models` listing. */
export interface ModelsFilter {
  offset?: number
  limit?: number
}

export interface ResolvedGatewayModelAddress {
  providerId: string
  apiModelId: string
  uniqueModelId: UniqueModelId
  provider: Provider
  model: Model
}

function gatewayModelError(message: string, status: number): Error & { status: number } {
  const error = new Error(message) as Error & { status: number }
  error.status = status
  return error
}

async function getGatewayCherryCloudModelIds(): Promise<Set<UniqueModelId>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const sync = application.get('CherryCloudService').syncEntitledModelsIfStale()
    const result = await Promise.race([
      sync,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, CLOUD_CATALOG_WAIT_MS, undefined)
      })
    ])
    return new Set(result?.gatewayAvailableModelIds)
  } catch (error) {
    logger.warn('Failed to check Cherry Cloud gateway model access', error as Error)
    return new Set()
  } finally {
    clearTimeout(timer)
  }
}

/** Enabled providers from the data layer (`ProviderService`, not Redux). */
function getAvailableProviders(): Provider[] {
  try {
    return providerService.list({ enabled: true })
  } catch (error) {
    logger.error('Failed to list providers', error as Error)
    return []
  }
}

type GatewaySlugIdentity = { id: string; name?: string | null; presetProviderId?: string | null }

/**
 * Every stored provider identity for slug allocation (including disabled
 * ones), via the narrow projection — no per-provider runtime hydration. The
 * catalog lists only enabled providers, but the slug map must be built from
 * the same population the resolver uses, or a disabled provider still
 * occupies its slug at resolve time and the advertised address points at
 * the wrong owner.
 */
function getSlugIdentities(fallback: GatewaySlugIdentity[]): GatewaySlugIdentity[] {
  try {
    return providerService.listProviderIdentities()
  } catch (error) {
    logger.error('Failed to list providers for slug allocation', error as Error)
    return fallback
  }
}

/** All enabled models across enabled providers, via `ModelService`. */
async function listAllAvailableModels(providers?: Provider[]): Promise<Model[]> {
  try {
    if (!providers) {
      return modelService.list({ enabled: true })
    }
    const models: Model[] = []
    for (const provider of providers) {
      try {
        models.push(...modelService.list({ providerId: provider.id, enabled: true }))
      } catch (error) {
        logger.error(`Failed to list models for provider ${provider.id}`, error as Error)
      }
    }
    return models
  } catch (error) {
    logger.error('Failed to list available models', error as Error)
    return []
  }
}

/** The gateway address that selects a catalog model, honoring its `apiModelId`. */
export function gatewayAddressForUniqueModelId(uniqueModelId: UniqueModelId): string {
  const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
  let apiModelId = modelId
  try {
    apiModelId = modelService.getByKey(providerId, modelId).apiModelId ?? modelId
  } catch {
    // A model outside the catalog falls back to its internal id.
  }
  return formatGatewayModelId(providerId, apiModelId)
}

/**
 * Project a data-layer `Model` into the OpenAI `/v1/models` entry shape. The `id` is
 * the human-readable gateway address `"providerSlug:apiModelId"` — the slug is the
 * stable provider id for registry providers and `slugifiedName~ownerId` (reserved
 * `~` separator, see `@shared/utils/apiGateway`) for opaque UUID (manually added)
 * providers, so third-party pickers never show a raw UUID. A generated slug
 * never contains `:` or `@`, so no hostname leaks into the id through the
 * slug (stable registry ids pass through verbatim as before). `owned_by`
 * stays the provider display name for clients that render it.
 */
function transformModelToOpenAi(model: Model, provider?: Provider, slugMap?: Map<string, string>): ApiModel {
  const apiModelId = model.apiModelId ?? parseUniqueModelId(model.id).modelId
  const slug = slugMap?.get(model.providerId) ?? model.providerId
  return {
    id: formatGatewayModelId(slug, apiModelId),
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: model.ownedBy || provider?.name || model.providerId
  }
}

/** Legacy opaque address (`providerId:apiModelId`) for a catalog model, if addressable. */
function legacyModelAddress(model: Model, apiModelId: string): string | undefined {
  try {
    return formatGatewayModelId(model.providerId, apiModelId)
  } catch {
    return undefined
  }
}

/**
 * Look up a readable slug in the map built from every stored provider identity.
 * The allocated slug owner always wins: allocation guarantees an allocated
 * slug is the segment its owner advertises (and never another provider's raw
 * id), so a restored raw-id claimant that legitimately holds its segment in
 * the map keeps routing to itself. Only when no provider allocates the
 * segment does the owner-suffix fallback apply — a spelling saved before
 * its owner was renamed, whose name prefix is now stale, including a
 * collision-suffixed variant (`<base>-2`) the owner advertised before the
 * rename freed it, while the base is still a current raw id (see
 * `findGatewayProviderIdByReadableSegmentOwner`, which refuses prefixes
 * slug generation could never emit, matches suffixes case-exactly, and
 * never hands a suffixed segment whose base no current provider owns to
 * the suffix owner — a deleted claimant's address must fail, not switch).
 */
function resolveProviderBySlug(providerSegment: string): Provider | undefined {
  let slugMap: Map<string, string>
  try {
    slugMap = buildGatewayProviderSlugMap(providerService.listProviderIdentities())
  } catch {
    return undefined
  }
  const ownerId =
    [...slugMap].find(([, slug]) => slug === providerSegment)?.[0] ??
    findGatewayProviderIdByReadableSegmentOwner(providerSegment, slugMap.keys())
  if (!ownerId) return undefined
  try {
    return providerService.getByProviderId(ownerId)
  } catch {
    return undefined
  }
}

/**
 * Resolve a provider segment (raw id or readable slug) to its real provider record.
 * Marked segments (readable slugs, identified by the reserved `~` separator)
 * resolve ONLY through the slug map — the single allocation authority —
 * plus its owner-suffix fallback for a stale name prefix after a rename.
 * An exact-lookup fallthrough would bypass the map's claim decisions
 * whenever the map misses (e.g. the identity projection failed), letting a
 * raw provider id equal to a readable slug win a segment the map never
 * assigned to it. Unmarked segments keep exact lookup first and fall back
 * to the map.
 */
function resolveProviderBySegment(providerSegment: string): Provider {
  if (isGatewayReadableProviderSegment(providerSegment)) {
    const bySlug = resolveProviderBySlug(providerSegment)
    if (bySlug) return bySlug
    throw gatewayModelError(`Model "${providerSegment}" is not available through the API gateway`, 400)
  }
  try {
    return providerService.getByProviderId(providerSegment)
  } catch {
    const bySlug = resolveProviderBySlug(providerSegment)
    if (bySlug) return bySlug
    throw gatewayModelError(`Model "${providerSegment}" is not available through the API gateway`, 400)
  }
}

export async function assertGatewayModelAccess(target: ResolvedGatewayModelAddress, address: string): Promise<void> {
  if (!isManagedCherryCloudModel(target.providerId)) return
  const snapshot = await application
    .get('CherryCloudService')
    .syncEntitledModelsIfStale()
    .catch((error: unknown) => {
      logger.warn('Failed to check Cherry Cloud gateway model access', error as Error)
      return undefined
    })
  if (!snapshot?.gatewayAvailableModelIds?.includes(target.uniqueModelId)) {
    throw gatewayModelError(`Model "${address}" is not available through the API gateway`, 400)
  }
}

/** Resolve an enabled gateway model by its `provider segment:apiModelId` address (raw id or readable slug). */
export async function resolveGatewayModelAddress(
  modelAddress: string,
  internal = false
): Promise<ResolvedGatewayModelAddress> {
  const parsed = parseGatewayModelAddress(modelAddress)
  if (!parsed) {
    throw gatewayModelError(`Invalid model format: "${modelAddress}". Expected "providerId:apiModelId".`, 400)
  }

  const { providerSegment, apiModelId } = parsed
  if (isManagedCherryAiDefaultModel(providerSegment, apiModelId)) {
    throw gatewayModelError('CherryAI managed default model is not available through the API gateway', 400)
  }

  let provider: Provider
  try {
    provider = resolveProviderBySegment(providerSegment)
  } catch (error) {
    if (error instanceof OAuthAuthenticationRequiredError) throw error
    throw gatewayModelError(`Model "${modelAddress}" is not available through the API gateway`, 400)
  }
  const providerId = provider.id
  if (isManagedCherryAiDefaultModel(providerId, apiModelId)) {
    throw gatewayModelError('CherryAI managed default model is not available through the API gateway', 400)
  }
  if (isExternalCliProvider(provider)) {
    throw gatewayModelError(`Model "${modelAddress}" is not available through the API gateway`, 400)
  }
  if (isLoginBasedProvider(provider) && provider.authMethods?.includes('oauth')) {
    const authConfig = providerService.getAuthConfig(providerId)
    if (authConfig?.type !== 'oauth' || !authConfig.accessToken) {
      throw new OAuthAuthenticationRequiredError(providerId)
    }
  }
  if (!provider.isEnabled) {
    throw gatewayModelError(`Model "${modelAddress}" is not available through the API gateway`, 400)
  }

  const isRoutableModel = internal ? isGatewayRoutableModel : isPublicGatewayRoutableModel
  const candidates = modelService
    .list({ providerId, enabled: true })
    .filter((candidate) => isRoutableModel(candidate))
    .map((candidate) => ({ candidate, id: candidate.apiModelId ?? parseUniqueModelId(candidate.id).modelId }))
  // Exact ids win, so catalog models whose id itself ends in `[1m]` stay addressable. Otherwise fall
  // back to the id without a Claude Code context marker / trailing whitespace (e.g. `model [1M]`, or
  // `model ` after Claude Code strips the bracket token from a spaced marker).
  const normalizedApiModelId = stripClaudeContextMarker(apiModelId)
  const match =
    candidates.find(({ id }) => id === apiModelId) ??
    (normalizedApiModelId && normalizedApiModelId !== apiModelId
      ? candidates.find(({ id }) => id === normalizedApiModelId)
      : undefined)
  if (!match) {
    throw gatewayModelError(`Model "${modelAddress}" is not available through the API gateway`, 400)
  }

  return { providerId, apiModelId: match.id, uniqueModelId: match.candidate.id, provider, model: match.candidate }
}

export async function getGatewayModelCatalog(): Promise<
  { apiModel: ApiModel; name: string; model: Model; legacyId: string }[]
> {
  try {
    const providers = getAvailableProviders()
    const gatewayCloudModels = providers.some((provider) => isManagedCherryCloudModel(provider.id))
      ? await getGatewayCherryCloudModelIds()
      : null
    const models = await listAllAvailableModels(providers)
    const slugMap = buildGatewayProviderSlugMap(getSlugIdentities(providers))

    // Deduplicate by the human-readable gateway id ("providerSlug:apiModelId").
    // The legacy opaque address ("providerId:apiModelId") stays routable as an
    // alias (see resolveGatewayModelAddress) and is exposed as `legacyId` so the
    // UI can still find a model from a previously copied id.
    const uniqueModels = new Map<string, { apiModel: ApiModel; name: string; model: Model; legacyId: string }>()
    for (const model of models) {
      const provider = providers.find((p) => p.id === model.providerId)
      // External-CLI providers carry no app-side credentials and cannot be proxied.
      if (provider && isAgentOnlyProvider(provider)) {
        continue
      }
      // Same routable-model predicate as the renderer's gateway picker — the
      // listing must never advertise a model the proxy cannot route.
      if (!isPublicGatewayRoutableModel(model)) {
        continue
      }
      if (isManagedCherryCloudModel(model.providerId) && !gatewayCloudModels?.has(model.id)) {
        continue
      }

      const apiModelId = model.apiModelId ?? parseUniqueModelId(model.id).modelId
      let apiModel: ApiModel
      try {
        apiModel = transformModelToOpenAi(model, provider, slugMap)
      } catch {
        // Un-addressable (e.g. provider id containing `:` or the managed
        // CherryAI default): skip it but keep every other valid model.
        continue
      }
      // In a restored pre-validation database a claimant's raw id can equal
      // another provider's readable slug; that legacy address then resolves
      // to the slug owner, not this model, so expose the readable address.
      // `getGatewayLegacyProviderSegment` is the single rule for when the
      // raw segment still identifies this provider (shared with internal
      // consumers such as DeepSeek Harness session addressing).
      const advertisedSegment = slugMap.get(model.providerId) ?? model.providerId
      const legacyId =
        getGatewayLegacyProviderSegment(model.providerId, slugMap) === advertisedSegment
          ? apiModel.id
          : (legacyModelAddress(model, apiModelId) ?? apiModel.id)
      if (!uniqueModels.has(apiModel.id)) {
        uniqueModels.set(apiModel.id, { apiModel, name: model.name, model, legacyId })
      }
    }

    return Array.from(uniqueModels.values())
  } catch (error) {
    logger.error('Error getting models', error as Error)
    return []
  }
}

/** Build the optionally paginated OpenAI `/v1/models` listing. */
export async function getModels({ offset = 0, limit }: ModelsFilter = {}): Promise<ApiModelsResponse> {
  const catalog = await getGatewayModelCatalog()
  const page = limit === undefined ? catalog.slice(Math.max(offset, 0)) : catalog.slice(offset, offset + limit)
  logger.info('Models retrieved', { returned: page.length, available: catalog.length })
  return { object: 'list', data: page.map(({ apiModel }) => apiModel) }
}
