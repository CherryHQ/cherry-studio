import { compact } from 'es-toolkit/compat'

import { isCredentialPlaceholder, preferenceAddress, revealCredential } from '@renderer/utils/vaultCredentials'

export type ApiKeyValidity =
  | {
      isValid: true
      error?: never
    }
  | {
      isValid: false
      error: string
    }

export function normalizeApiKeys(keys: string[]): string[] {
  return compact(keys.map((key) => key.trim())).filter(
    (key, i, all) => isCredentialPlaceholder(key) || all.indexOf(key) === i
  )
}

export function validateApiKey(
  key: string,
  existingKeys: string[],
  emptyError: string,
  duplicateError: string
): ApiKeyValidity {
  const trimmedKey = key.trim()

  if (!trimmedKey) {
    return { isValid: false, error: emptyError }
  }

  if (existingKeys.some((existingKey) => existingKey.trim() === trimmedKey)) {
    return { isValid: false, error: duplicateError }
  }

  return { isValid: true }
}

export function replaceApiKey(keys: string[], index: number, key: string): string[] | null {
  if (index < 0 || index >= keys.length) {
    return null
  }

  const nextKeys = [...keys]
  nextKeys[index] = key
  return normalizeApiKeys(nextKeys)
}

export function removeApiKey(keys: string[], index: number): string[] | null {
  if (index < 0 || index >= keys.length) {
    return null
  }

  return normalizeApiKeys(keys.filter((_, itemIndex) => itemIndex !== index))
}

// Vault slots use array indexes. Move only the last key into a deleted slot.
export async function removeStoredApiKey(keys: string[], index: number, name: string, id: string) {
  const last = keys.length - 1
  if (index < 0 || index >= last || !isCredentialPlaceholder(keys[last])) return removeApiKey(keys, index)
  const next = keys.slice(0, last)
  next[index] = await revealCredential(preferenceAddress(name, id, 'apiKeys', String(last)))
  return next
}
