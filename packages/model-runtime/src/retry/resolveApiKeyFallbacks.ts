export interface ApiKeyFallbackCandidate {
  readonly id: string
  readonly isEnabled: boolean
}

export type CredentialReceiptSelection = { readonly id: string } | { readonly id?: undefined }

/** Remaining enabled keys in round-robin order after the key serving the first attempt. */
export function resolveApiKeyFallbacks<T extends ApiKeyFallbackCandidate>(
  apiKeys: readonly T[],
  credentialReceipt: CredentialReceiptSelection,
  apiKeyOverride?: string
): T[] {
  if (apiKeyOverride !== undefined || !('id' in credentialReceipt) || typeof credentialReceipt.id !== 'string') {
    return []
  }

  const enabledKeys = apiKeys.filter((key) => key.isEnabled)
  const selectedIndex = enabledKeys.findIndex((key) => key.id === credentialReceipt.id)
  if (selectedIndex < 0 || enabledKeys.length < 2) return []

  return [...enabledKeys.slice(selectedIndex + 1), ...enabledKeys.slice(0, selectedIndex)]
}
