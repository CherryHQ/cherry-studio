import type { Candidate, ModelRow, ProviderRow } from '../types'
import type { Registry } from './catalog'
import { providerBaseUrl } from './catalog'

export interface BuildOptions {
  registry: Registry | null
  edition?: string
}

export function enabledApiKey(provider: ProviderRow): string | null {
  for (const entry of provider.apiKeys ?? []) {
    if (entry.isEnabled === false) continue
    if (typeof entry.key === 'string' && entry.key.length > 0) return entry.key
  }
  return null
}

export function buildCandidates(providers: ProviderRow[], models: ModelRow[], options: BuildOptions): Candidate[] {
  const candidates: Candidate[] = []
  for (const model of models) {
    const provider = providers.find((entry) => entry.providerId === model.providerId)
    if (!provider) continue
    const apiKey = enabledApiKey(provider)
    if (!apiKey) continue
    const baseUrl = providerBaseUrl(provider, options.registry, options.edition)
    if (!baseUrl) continue
    candidates.push({
      providerId: provider.providerId,
      presetProviderId: provider.presetProviderId,
      providerName: provider.name,
      modelId: model.modelId,
      displayName: model.name ?? model.modelId,
      baseUrl,
      apiKey,
      capabilities: model.capabilities ?? [],
      contextWindow: model.contextWindow,
      pricePerMillion: priceOf(model),
      isUserAdded: model.isUserAdded
    })
  }
  return candidates
}

function priceOf(model: ModelRow): number | null {
  const input = model.pricing?.input?.price
  const output = model.pricing?.output?.price
  if (typeof input !== 'number' && typeof output !== 'number') return null
  return (input ?? 0) + (output ?? 0)
}

function capabilityScore(candidate: Candidate): number {
  let score = 0
  if (candidate.capabilities.includes('function-call')) score += 2
  if (candidate.capabilities.includes('reasoning')) score += 1
  if ((candidate.contextWindow ?? 0) >= 100_000) score += 1
  return score
}

export function rankCandidates(candidates: Candidate[], defaultModelId: string | null): Candidate[] {
  const indexed = candidates.map((candidate, index) => ({ candidate, index }))
  indexed.sort((left, right) => {
    const a = left.candidate
    const b = right.candidate
    const aDefault = isDefault(a, defaultModelId) ? 1 : 0
    const bDefault = isDefault(b, defaultModelId) ? 1 : 0
    if (aDefault !== bDefault) return bDefault - aDefault
    const capability = capabilityScore(b) - capabilityScore(a)
    if (capability !== 0) return capability
    const priceA = a.pricePerMillion ?? Number.POSITIVE_INFINITY
    const priceB = b.pricePerMillion ?? Number.POSITIVE_INFINITY
    if (priceA !== priceB) return priceA - priceB
    if (a.isUserAdded !== b.isUserAdded) return a.isUserAdded ? 1 : -1
    return left.index - right.index
  })
  return indexed.map((entry) => entry.candidate)
}

function isDefault(candidate: Candidate, defaultModelId: string | null): boolean {
  if (!defaultModelId) return false
  return defaultModelId === candidate.modelId || defaultModelId === `${candidate.providerId}::${candidate.modelId}`
}

export function candidateLabel(candidate: Candidate): string {
  return `${candidate.providerName} / ${candidate.displayName} (${candidate.modelId})`
}
