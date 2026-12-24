import type { VaultPartition } from '@shared/ipc/schemas/vault'

export const vaultRefPrefix = '__cherry_vault_v1__:'

export function encodeSecretKey(segments: readonly string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/')
}

export function decodeSecretKey(secretKey: string): string[] {
  return secretKey.split('/').map((segment) => decodeURIComponent(segment))
}

export function makeVaultRef(partition: VaultPartition, secretKey: string): string {
  return `${vaultRefPrefix}${partition}/${secretKey}`
}

export function isVaultRef(value: unknown): value is `${typeof vaultRefPrefix}${string}` {
  return typeof value === 'string' && value.startsWith(vaultRefPrefix)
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
  if (schemaType === 'provider.oauth') return false
  return partition === 'providers' || partition === 'mcp' || partition === 'preferences' || partition === 'channels'
}
