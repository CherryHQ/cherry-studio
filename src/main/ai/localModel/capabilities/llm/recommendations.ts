import type { LocalModelCatalog, LocalModelRelease } from '@cherrystudio/provider-registry'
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

/** An official measurement may lower the rating, but unsafe local memory bounds still block promotion. */
export function resolveEffectiveChatFit(localFit: LocalChatModelFit, cloudFit?: LocalChatModelFit | null) {
  if (!cloudFit) return { fit: localFit, fitSource: 'local' as const }
  // Honor official cloud recommendations once local checks confirm the model can run, while keeping unsafe local bounds.
  if (confidence[cloudFit] <= confidence[localFit] || (localFit === 'runnable' && cloudFit === 'recommended')) {
    return { fit: cloudFit, fitSource: 'cloud' as const }
  }
  return { fit: localFit, fitSource: 'local' as const }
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

function isLowBitQuant({ id, quant }: Pick<QuantCandidate, 'id' | 'quant'>) {
  return /(?:^|[^a-z0-9])(?:i?q[12](?!\d)|[12][ -]?bits?\b)/i.test([id, quant].join(' '))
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
    if (isLowBitQuant(candidate)) continue
    selected.set(candidate.modelId, candidate.id)
  }
  return new Set(selected.values())
}

export function profileSettings(profile: OfficialProfile | null, release: LocalModelRelease) {
  const exact = profile?.models.find((m) => m.id === release.id && (!m.modelId || m.modelId === release.modelId))
  return {
    fit: exact?.fit ?? release.fit,
    contextSize: Math.min(exact?.contextSize ?? release.contextSize, release.contextWindow)
  }
}

export function recommendationsFor(
  host: RecommendationHost,
  snapshot: LocalModelCatalog,
  localFits: ReadonlyMap<string, LocalChatModelFit>
) {
  const overrides = new Map<string, Recommendation>()
  const releases = [...snapshot.models, ...(snapshot.engineModels ?? [])]
  const profile = matchOfficialProfile(host, snapshot.officialProfiles)
  const candidates = releases.flatMap((release) => {
    const local = localFits.get(release.id)
    if (!local) return []
    const { fit: cloudFit, contextSize } = profileSettings(profile, release)
    const { fit } = resolveEffectiveChatFit(local, cloudFit)
    const eligible = fit === 'recommended' || fit === 'runnable'
    overrides.set(release.id, {
      id: release.id,
      fit: cloudFit,
      contextSize,
      priority: eligible ? release.priority : undefined
    })
    if (!profile || !eligible) return []
    return [{ release, local, bytes: release.files.reduce((sum, file) => sum + file.sizeBytes, 0) }]
  })

  for (const preference of profile?.models ?? []) {
    const exact = releases.find((r) => r.id === preference.id)
    const modelId = preference.modelId ?? exact?.modelId
    if (!modelId || (exact && exact.modelId !== modelId)) continue
    if (preference.fit === 'not_recommended' || preference.fit === 'unverified') continue

    const selected = candidates
      .filter(({ release }) => release.modelId === modelId)
      .sort(
        (a, b) =>
          confidence[b.local] - confidence[a.local] ||
          Number(isLowBitQuant(a.release)) - Number(isLowBitQuant(b.release)) ||
          Number(b.release.id === preference.id) - Number(a.release.id === preference.id) ||
          a.bytes - b.bytes ||
          a.release.id.localeCompare(b.release.id)
      )[0]?.release
    if (!selected) continue

    // A different quantization or engine inherits only the family's ordering.
    const base = overrides.get(selected.id)!
    overrides.set(selected.id, {
      ...base,
      priority: preference.priority ?? base.priority,
      ...(selected.id === preference.id && {
        fit: preference.fit ?? base.fit ?? 'recommended',
        reason: preference.reason
      })
    })
  }
  return overrides
}
