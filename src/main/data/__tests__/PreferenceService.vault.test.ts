import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { vaultKeySlotTable, vaultSecretTable } from '@data/db/schemas/vault'
import { OsKeyStore } from '@data/vault/OsKeyStore'
import { VaultLockedError, VaultService } from '@data/vault/VaultService'
import { BaseService } from '@main/core/lifecycle'
import { webSearchHandlers } from '@main/ipc/handlers/webSearch'
import { savedWebDavConfig, savedS3Config } from '@main/services/backupCredentials'
import { vaultErrorCodes } from '@shared/ipc/errors/vault'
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

  it('syncs only enabled DeepSeek keys and returns a masked projection', async () => {
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'deepseek',
        name: 'DeepSeek',
        orderKey: 'a0',
        apiKeys: [
          { id: 'one', key: 'enabled-key', isEnabled: true },
          { id: 'two', key: 'disabled-key', isEnabled: false }
        ]
      })
      .run()
    await webSearchHandlers['web_search.sync_deepseek_keys'](undefined, { senderId: 'window' })
    const key = 'chat.web_search.provider_overrides'
    expect(service.get(key).deepseek?.apiKeys).toEqual(['enabled-key'])
    expect(call(IpcChannel.Preference_Get, key).deepseek.apiKeys).toEqual(['••••••••'])
  })
  it('encrypts the SQLite value and masks reads, write responses and broadcasts', async () => {
    const mask = '••••••••'
    const secret = 'fixture-webdav-password'
    await expect(call(IpcChannel.Preference_Set, webdavPassword, secret)).resolves.toBe(mask)
    expect(service.get(webdavPassword)).toBe(secret)
    expect(database.db.select().from(vaultSecretTable).get()?.maskedHint).toBeNull()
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

  it('keeps renderer notifications masked when runtime reads are unavailable', async () => {
    const vault = application.get('VaultService')
    const access = vi.spyOn(vault, 'canAccessSecrets', 'get').mockReturnValue(false)
    const guard = vi.spyOn(vault, 'assertWritable').mockImplementation(() => {
      throw new VaultLockedError(true)
    })
    try {
      expect(() => service.get(webdavPassword)).toThrow('System key store unavailable')
      await service['notifyChange'](webdavPassword, 'fixture-secret')
      expect(send).toHaveBeenCalledWith(IpcChannel.Preference_Changed, webdavPassword, '••••••••', 'default')
    } finally {
      guard.mockRestore()
      access.mockRestore()
    }
  })

  it('blocks credential use while locked and keeps the saved value intact', async () => {
    await service.set(webdavPassword, 'portable-webdav-password')
    const original = application.get('VaultService')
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
      expect(locked.isLocked).toBe(true)
      await service.setMultiple({ 'data.backup.s3.bucket': 'edited' })
      expect(service.get('data.backup.s3.bucket')).toBe('edited')
      expect(() => service.get(webdavPassword)).toThrow(VaultLockedError)
      await expect(service.set(webdavPassword, 'overwrite')).rejects.toThrow(VaultLockedError)
      expect(call(IpcChannel.Preference_Get, webdavPassword)).toBe('••••••••')
    } finally {
      await locked._doStop()
      MockApplicationUtils.setService('VaultService', original)
      expect(service.get(webdavPassword)).toBe('portable-webdav-password')
    }
  })

  async function withUnavailableKeyStore<T>(
    mode: 'locked' | 'unavailable',
    run: (vault: VaultService) => Promise<T>
  ): Promise<T> {
    const original = application.get('VaultService')
    if (mode === 'unavailable') {
      // setupTestDatabase({ vault: true }) seeds vault metadata and key slot in beforeEach.
      // Removing them (when no vault secrets exist) makes VaultService initialize into real 'unavailable' state.
      database.db.delete(vaultKeySlotTable).run()
      database.db.delete(appStateTable).run()
    }
    const keyStore = new OsKeyStore('darwin', {
      getSelectedStorageBackend: () => 'unknown',
      isEncryptionAvailable: () => false,
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: vi.fn(),
      decryptStringAsync: vi.fn()
    })
    BaseService.resetInstances()
    const restricted = new VaultService(keyStore)
    MockApplicationUtils.setService('VaultService', restricted)
    await restricted._doInit()
    try {
      expect(restricted.canAccessSecrets).toBe(false)
      expect(restricted.isLocked).toBe(mode === 'locked')
      return await run(restricted)
    } finally {
      await restricted._doStop()
      MockApplicationUtils.setService('VaultService', original)
    }
  }

  function readPreferenceRow(key: string) {
    return database.sqlite.prepare('SELECT value FROM preference WHERE key = ?').get(key) as
      | { value: string }
      | undefined
  }

  function readVaultSecrets() {
    return database.db
      .select()
      .from(vaultSecretTable)
      .orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey)
      .all()
  }

  it.each(['locked', 'unavailable'] as const)(
    'persists non-secret PaddleOCR model changes while vault is %s and still rejects secret writes',
    async (mode) => {
      const fileProcessingKey = 'feature.file_processing.overrides'
      const expected = { paddleocr: { capabilities: { image_to_text: { modelId: 'PaddleOCR-VL-1.8' } } } }
      service.subscribeForWindow(42, [fileProcessingKey])

      await withUnavailableKeyStore(mode, async () => {
        await expect(call(IpcChannel.Preference_Set, fileProcessingKey, expected)).resolves.toEqual(expected)
        expect(send).toHaveBeenCalledWith(IpcChannel.Preference_Changed, fileProcessingKey, expected, 'default')
        expect(JSON.parse(readPreferenceRow(fileProcessingKey)!.value)).toEqual(expected)
        service.loadStorageCache()
        expect(call(IpcChannel.Preference_Get, fileProcessingKey)).toEqual(expected)

        const attempted = {
          paddleocr: { apiKeys: ['sk-new-blocked'], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
        }
        const expectedCode = mode === 'locked' ? vaultErrorCodes.VAULT_LOCKED : vaultErrorCodes.VAULT_UNAVAILABLE
        await expect(call(IpcChannel.Preference_Set, fileProcessingKey, attempted)).rejects.toMatchObject({
          name: VaultLockedError.name,
          code: expectedCode
        })
        const row = readPreferenceRow(fileProcessingKey)!
        expect(JSON.parse(row.value)).toEqual(expected)
        expect(row.value).not.toContain('sk-new-blocked')
        expect(readVaultSecrets()).toHaveLength(0)
        expect(call(IpcChannel.Preference_Get, fileProcessingKey)).toEqual(expected)
      })
    }
  )

  it('preserves another processor secret while updating PaddleOCR model under a locked vault and restores full access on unlock', async () => {
    const fileProcessingKey = 'feature.file_processing.overrides'
    const mask = '••••••••'
    await call(IpcChannel.Preference_Set, fileProcessingKey, { mistral: { apiKeys: ['sk-mistral-existing'] } })
    const initialSecrets = readVaultSecrets()
    const initialRow = readPreferenceRow(fileProcessingKey)!
    expect(initialRow.value).toContain('__cherry_vault_v1__:')
    expect(initialRow.value).not.toContain('sk-mistral-existing')
    const initialMistralRef = JSON.parse(initialRow.value).mistral.apiKeys[0]

    const lockedInput = {
      mistral: { apiKeys: [mask] },
      paddleocr: { capabilities: { image_to_text: { modelId: 'PaddleOCR-VL-1.8' } } }
    }
    await withUnavailableKeyStore('locked', async () => {
      await expect(call(IpcChannel.Preference_Set, fileProcessingKey, lockedInput)).resolves.toEqual(lockedInput)
      expect(readVaultSecrets()).toEqual(initialSecrets)
      const updatedRow = readPreferenceRow(fileProcessingKey)!
      expect(updatedRow.value).not.toContain('sk-mistral-existing')
      expect(JSON.parse(updatedRow.value)).toEqual({
        mistral: { apiKeys: [initialMistralRef] },
        paddleocr: { capabilities: { image_to_text: { modelId: 'PaddleOCR-VL-1.8' } } }
      })
      service.loadStorageCache()
      expect(call(IpcChannel.Preference_Get, fileProcessingKey)).toEqual(lockedInput)
    })

    expect(service.get(fileProcessingKey)).toEqual({
      mistral: { apiKeys: ['sk-mistral-existing'] },
      paddleocr: { capabilities: { image_to_text: { modelId: 'PaddleOCR-VL-1.8' } } }
    })

    await call(IpcChannel.Preference_Set, fileProcessingKey, {
      mistral: { apiKeys: [mask] },
      paddleocr: { apiKeys: ['sk-paddle-1'], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
    })
    expect(service.get(fileProcessingKey)).toEqual({
      mistral: { apiKeys: ['sk-mistral-existing'] },
      paddleocr: { apiKeys: ['sk-paddle-1'], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
    })
    await call(IpcChannel.Preference_Set, fileProcessingKey, {
      mistral: { apiKeys: [mask] },
      paddleocr: { apiKeys: ['sk-paddle-2'], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
    })
    expect(service.get(fileProcessingKey)).toEqual({
      mistral: { apiKeys: ['sk-mistral-existing'] },
      paddleocr: { apiKeys: ['sk-paddle-2'], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
    })
    await call(IpcChannel.Preference_Set, fileProcessingKey, {
      mistral: { apiKeys: [mask] },
      paddleocr: { apiKeys: [null], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
    })
    expect(service.get(fileProcessingKey)).toEqual({
      mistral: { apiKeys: ['sk-mistral-existing'] },
      paddleocr: { apiKeys: [''], capabilities: { image_to_text: { modelId: 'PP-OCRv6' } } }
    })
  })

  it('rejects secret additions, replacements, clears, and deletions atomically while vault is locked', async () => {
    const fileProcessingKey = 'feature.file_processing.overrides'
    const mask = '••••••••'
    await call(IpcChannel.Preference_Set, fileProcessingKey, { mistral: { apiKeys: ['sk-mistral-orig'] } })
    await call(IpcChannel.Preference_Set, webdavPassword, 'initial-webdav-pass')
    const initialOverridesRow = readPreferenceRow(fileProcessingKey)
    const initialWebdavRow = readPreferenceRow(webdavPassword)
    const initialSecrets = readVaultSecrets()

    await withUnavailableKeyStore('locked', async () => {
      const blockedMutations: Array<[string, unknown]> = [
        [
          fileProcessingKey,
          {
            mistral: { apiKeys: [mask] },
            paddleocr: { apiKeys: ['sk-new'], capabilities: { image_to_text: { modelId: 'PaddleOCR-VL-1.8' } } }
          }
        ],
        [fileProcessingKey, { mistral: { apiKeys: ['sk-replaced'] } }],
        [fileProcessingKey, { mistral: { apiKeys: [null] } }],
        [fileProcessingKey, { mistral: { apiKeys: [] } }],
        [fileProcessingKey, { paddleocr: { capabilities: { image_to_text: { modelId: 'PaddleOCR-VL-1.8' } } } }],
        [webdavPassword, 'overwrite'],
        [webdavPassword, null]
      ]
      for (const [key, value] of blockedMutations) {
        await expect(call(IpcChannel.Preference_Set, key, value)).rejects.toThrow(VaultLockedError)
      }

      const overridesRow = readPreferenceRow(fileProcessingKey)!
      const webdavRow = readPreferenceRow(webdavPassword)!
      expect(overridesRow).toEqual(initialOverridesRow)
      expect(webdavRow).toEqual(initialWebdavRow)
      expect(readVaultSecrets()).toEqual(initialSecrets)
      expect(overridesRow.value).not.toContain('sk-new')
      expect(overridesRow.value).not.toContain('sk-replaced')
      expect(webdavRow.value).not.toContain('overwrite')
    })

    expect(service.get(fileProcessingKey)).toEqual({ mistral: { apiKeys: ['sk-mistral-orig'] } })
    expect(service.get(webdavPassword)).toBe('initial-webdav-pass')
  })

  it('allows non-secret edits and blocks secret edits for other structured sensitive preferences while locked', async () => {
    const binaryKey = 'feature.binary.install_settings'
    const searchKey = 'chat.web_search.provider_overrides'
    const mask = '••••••••'

    await call(IpcChannel.Preference_Set, binaryKey, {
      githubMirror: '',
      githubToken: 'ghp-existing',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: true
    })
    await call(IpcChannel.Preference_Set, searchKey, {
      tavily: { apiKeys: ['tvly-existing'], apiHost: 'https://old.example' }
    })

    await withUnavailableKeyStore('locked', async () => {
      const updatedBinary = {
        githubMirror: '',
        githubToken: mask,
        npmRegistry: 'https://registry.npmmirror.com',
        pipIndexUrl: '',
        verifySignatures: true
      }
      await expect(call(IpcChannel.Preference_Set, binaryKey, updatedBinary)).resolves.toEqual(updatedBinary)

      const updatedSearch = {
        tavily: { apiKeys: [mask], apiHost: 'https://new.example' }
      }
      await expect(call(IpcChannel.Preference_Set, searchKey, updatedSearch)).resolves.toEqual(updatedSearch)

      await expect(
        call(IpcChannel.Preference_Set, binaryKey, { ...updatedBinary, githubToken: 'ghp-new' })
      ).rejects.toThrow(VaultLockedError)
      await expect(
        call(IpcChannel.Preference_Set, searchKey, {
          tavily: { apiKeys: ['tvly-new'], apiHost: 'https://bad.example' }
        })
      ).rejects.toThrow(VaultLockedError)
    })

    expect(service.get(binaryKey)).toEqual({
      githubMirror: '',
      githubToken: 'ghp-existing',
      npmRegistry: 'https://registry.npmmirror.com',
      pipIndexUrl: '',
      verifySignatures: true
    })
    expect(service.get(searchKey)).toEqual({
      tavily: { apiKeys: ['tvly-existing'], apiHost: 'https://new.example' }
    })
  })
})
