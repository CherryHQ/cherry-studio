export interface PiSubagentModelNames {
  readonly key: string
  readonly gatewayId: string
  readonly providerId: string
  readonly id: string
  readonly rawId: string
  readonly modelName: string
  readonly providerName: string
}

/**
 * Match one catalog model against a caller-supplied model query.
 * Returns undefined when nothing matches, otherwise whether the query is an exact name.
 */
export function matchPiSubagentModel(
  query: string,
  names: PiSubagentModelNames
): { readonly exact: boolean } | undefined {
  const needle = query.trim().toLowerCase()
  const searchable = [
    names.key,
    names.gatewayId,
    // Ledgers written before key dedup persist `${providerId}/${gatewayId}`; the caller still
    // names that spelling, so match it while the host returns the canonical key.
    `${names.providerId}/${names.gatewayId}`,
    // Accept the retry suggestion printed by resolveModel as well as the copied gateway ID.
    `${names.providerId} / ${names.rawId}`,
    names.id,
    names.rawId,
    names.modelName,
    `${names.providerName} ${names.modelName}`
  ].map((name) => name.toLowerCase())
  return searchable.some((name) => name.includes(needle))
    ? { exact: needle !== '' && searchable.includes(needle) }
    : undefined
}
