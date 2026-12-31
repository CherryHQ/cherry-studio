import { resolveApiKeyFallbacks as resolvePortableApiKeyFallbacks } from '@cherrystudio/model-runtime/retry'
import type { ServingCredentialReceipt } from '@main/ai/provider/credential'
import type { ApiKeyEntry } from '@shared/data/types/provider'

/** Remaining enabled keys in round-robin order after the key serving the first attempt. */
export function resolveApiKeyFallbacks(
  apiKeys: ApiKeyEntry[],
  credentialReceipt: ServingCredentialReceipt,
  apiKeyOverride?: string
): ApiKeyEntry[] {
  return resolvePortableApiKeyFallbacks(apiKeys, credentialReceipt as { id?: string }, apiKeyOverride)
}
