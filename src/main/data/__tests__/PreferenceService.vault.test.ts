import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { vaultSecretTable } from '@data/db/schemas/vault'
import { OsKeyStore } from '@data/vault'
import { VaultLockedError, VaultService } from '@data/vault'
import { BaseService } from '@main/core/lifecycle'
import {
  savedWebDavConfig,
  savedS3Config,
  s3ConnectionDraft,
  webDavConnectionDraft
} from '@main/services/backupCredentials'
import { IpcChannel } from '@shared/IpcChannel'

import { PreferenceService } from '../PreferenceService'

vi.unmock('@main/data/PreferenceService')
vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: { get: vi.fn(), getAll: vi.fn(() => ({})) }
}))

const webdavPassword = 'data.backup.webdav.pass'
const s3Secret = 'data.backup.s3.secret_access_key'

describe('Preference vault integration', () => {
  const { fromId, getAllWindows } = BrowserWindow
  const database = setupTestDatabase({ vault: true })
  let service: PreferenceService
  const send = vi.fn()

  beforeEach(async () => {
    vi.mocked(ipcMain.handle).mockClear()
    send.mockClear()
    Object.assign(BrowserWindow, {
      fromId: vi.fn(() => ({ isDestroyed: () => false, webContents: { send } })),
      getAllWindows: vi.fn(() => [])
    })
    service = new PreferenceService()
    MockApplicationUtils.setService('PreferenceService', service)
    await service._doInit()
    service.subscribeForWindow(42, [webdavPassword, s3Secret])
  })

  afterEach(async () => {
    await service._doStop()
    MockApplicationUtils.clearService('PreferenceService')
    Object.assign(BrowserWindow, { fromId, getAllWindows })
  })

  function call(channel: IpcChannel, ...args: unknown[]) {
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)?.[1]
    if (!handler) throw new Error(`Missing IPC handler for ${channel}`)
    const event = {
      sender: { getType: () => 'window' },
      senderFrame: { url: pathToFileURL(`${application.getPath('app.root')}/index.html`).href, parent: null }
    } as unknown as IpcMainInvokeEvent
    return handler(event, ...args)
  }

  it('encrypts the SQLite value and masks reads, write responses and broadcasts', async () => {
    const mask = '••••••••'
    const secret = 'fixture-webdav-password'
    await expect(call(IpcChannel.Preference_Set, webdavPassword, secret)).resolves.toBe(mask)
    expect(service.get(webdavPassword)).toBe(secret)
    const row = database.sqlite.prepare('SELECT value FROM preference WHERE key = ?').get(webdavPassword)
    expect(JSON.stringify(row)).toContain('__cherry_vault_v1__:')
    expect(JSON.stringify(row)).not.toContain(secret)
    expect(call(IpcChannel.Preference_Get, webdavPassword)).toBe(mask)
    expect(call(IpcChannel.Preference_GetMultipleRaw, [webdavPassword])).toEqual({ [webdavPassword]: mask })
    expect(call(IpcChannel.Preference_GetAll)[webdavPassword]).toBe(mask)
    expect(send).toHaveBeenCalledWith(IpcChannel.Preference_Changed, webdavPassword, mask, expect.any(String))
    await expect(call(IpcChannel.Preference_Set, webdavPassword, '')).resolves.toBe(mask)
    expect(service.get(webdavPassword)).toBe(secret)
    await expect(call(IpcChannel.Preference_Set, webdavPassword, null)).resolves.toBe('')
    expect(service.get(webdavPassword)).toBe('')
  })

  it('removes the Nutstore token and ciphertext on explicit logout', async () => {
    const key = 'data.backup.nutstore.token'
    await service.set(key, 'fixture-token')
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(1)
    await call(IpcChannel.Preference_SetMultiple, { [key]: null })
    expect(service.get(key)).toBe('')
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(0)
  })
  it('deletes Basic Auth on account changes and explicit clear', async () => {
    const key = 'chat.web_search.provider_overrides'
    const save = (basicAuthUsername: string, basicAuthPassword: string | null) =>
      call(IpcChannel.Preference_Set, key, { searxng: { basicAuthUsername, basicAuthPassword } })
    await save('one', 'fixture')
    await save('two', '••••••••')
    expect(service.get(key).searxng?.basicAuthPassword).toBe('')
    await save('two', 'replacement')
    await save('two', null)
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(0)
  })
  it.each([
    'data.backup.webdav.host',
    'data.backup.webdav.user',
    'data.backup.s3.endpoint',
    'data.backup.s3.region',
    'data.backup.s3.bucket',
    'data.backup.s3.access_key_id'
  ] as const)('never forwards an existing secret after changing %s', async (key) => {
    const secret = key.includes('webdav') ? webdavPassword : s3Secret
    await service.setMultiple({ [key]: 'first', [secret]: 'fixture' })
    await service.setMultiple({ [key]: 'second', [secret]: '••••••••' })
    const outbound =
      secret === webdavPassword
        ? (await savedWebDavConfig({ webdavHost: service.get('data.backup.webdav.host') })).webdavPass
        : savedS3Config().secretAccessKey
    expect(outbound).toBe('')
    await service.setMultiple({ [key]: 'third', [secret]: 'replacement' })
    expect(service.get(secret)).toBe('replacement')
    await service.set(key, 'fourth')
    expect(service.get(secret)).toBe('')
  })
  it('preserves array slot identity when clearing a nested credential', async () => {
    const key = 'chat.web_search.provider_overrides'
    const fixtures = { tavily: { apiKeys: ['fixture-search-first', 'fixture-search-second'] } }
    const mask = '••••••••'
    await expect(call(IpcChannel.Preference_SetMultiple, { [key]: fixtures })).resolves.toMatchObject({
      [key]: { tavily: { apiKeys: [mask, mask] } }
    })
    await call(IpcChannel.Preference_Set, key, { tavily: { apiKeys: [null, ''] } })
    expect(service.get(key).tavily?.apiKeys).toEqual(['', 'fixture-search-second'])
    expect(call(IpcChannel.Preference_Get, key)).toMatchObject({ tavily: { apiKeys: ['', mask] } })
    expect(
      database.db
        .select()
        .from(vaultSecretTable)
        .orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey)
        .all()
        .map(({ secretKey }) => secretKey)
    ).toEqual([expect.stringMatching(/tavily\/apiKeys\/1$/)])
  })

  it('rejects borrowed references and rolls back both vault and preferences on a write failure', async () => {
    await service.set(webdavPassword, 'initial-credential')
    const row = database.sqlite.prepare('SELECT value FROM preference WHERE key = ?').get(webdavPassword) as {
      value: string
    }
    await expect(service.set(s3Secret, JSON.parse(row.value))).rejects.toThrow()
    database.sqlite.exec(`
      CREATE TRIGGER reject_test_s3 BEFORE INSERT ON preference
      WHEN NEW.key = 'data.backup.s3.secret_access_key'
      BEGIN SELECT RAISE(ABORT, 'reject S3 fixture'); END
    `)
    try {
      await expect(
        service.setMultiple({ [webdavPassword]: 'rotated', [s3Secret]: 'new S3 credential' })
      ).rejects.toThrow('reject S3 fixture')
      expect(service.get(webdavPassword)).toBe('initial-credential')
      expect(
        database.db
          .select()
          .from(vaultSecretTable)
          .orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey)
          .all()
      ).toHaveLength(1)
      expect(database.sqlite.prepare('SELECT value FROM preference WHERE key = ?').get(webdavPassword)).toEqual(row)
    } finally {
      database.sqlite.exec('DROP TRIGGER reject_test_s3')
    }
  })

  it('blocks credential use while locked and republishes safe values after recovery', async () => {
    await service.set(webdavPassword, 'portable-webdav-password')
    const original = application.get('VaultService')
    await original.setPassphrase('portable-fixture-passphrase')
    const keyStore = new OsKeyStore('linux', {
      getSelectedStorageBackend: () => 'basic_text',
      isEncryptionAvailable: () => false,
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: vi.fn(),
      decryptStringAsync: vi.fn()
    })
    BaseService.resetInstances()
    const locked = new VaultService(keyStore)
    MockApplicationUtils.setService('VaultService', locked)
    await locked._doInit()
    try {
      expect(locked.getStatus().status).toBe('locked')
      expect(() => service.get(webdavPassword)).toThrow(VaultLockedError)
      await expect(service.set(webdavPassword, 'overwrite')).rejects.toThrow(VaultLockedError)
      expect(call(IpcChannel.Preference_Get, webdavPassword)).toBe('••••••••')
      send.mockClear()
      const coordinated = vi.fn(() => expect(service.get(webdavPassword)).toBe('portable-webdav-password'))
      locked.registerOnUnlocked(coordinated)
      await locked.unlock('portable-fixture-passphrase', 'passphrase')
      expect(coordinated).toHaveBeenCalledOnce()
      expect(service.get(webdavPassword)).toBe('portable-webdav-password')
      expect(send).toHaveBeenCalledWith(IpcChannel.Preference_Changed, webdavPassword, '••••••••', expect.any(String))
    } finally {
      await locked._doStop()
      MockApplicationUtils.setService('VaultService', original)
    }
  })

  it('reuses backup credentials only for the exact saved target and account', async () => {
    await service.setMultiple({
      'data.backup.webdav.host': 'https://saved-webdav.example',
      'data.backup.webdav.user': 'user',
      [webdavPassword]: 'saved-password',
      'data.backup.s3.endpoint': 'https://saved-s3.example',
      'data.backup.s3.region': 'region',
      'data.backup.s3.bucket': 'bucket',
      'data.backup.s3.access_key_id': 'saved-access-id',
      [s3Secret]: 'saved-secret'
    })
    const webdav = { webdavHost: 'https://saved-webdav.example', webdavUser: 'user', webdavPass: '' }
    expect(webDavConnectionDraft(webdav).webdavPass).toBe('saved-password')
    expect(() => webDavConnectionDraft({ ...webdav, webdavHost: 'https://other.example' })).toThrow()
    expect(() => webDavConnectionDraft({ ...webdav, webdavUser: 'other' })).toThrow()
    expect(webDavConnectionDraft({ ...webdav, webdavUser: 'other', webdavPass: 'new-password' }).webdavPass).toBe(
      'new-password'
    )

    const s3 = { ...savedS3Config(), secretAccessKey: '' }
    expect(s3ConnectionDraft(s3).secretAccessKey).toBe('saved-secret')
    for (const field of ['endpoint', 'region', 'bucket', 'accessKeyId'] as const) {
      expect(() => s3ConnectionDraft({ ...s3, [field]: 'other' })).toThrow()
    }
  })
})
