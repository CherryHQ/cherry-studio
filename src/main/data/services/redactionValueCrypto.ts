import { safeStorage } from 'electron'

import type { RedactionStorageMode } from '@shared/data/types/redaction'

export interface EncryptedRedactionValue {
  encryptedOriginal: string | null
  storageMode: RedactionStorageMode
}

/**
 * Checks whether OS-backed encryption is usable without falling back to Linux
 * `basic_text` plaintext-equivalent storage (mirrors localAgentCredentials.ts).
 */
export function isRedactionValueEncryptionAvailable(): boolean {
  try {
    if (!safeStorage?.isEncryptionAvailable?.()) return false
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Encrypts a redacted original value for Option B audit inspection.
 * Never throws and never returns plaintext when secure storage is unavailable.
 */
export function encryptRedactionOriginal(original: string): EncryptedRedactionValue {
  if (!isRedactionValueEncryptionAvailable()) {
    return { encryptedOriginal: null, storageMode: 'masked_only' }
  }
  try {
    return {
      encryptedOriginal: safeStorage.encryptString(original).toString('base64'),
      storageMode: 'encrypted'
    }
  } catch {
    return { encryptedOriginal: null, storageMode: 'masked_only' }
  }
}

/** Decrypts an encrypted original value safely, returning null on any failure. */
export function decryptRedactionOriginal(encrypted: string | null | undefined): string | null {
  if (!encrypted || !isRedactionValueEncryptionAvailable()) return null
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
  } catch {
    return null
  }
}
