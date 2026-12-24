import type { LocalModelCatalog } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import type { LocalChatModelFit } from '@shared/data/presets/localModel'

const logger = loggerService.withContext('chatRecommendations')
export type OfficialProfile = LocalModelCatalog['officialProfiles'][number]
type Recommendation = OfficialProfile['models'][number]
export interface RecommendationHost {
  platform: string
  arch: string
  cpu: string
  gpu: string | null
  ramBytes: number
  vramBytes: number | null
}

const GIB = 1024 ** 3

function matchesPattern(value: string | null, pattern: string): boolean {
  if (!value) return false
  try {
    return new RegExp(pattern, 'i').test(value)
  } catch (error) {
    logger.warn('Ignoring invalid official profile match regex', { pattern, error: String(error) })
    return false
  }
}

const DISCRETE_GPU_RE = /\b(nvidia|geforce|rtx|gtx|quadro|tesla|arc|rx\s*\d)/i

function matchesGpuPattern(host: RecommendationHost, pattern: string): boolean {
  if (matchesPattern(host.gpu, pattern)) return true
  if (host.gpu && DISCRETE_GPU_RE.test(host.gpu)) return false
  return matchesPattern(host.cpu, pattern)
}

export function matchOfficialProfile(
  host: RecommendationHost,
  profiles: readonly OfficialProfile[]
): OfficialProfile | null {
  const ramGB = host.ramBytes / GIB
  const vramGB = host.vramBytes != null ? host.vramBytes / GIB : null

  for (const profile of profiles) {
    const { match } = profile
    if (match.platform !== undefined && match.platform !== host.platform) continue
    if (match.arch !== undefined && match.arch !== host.arch) continue
    if (match.cpuPattern !== undefined && !matchesPattern(host.cpu, match.cpuPattern)) continue
    if (match.gpuPattern !== undefined && !matchesGpuPattern(host, match.gpuPattern)) continue
    if (match.minRamGB !== undefined && ramGB < match.minRamGB) continue
    if (match.maxRamGB !== undefined && ramGB > match.maxRamGB) continue
    if (match.minVramGB !== undefined && (vramGB === null || vramGB < match.minVramGB)) continue
    if (match.maxVramGB !== undefined && (vramGB === null || vramGB > match.maxVramGB)) continue
    return profile
  }
  return null
}

export function resolveEffectiveChatFit(params: {
  cloudFit: LocalChatModelFit | null | undefined
  localFit: LocalChatModelFit
  weightBytes: number | undefined
  totalMemoryPoolBytes: number
}): { fit: LocalChatModelFit; fitSource: 'cloud' | 'local' } {
  const { cloudFit, localFit, weightBytes, totalMemoryPoolBytes } = params
  if (cloudFit != null) {
    // Physical OOM guard: never mark a model runnable when raw weights alone fill the entire machine pool.
    if (weightBytes !== undefined && totalMemoryPoolBytes > 0 && weightBytes >= totalMemoryPoolBytes) {
      return { fit: 'not_recommended', fitSource: 'cloud' }
    }
    return { fit: cloudFit, fitSource: 'cloud' }
  }
  return { fit: localFit, fitSource: 'local' }
}

export function recommendationsFor(host: RecommendationHost, snapshot: LocalModelCatalog) {
  const overrides = new Map<string, Recommendation>()
  for (const entry of snapshot.models) overrides.set(entry.id, entry)

  const matchedProfile = matchOfficialProfile(host, snapshot.officialProfiles)
  if (matchedProfile) {
    for (const profileModel of matchedProfile.models) {
      const base = overrides.get(profileModel.id)
      const merged: Recommendation = {
        ...(base ?? { id: profileModel.id, fit: null }),
        fit: profileModel.fit ?? base?.fit ?? 'recommended',
        ...(profileModel.priority !== undefined && { priority: profileModel.priority }),
        ...(profileModel.contextSize !== undefined && { contextSize: profileModel.contextSize }),
        ...(profileModel.reason !== undefined && { reason: profileModel.reason })
      }
      overrides.set(profileModel.id, merged)
    }
  }

  return overrides
}
