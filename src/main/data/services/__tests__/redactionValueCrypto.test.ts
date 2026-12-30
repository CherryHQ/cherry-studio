import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockSafeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
  encryptString: vi.fn((text: string) => Buffer.from(`enc:${text}`, 'utf8')),
  decryptString: vi.fn((buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''))
}))

vi.mock('electron', () => ({
  safeStorage: mockSafeStorage
}))

import {
  decryptRedactionOriginal,
  encryptRedactionOriginal,
  isRedactionValueEncryptionAvailable
} from '../redactionValueCrypto'

describe('redaction value encryption with safeStorage', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    vi.clearAllMocks()
    mockSafeStorage.isEncryptionAvailable.mockReturnValue(true)
    mockSafeStorage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  })

  it('encrypts and decrypts values when secure storage is available', () => {
    expect(isRedactionValueEncryptionAvailable()).toBe(true)
    const encrypted = encryptRedactionOriginal('alice@example.com')
    expect(encrypted.storageMode).toBe('encrypted')
    expect(encrypted.encryptedOriginal).toBeTruthy()
    expect(decryptRedactionOriginal(encrypted.encryptedOriginal)).toBe('alice@example.com')
  })

  it('degrades gracefully to masked_only on Linux basic_text or unavailable keyring', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    mockSafeStorage.getSelectedStorageBackend.mockReturnValue('basic_text')
    expect(encryptRedactionOriginal('secret')).toEqual({ encryptedOriginal: null, storageMode: 'masked_only' })

    mockSafeStorage.isEncryptionAvailable.mockReturnValue(false)
    expect(encryptRedactionOriginal('secret')).toEqual({ encryptedOriginal: null, storageMode: 'masked_only' })
  })

  it('returns null instead of throwing when decryption fails', () => {
    mockSafeStorage.decryptString.mockImplementationOnce(() => {
      throw new Error('corrupt ciphertext')
    })
    expect(decryptRedactionOriginal(Buffer.from('bad').toString('base64'))).toBeNull()
  })
})
