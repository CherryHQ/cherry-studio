import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import { loggerService } from '@logger'
import {
  getLocalPermissionChoice,
  type LocalAgentConfiguration,
  type LocalAgentModelCatalog,
  type LocalAgentSessionInfo
} from '@shared/ai/localAgent'
import type { CachedAcpCapabilities } from '@shared/data/cache/cacheValueTypes'

import { ACP_LAUNCH_BYPASS_VALUE } from './acpPermissionPolicy'

const logger = loggerService.withContext('AcpCapabilityCache')
const CACHE_KEY = 'local_agent.acp_capabilities' as const
const MAX_CACHED_ENTRIES = 64

type CacheIdentity = Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args' | 'env'>

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Stable non-secret digest for an ACP launch configuration. Environment values
 * are hashed so credentials never appear in persisted cache keys.
 */
export function acpCapabilityCacheKey(config: CacheIdentity): string {
  const sortedEnv = Object.entries(config.env ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => [key, sha256(value)])
  return sha256(
    JSON.stringify([config.presetId ?? null, config.executableOverride ?? null, config.args ?? [], sortedEnv])
  )
}

function readStore(): Record<string, CachedAcpCapabilities> | undefined {
  try {
    const cache = application.getExisting('CacheService')
    if (!cache) return undefined
    const raw = typeof cache.getPersist === 'function' ? cache.getPersist(CACHE_KEY) : cache.get(CACHE_KEY)
    return raw && typeof raw === 'object' ? (raw as Record<string, CachedAcpCapabilities>) : {}
  } catch {
    return undefined
  }
}

function writeStore(next: Record<string, CachedAcpCapabilities>): void {
  try {
    const cache = application.getExisting('CacheService')
    if (!cache) return
    if (typeof cache.setPersist === 'function') cache.setPersist(CACHE_KEY, next)
    else cache.set(CACHE_KEY, next)
  } catch (error) {
    logger.debug('Failed to persist ACP capability cache', { error })
  }
}

export function getCachedAcpCapabilities(config: CacheIdentity): CachedAcpCapabilities | undefined {
  const store = readStore()
  if (!store) return undefined
  const entry = store[acpCapabilityCacheKey(config)]
  if (!entry || entry.schemaVersion !== 1 || !Array.isArray(entry.models)) return undefined
  return entry
}

export function buildCachedAcpSessionInfo(
  cached: CachedAcpCapabilities,
  preferredModelId?: string
): LocalAgentSessionInfo {
  const resolvedModelId = preferredModelId ?? cached.activeModel?.id
  const matchedModel = resolvedModelId ? cached.models.find((model) => model.id === resolvedModelId) : undefined
  const activeModel = matchedModel
    ? { id: matchedModel.id, ...(matchedModel.name ? { name: matchedModel.name } : {}) }
    : preferredModelId
      ? { id: preferredModelId }
      : cached.activeModel
  const fallbackThoughtLevel =
    cached.thoughtLevel &&
    (!cached.thoughtLevel.modelId || !resolvedModelId || cached.thoughtLevel.modelId === resolvedModelId)
      ? cached.thoughtLevel
      : undefined
  const thoughtLevel =
    (resolvedModelId ? cached.perModelThoughtLevels?.[resolvedModelId] : undefined) ?? fallbackThoughtLevel

  return {
    models: cached.models,
    ...(activeModel ? { activeModel } : {}),
    ...(cached.modelSelection ? { modelSelection: cached.modelSelection } : {}),
    ...(cached.mode ? { mode: cached.mode } : {}),
    ...(cached.hostPermission ? { hostPermission: cached.hostPermission } : {}),
    ...(cached.launchPermission ? { launchPermission: cached.launchPermission } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(cached.configOptions ? { configOptions: cached.configOptions } : {}),
    ...(cached.subscriptionUsage ? { subscriptionUsage: cached.subscriptionUsage } : {}),
    images: cached.images,
    ...(cached.audio !== undefined ? { audio: cached.audio } : {}),
    resume: cached.resume,
    ...(cached.fork !== undefined ? { fork: cached.fork } : {}),
    ...(cached.forkTurn !== undefined ? { forkTurn: cached.forkTurn } : {})
  }
}

export function hasCachedAcpLaunchBypassOnly(config: CacheIdentity): boolean {
  const cached = getCachedAcpCapabilities(config)
  if (!cached) return false
  return getLocalPermissionChoice(cached.launchPermission, 'bypassPermissions')?.value === ACP_LAUNCH_BYPASS_VALUE
}

export function hasCachedAcpForkUnsupported(config: CacheIdentity): boolean {
  return getCachedAcpCapabilities(config)?.fork === false
}

function stripLiveOnlyConfigOptions(
  options: LocalAgentSessionInfo['configOptions']
): LocalAgentSessionInfo['configOptions'] {
  const filtered = options?.filter((option) => option.liveOnly !== true)
  return filtered?.length ? filtered : undefined
}

function comparableSnapshot(entry: CachedAcpCapabilities): Omit<CachedAcpCapabilities, 'updatedAt'> {
  const { updatedAt: _updatedAt, ...rest } = entry
  return rest
}

/**
 * Passively records verified live ACP session metadata so subsequent opens and
 * offline interactions do not have to wait for a cold handshake.
 */
export function recordAcpCapabilities(config: CacheIdentity, info: LocalAgentSessionInfo): void {
  const store = readStore()
  if (!store) return
  const key = acpCapabilityCacheKey(config)
  const previous = store[key]
  const activeModelId = info.activeModel?.id
  const perModelThoughtLevels =
    previous?.perModelThoughtLevels || (activeModelId && info.thoughtLevel)
      ? {
          ...previous?.perModelThoughtLevels,
          ...(activeModelId && info.thoughtLevel ? { [activeModelId]: info.thoughtLevel } : {})
        }
      : undefined
  const configOptions = stripLiveOnlyConfigOptions(info.configOptions)
  const next: CachedAcpCapabilities = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    ...(config.presetId ? { presetId: config.presetId } : {}),
    ...(info.protocolInfo?.agent?.version ? { agentVersion: info.protocolInfo.agent.version } : {}),
    models: info.models,
    ...(info.activeModel ? { activeModel: info.activeModel } : {}),
    ...(info.modelSelection ? { modelSelection: info.modelSelection } : {}),
    ...(perModelThoughtLevels && Object.keys(perModelThoughtLevels).length ? { perModelThoughtLevels } : {}),
    ...(info.mode ? { mode: info.mode } : {}),
    ...(info.hostPermission ? { hostPermission: info.hostPermission } : {}),
    ...(info.launchPermission ? { launchPermission: info.launchPermission } : {}),
    ...(info.thoughtLevel ? { thoughtLevel: info.thoughtLevel } : {}),
    ...(configOptions ? { configOptions } : {}),
    ...(info.subscriptionUsage ? { subscriptionUsage: info.subscriptionUsage } : {}),
    images: info.images,
    ...(info.audio !== undefined ? { audio: info.audio } : {}),
    resume: info.resume,
    ...(info.fork !== undefined ? { fork: info.fork } : {}),
    ...(info.forkTurn !== undefined ? { forkTurn: info.forkTurn } : {})
  }

  if (previous && isDeepStrictEqual(comparableSnapshot(previous), comparableSnapshot(next))) return

  const trimmed = Object.fromEntries(
    Object.entries({ ...store, [key]: next })
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CACHED_ENTRIES)
  )
  writeStore(trimmed)
}

/**
 * Refreshes cached ACP models from a management-page `listModels` probe while
 * preserving verified live permission/config metadata (or seeds an initial entry
 * when models are reported before any chat has connected).
 */
export function recordAcpModelCatalog(config: CacheIdentity, catalog: LocalAgentModelCatalog): void {
  const store = readStore()
  if (!store) return
  const key = acpCapabilityCacheKey(config)
  const previous = store[key]
  if (!previous && catalog.models.length === 0) return

  const validModelIds = new Set(catalog.models.map((model) => model.id))
  const perModelThoughtLevels: NonNullable<CachedAcpCapabilities['perModelThoughtLevels']> = {}
  if (previous?.perModelThoughtLevels) {
    for (const [modelId, effort] of Object.entries(previous.perModelThoughtLevels)) {
      if (validModelIds.size === 0 || validModelIds.has(modelId)) perModelThoughtLevels[modelId] = effort
    }
  }
  const activeModel =
    previous?.activeModel && validModelIds.has(previous.activeModel.id)
      ? (catalog.models.find((model) => model.id === previous.activeModel!.id) ?? previous.activeModel)
      : (catalog.activeModel ?? previous?.activeModel)
  const fallbackThoughtLevel =
    previous?.thoughtLevel &&
    (!previous.thoughtLevel.modelId || !activeModel?.id || previous.thoughtLevel.modelId === activeModel.id)
      ? previous.thoughtLevel
      : undefined
  const activeThoughtLevel =
    (activeModel?.id ? perModelThoughtLevels[activeModel.id] : undefined) ?? fallbackThoughtLevel

  const next: CachedAcpCapabilities = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    ...(config.presetId ? { presetId: config.presetId } : {}),
    ...(previous?.agentVersion ? { agentVersion: previous.agentVersion } : {}),
    models: catalog.models,
    ...(activeModel
      ? { activeModel: { id: activeModel.id, ...(activeModel.name ? { name: activeModel.name } : {}) } }
      : {}),
    ...(catalog.models.length > 0
      ? { modelSelection: previous?.modelSelection === 'current-only' ? 'current-only' : 'selectable' }
      : previous?.modelSelection
        ? { modelSelection: previous.modelSelection }
        : {}),
    ...(Object.keys(perModelThoughtLevels).length ? { perModelThoughtLevels } : {}),
    ...(previous?.mode ? { mode: previous.mode } : {}),
    ...(previous?.hostPermission ? { hostPermission: previous.hostPermission } : {}),
    ...(previous?.launchPermission ? { launchPermission: previous.launchPermission } : {}),
    ...(activeThoughtLevel ? { thoughtLevel: activeThoughtLevel } : {}),
    ...(previous?.configOptions ? { configOptions: previous.configOptions } : {}),
    ...((catalog.subscriptionUsage ?? previous?.subscriptionUsage) ? { subscriptionUsage: true } : {}),
    images: previous?.images ?? false,
    ...(previous?.audio !== undefined ? { audio: previous.audio } : {}),
    resume: previous?.resume ?? false,
    ...(previous?.fork !== undefined ? { fork: previous.fork } : {}),
    ...(previous?.forkTurn !== undefined ? { forkTurn: previous.forkTurn } : {})
  }

  if (previous && isDeepStrictEqual(comparableSnapshot(previous), comparableSnapshot(next))) return

  const trimmed = Object.fromEntries(
    Object.entries({ ...store, [key]: next })
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CACHED_ENTRIES)
  )
  writeStore(trimmed)
}

export function invalidateAcpCapabilities(config: CacheIdentity): void {
  const store = readStore()
  if (!store) return
  const key = acpCapabilityCacheKey(config)
  if (!(key in store)) return
  const next = { ...store }
  delete next[key]
  writeStore(next)
}

export function invalidateAcpCapabilitiesIfVersionChanged(
  config: CacheIdentity,
  agentVersion: string | undefined
): void {
  if (!agentVersion) return
  const existing = getCachedAcpCapabilities(config)
  if (existing?.agentVersion && existing.agentVersion !== agentVersion) {
    invalidateAcpCapabilities(config)
  }
}

export function invalidateAcpCapabilitiesByPreset(presetId: string): void {
  const store = readStore()
  if (!store) return
  let changed = false
  const next: Record<string, CachedAcpCapabilities> = {}
  for (const [key, entry] of Object.entries(store)) {
    if (entry.presetId === presetId) {
      changed = true
      continue
    }
    next[key] = entry
  }
  if (changed) writeStore(next)
}

export function clearAcpCapabilitiesCache(): void {
  writeStore({})
}
