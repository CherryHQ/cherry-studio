import { ipcApi } from '@renderer/ipc'
import type { ApiKeyEntry } from '@shared/data/types/provider'
import type { InputFor } from '@shared/ipc/types'

export type VaultAddress = InputFor<'vault.secret.reveal'>

export const vaultMask = '••••••••'
export const isCredentialPlaceholder = (value: string) =>
  value.startsWith(vaultMask) || value.startsWith('__cherry_vault_v1__:')

export function vaultAddress(partition: VaultAddress['partition'], ...segments: string[]): VaultAddress {
  return { partition, secretKey: segments.map((segment) => encodeURIComponent(segment)).join('/') }
}

export function preferenceAddress(key: string, ...segments: string[]): VaultAddress {
  return vaultAddress('preferences', 'default', key, ...segments)
}

export async function revealCredential(address: VaultAddress): Promise<string> {
  const { value } = await ipcApi.request('vault.secret.reveal', address)
  return value
}

export type MaskedApiKey = Omit<ApiKeyEntry, 'key'> & {
  maskedKey: string
  hasKey: true
}
export function asMaskedEntry({ maskedKey, hasKey, ...entry }: MaskedApiKey) {
  return { ...entry, key: hasKey ? maskedKey : '' }
}
