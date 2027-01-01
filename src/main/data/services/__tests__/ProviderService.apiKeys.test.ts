import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { getProviderExportPayload } from '@main/features/apiGateway/providerExport'
import { ProviderAuthConfigOAuthTokenStore } from '@main/services/oauth/runtime/OAuthTokenStore'
import { ErrorCode } from '@shared/data/api/errors'
import { AddProviderApiKeySchema, ReplaceProviderApiKeysSchema } from '@shared/data/api/schemas/providers'
import { CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'

vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))

// The API-key mutators are synchronous under better-sqlite3: failing calls throw
// inline instead of rejecting a promise. Capture the thrown error to assert its shape.
function captureError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('Expected the call to throw, but it returned normally')
}

describe('ProviderService API keys', () => {
  const dbh = setupTestDatabase({ vault: true })

  beforeEach(() => {
    providerRegistryService.clearCache()
    MockMainCacheServiceUtils.resetMocks()
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.provider_registry.data' && filename) {
        return resolve('packages/provider-registry/data', filename)
      }

      return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
    })
  })

  async function seedProvider() {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'openai',
      name: 'OpenAI',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: [
        { id: 'key-a', key: 'sk-a', label: 'A', isEnabled: true },
        { id: 'key-b', key: 'sk-b', label: 'B', isEnabled: true },
        { id: 'key-c', key: 'sk-c', label: 'C', isEnabled: false }
      ]
    })
  }

  function readApiKeys() {
    return Promise.resolve(providerService.getApiKeysForRuntime('openai'))
  }

  async function seedManagedCherryAiProvider() {
    await dbh.db.insert(userProviderTable).values({
      providerId: CHERRYAI_PROVIDER_ID,
      name: 'CherryAI',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: [{ id: 'managed-key', key: 'sk-managed', label: 'Managed', isEnabled: true }],
      isEnabled: true
    })
  }

  async function readManagedApiKeys() {
    const [row] = await dbh.db
      .select()
      .from(userProviderTable)
      .where(eq(userProviderTable.providerId, CHERRYAI_PROVIDER_ID))
    return row?.apiKeys ?? []
  }

  it('keeps OAuth refresh and authorized device export on the runtime credential path', async () => {
    await seedProvider()
    providerService.update('openai', { isEnabled: true })
    providerService.addApiKey('openai', 'device-export-key')
    const store = new ProviderAuthConfigOAuthTokenStore()
    await store.set('openai', { accessToken: 'original-credential', refreshToken: 'original-refresh' }, 'client')
    await store.set('openai', { accessToken: 'stale-credential' }, 'client', { expectedRefreshToken: 'stale-refresh' })
    expect(await store.get('openai')).toMatchObject({ accessToken: 'original-credential' })
    await store.set('openai', { accessToken: 'updated-credential', refreshToken: 'updated-refresh' }, 'client', {
      expectedRefreshToken: 'original-refresh'
    })

    const publicProvider = providerService.getByProviderId('openai')
    expect(JSON.stringify(publicProvider)).not.toMatch(/updated-credential|updated-refresh|device-export-key/)
    const row = dbh.sqlite.prepare("SELECT auth_config, api_keys FROM user_provider WHERE provider_id = 'openai'").get()
    expect(JSON.stringify(row)).toContain('__cherry_vault_v1__:')
    expect(JSON.stringify(row)).not.toMatch(/updated-credential|updated-refresh|device-export-key/)
    const exported = getProviderExportPayload().providers.find(({ id }) => id === 'openai')
    expect(exported?.authConfig).toMatchObject({ accessToken: 'updated-credential', refreshToken: 'updated-refresh' })
    expect(exported?.apiKeys).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'device-export-key' })]))
    await expect(store.clear('openai', { expectedRefreshToken: 'original-refresh' })).resolves.toBe(false)
    await expect(store.clear('openai', { expectedRefreshToken: 'updated-refresh' })).resolves.toBe(true)
    await expect(store.get('openai')).resolves.toBeNull()
  })

  it('preserves the GCP credentials object contract in SQLite and hides credentials from public reads', async () => {
    await seedProvider()
    const authConfig = {
      type: 'iam-gcp' as const,
      project: 'project',
      location: 'global',
      credentials: { client_email: 'fixture@example.com', private_key: 'fixture-vertex-private-key' }
    }
    const updated = providerService.update('openai', { authConfig })
    expect(JSON.stringify(updated)).not.toContain('fixture-vertex-private-key')
    expect(providerService.getAuthConfigMetadata('openai')).toEqual({
      type: 'iam-gcp',
      project: 'project',
      location: 'global',
      hasSecret: true
    })
    const row = dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'openai')).get()
    expect(row?.authConfig).toMatchObject({
      type: 'iam-gcp',
      credentials: { __cherryVaultRef: expect.stringMatching(/^__cherry_vault_v1__:/) }
    })
    expect(JSON.stringify(row?.authConfig)).not.toContain('fixture-vertex-private-key')
    expect(providerService.getAuthConfigForRuntime('openai')).toEqual(authConfig)
    const metadata = { type: authConfig.type, project: authConfig.project, location: 'regional' }
    providerService.update('openai', { authConfig: metadata })
    expect(providerService.getAuthConfigForRuntime('openai')).toEqual({
      ...metadata,
      credentials: authConfig.credentials
    })
    providerService.update('openai', { authConfig: metadata, clearAuthCredentials: true })
    expect(providerService.getAuthConfigMetadata('openai')).toEqual({ ...metadata, hasSecret: false })
    expect(providerService.getAuthConfigForRuntime('openai')).toEqual(metadata)
  })

  it('adds a new API key as enabled and skips duplicate values', async () => {
    await seedProvider()

    const updated = providerService.addApiKey('openai', 'sk-new', 'New key')
    expect(updated.apiKeys.map((entry) => entry.label)).toEqual(['A', 'B', 'C', 'New key'])
    expect(updated.apiKeys.at(-1)).toMatchObject({ label: 'New key', isEnabled: true })

    providerService.addApiKey('openai', 'sk-new', 'Duplicate')
    const keys = await readApiKeys()
    expect(keys.filter((entry) => entry.key === 'sk-new')).toHaveLength(1)
  })

  it('preserves all API keys added by successive calls', async () => {
    await seedProvider()

    providerService.addApiKey('openai', 'sk-oauth-a', 'OAuth')
    providerService.addApiKey('openai', 'sk-oauth-b', 'OAuth')
    providerService.addApiKey('openai', 'sk-oauth-c', 'OAuth')

    const keys = await readApiKeys()
    expect(keys.map((entry) => entry.key)).toEqual(['sk-a', 'sk-b', 'sk-c', 'sk-oauth-a', 'sk-oauth-b', 'sk-oauth-c'])
  })

  it('updates API key fields retains an empty key patch and rejects duplicate values', async () => {
    await seedProvider()

    const updated = providerService.updateApiKey('openai', 'key-a', {
      key: ' sk-updated ',
      label: '',
      isEnabled: false
    })

    expect(updated.apiKeys.find((entry) => entry.id === 'key-a')).toMatchObject({ isEnabled: false })
    const storedKeys = await readApiKeys()
    const storedKey = storedKeys.find((entry) => entry.id === 'key-a')
    expect(storedKey).toMatchObject({
      key: 'sk-updated',
      isEnabled: false
    })
    expect(storedKey?.label).toBeUndefined()

    providerService.updateApiKey('openai', 'key-a', { key: '   ', label: 'Retained' })
    expect((await readApiKeys())[0]).toMatchObject({ key: 'sk-updated', label: 'Retained' })
    expect(captureError(() => providerService.updateApiKey('openai', 'key-a', { key: 'sk-b' }))).toMatchObject({
      code: ErrorCode.CONFLICT
    })
  })

  it('gives each key a durable revision that rotates only when its value is replaced', async () => {
    await seedProvider()

    providerService.updateApiKey('openai', 'key-a', { label: 'Renamed' })
    const afterLabel = (await readApiKeys()).find((entry) => entry.id === 'key-a')!
    // A legacy entry gains a revision on its first write; a label edit must not rotate it.
    expect(afterLabel.revision).toEqual(expect.any(String))

    providerService.updateApiKey('openai', 'key-a', { isEnabled: false })
    const afterToggle = (await readApiKeys()).find((entry) => entry.id === 'key-a')!
    expect(afterToggle.revision).toBe(afterLabel.revision)

    providerService.updateApiKey('openai', 'key-a', { key: 'sk-rotated' })
    const afterRotate = (await readApiKeys()).find((entry) => entry.id === 'key-a')!
    expect(afterRotate.revision).toEqual(expect.any(String))
    expect(afterRotate.revision).not.toBe(afterLabel.revision)

    // Another entry keeps no revision: an edit elsewhere must not touch siblings.
    expect((await readApiKeys()).find((entry) => entry.id === 'key-b')!.revision).toBeUndefined()
  })

  it('decides the revision from the stored credential, not from the caller', async () => {
    await seedProvider()

    providerService.updateApiKey('openai', 'key-a', { label: 'Renamed' })
    const before = (await readApiKeys()).find((entry) => entry.id === 'key-a')!

    // The setup dialog merges the entry it read and posts it back, revision included.
    providerService.replaceApiKeys('openai', [
      { id: 'key-a', key: 'sk-replaced', label: 'Renamed', isEnabled: true, revision: before.revision },
      { id: 'key-b', key: 'sk-b', label: 'B', isEnabled: true, revision: 'caller-supplied' }
    ])

    const after = await readApiKeys()
    // Replaced credential: a fresh revision, so the echo cannot keep the old identity.
    expect(after.find((entry) => entry.id === 'key-a')!.revision).toEqual(expect.any(String))
    expect(after.find((entry) => entry.id === 'key-a')!.revision).not.toBe(before.revision)
    // Unchanged credential: the caller's value is ignored, and a legacy entry that never had a
    // revision still has none - it gains one when its own credential changes or an edit touches it.
    expect(after.find((entry) => entry.id === 'key-b')!.revision).toBeUndefined()
  })

  it('rotates the revision when a vault-backed key is replaced through either write path', async () => {
    // Its own provider: replacing the whole key list on the shared 'openai' row would leave the
    // later tests in this file looking at a different set of keys.
    await dbh.db.insert(userProviderTable).values({
      providerId: 'vault-probe',
      name: 'Vault probe',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: []
    })
    const keysOf = () => Promise.resolve(providerService.getApiKeysForRuntime('vault-probe'))

    // Go through the service so the stored value is a vault reference, which is the production
    // shape; a plaintext seed would hide the overwrite-then-read ordering.
    providerService.addApiKey('vault-probe', 'sk-vault-new', 'Vault')
    const added = (await keysOf()).find((entry) => entry.key === 'sk-vault-new')!
    expect(added.revision).toEqual(expect.any(String))

    providerService.updateApiKey('vault-probe', added.id, { key: 'sk-vault-edited' })
    const afterEdit = (await keysOf()).find((entry) => entry.id === added.id)!
    expect(afterEdit.key).toBe('sk-vault-edited')
    expect(afterEdit.revision).not.toBe(added.revision)

    providerService.replaceApiKeys('vault-probe', [
      { id: added.id, key: 'sk-vault-replaced', label: 'Vault', isEnabled: true, revision: afterEdit.revision }
    ])
    const afterReplace = (await keysOf()).find((entry) => entry.id === added.id)!
    expect(afterReplace.key).toBe('sk-vault-replaced')
    expect(afterReplace.revision).not.toBe(afterEdit.revision)
  })

  it('preserves independent fields changed by successive API key updates', async () => {
    await seedProvider()

    providerService.updateApiKey('openai', 'key-a', { label: 'Updated A' })
    providerService.updateApiKey('openai', 'key-b', { isEnabled: false })

    const keys = await readApiKeys()
    expect(keys.find((entry) => entry.id === 'key-a')).toMatchObject({ label: 'Updated A', isEnabled: true })
    expect(keys.find((entry) => entry.id === 'key-b')).toMatchObject({ label: 'B', isEnabled: false })
  })

  it('deletes API keys by id and persists the updated list', async () => {
    await seedProvider()

    const updated = providerService.deleteApiKey('openai', 'key-b')

    expect(updated.apiKeys.map((entry) => entry.id)).toEqual(['key-a', 'key-c'])
    const storedKeys = await readApiKeys()
    expect(storedKeys.map((entry) => entry.id)).toEqual(['key-a', 'key-c'])
  })

  it('applies successive API key deletes without restoring removed entries', async () => {
    await seedProvider()

    providerService.deleteApiKey('openai', 'key-a')
    providerService.deleteApiKey('openai', 'key-b')

    const keys = await readApiKeys()
    expect(keys.map((entry) => entry.id)).toEqual(['key-c'])
  })

  it('allows deleting the last API key', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'single-key',
      name: 'Single Key',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: [{ id: 'only-key', key: 'sk-only', label: 'Only', isEnabled: true }]
    })

    const updated = providerService.deleteApiKey('single-key', 'only-key')

    expect(updated.apiKeys).toEqual([])
    const [row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, 'single-key'))
    expect(row.apiKeys).toEqual([])
  })

  it('throws NOT_FOUND when deleting a missing API key id', async () => {
    await seedProvider()

    expect(captureError(() => providerService.deleteApiKey('openai', 'missing-key'))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })

  it('replaces API keys through the dedicated key resource without changing provider metadata', async () => {
    await seedProvider()

    const replacement = [
      { id: 'key-new', key: ' sk-new ', label: 'New label', isEnabled: true },
      { id: 'key-disabled', key: 'sk-disabled', isEnabled: false }
    ]
    const updated = providerService.replaceApiKeys('openai', replacement)

    expect(updated.name).toBe('OpenAI')
    // New credentials get a durable revision of their own (#18967).
    expect(updated.apiKeys).toEqual([
      { id: 'key-new', label: 'New label', isEnabled: true, revision: expect.any(String) },
      { id: 'key-disabled', isEnabled: false, revision: expect.any(String) }
    ])
    const storedKeys = await readApiKeys()
    expect(storedKeys).toEqual([
      { id: 'key-new', key: 'sk-new', label: 'New label', isEnabled: true, revision: expect.any(String) },
      { id: 'key-disabled', key: 'sk-disabled', isEnabled: false, revision: expect.any(String) }
    ])
  })

  it('rejects invalid replacement API key entries before persisting', async () => {
    await seedProvider()

    expect(
      captureError(() => providerService.replaceApiKeys('openai', [{ id: 'key-empty', key: '   ', isEnabled: true }]))
    ).toMatchObject({
      code: ErrorCode.VALIDATION_ERROR
    })

    expect(
      captureError(() =>
        providerService.replaceApiKeys('openai', [
          { id: 'key-a', key: 'sk-duplicate', isEnabled: true },
          { id: 'key-b', key: ' sk-duplicate ', isEnabled: false }
        ])
      )
    ).toMatchObject({
      code: ErrorCode.CONFLICT
    })

    expect(await readApiKeys()).toEqual([
      { id: 'key-a', key: 'sk-a', label: 'A', isEnabled: true },
      { id: 'key-b', key: 'sk-b', label: 'B', isEnabled: true },
      { id: 'key-c', key: 'sk-c', label: 'C', isEnabled: false }
    ])
  })

  it('addApiKey and replaceApiKeys normalize whitespace-wrapped keys to the same stored shape', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'parity-add',
      name: 'Parity Add',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: []
    })
    await dbh.db.insert(userProviderTable).values({
      providerId: 'parity-replace',
      name: 'Parity Replace',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: []
    })

    const addBody = AddProviderApiKeySchema.parse({ key: '  sk-shared  ', label: 'shared' })
    providerService.addApiKey('parity-add', addBody.key, addBody.label)

    const replaceBody = ReplaceProviderApiKeysSchema.parse({
      keys: [{ id: 'replace-key-id', key: '  sk-shared  ', label: 'shared', isEnabled: true }]
    })
    providerService.replaceApiKeys('parity-replace', replaceBody.keys)

    const readApiKeysFor = async (providerId: string) => {
      const [row] = await dbh.db.select().from(userProviderTable).where(eq(userProviderTable.providerId, providerId))
      return row?.apiKeys ?? []
    }

    const [storedKey] = await readApiKeysFor('parity-add')
    expect(storedKey.key).toMatch(/^__cherry_vault_v1__:/)
    const [addedKey] = providerService.getApiKeysForRuntime('parity-add')
    const [replacedKey] = providerService.getApiKeysForRuntime('parity-replace')

    expect(addedKey).toMatchObject({ key: 'sk-shared', label: 'shared', isEnabled: true })
    expect(replacedKey).toMatchObject({ key: 'sk-shared', label: 'shared', isEnabled: true })
    expect(addedKey.key).toBe(replacedKey.key)
    expect(addedKey.label).toBe(replacedKey.label)
    expect(addedKey.isEnabled).toBe(replacedKey.isEnabled)

    expect(() => AddProviderApiKeySchema.parse({ key: '   ' })).toThrow()
    const preserve = ReplaceProviderApiKeysSchema.parse({
      keys: [{ id: 'replace-key-id', key: '   ', isEnabled: true }]
    })
    providerService.replaceApiKeys('parity-replace', preserve.keys)
    expect(providerService.getApiKeysForRuntime('parity-replace')[0].key).toBe('sk-shared')
    expect(() => providerService.replaceApiKeys('parity-replace', [{ id: 'new', key: '', isEnabled: true }])).toThrow()
  })

  it('returns authConfig for an existing provider, null when absent, and NOT_FOUND when missing', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'azure',
      name: 'Azure OpenAI',
      orderKey: generateOrderKeyBetween(null, null),
      authConfig: { type: 'iam-azure', apiVersion: '2024-02-01' }
    })
    await dbh.db.insert(userProviderTable).values({
      providerId: 'custom-no-auth',
      name: 'Custom',
      orderKey: generateOrderKeyBetween(null, null),
      authConfig: null
    })

    expect(providerService.getAuthConfigForRuntime('azure')).toEqual({
      type: 'iam-azure',
      apiVersion: '2024-02-01'
    })
    expect(providerService.getAuthConfigForRuntime('custom-no-auth')).toBeNull()
    let err: unknown
    try {
      providerService.getAuthConfigForRuntime('missing-provider')
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
  })

  it('rejects API key mutations for the managed CherryAI provider', async () => {
    await seedManagedCherryAiProvider()

    expect(captureError(() => providerService.addApiKey(CHERRYAI_PROVIDER_ID, 'sk-new'))).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })
    expect(captureError(() => providerService.replaceApiKeys(CHERRYAI_PROVIDER_ID, []))).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })
    expect(
      captureError(() => providerService.updateApiKey(CHERRYAI_PROVIDER_ID, 'managed-key', { label: 'Updated' }))
    ).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })
    expect(captureError(() => providerService.deleteApiKey(CHERRYAI_PROVIDER_ID, 'managed-key'))).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })

    expect(await readManagedApiKeys()).toEqual([
      { id: 'managed-key', key: 'sk-managed', label: 'Managed', isEnabled: true }
    ])
  })

  it('rotates enabled API keys while returning the exact safe identity selected for each request', async () => {
    await seedProvider()

    const first = providerService.resolveApiKey('openai')
    expect(first).toEqual({
      value: 'sk-a',
      apiKeySelection: {
        attribution: 'explicit',
        id: 'key-a',
        label: 'A',
        masked: expect.stringContaining('****')
      }
    })
    expect(MockMainCacheServiceUtils.getCacheValue('settings.provider.openai.last_used_key_id')).toBe('key-a')

    const second = providerService.resolveApiKey('openai')
    expect(second).toEqual({
      value: 'sk-b',
      apiKeySelection: {
        attribution: 'explicit',
        id: 'key-b',
        label: 'B',
        masked: expect.stringContaining('****')
      }
    })
    expect(MockMainCacheServiceUtils.getCacheValue('settings.provider.openai.last_used_key_id')).toBe('key-b')
    expect(first.apiKeySelection).toMatchObject({ id: 'key-a' })

    MockMainCacheServiceUtils.setCacheValue('settings.provider.openai.last_used_key_id', 'deleted-key')
    expect(providerService.getRotatedApiKey('openai')).toBe('sk-a')
    expect(MockMainCacheServiceUtils.getCacheValue('settings.provider.openai.last_used_key_id')).toBe('key-a')
  })

  it('matches an explicit override to its stored identity without advancing rotation', async () => {
    await seedProvider()

    const resolved = providerService.resolveApiKey('openai', 'sk-b')

    expect(resolved).toEqual({
      value: 'sk-b',
      apiKeySelection: {
        attribution: 'matched',
        id: 'key-b',
        label: 'B',
        masked: expect.stringContaining('****')
      }
    })
    expect(MockMainCacheServiceUtils.getCacheValue('settings.provider.openai.last_used_key_id')).toBeUndefined()
  })

  it('marks an unmatched explicit override as unknown without guessing a stored key', async () => {
    await seedProvider()

    expect(providerService.resolveApiKey('openai', 'sk-external')).toEqual({
      value: 'sk-external',
      apiKeySelection: { attribution: 'unknown' }
    })
    expect(MockMainCacheServiceUtils.getCacheValue('settings.provider.openai.last_used_key_id')).toBeUndefined()
  })

  it('returns the only enabled key or an empty string when rotation has no usable keys', async () => {
    await dbh.db.insert(userProviderTable).values({
      providerId: 'single-enabled',
      name: 'Single Enabled',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: [
        { id: 'disabled-key', key: 'sk-disabled', isEnabled: false },
        { id: 'only-key', key: 'sk-only', isEnabled: true }
      ]
    })
    await dbh.db.insert(userProviderTable).values({
      providerId: 'all-disabled',
      name: 'All Disabled',
      orderKey: generateOrderKeyBetween(null, null),
      apiKeys: [
        { id: 'key-a', key: 'sk-a', isEnabled: false },
        { id: 'key-b', key: 'sk-b', isEnabled: false }
      ]
    })

    expect(providerService.getRotatedApiKey('single-enabled')).toBe('sk-only')
    expect(providerService.getRotatedApiKey('all-disabled')).toBe('')
  })

  describe('malformed stored apiKeys', () => {
    // A raw DB insert by external tooling can store an object where the column expects an array.
    const malformed = { 'openai-chat-completions': 'sk-raw' } as unknown as never[]

    async function seedMalformedAndHealthy() {
      await dbh.db.insert(userProviderTable).values({
        providerId: 'broken',
        name: 'Broken',
        orderKey: generateOrderKeyBetween(null, null),
        apiKeys: malformed
      })
      await dbh.db.insert(userProviderTable).values({
        providerId: 'openai',
        name: 'OpenAI',
        orderKey: generateOrderKeyBetween('a0', null),
        apiKeys: [{ id: 'key-a', key: 'sk-a', isEnabled: true }]
      })
    }

    it('keeps listing every other provider when one row has non-array apiKeys', async () => {
      await seedMalformedAndHealthy()

      const providers = providerService.list({})
      const byId = new Map(providers.map((provider) => [provider.id, provider]))

      expect(byId.get('broken')?.apiKeys).toEqual([])
      expect(byId.get('openai')?.apiKeys).toEqual([{ id: 'key-a', isEnabled: true }])
    })

    it('returns no keys instead of the malformed object from getApiKeys', async () => {
      await seedMalformedAndHealthy()

      expect(providerService.getApiKeysForRuntime('broken')).toEqual([])
      expect(providerService.getApiKeysForRuntime('broken', { enabled: true })).toEqual([])
    })

    it('adds a key to a provider whose stored apiKeys were malformed', async () => {
      await seedMalformedAndHealthy()

      providerService.addApiKey('broken', 'sk-new')

      expect(providerService.getApiKeysForRuntime('broken').map((entry) => entry.key)).toEqual(['sk-new'])
    })
  })
})
