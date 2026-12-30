import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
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
import { registerSqliteFunctions } from '@data/db/sqliteFunctions'
import type * as PreferenceModule from '@data/PreferenceService'
import { agentChannelService } from '@data/services/AgentChannelService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { providerService } from '@data/services/ProviderService'
import { discoverLocalMcpServers, importLocalMcpServer } from '@main/ai/mcp/localMcpDiscovery'
import { BaseService } from '@main/core/lifecycle'
import { vaultHandlers } from '@main/ipc/handlers/vault'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { vaultRequestSchemas, type VaultPartition } from '@shared/ipc/schemas/vault'
import { encodeVaultSecretKey } from '@shared/utils/vault'

import { OsKeyStore } from '../OsKeyStore'
import { projectPreferenceForRenderer, transformPreferenceForStorage } from '../sensitivePreferences'
import { decryptSecretPayload } from '../vaultCrypto'
import { vaultMetaKey } from '../vaultMigration'
import { makeVaultRef } from '../vaultRefs'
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

  it('blocks empty runtime reads when the OS key store is unavailable', async () => {
    const store = platformStore()
    store.isAsyncEncryptionAvailable.mockResolvedValue(false)
    const service = await open(new OsKeyStore('darwin', store))
    expect(service.canAccessSecrets).toBe(false)
    database.db.insert(userProviderTable).values({ providerId: 'ollama', name: 'Ollama', orderKey: 'a0' }).run()
    database.db
      .insert(mcpServerTable)
      .values({ id: 'remote', name: 'Remote', oauth: { clientSecret: secret } })
      .run()
    expect(mcpServerService.getById('remote').oauth?.clientSecret).toBe('••••••••')
    for (const read of [
      () => mcpServerService.getByIdWithSecrets('missing'),
      () => mcpServerService.getByIdWithSecrets('remote'),
      () => mcpServerService.update('remote', { oauth: {} }),
      () =>
        mcpServerService.create({
          name: 'remote',
          type: 'sse',
          baseUrl: 'https://example.test',
          oauth: { clientSecret: secret }
        }),
      () => agentChannelService.getChannelWithSecrets('missing'),
      () => pluginStorageService.getSecret('plugin', 'missing'),
      () => providerService.getByProviderIdForRuntime('ollama'),
      () => providerService.getApiKeysForRuntime('ollama'),
      () => providerService.getAuthConfigForRuntime('ollama')
    ])
      expect(read).toThrow('System key store unavailable')
  })

  it('drops cached plaintext immediately when in-memory VACUUM fails after commit', async ({ onTestFinished }) => {
    const sqlite = new Database(':memory:')
    onTestFinished(() => {
      MockMainDbServiceUtils.setDb(database.db)
      sqlite.close()
    })
    registerSqliteFunctions(sqlite)
    const memory = drizzle({ client: sqlite, casing: 'snake_case' })
    applyMigrations(memory, resolve('migrations/sqlite-drizzle'))
    MockMainDbServiceUtils.setDb(memory)
    const { PreferenceService } = await vi.importActual<typeof PreferenceModule>('@data/PreferenceService')
    const prefs = new PreferenceService()
    const key = 'data.backup.webdav.pass'
    memory.insert(preferenceTable).values({ key, value: secret }).run()
    prefs.loadStorageCache()
    MockApplicationUtils.setService('PreferenceService', prefs)
    expect(prefs['cache'][key]).toBe(secret)
    const exec = sqlite.exec.bind(sqlite)
    const spy = vi.spyOn(sqlite, 'exec').mockImplementation((sql) => {
      if (sql === 'VACUUM') throw new Error('disk full')
      return exec(sql)
    })
    try {
      expect((await open()).isLocked).toBe(true)
      expect(spy).toHaveBeenCalledWith('VACUUM')
      expect(prefs['cache'][key]).toMatch(/^__cherry_vault_v1__:/)
    } finally {
      spy.mockRestore()
    }
  })

  it('matches local MCP credentials without sending them to the renderer', async () => {
    await open()
    const root = mkdtempSync(resolve(tmpdir(), 'cherry-local-mcp-'))
    try {
      const configPath = resolve(root, 'mcp.json')
      const options = { sources: [{ id: 'sample', name: 'sample', format: 'json-mcpServers' as const, configPath }] }
      writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: { sample: { command: 'node', args: ['--token', secret], env: { TOKEN: secret } } }
        })
      )
      const [candidate] = await discoverLocalMcpServers(options)
      expect(candidate.status).toBe('available')
      expect(JSON.stringify(candidate)).not.toContain(secret)
      await importLocalMcpServer(candidate.id, options)
      const [created] = mcpServerService.list({}).items
      expect(created).toMatchObject({ isActive: false, isTrusted: false })
      expect(mcpServerService.getByIdWithSecrets(created.id).env?.TOKEN).toBe(secret)
      expect((await discoverLocalMcpServers(options))[0].status).toBe('installed')
      await open(new OsKeyStore('linux', platformStore('basic_text')))
      const [locked] = await discoverLocalMcpServers(options)
      expect(locked.status).toBe('installed')
      expect(JSON.stringify(locked)).not.toContain(secret)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('skips a legacy OAuth placeholder without losing other credentials or blocking startup', async () => {
    database.db
      .insert(mcpServerTable)
      .values([
        { id: 'only-mask', name: 'Only mask', oauth: { clientSecret: '••••••••' } },
        { id: 'placeholder', name: 'Masked', oauth: { clientId: 'client', clientSecret: '••••••••' } },
        { id: 'actual', name: 'Actual', oauth: { clientSecret: 'test-••••••••-value' } }
      ])
      .run()
    const service = await open()
    expect(service.canAccessSecrets).toBe(true)
    expect(database.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, 'only-mask')).get()?.oauth).toBeNull()
    expect(mcpServerService.getByIdWithSecrets('placeholder').oauth).toEqual({ clientId: 'client' })
    expect(mcpServerService.getByIdWithSecrets('actual').oauth?.clientSecret).toBe('test-••••••••-value')
    expect(database.db.select().from(vaultSecretTable).all()).toHaveLength(1)
  })

  it('protects an MCP OAuth row added after the initial vault migration on restart', async () => {
    const store = new OsKeyStore('darwin', platformStore())
    await open(store)
    database.db
      .insert(mcpServerTable)
      .values({ id: 'legacy', name: 'Legacy', oauth: { clientId: 'client', clientSecret: secret } })
      .run()
    const reader = new Database(database.sqlite.name)
    try {
      reader.exec('BEGIN; SELECT * FROM mcp_server')
      expect((await open(store)).isLocked).toBe(true)
      expect(
        database.db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()?.value
      ).toMatchObject({ migrationV1CompletedAt: null })
    } finally {
      reader.close()
    }
    await open(store)
    const stored = database.db.select().from(mcpServerTable).get()?.oauth
    expect(stored?.clientSecret).toMatch(/^__cherry_vault_v1__:/)
    expect(mcpServerService.getById('legacy').oauth?.clientSecret).toBe('••••••••')
    expect(mcpServerService.getByIdWithSecrets('legacy').oauth?.clientSecret).toBe(secret)
    await open(store)
    expect(database.db.select().from(mcpServerTable).get()?.oauth).toEqual(stored)
  })

  it('unlocks on restart with the same OS key store and blocks a mismatched fingerprint', async () => {
    const keyStore = new OsKeyStore('darwin', platformStore())
    const first = await open(keyStore)
    first.setSecretTx(database.db, address, secret)
    const second = await open(keyStore)
    expect(second.revealSecret(address.partition, address.secretKey)).toBe(secret)
    database.db
      .update(appStateTable)
      .set({
        value: { version: 1, vmkFingerprint: '0'.repeat(64), migrationV1CompletedAt: null }
      })
      .where(eq(appStateTable.key, vaultMetaKey))
      .run()
    const locked = await open(keyStore)
    expect(locked.isLocked).toBe(true)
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
      if (residue === 'ciphertext') initial.setSecretTx(database.db, address, secret)
      if (residue === 'business reference') {
        database.db
          .insert(preferenceTable)
          .values({ key: 'data.backup.webdav.pass', value: makeVaultRef('preferences', 'missing') })
          .run()
      }
      if (residue !== 'slot') database.db.delete(vaultKeySlotTable).run()
      database.db.delete(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).run()
      const locked = await open(keyStore)
      expect(locked.isLocked).toBe(true)
      expect(database.db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()).toBeUndefined()
      expect(database.db.select().from(vaultKeySlotTable).all()).toHaveLength(residue === 'slot' ? 1 : 0)
    }
  )

  it('refuses Linux basic_text and v10, accepts v11, and preserves legacy storage on basic_text', async () => {
    const weak = platformStore('basic_text')
    const weakStore = new OsKeyStore('linux', weak)
    const empty = await open(weakStore)
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'sample',
        name: 'Sample',
        orderKey: 'a0',
        apiKeys: [{ id: 'test', key: secret, isEnabled: true }]
      })
      .run()
    const fileKey = 'feature.file_processing.overrides'
    const write = (apiKeys: string[], previous: unknown) =>
      transformPreferenceForStorage('default', fileKey, { mistral: { apiKeys } }, previous, (secretKey, value, prior) =>
        empty.setSecretTx(
          database.db,
          { partition: 'preferences', secretKey, schemaType: 'preference.secret' },
          value,
          prior
        )
      )
    const first = write([secret], {})
    const projected = projectPreferenceForRenderer(fileKey, first) as { mistral: { apiKeys: string[] } }
    expect(projected.mistral.apiKeys).toEqual(['••••••••'])
    expect(write([...projected.mistral.apiKeys, 'second'], first)).toEqual({ mistral: { apiKeys: [secret, 'second'] } })
    expect(empty.revealSecret('providers', address.secretKey)).toBe(secret)
    expect(() => empty.revealSecret('plugins', 'plugin/key')).toThrow('cannot be revealed')
    database.db
      .insert(preferenceTable)
      .values([
        { key: 'data.integration.notion.api_key', value: 'notion-token' },
        { key: 'chat.web_search.provider_overrides', value: { example: { apiKeys: ['first', 'second'] } } }
      ])
      .run()
    expect(empty.revealSecret('preferences', 'default/data.integration.notion.api_key')).toBe('notion-token')
    expect(empty.revealSecret('preferences', 'default/chat.web_search.provider_overrides/example/apiKeys/1')).toBe(
      'second'
    )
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
    expect(empty.setSecretTx(database.db, address, secret)).toBe(secret)
    expect(empty.getSecretTx(database.db, address, secret)).toBe(secret)
    expect(database.db.select().from(vaultKeySlotTable).all()).toEqual([])
    await open(protectedStore)
    const locked = await open(weakStore)
    expect(() => locked.revealSecret('providers', address.secretKey)).toThrow(VaultLockedError)
  })

  it.each(['basic_text', 'gnome_libsecret'] as const)('preserves masked MCP fields under %s', async (backend) => {
    await open(new OsKeyStore('linux', platformStore(backend)))
    const baseUrl = 'https://user:pass@example.test:8443/path?token=hidden&view=list'
    const configSample = { command: 'test', args: ['--token', 'example-value'] }
    const server = mcpServerService.create({
      name: 'remote',
      type: 'sse',
      baseUrl,
      configSample,
      args: ['--token', 'primary']
    })
    expect(
      mcpServerService.findByConfig({ name: 'remote', type: 'sse', baseUrl, args: ['--token', 'primary'] })
    ).toEqual(server)
    const preview = mcpServerService.getById(server.id)
    expect(preview.baseUrl).toContain('example.test:8443/path?token=')
    expect(preview.baseUrl).toMatch(/^https:/)
    expect(preview.baseUrl).toContain('view=list')
    expect(JSON.stringify(preview)).not.toMatch(/hidden|user:pass|example-value|primary/)
    mcpServerService.update(server.id, {
      name: 'renamed',
      baseUrl: preview.baseUrl,
      configSample: preview.configSample
    })
    expect(mcpServerService.getByIdWithSecrets(server.id)).toMatchObject({ name: 'renamed', baseUrl, configSample })
    const plain = { baseUrl: 'https://example.test/public', args: ['--format', 'json'] }
    expect(mcpServerService.update(server.id, plain)).toMatchObject(plain)
    const slots = database.db
      .select()
      .from(vaultSecretTable)
      .all()
      .map((row) => row.secretKey)
    expect(slots).not.toContain(server.id + '/base-url')
    expect(slots).not.toContain(server.id + '/args/1')
  })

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
      service.setSecretTx(database.db, { ...address, partition, secretKey: encodeVaultSecretKey(segments) }, secret)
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

  it('migrates all five domains atomically, is idempotent, and restores them on another device', async () => {
    const db = database.db
    const store = new OsKeyStore('darwin', platformStore())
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
        oauth: { clientId: 'client', clientSecret: 'fixture-mcp-oauth-credential' },
        env: { KEY: 'fixture-env-credential' },
        headers: { KEY: 'fixture-mcp-header-credential' },
        configSample: {
          command: 'npx',
          args: ['--token', 'fixture-sample-arg-credential'],
          env: { KEY: 'fixture-sample-credential' }
        },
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
      expect((await open(store)).isLocked).toBe(true)
      expect(db.select().from(vaultSecretTable).all()).toEqual([])
      expect(db.select().from(userProviderTable).get()?.apiKeys?.[0].key).toBe('fixture-provider-credential')
      expect(db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()).toBeUndefined()
      expect(db.select().from(vaultKeySlotTable).all()).toEqual([])
    } finally {
      database.sqlite.exec('DROP TRIGGER reject_vault_migration')
    }
    database.sqlite.pragma('secure_delete = OFF')
    database.sqlite.pragma('wal_checkpoint(TRUNCATE)')
    const livePath = database.sqlite.name
    expect(readFileSync(livePath).includes('fixture-provider-credential')).toBe(true)
    const reader = new Database(livePath)
    try {
      reader.exec('BEGIN; SELECT * FROM user_provider')
      expect((await open(store)).isLocked).toBe(true)
      expect(db.select().from(appStateTable).where(eq(appStateTable.key, vaultMetaKey)).get()?.value).toMatchObject({
        migrationV1CompletedAt: null
      })
    } finally {
      reader.close()
    }
    let service = await open(store)
    expect(database.sqlite.pragma('secure_delete', { simple: true })).toBe(0)
    for (const file of [livePath, livePath + '-wal']) {
      expect(readFileSync(file).includes('fixture-provider-credential')).toBe(false)
      expect(readFileSync(file).includes('fixture-mcp-oauth-credential')).toBe(false)
    }
    expect(mcpServerService.getByIdWithSecrets('mcp').oauth?.clientSecret).toBe('fixture-mcp-oauth-credential')
    expect(service.readTx(db, 'mcp', 'mcp/sample-args/1')).toBe('fixture-sample-arg-credential')
    expect(
      database.db.select().from(vaultSecretTable).orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey).all()
    ).toHaveLength(18)
    expect(service.readTx(db, 'plugins', encodeVaultSecretKey(['plugin', 'a/b']))).toBe('fixture-plugin-credential')
    expect(service.readTx(db, 'mcp', encodeVaultSecretKey(['mcp', 'args', '1']))).toBe('fixture-arg-credential')
    const credentialTables = ['user_provider', 'mcp_server', 'preference', 'agent_channel', 'plugin_secret']
    for (const table of credentialTables) {
      expect(JSON.stringify(database.sqlite.prepare('SELECT * FROM ' + table).all())).not.toMatch(
        /fixture-[a-z-]+-credential/
      )
    }
    const snapshot = db.select().from(vaultSecretTable).all()
    service = await open(store)
    expect(db.select().from(vaultSecretTable).all()).toEqual(snapshot)
    const expected = new Map(
      snapshot.map((row) => [
        JSON.stringify([row.partition, row.secretKey]),
        service.readTx(db, row.partition, row.secretKey)
      ])
    )
    const dir = mkdtempSync(resolve(tmpdir(), 'cherry-vault-'))
    const path = resolve(dir, 'snapshot.sqlite')
    try {
      await database.sqlite.backup(path)
      await expect(service.prepareBackupDatabase(path, 'restore')).rejects.toThrow('device-bound')
      await service.prepareBackupDatabase(path, 'export')
      expect(db.select().from(vaultSecretTable).all()).toEqual(snapshot)
      const portable = new Database(path)
      try {
        portable.pragma('secure_delete = OFF')
        portable.exec(
          "CREATE TABLE obsolete(payload TEXT); INSERT INTO obsolete VALUES(hex(zeroblob(8192)) || 'fixture-freelist-secret'); DROP TABLE obsolete"
        )
        portable.pragma('wal_checkpoint(TRUNCATE)')
        expect(readFileSync(path).includes('fixture-freelist-secret')).toBe(true)
        const copy = drizzle({ client: portable, casing: 'snake_case' })
        expect(copy.select().from(vaultSecretTable).all()).toEqual([])
        expect(copy.select().from(vaultKeySlotTable).all()).toEqual([])
        expect(copy.select().from(mcpServerTable).get()?.oauth?.clientSecret).toBe('fixture-mcp-oauth-credential')
        expect(copy.select().from(userProviderTable).get()?.authConfig).toMatchObject({
          refreshToken: 'fixture-oauth-credential'
        })
      } finally {
        portable.close()
      }
      const destinationStore = platformStore()
      const destination = await open(new OsKeyStore('darwin', destinationStore))
      expect(destination.isLocked).toBe(true)
      expect(mcpServerService.getById('mcp').oauth?.clientSecret).toBe('••••••••')
      expect(() => mcpServerService.getByIdWithSecrets('mcp')).toThrow()
      expect(() => mcpServerService.update('mcp', { oauth: {} })).toThrow()
      destinationStore.encryptStringAsync.mockRejectedValueOnce(new Error('key store offline'))
      await expect(destination.prepareBackupDatabase(path, 'restore')).rejects.toThrow('key store offline')
      expect(db.select().from(vaultSecretTable).all()).toEqual(snapshot)
      await destination.prepareBackupDatabase(path, 'restore')
      const bytes = readFileSync(path)
      expect(bytes.includes('fixture-mcp-oauth-credential')).toBe(false)
      expect(bytes.includes('fixture-backup-credential')).toBe(false)
      expect(bytes.includes('fixture-freelist-secret')).toBe(false)
      const restored = new Database(path)
      try {
        const copy = drizzle({ client: restored, casing: 'snake_case' })
        const slot = copy.select().from(vaultKeySlotTable).get()!
        const key = await new OsKeyStore('darwin', destinationStore).unseal(slot.wrappedVmk)
        const rows = copy.select().from(vaultSecretTable).all()
        expect(rows).toHaveLength(snapshot.length)
        for (const row of rows) {
          expect(decryptSecretPayload(key, row, row).toString()).toBe(
            expected.get(JSON.stringify([row.partition, row.secretKey]))
          )
        }
        for (const table of credentialTables)
          expect(JSON.stringify(restored.prepare('SELECT * FROM ' + table).all())).not.toMatch(
            /fixture-[a-z-]+-credential/
          )
      } finally {
        restored.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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
    service.setSecretTx(db, address, secret)
    service.setSecretTx(
      db,
      { ...address, partition: 'plugins', secretKey: 'plugin', schemaType: 'plugin.secret' },
      'plugin value'
    )
    service.setSecretTx(db, { ...address, secretKey: 'oauth', schemaType: 'provider.oauth' }, 'oauth value')
    const router = new IpcRouter(vaultRequestSchemas, vaultHandlers)
    async function call<R extends keyof typeof vaultRequestSchemas>(route: R, input?: unknown) {
      await expect(router.dispatch(route, input, { senderId: null })).rejects.toMatchObject({
        code: 'VAULT_WINDOW_REQUIRED'
      })
      const result = await router.dispatch(route, input, { senderId: 'main' })
      return vaultRequestSchemas[route].output.parse(result)
    }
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
  }, 15000)
})

describe('vault schema upgrade on a populated database', () => {
  const database = setupTestDatabase({ beforeMigration: '0071_lowly_joshua_kane' })

  it('adds vault tables and can migrate a preference stored before the schema upgrade', async () => {
    const key = 'data.backup.webdav.pass'
    const value = 'pre-upgrade test credential'
    database.db.insert(preferenceTable).values({ key, value }).run()
    applyMigrations(database.db, resolve('migrations/sqlite-drizzle'))

    BaseService.resetInstances()
    const service = new VaultService(new OsKeyStore('darwin', platformStore()))
    try {
      await service._doInit()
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
