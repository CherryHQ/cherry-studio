import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import type { VaultPartition } from '@shared/ipc/schemas/vault'

import { formatMaskedHint, maskedVaultSecret } from './vaultMask'
import { assertExpectedVaultRef, encodeSecretKey, isVaultRef } from './vaultRefs'

export function projectVaultField(partition: VaultPartition, path: string[], value: string): string {
  if (!value) return value
  if (!isVaultRef(value)) return formatMaskedHint(value)
  const key = encodeSecretKey(path)
  assertExpectedVaultRef(value, partition, key)
  return application.getExisting('VaultService')?.getMaskedHint(partition, key) ?? maskedVaultSecret
}

export function readVaultField(tx: DbOrTx, partition: VaultPartition, path: string[], value: string): string {
  if (!isVaultRef(value) && !application.getExisting('VaultService')?.isLocked) return value
  return application.get('VaultService').readStoredTx(tx, partition, encodeSecretKey(path), value)
}

export function storeVaultField(
  tx: DbOrTx,
  partition: VaultPartition,
  path: string[],
  schemaType: string,
  value: string | null | undefined,
  previous?: string | null
): string | undefined {
  const secretKey = encodeSecretKey(path)
  if (value === undefined) return previous ?? undefined
  if (value === '' && previous) return previous
  if (typeof value === 'string' && isVaultRef(value)) {
    assertExpectedVaultRef(value, partition, secretKey)
    if (value !== previous) throw new Error('Vault reference is absent from the stored credential field')
    return value
  }
  if (value?.startsWith(maskedVaultSecret)) {
    if (!previous || value !== projectVaultField(partition, path, previous))
      throw new Error('Invalid masked credential')
    return previous
  }
  if (value === null || value === '') {
    if (previous) application.get('VaultService').deleteTx(tx, partition, secretKey)
    return value ?? undefined
  }
  return application.get('VaultService').putTx(tx, { partition, secretKey, schemaType, version: 1 }, value)
}
