import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { safeStorage } from 'electron'
import { expect, it, vi } from 'vitest'

import { application } from '@application'
import { deviceIdentityId } from '@cherrystudio/remote-transport'

import { ClientStore } from '../clientStore'

it('retains a private independent identity across restart and refuses to overwrite a corrupt store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-private-'))
  const path = join(dir, 'client.json')
  const getPath = vi.spyOn(application, 'getPath').mockReturnValue(path)
  try {
    const store = new ClientStore()
    const [first, second] = await Promise.all([store.load(), store.load()])
    expect(first.identity).toBe(second.identity)
    expect(deviceIdentityId(Buffer.from(first.identity, 'base64'))).toBeTruthy()
    expect(getPath).toHaveBeenCalledWith('feature.remote_client.store_file')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await new ClientStore().load()).toEqual(first)
    await writeFile(path, 'broken')
    await expect(new ClientStore().load()).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('broken')
  } finally {
    getPath.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('seals client credentials and never downgrades a sealed store when the keychain disappears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-sealed-'))
  const path = join(dir, 'client.json')
  const getPath = vi.spyOn(application, 'getPath').mockReturnValue(path)
  const ciphertext = Buffer.from('v11-opaque')
  vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true)
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true)
  vi.mocked(safeStorage.getSelectedStorageBackend).mockReturnValue('gnome_libsecret')
  vi.mocked(safeStorage.encryptStringAsync).mockResolvedValue(ciphertext)
  try {
    const first = await new ClientStore().load()
    const stored = await readFile(path, 'utf8')
    expect(stored).not.toContain(first.identity)
    expect(JSON.parse(stored)).toEqual({ sealed: ciphertext.toString('base64') })
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValue({
      result: JSON.stringify(first),
      shouldReEncrypt: false
    })
    const reopened = new ClientStore()
    expect(await reopened.load()).toEqual(first)
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false)
    await expect(reopened.update(() => {})).rejects.toThrow('Keychain unavailable')
    expect(await readFile(path, 'utf8')).toBe(stored)
  } finally {
    getPath.mockRestore()
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false)
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false)
    await rm(dir, { recursive: true, force: true })
  }
})
