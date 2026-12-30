import { safeStorage } from 'electron'

export interface VaultOsKeyStore {
  available: boolean
  backend: string
  reason?: string
}

type SafeStorage = Pick<
  typeof safeStorage,
  | 'getSelectedStorageBackend'
  | 'isEncryptionAvailable'
  | 'isAsyncEncryptionAvailable'
  | 'encryptStringAsync'
  | 'decryptStringAsync'
>

export class OsKeyStore {
  constructor(
    private readonly platform = process.platform,
    private readonly storage: SafeStorage = safeStorage
  ) {}

  async probe(): Promise<VaultOsKeyStore> {
    let backend: string = this.platform
    try {
      if (this.platform === 'linux') {
        backend = this.storage.getSelectedStorageBackend()
        if (backend === 'basic_text') return { available: false, backend, reason: 'insecure_backend' }
        if (backend !== 'unknown' && this.storage.isEncryptionAvailable()) return { available: true, backend }
      } else if (await this.storage.isAsyncEncryptionAvailable()) {
        return { available: true, backend }
      }
    } catch {
      return { available: false, backend, reason: 'probe_failed' }
    }
    return { available: false, backend, reason: 'key_store_unavailable' }
  }

  private requireProtectedCiphertext(ciphertext: Buffer): Buffer {
    if (this.platform === 'linux' && !ciphertext.subarray(0, 3).equals(Buffer.from('v11'))) {
      throw new Error('OS-protected vault encryption is unavailable')
    }
    return ciphertext
  }

  async seal(vmk: Buffer): Promise<Buffer> {
    if (!(await this.probe()).available) throw new Error('OS key store unavailable')
    return this.requireProtectedCiphertext(await this.storage.encryptStringAsync(vmk.toString('base64')))
  }

  async unseal(ciphertext: Buffer): Promise<Buffer> {
    if (!(await this.probe()).available) throw new Error('OS key store unavailable')
    const { result } = await this.storage.decryptStringAsync(this.requireProtectedCiphertext(ciphertext))
    const vmk = Buffer.from(result, 'base64')
    if (vmk.length !== 32 || vmk.toString('base64') !== result) {
      vmk.fill(0)
      throw new Error('Invalid OS key store vault key')
    }
    return vmk
  }
}
