import type { VaultPartition } from '@shared/ipc/schemas/vault'
import { VAULT_REF_PREFIX } from '@shared/utils/vault'

export function makeVaultRef(partition: VaultPartition, secretKey: string): string {
  return VAULT_REF_PREFIX + partition + '/' + secretKey
}

export function assertExpectedVaultRef(
  inputRef: string,
  expectedPartition: VaultPartition,
  expectedSecretKey: string
): void {
  if (inputRef !== makeVaultRef(expectedPartition, expectedSecretKey)) {
    throw new Error('Vault reference does not match the credential field')
  }
}

export function isSecretRevealable(partition: VaultPartition, schemaType: string): boolean {
  if (schemaType === 'provider.oauth' || schemaType === 'mcp.oauth-client-secret') return false
  return partition === 'providers' || partition === 'mcp' || partition === 'preferences' || partition === 'channels'
}
