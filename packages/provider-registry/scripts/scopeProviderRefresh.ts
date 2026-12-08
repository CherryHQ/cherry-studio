/** Refresh one provider's offers while preserving all other providers and model metadata. */
export function scopeProviderRefresh<M extends { id: string }, O extends { providerId: string; modelId: string }>(
  current: { models: M[]; overrides: O[] },
  generated: { overrides: O[] },
  providerIds: readonly string[],
  knownProviderIds: readonly string[],
  standaloneModelIdsByProvider: Readonly<Record<string, readonly string[]>> = {}
): { models: M[]; overrides: O[] } {
  const selected = new Set(providerIds)
  const known = new Set(knownProviderIds)
  for (const id of selected) {
    if (!known.has(id)) throw new Error(`Cannot refresh unknown provider: ${id}`)
  }
  const modelIds = new Set(current.models.map((model) => model.id))
  const selectedOverrides = generated.overrides.filter((row) => selected.has(row.providerId))
  for (const row of selectedOverrides) {
    if (!modelIds.has(row.modelId) && !standaloneModelIdsByProvider[row.providerId]?.includes(row.modelId)) {
      throw new Error(`Cannot refresh ${row.providerId}: unknown canonical model ${row.modelId}`)
    }
  }
  return {
    models: current.models,
    overrides: [...current.overrides.filter((row) => !selected.has(row.providerId)), ...selectedOverrides]
  }
}
