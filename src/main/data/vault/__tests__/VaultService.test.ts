import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils, defaultServiceInstances } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { appStateTable } from '@data/db/schemas/appState'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginSecretTable } from '@data/db/schemas/pluginStorage'
import { preferenceTable } from '@data/db/schemas/preference'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { vaultKeySlotTable, vaultSecretTable } from '@data/db/schemas/vault'
import { BaseService } from '@main/core/lifecycle'
import { vaultHandlers } from '@main/ipc/handlers/vault'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { vaultRequestSchemas, type VaultPartition } from '@shared/ipc/schemas/vault'
import { encodeVaultSecretKey, makeVaultRef } from '@shared/utils/vault'

import { OsKeyStore } from '../OsKeyStore'
import { projectPreferenceForRenderer, transformPreferenceForStorage } from '../sensitivePreferences'
import { vaultMetaKey } from '../vaultMigration'
import { VaultLockedError, VaultService } from '../VaultService'

function platformStore(backend: 'gnome_libsecret' | 'basic_text' = 'gnome_libsecret', format = 'v11') {
  // Electron's machine-bound key store is the only substituted platform dependency.
  const keyring = new Map<string, string>()
  return {
    getSelectedStorageBackend: vi.fn(() => backend),
    isEncryptionAvailable: vi.fn(() => true),
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (value: string) => {
      const sealed = Buffer.concat([Buffer.from(format), randomBytes(32)])
      keyring.set(sealed.toString('hex'), value)
      return sealed
    }),
    decryptStringAsync: vi.fn(async (sealed: Buffer) => {
      const result = keyring.get(sealed.toString('hex'))
      if (!result) throw new Error('Ciphertext belongs to another device')
      return { result, shouldReEncrypt: false }
    })
  }
}

describe('VaultService with the production SQLite schema', () => {
  const database = setupTestDatabase({ wal: true })
  let vault: VaultService | undefined

  async function open(keyStore = new OsKeyStore('darwin', platformStore())) {
    await vault?._doStop()
    BaseService.resetInstances()
    vault = new VaultService(keyStore)
    MockApplicationUtils.setService('VaultService', vault)
    await vault._doInit()
    return vault
  }

  afterEach(async () => {
    await vault?._doStop()
    vault = undefined
    MockApplicationUtils.resetServices()
  })

  const address = {
    partition: 'providers',
    secretKey: 'sample/api-keys/test',
    schemaType: 'provider.api-key',
    version: 1
  } as const
  const secret = 'fixture-credential-1234'

  it('unlocks on restart with the same OS key store and blocks a mismatched fingerprint', async () => {
    const keyStore = new OsKeyStore('darwin', platformStore())
    const first = await open(keyStore)
    first.putTx(database.db, address, secret)
    const second = await open(keyStore)
    expect(second.getStatus().status).toBe('unlocked')
    expect(second.revealSecret(address.partition, address.secretKey)).toBe(secret)
    database.db
      .update(appStateTable)
      .set({
        value: { version: 1, vmkFingerprint: '0'.repeat(64), migrationV1CompletedAt: null }
      })
      .where(eq(appStateTable.key, vaultMetaKey))
      .run()
    const locked = await open(keyStore)
    expect(locked.getStatus().status).toBe('locked')
    expect(() => locked.readTx(database.db, address.partition, address.secretKey)).toThrow(VaultLockedError)
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(1)
  })

  it.each(['slot', 'ciphertext', 'business reference'])(
    'refuses to create a VMK when metadata is missing and a %s remains',
    async (residue) => {
      const keyStore = new OsKeyStore('darwin', platformStore())
      const initial = await open(keyStore)
      if (residue === 'ciphertext') initial.putTx(database.db, address, secret)
      if (residue === 'business reference') {
        database.db
          .insert(preferenceTable)
          .values({ key: 'data.backup.webdav.pass', value: makeVaultRef('preferences', 'missing') })
          .run()
      }
      if (residue !== 'slot') database.db.delete(vaultKeySlotTable).run()
      database.db.delete(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).run()
      const locked = await open(keyStore)
      expect(locked.getStatus().status).toBe('locked')
      expect(database.db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()).toBeUndefined()
      expect(database.db.select().from(vaultKeySlotTable).all()).toHaveLength(residue === 'slot' ? 1 : 0)
      await expect(locked.setPassphrase('new passphrase')).rejects.toThrow(VaultLockedError)
    }
  )

  it('recovers on other machines, preserving both the VMK and slots if rebind fails', async () => {
    const first = await open()
    first.putTx(database.db, address, secret)
    await first.setPassphrase('portable passphrase')
    const { recoveryCode } = await first.generateRecoveryCode()
    const old = database.db.select().from(vaultKeySlotTable).all()
    const failingStore = platformStore()
    failingStore.encryptStringAsync.mockRejectedValue(new Error('Binding unavailable'))
    const failing = await open(new OsKeyStore('win32', failingStore))
    expect(failing.getStatus().status).toBe('locked')
    await expect(failing.unlock('wrong passphrase', 'passphrase')).rejects.toMatchObject({
      code: 'VAULT_RECOVERY_FAILED'
    })
    const coordinated = vi.fn()
    failing.registerOnUnlocked(coordinated)
    await expect(failing.unlock(recoveryCode, 'recovery-code')).resolves.toMatchObject({
      status: 'unlocked',
      osKeyStore: { reason: 'slot_binding_failed' }
    })
    expect(coordinated).toHaveBeenCalledOnce()
    expect(failing.revealSecret(address.partition, address.secretKey)).toBe(secret)
    expect(database.db.select().from(vaultKeySlotTable).all()).toEqual(old)
    await expect(failing.removePassphrase()).rejects.toMatchObject({ code: 'VAULT_KEY_STORE_REQUIRED' })
    const newStore = new OsKeyStore('win32', platformStore())
    const moved = await open(newStore)
    expect(moved.getStatus().status).toBe('locked')
    await expect(moved.unlock('portable passphrase', 'passphrase')).resolves.toMatchObject({ status: 'unlocked' })
    const restarted = await open(newStore)
    expect(restarted.revealSecret(address.partition, address.secretKey)).toBe(secret)
    await expect(restarted.removePassphrase()).resolves.toMatchObject({
      hasPassphraseSlot: false,
      hasRecoveryCodeSlot: true
    })
  }, 15000)

  it('refuses Linux basic_text and v10, accepts v11, and initializes without the OS slot using a passphrase', async () => {
    const weak = platformStore('basic_text')
    const weakStore = new OsKeyStore('linux', weak)
    const empty = await open(weakStore)
    expect(empty.getStatus()).toMatchObject({
      status: 'unavailable',
      osKeyStore: { available: false, backend: 'basic_text' }
    })
    expect(() => empty.putTx(database.db, address, secret)).toThrow(VaultLockedError)
    expect(weak.encryptStringAsync).not.toHaveBeenCalled()
    const v10 = platformStore('gnome_libsecret', 'v10')
    const v10Store = new OsKeyStore('linux', v10)
    await expect(v10Store.seal(randomBytes(32))).rejects.toThrow('OS-protected')
    await expect(v10Store.unseal(Buffer.from('v10old'))).rejects.toThrow('OS-protected')
    await expect(v10Store.unseal(Buffer.from([0xf6, 0xb1, 0xb1]))).rejects.toThrow('OS-protected')
    expect(v10.decryptStringAsync).not.toHaveBeenCalled()
    const protectedStore = new OsKeyStore('linux', platformStore())
    const key = randomBytes(32)
    const sealed = await protectedStore.seal(key)
    await expect(protectedStore.unseal(sealed)).resolves.toEqual(key)
    await expect(empty.setPassphrase('offline passphrase')).resolves.toMatchObject({
      status: 'unlocked',
      hasPassphraseSlot: true
    })
    expect(
      database.db
        .select()
        .from(vaultKeySlotTable)
        .all()
        .map(({ kind }) => kind)
    ).toEqual(['passphrase'])
    const locked = await open(weakStore)
    expect(locked.getStatus().status).toBe('locked')
    await expect(locked.unlock('offline passphrase', 'passphrase')).resolves.toMatchObject({ status: 'unlocked' })
  }, 15000)

  it('deletes only binary exact keys and decoded descendants in the selected partition', async () => {
    const service = await open()
    const fixtures: [VaultPartition, string[]][] = [
      ['providers', ['openai']],
      ['providers', ['openai', 'x']],
      ['providers', ['OpenAI', 'x']],
      ['providers', ['openai/a', '%_']],
      ['providers', ['openai', 'a/%_']],
      ['mcp', ['openai', 'x']]
    ]
    for (const [partition, segments] of fixtures) {
      service.putTx(database.db, { ...address, partition, secretKey: encodeVaultSecretKey(segments) }, secret)
    }
    service.deleteSecretScopeTx(database.db, 'providers', ['openai'])
    expect(
      database.db
        .select()
        .from(vaultSecretTable)
        .orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey)
        .all()
        .map(({ partition, secretKey }) => [partition, secretKey])
    ).toEqual([
      ['mcp', 'openai/x'],
      ['providers', 'OpenAI/x'],
      ['providers', 'openai%2Fa/%25_']
    ])
  })

  it('migrates all five domains atomically, is idempotent, and resets without dangling references', async () => {
    const service = await open()
    const db = database.db
    db.update(appStateTable)
      .set({
        value: {
          ...(db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()?.value as object),
          migrationV1CompletedAt: null
        }
      })
      .where(eq(appStateTable.key, vaultMetaKey))
      .run()
    db.insert(userProviderTable)
      .values({
        providerId: 'p',
        name: 'Provider',
        orderKey: 'a0',
        apiKeys: [{ id: 'key', key: 'fixture-provider-credential', isEnabled: true }],
        authConfig: { type: 'oauth', clientId: 'client', refreshToken: 'fixture-oauth-credential' },
        providerSettings: { extraHeaders: { Authorization: 'fixture-header-credential', Accept: 'application/json' } }
      })
      .run()
    db.insert(mcpServerTable)
      .values({
        id: 'mcp',
        name: 'Server',
        baseUrl: 'https://example.test/?api_key=fixture-url-credential',
        env: { KEY: 'fixture-env-credential' },
        headers: { KEY: 'fixture-mcp-header-credential' },
        configSample: { command: 'npx', args: [], env: { KEY: 'fixture-sample-credential' } },
        args: ['--token', 'fixture-arg-credential', '--password=fixture-inline-credential']
      })
      .run()
    db.insert(preferenceTable)
      .values([
        { key: 'feature.binary.install_settings', value: { githubToken: 'fixture-token', proxy: 'keep' } },
        { key: 'feature.file_processing.overrides', value: { doc: { apiKeys: ['fixture-file'], apiHost: 'keep' } } },
        { key: 'data.backup.webdav.pass', value: 'fixture-backup-credential' },
        {
          key: 'chat.web_search.provider_overrides',
          value: {
            example: {
              basicAuthUsername: 'user',
              apiKeys: ['fixture-search-credential'],
              basicAuthPassword: 'fixture-basic-credential'
            }
          }
        }
      ])
      .run()
    db.insert(agentChannelTable)
      .values({
        id: 'channel',
        type: 'telegram',
        name: 'Channel',
        workspace: { type: 'system' },
        config: { bot_token: 'fixture-channel-credential' }
      })
      .run()
    db.insert(pluginTable).values({ id: 'plugin', source: 'test' }).run()
    db.insert(pluginSecretTable)
      .values({ pluginId: 'plugin', key: 'a/b', secretValue: 'fixture-plugin-credential' })
      .run()
    database.sqlite.exec(`CREATE TRIGGER reject_vault_migration BEFORE UPDATE ON plugin_secret
      BEGIN SELECT RAISE(ABORT, 'fixture migration failure'); END`)
    try {
      expect(() => service.migrateLegacyCredentials()).toThrow('fixture migration failure')
      expect(db.select().from(vaultSecretTable).all()).toEqual([])
      expect(db.select().from(userProviderTable).get()?.apiKeys?.[0].key).toBe('fixture-provider-credential')
      expect(db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()?.value).toMatchObject({
        migrationV1CompletedAt: null
      })
    } finally {
      database.sqlite.exec('DROP TRIGGER reject_vault_migration')
    }
    service.migrateLegacyCredentials()
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(16)
    expect(service.readTx(db, 'plugins', encodeVaultSecretKey(['plugin', 'a/b']))).toBe('fixture-plugin-credential')
    expect(service.readTx(db, 'mcp', encodeVaultSecretKey(['mcp', 'args', '1']))).toBe('fixture-arg-credential')
    const credentialTables = ['user_provider', 'mcp_server', 'preference', 'agent_channel', 'plugin_secret']
    for (const table of credentialTables) {
      expect(JSON.stringify(database.sqlite.prepare('SELECT * FROM ' + table).all())).not.toMatch(
        /fixture-[a-z-]+-credential/
      )
    }
    const snapshot = db.select().from(vaultSecretTable).all()
    service.migrateLegacyCredentials()
    expect(db.select().from(vaultSecretTable).all()).toEqual(snapshot)
    const cancelReset = service.registerResetCleaner(() => {
      throw new Error('fixture reset failure')
    })
    await expect(service.resetVault()).rejects.toThrow('fixture reset failure')
    expect(db.select().from(vaultSecretTable).all()).toEqual(snapshot)
    cancelReset()
    await service.resetVault()
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toEqual([])
    for (const table of credentialTables) {
      expect(JSON.stringify(database.sqlite.prepare('SELECT * FROM ' + table).all())).not.toContain(
        '__cherry_vault_v1__:'
      )
    }
    expect(
      db.select().from(preferenceTable).where(eq(preferenceTable.key, 'data.backup.webdav.pass')).get()
    ).toBeUndefined()
    expect(
      db.select().from(preferenceTable).where(eq(preferenceTable.key, 'chat.web_search.provider_overrides')).get()
        ?.value
    ).toEqual({ example: { basicAuthUsername: 'user', apiKeys: [] } })
    expect(
      db.select().from(preferenceTable).where(eq(preferenceTable.key, 'feature.binary.install_settings')).get()?.value
    ).toEqual({ githubToken: '', proxy: 'keep' })
    expect(
      db.select().from(preferenceTable).where(eq(preferenceTable.key, 'feature.file_processing.overrides')).get()?.value
    ).toEqual({ doc: { apiKeys: [], apiHost: 'keep' } })
    expect(db.select().from(agentChannelTable).get()?.isActive).toBe(false)
    expect(db.select().from(pluginSecretTable).all()).toEqual([])
  })

  it('projects stored preferences and handles retain, replace, delete and invalid references', async () => {
    const service = await open()
    const db = database.db
    const key = 'chat.web_search.provider_overrides'
    const write = (value: unknown, previous: unknown) =>
      db.transaction((tx) =>
        transformPreferenceForStorage('default', key, value, previous, (secretKey, next, prior) =>
          service.setSecretTx(tx, { partition: 'preferences', secretKey, schemaType: 'preference.secret' }, next, prior)
        )
      )
    const stored = write({ provider: { apiKeys: [secret], basicAuthPassword: 'first password' } }, {})
    expect(projectPreferenceForRenderer(key, stored)).toEqual({
      provider: { apiKeys: ['••••••••'], basicAuthPassword: '••••••••' }
    })
    expect(write({ provider: {} }, stored)).toEqual(stored)
    expect(() => write({ provider: { apiKeys: ['••••••••1234'] } }, stored)).toThrow('masked credential')
    expect(() => write({ provider: { apiKeys: [makeVaultRef('providers', 'other')] } }, stored)).toThrow(
      'does not match'
    )
    write({ provider: { apiKeys: ['replacement'], basicAuthPassword: null } }, stored)
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(1)
    expect(service.readTx(db, 'preferences', encodeVaultSecretKey(['default', key, 'provider', 'apiKeys', '0']))).toBe(
      'replacement'
    )
  })

  it('requires a window for sensitive vault requests and denies restricted reveals', async () => {
    const service = await open()
    const db = database.db
    service.putTx(db, address, secret)
    service.putTx(
      db,
      { ...address, partition: 'plugins', secretKey: 'plugin', schemaType: 'plugin.secret' },
      'plugin value'
    )
    service.putTx(db, { ...address, secretKey: 'oauth', schemaType: 'provider.oauth' }, 'oauth value')
    const router = new IpcRouter(vaultRequestSchemas, vaultHandlers)
    async function call<R extends keyof typeof vaultRequestSchemas>(route: R, input?: unknown) {
      if (
        (route !== 'vault.status.get' && input !== undefined) ||
        route === 'vault.passphrase.remove' ||
        route === 'vault.recovery_code.generate'
      ) {
        if (!(route === 'vault.passphrase.set' && (input as { passphrase: string }).passphrase === ''))
          await expect(router.dispatch(route, input, { senderId: null })).rejects.toMatchObject({
            code: 'FORBIDDEN_SENDER'
          })
      }
      const result = await router.dispatch(route, input, { senderId: 'main' })
      return vaultRequestSchemas[route].output.parse(result)
    }
    await expect(call('vault.status.get')).resolves.toMatchObject({ status: 'unlocked' })
    expect(db.select().from(vaultSecretTable).all()).toHaveLength(3)
    await expect(
      call('vault.secret.reveal', { partition: address.partition, secretKey: address.secretKey })
    ).resolves.toEqual({ value: secret })
    for (const [partition, secretKey] of [
      ['plugins', 'plugin'],
      ['providers', 'oauth']
    ]) {
      await expect(call('vault.secret.reveal', { partition, secretKey })).rejects.toMatchObject({
        code: 'VAULT_REVEAL_FORBIDDEN'
      })
    }
    await expect(call('vault.passphrase.set', { passphrase: '' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(call('vault.passphrase.set', { passphrase: 'fixture passphrase' })).resolves.toMatchObject({
      hasPassphraseSlot: true
    })
    await expect(call('vault.passphrase.remove')).resolves.toMatchObject({ hasPassphraseSlot: false })
    const recovery = (await call('vault.recovery_code.generate')) as { recoveryCode: string }
    expect(recovery.recoveryCode).toMatch(/^[A-Za-z0-9_-]{32}$/)
    await expect(call('vault.unlock', { secret: recovery.recoveryCode, kind: 'recovery-code' })).resolves.toMatchObject(
      { status: 'unlocked' }
    )
    await expect(call('vault.reset')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(call('vault.reset', { confirmed: true })).resolves.toMatchObject({ status: 'unlocked' })
    expect(defaultServiceInstances.IpcApiService.broadcast).toHaveBeenLastCalledWith(
      'vault.status_changed',
      expect.objectContaining({ status: 'unlocked' })
    )
  }, 15000)
})

describe('vault schema upgrade on a populated database', () => {
  const database = setupTestDatabase({ beforeMigration: '0066_credential_vault' })

  it('adds vault tables and can migrate a preference stored before the schema upgrade', async () => {
    const key = 'data.backup.webdav.pass'
    const value = 'pre-upgrade test credential'
    database.db.insert(preferenceTable).values({ key, value }).run()
    applyMigrations(database.db, resolve('migrations/sqlite-drizzle'))

    BaseService.resetInstances()
    const service = new VaultService(new OsKeyStore('darwin', platformStore()))
    try {
      await service._doInit()
      service.migrateLegacyCredentials()
      const secretKey = encodeVaultSecretKey(['default', key])
      expect(database.db.select().from(preferenceTable).where(eq(preferenceTable.key, key)).get()?.value).toBe(
        makeVaultRef('preferences', secretKey)
      )
      expect(service.readTx(database.db, 'preferences', secretKey)).toBe(value)
    } finally {
      await service._doStop()
    }
  })
})
