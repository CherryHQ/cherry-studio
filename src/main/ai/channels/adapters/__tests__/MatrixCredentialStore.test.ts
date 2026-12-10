import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const safeStorage = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(),
  getSelectedStorageBackend: vi.fn(),
  encryptString: vi.fn((value: string) => Buffer.from(value).reverse()),
  decryptString: vi.fn((value: Buffer) => Buffer.from(value).reverse().toString('utf8'))
}))

vi.mock('electron', () => ({ safeStorage }))
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))

import { matrixCredentialStore } from '../matrix/MatrixCredentialStore'

const credential = {
  accessToken: 'fixture-session-value',
  homeserverUrl: 'https://matrix.example/prefix',
  userId: '@cherry:example',
  ownedSession: true
}
const channelId = 'channel-1'
const hostPlatform = process.platform
let dir: string
let file: string

beforeEach(async () => {
  vi.clearAllMocks()
  dir = await mkdtemp(join(tmpdir(), 'matrix-store-'))
  file = join(dir, `matrix_cred_${channelId}.enc`)
  vi.mocked(application.getPath).mockReturnValue(file)
  safeStorage.isEncryptionAvailable.mockReturnValue(true)
  safeStorage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
})

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: hostPlatform })
  await rm(dir, { recursive: true, force: true })
})

describe('Matrix sealed credentials', () => {
  it('writes only protected data with owner permissions, opens it again and deletes it', async () => {
    await matrixCredentialStore.save(channelId, credential)
    expect(application.getPath).toHaveBeenCalledWith('feature.agents.channels', `matrix_cred_${channelId}.enc`)
    const ciphertext = await readFile(file)
    expect(ciphertext).toEqual(safeStorage.encryptString.mock.results[0].value)
    expect(ciphertext.includes(credential.accessToken)).toBe(false)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    await expect(matrixCredentialStore.load(channelId, credential)).resolves.toEqual(credential)
    await matrixCredentialStore.remove(channelId)
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(matrixCredentialStore.load(channelId, credential)).rejects.toMatchObject({
      code: 'MATRIX_AUTH_FAILED'
    })
  })

  it.each(['unavailable', 'basic_text'])('fails closed when secure storage is %s', async (backend) => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    safeStorage.isEncryptionAvailable.mockReturnValue(backend !== 'unavailable')
    safeStorage.getSelectedStorageBackend.mockReturnValue(backend)
    await expect(matrixCredentialStore.save(channelId, credential)).rejects.toMatchObject({
      code: 'MATRIX_SECURE_STORAGE_UNAVAILABLE'
    })
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    const existing = Buffer.from('existing ciphertext')
    await writeFile(file, existing)
    await expect(matrixCredentialStore.save(channelId, credential)).rejects.toMatchObject({
      code: 'MATRIX_SECURE_STORAGE_UNAVAILABLE'
    })
    expect(await readFile(file)).toEqual(existing)
    expect(safeStorage.encryptString).not.toHaveBeenCalled()
  })

  it('rejects a credential copied from another homeserver, path prefix, or account', async () => {
    await matrixCredentialStore.save(channelId, credential)
    for (const identity of [
      { ...credential, homeserverUrl: 'https://other.example/prefix' },
      { ...credential, homeserverUrl: 'https://matrix.example' },
      { ...credential, userId: '@another:example' }
    ]) {
      await expect(matrixCredentialStore.load(channelId, identity)).rejects.toMatchObject({
        code: 'MATRIX_AUTH_FAILED'
      })
    }
  })

  it('preserves a previously sealed pasted token without a device ID but does not return it for sync', async () => {
    await matrixCredentialStore.save(channelId, { ...credential, ownedSession: false })
    const ciphertext = await readFile(file)
    await expect(matrixCredentialStore.load(channelId, credential)).rejects.toMatchObject({
      code: 'MATRIX_DEVICE_ID_MISSING'
    })
    expect(await readFile(file)).toEqual(ciphertext)
  })

  it('preserves unreadable ciphertext on load and replaces it on explicit save', async () => {
    const damaged = Buffer.from([0, 0xff, 4])
    await writeFile(file, damaged)
    await expect(matrixCredentialStore.load(channelId, credential)).rejects.toMatchObject({
      code: 'MATRIX_SECURE_STORAGE_UNAVAILABLE'
    })
    expect(await readFile(file)).toEqual(damaged)
    await expect(matrixCredentialStore.save(channelId, credential)).resolves.toEqual({
      sealed: damaged,
      credential: null
    })
    await expect(matrixCredentialStore.load(channelId, credential)).resolves.toEqual(credential)
    await matrixCredentialStore.remove(channelId)
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
