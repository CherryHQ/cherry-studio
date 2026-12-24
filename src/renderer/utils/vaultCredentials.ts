import { ipcApi } from '@renderer/ipc'
import type { ApiKeyEntry } from '@shared/data/types/provider'
import type { InputFor } from '@shared/ipc/types'
import { encodeVaultSecretKey, preferenceSecret } from '@shared/utils/vault'

export { isCredentialPlaceholder, MASKED_VAULT_SECRET as vaultMask } from '@shared/utils/vault'

export type VaultAddress = InputFor<'vault.secret.reveal'>

export function vaultAddress(partition: VaultAddress['partition'], ...segments: string[]): VaultAddress {
  return { partition, secretKey: encodeVaultSecretKey(segments) }
}

export function preferenceAddress(key: string, ...segments: string[]): VaultAddress {
  return preferenceSecret('default', key, ...segments)
}

export async function revealCredential(address: VaultAddress): Promise<string> {
  const { value } = await ipcApi.request('vault.secret.reveal', {
    partition: address.partition,
    secretKey: address.secretKey
  })
  return value
}

export type MaskedApiKey = Omit<ApiKeyEntry, 'key'> & {
  maskedKey: string
  hasKey: true
}
export function asMaskedEntry({ maskedKey, hasKey, ...entry }: MaskedApiKey) {
  return { ...entry, key: hasKey ? maskedKey : '' }
}
