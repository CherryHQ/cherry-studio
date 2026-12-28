import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import { loggerService } from '@logger'
import {
  getLocalPermissionChoice,
  type CachedAcpCapabilities,
  type LocalAgentConfiguration,
  type LocalAgentRuntime,
  type LocalAgentSessionInfo
} from '@shared/ai/localAgent'

import { ACP_LAUNCH_BYPASS_VALUE } from './acpPermissionPolicy'

const logger = loggerService.withContext('AcpCapabilityCache')
const CACHE_KEY = 'local_agent.acp_capabilities' as const
const MAX_CACHED_ENTRIES = 64

type CacheIdentity = Pick<LocalAgentConfiguration, 'presetId' | 'executableOverride' | 'args' | 'env'> &
  Partial<Pick<LocalAgentRuntime, 'providerId' | 'providerCatalogFingerprint'>>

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
    JSON.stringify([
      config.providerId ?? null,
      config.providerCatalogFingerprint ?? null,
      config.presetId ?? null,
      config.executableOverride ?? null,
      config.args ?? [],
      sortedEnv
    ])
  )
}

function readStore(): Record<string, CachedAcpCapabilities> | undefined {
  try {
    const cache = application.getExisting('CacheService')
    if (!cache) return undefined
    const raw = cache.get(CACHE_KEY)
    return raw && typeof raw === 'object' ? (raw as Record<string, CachedAcpCapabilities>) : {}
  } catch {
    return undefined
  }
}

function writeStore(next: Record<string, CachedAcpCapabilities>): void {
  try {
    const cache = application.getExisting('CacheService')
    if (!cache) return
    cache.set(CACHE_KEY, next)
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
  const thoughtLevel =
    (resolvedModelId ? cached.perModelThoughtLevels?.[resolvedModelId] : undefined) ?? cached.thoughtLevel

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
    resume: cached.resume
  }
}

export function hasCachedAcpLaunchBypassOnly(config: CacheIdentity): boolean {
  const cached = getCachedAcpCapabilities(config)
  if (!cached) return false
  return getLocalPermissionChoice(cached.launchPermission, 'bypassPermissions')?.value === ACP_LAUNCH_BYPASS_VALUE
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
    resume: info.resume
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

export function clearAcpCapabilitiesCache(): void {
  writeStore({})
}
