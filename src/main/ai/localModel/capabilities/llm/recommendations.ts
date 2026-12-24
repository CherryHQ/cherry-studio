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

const confidence: Record<LocalChatModelFit, number> = {
  not_recommended: 0,
  unverified: 1,
  runnable: 2,
  recommended: 3
}

/** An official measurement may lower the rating, but cannot override current memory pressure. */
export function resolveEffectiveChatFit(localFit: LocalChatModelFit, cloudFit?: LocalChatModelFit | null) {
  return cloudFit && confidence[cloudFit] <= confidence[localFit]
    ? { fit: cloudFit, fitSource: 'cloud' as const }
    : { fit: localFit, fitSource: 'local' as const }
}

export interface QuantCandidate {
  id: string
  modelId: string
  quant?: string
  priority?: number
  tuned: boolean
  mlx: boolean
  weightBytes: number
}

/** Filter for compatibility and fit before comparing releases of the same model. */
export function bestQuants(candidates: QuantCandidate[]) {
  const selected = new Map<string, string>()
  for (const candidate of candidates.toSorted(
    (a, b) =>
      Number(b.mlx) - Number(a.mlx) ||
      (a.priority ?? Infinity) - (b.priority ?? Infinity) ||
      Number(b.tuned) - Number(a.tuned) ||
      b.weightBytes - a.weightBytes
  )) {
    if (selected.has(candidate.modelId)) continue
    if (/(?:^|[^a-z0-9])(?:i?q[12](?!\d)|[12][ -]?bits?\b)/i.test([candidate.id, candidate.quant].join(' '))) continue
    selected.set(candidate.modelId, candidate.id)
  }
  return new Set(selected.values())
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
