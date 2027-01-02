import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { copyMigrationPrefix, resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { fileEntryTable } from '@data/db/schemas/file'
import { providerLogoFileRefTable } from '@data/db/schemas/fileRelations'
import { pinTable } from '@data/db/schemas/pin'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginEntityStateTable } from '@data/db/schemas/pluginStorage'
import { preferenceTable } from '@data/db/schemas/preference'
import { archivedPromptTable, promptTable } from '@data/db/schemas/prompt'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { PreferenceService } from '@data/PreferenceService'
import {
  preferenceSyncStateKey,
  readPreferenceSyncCaptureBinding,
  readPreferenceSyncState,
  writePreferenceSyncState
} from '@data/preferenceSyncState'

import { readAppliedChain } from '../appliedChain'
import { checkpointTruncateAssert } from '../checkpoint'
import { hashDbFile } from '../hashDbFile'
import {
  preparePreferenceSyncDatabaseRestore,
  preRestoreSyncDatabasePath,
  readPreRestoreSyncState
} from '../preferenceSyncRestore'
import { writeRestoreJournal } from '../restoreJournal'
import { cleanupTerminalRestoreArtifacts, runRestorePromotion } from '../restorePromotion'
import { snapshotTo } from '../snapshot'

vi.unmock('@main/data/PreferenceService')

const seeded = setupTestDatabase({ wal: true })
const owner = '551bcaf2-0fd8-403b-accd-258ccd9161d4'
const foreign = '708106a1-0935-4f4e-9db2-e8feee47ec4c'

it.each([false, true])(
  'protects the private Provider when applying a shared purge to a backup (mapped: %s)',
  async (mapped) => {
    const root = mkdtempSync(join(tmpdir(), 'cherry-restore-provider-alias-'))
    const id = randomUUID()
    const alias = randomUUID()
    const binding = 'mapped-profile'
    const upstreamId = 'same-model'
    const privateModel = `${id}::${upstreamId}`
    const sharedModel = `${alias}::${upstreamId}`
    const providerKey = `provider/${id}` as const
    const modelKey = `model/${privateModel}` as const
    const path = join(root, 'staged.sqlite')
    const state = readPreferenceSyncState(seeded.db, binding)
    state.selfHostedCapture = true
    const apiKeys = [{ id: 'local-only', key: 'fixture-key', isEnabled: true }]
    seeded.db.insert(userProviderTable).values({ providerId: id, name: 'Private', apiKeys, orderKey: 'a0' }).run()
    seeded.db
      .insert(userModelTable)
      .values({
        id: privateModel,
        providerId: id,
        modelId: upstreamId,
        name: 'Private model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    writePreferenceSyncState(seeded.db, state)
    if (!mapped) snapshotTo(seeded.sqlite, path)
    state.providerAliases[id] = alias
    state.providers[providerKey] = 'linked'
    state.models[modelKey] = 'linked'
    state.revisions[providerKey] = 1
    state.revisions[modelKey] = 1
    writePreferenceSyncState(seeded.db, state)
    if (mapped) {
      seeded.db.insert(userProviderTable).values({ providerId: alias, name: 'Shared', orderKey: 'a1' }).run()
      seeded.db
        .insert(userModelTable)
        .values({
          id: sharedModel,
          providerId: alias,
          modelId: upstreamId,
          name: 'Shared model',
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'a1'
        })
        .run()
      snapshotTo(seeded.sqlite, path)
      seeded.sqlite.prepare('DELETE FROM user_provider WHERE provider_id = ?').run(alias)
    }
    state.providers[providerKey] = 'removed'
    state.models[modelKey] = 'removed'
    state.revisions[providerKey] = 3
    state.purgedProviders[providerKey] = 3
    writePreferenceSyncState(seeded.db, state)
    const getPath = vi.spyOn(application, 'getPath').mockImplementation((key) => {
      if (key === 'feature.preference_sync.recovery') return join(root, 'SyncRecovery')
      if (key === 'feature.preference_sync.credentials_file') return join(root, 'sync.enc')
      throw new Error(`Unexpected path ${key}`)
    })
    const snapshot = vi.spyOn(application.get('DbService'), 'createSnapshot').mockImplementation((target) => {
      snapshotTo(seeded.sqlite, target)
    })
    let restored: Database.Database | undefined
    try {
      expect(await preparePreferenceSyncDatabaseRestore(path, randomUUID())).toBe(true)
      restored = new Database(path)
      const db = drizzle({ client: restored, casing: 'snake_case' })
      expect(db.select().from(userProviderTable).all()).toEqual([
        expect.objectContaining({ providerId: id, name: 'Private', apiKeys })
      ])
      expect(db.select().from(userModelTable).all()).toEqual([
        expect.objectContaining({ id: privateModel, providerId: id, name: 'Private model' })
      ])
      expect(readPreferenceSyncCaptureBinding(db)?.backupRestore).toBeDefined()
      expect(restored.pragma('foreign_key_check')).toEqual([])
    } finally {
      restored?.close()
      snapshot.mockRestore()
      getPath.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  }
)

it('keeps shared archive and permanent deletion state when restoring an older database for the same binding', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cherry-restore-prompt-'))
  const id = randomUUID()
  const restoreId = randomUUID()
  const key = `prompt/${id}` as const
  const purgedId = randomUUID()
  const purgedKey = `prompt/${purgedId}` as const
  const row = {
    id,
    title: 'Report',
    content: 'Text from the old backup',
    visibility: 'global' as const,
    orderKey: 'a0'
  }
  const state = {
    binding: 'current-profile',
    cursor: 1,
    checkpoint: 'checkpoint-1',
    selfHostedCapture: true,
    revisions: { [key]: 1, [purgedKey]: 3 },
    pending: {},
    frozen: null,
    conflicts: {},
    prompts: { [key]: 'linked', [purgedKey]: 'removed' },
    purgedPrompts: { [purgedKey]: 3 }
  }
  seeded.db.insert(appStateTable).values({ key: preferenceSyncStateKey, value: state }).run()
  seeded.db
    .insert(archivedPromptTable)
    .values({ ...row, content: 'Live archive', archiveId: randomUUID(), archivedAt: 3 })
    .run()
  const path = join(root, 'staged.sqlite')
  const staged = new Database(path)
  const stagedDb = drizzle({ client: staged, casing: 'snake_case' })
  applyMigrations(stagedDb, copyMigrationPrefix(join(root, 'prior'), '0074_l1_sync_records'))
  stagedDb.insert(promptTable).values(row).run()
  stagedDb
    .insert(promptTable)
    .values({ ...row, id: purgedId, title: 'Already permanently deleted', orderKey: 'a2' })
    .run()
  stagedDb
    .insert(promptTable)
    .values({ ...row, id: randomUUID(), title: 'Independent prompt', orderKey: 'a1' })
    .run()
  stagedDb.insert(appStateTable).values({ key: preferenceSyncStateKey, value: state }).run()
  staged.close()
  const getPath = vi.spyOn(application, 'getPath').mockImplementation((key) => {
    if (key === 'feature.preference_sync.recovery') return join(root, 'SyncRecovery')
    if (key === 'feature.preference_sync.credentials_file') return join(root, 'sync.enc')
    throw new Error(`Unexpected path ${key}`)
  })
  const snapshot = vi.spyOn(application.get('DbService'), 'createSnapshot').mockImplementation((target) => {
    snapshotTo(seeded.sqlite, target)
  })
  const preferences = new PreferenceService()
  let restored: Database.Database | undefined
  try {
    await expect(preparePreferenceSyncDatabaseRestore(path, restoreId)).resolves.toBe(true)
    restored = new Database(path)
    restored.pragma('foreign_keys = ON')
    const restoredDb = drizzle({ client: restored, casing: 'snake_case' })
    applyMigrations(restoredDb, resolveMigrationsPath())
    MockMainDbServiceUtils.setDb(restoredDb)
    await preferences._doInit()

    expect(restoredDb.select({ title: promptTable.title }).from(promptTable).all()).toEqual([
      { title: 'Independent prompt' }
    ])
    expect(restoredDb.select().from(archivedPromptTable).all()).toEqual([
      expect.objectContaining({ id, content: row.content })
    ])
    expect(readPreferenceSyncCaptureBinding(restoredDb)?.backupRestore?.pendingPromptArchives).toBeUndefined()
    expect(readPreferenceSyncCaptureBinding(restoredDb)?.backupRestore?.pendingPromptPurges).toBeUndefined()
  } finally {
    await preferences._doStop()
    MockMainDbServiceUtils.setDb(seeded.db)
    restored?.close()
    snapshot.mockRestore()
    getPath.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it.each([
  { scenario: 'a previously linked profile', hasLiveSync: true, mapped: false },
  { scenario: 'a fresh profile', hasLiveSync: false, mapped: false },
  { scenario: 'a profile with mapped definitions', hasLiveSync: true, mapped: true }
])('promotes the restored data without its old sync journal on $scenario', async ({ hasLiveSync, mapped }) => {
  const root = mkdtempSync(join(tmpdir(), 'cherry-restore-sync-'))
  const restoreId = randomUUID()
  const data = join(root, 'Data')
  const livePath = join(data, 'cherrystudio.sqlite')
  const journal = join(data, 'restore-journal.json')
  const staging = join(root, 'restore-staging')
  const workPath = join(staging, restoreId, 'work.sqlite')
  const recovery = join(root, 'SyncRecovery')
  const base = { cursor: 1, checkpoint: 'checkpoint-1', revisions: {}, pending: {}, frozen: null, conflicts: {} }
  const oldJournal = {
    ...base,
    binding: 'old-profile',
    officialCaptureAccountId: foreign,
    pending: { 'ui.theme_mode': { baseRevision: 0, preference: { key: 'ui.theme_mode', value: 'light' } } }
  }
  seeded.db
    .insert(appStateTable)
    .values([
      { key: preferenceSyncStateKey, value: oldJournal },
      { key: 'sync.preference-conflict-recovery.v1.old', value: { previous: true } }
    ])
    .run()
  if (mapped) {
    const archived = readPreferenceSyncState(seeded.db, oldJournal.binding)
    archived.definitionAliases[`agent/${randomUUID()}`] = randomUUID()
    writePreferenceSyncState(seeded.db, archived)
  }
  seeded.db.insert(preferenceTable).values({ key: 'ui.theme_mode', value: 'light' }).run()
  mkdirSync(dirname(workPath), { recursive: true })
  snapshotTo(seeded.sqlite, workPath)
  mkdirSync(data, { recursive: true })
  seeded.sqlite.prepare('DELETE FROM app_state').run()
  seeded.sqlite.prepare('DELETE FROM preference').run()
  snapshotTo(seeded.sqlite, livePath)
  const live = new Database(livePath)
  const liveDb = drizzle({ client: live, casing: 'snake_case' })
  const newer = {
    ...base,
    binding: 'current-profile',
    cursor: 2,
    checkpoint: 'checkpoint-2',
    officialCaptureAccountId: owner,
    pending: { 'ui.theme_mode': { baseRevision: 0, preference: { key: 'ui.theme_mode', value: 'dark' } } }
  }
  const liveAliases = { [`assistant/${randomUUID()}`]: randomUUID() }
  if (hasLiveSync) {
    liveDb.insert(appStateTable).values({ key: preferenceSyncStateKey, value: newer }).run()
    if (mapped) {
      const state = readPreferenceSyncState(liveDb, newer.binding)
      state.definitionAliases = liveAliases
      writePreferenceSyncState(liveDb, state)
    }
    liveDb.insert(preferenceTable).values({ key: 'ui.theme_mode', value: 'dark' }).run()
  }
  MockMainDbServiceUtils.setDb(liveDb)
  const getPath = vi.spyOn(application, 'getPath').mockImplementation((key) => {
    if (key === 'app.userdata') return root
    if (key === 'app.userdata.data') return data
    if (key === 'app.database.file') return livePath
    if (key === 'app.database.migrations') return resolveMigrationsPath()
    if (key === 'feature.backup.restore.staging') return staging
    if (key === 'feature.backup.restore.file') return journal
    if (key === 'feature.preference_sync.recovery') return recovery
    if (key === 'feature.preference_sync.credentials_file') return join(root, 'Credentials', 'sync.enc')
    throw new Error(`Unexpected path ${key}`)
  })
  const snapshot = vi
    .spyOn(application.get('DbService'), 'createSnapshot')
    .mockImplementation((path) => snapshotTo(live, path))
  try {
    checkpointTruncateAssert(live)
    const fingerprint = await hashDbFile(livePath)
    expect(await preparePreferenceSyncDatabaseRestore(workPath, restoreId)).toBe(true)
    await expect(hashDbFile(livePath)).resolves.toBe(fingerprint)
    const work = new Database(workPath, { readonly: true })
    const chain = readAppliedChain(work)
    work.close()
    live.close()

    writeRestoreJournal({
      version: 1,
      restoreId,
      createdAt: new Date().toISOString(),
      state: 'staged',
      fileResources: [],
      db: {
        promote: relative(root, workPath),
        aside: `restore-staging/${restoreId}/aside/cherrystudio.sqlite`,
        fingerprint,
        chain
      }
    })
    await runRestorePromotion()
    cleanupTerminalRestoreArtifacts()
    expect(existsSync(journal)).toBe(false)
    expect(existsSync(workPath)).toBe(false)

    const retainedPath = preRestoreSyncDatabasePath(restoreId)
    expect(existsSync(retainedPath)).toBe(hasLiveSync)
    const restored = new Database(livePath, { readonly: true, fileMustExist: true })
    const state = (sqlite: Database.Database, key: string) => {
      const row = sqlite.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined
      return row ? JSON.parse(row.value) : undefined
    }
    const theme = (sqlite: Database.Database) =>
      sqlite.prepare('SELECT value FROM preference WHERE scope = ? AND key = ?').pluck().get('default', 'ui.theme_mode')
    try {
      expect(theme(restored)).toBe(JSON.stringify('light'))
      expect(state(restored, 'sync.preference-conflict-recovery.v1.old')).toBeUndefined()
      const binding = readPreferenceSyncCaptureBinding(drizzle({ client: restored, casing: 'snake_case' }))
      expect(binding?.backupRestore).toEqual(hasLiveSync ? { recoveryId: restoreId } : {})
      expect(binding?.officialCaptureAccountId).toBe(hasLiveSync ? owner : undefined)
      expect(state(restored, preferenceSyncStateKey)).toMatchObject({ cursor: 0, pending: {} })
      const restoredJournal = readPreferenceSyncState(
        drizzle({ client: restored, casing: 'snake_case' }),
        binding!.binding
      )
      expect(restoredJournal.definitionAliases).toEqual({})
      if (hasLiveSync) {
        const retained = new Database(retainedPath, { readonly: true, fileMustExist: true })
        try {
          if (mapped) {
            expect(readPreRestoreSyncState(restoreId, newer.binding, owner)).toMatchObject({
              binding: newer.binding,
              cursor: newer.cursor,
              pending: newer.pending,
              definitionAliases: liveAliases
            })
            expect(() => readPreRestoreSyncState(restoreId, newer.binding, foreign)).toThrow(/different sync profile/)
          } else {
            expect(state(retained, preferenceSyncStateKey)).toEqual(newer)
          }
          expect(theme(retained)).toBe(JSON.stringify('dark'))
          if (process.platform !== 'win32') expect(statSync(retainedPath).mode & 0o777).toBe(0o600)
        } finally {
          retained.close()
        }
      }
    } finally {
      restored.close()
    }
  } finally {
    if (live.open) live.close()
    snapshot.mockRestore()
    getPath.mockRestore()
    MockMainDbServiceUtils.setDb(seeded.db)
    rmSync(root, { recursive: true, force: true })
  }
})

it('applies confirmed lifecycle tombstones and pending local removals to a stale backup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cherry-restore-lifecycle-'))
  const restoreId = randomUUID()
  const data = join(root, 'Data')
  const livePath = join(data, 'cherrystudio.sqlite')
  const journal = join(data, 'restore-journal.json')
  const staging = join(root, 'restore-staging')
  const workPath = join(staging, restoreId, 'work.sqlite')
  const recovery = join(root, 'SyncRecovery')
  const at = 1_800_000_000_000
  const providerIds = [
    '10000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000003',
    '10000000-0000-4000-8000-000000000004',
    '10000000-0000-4000-8000-000000000005',
    '10000000-0000-4000-8000-000000000006',
    '10000000-0000-4000-8000-000000000007'
  ]

  seeded.sqlite.exec(`
    DELETE FROM provider_logo_file_ref;
    DELETE FROM pin;
    DELETE FROM plugin_entity_state;
    DELETE FROM agent_session;
    DELETE FROM agent_workspace;
    DELETE FROM user_model;
    DELETE FROM user_provider;
    DELETE FROM file_entry;
    DELETE FROM app_state;
    DELETE FROM preference;
  `)
  mkdirSync(data, { recursive: true })
  snapshotTo(seeded.sqlite, livePath)
  const live = new Database(livePath)
  const liveDb = drizzle({ client: live, casing: 'snake_case' })
  liveDb
    .insert(userProviderTable)
    .values({ providerId: '10000000-0000-4000-8000-000000000006', name: 'Removed soft', orderKey: 'a0', deletedAt: at })
    .run()
  liveDb
    .insert(userModelTable)
    .values({
      id: '10000000-0000-4000-8000-000000000006::removed-soft-model',
      providerId: '10000000-0000-4000-8000-000000000006',
      modelId: 'removed-soft-model',
      name: 'Removed soft model',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0',
      deletedAt: at
    })
    .run()
  const liveMain = {
    binding: 'current-profile',
    officialCaptureAccountId: owner,
    cursor: 5,
    checkpoint: 'checkpoint-5',
    revisions: {
      'provider/10000000-0000-4000-8000-000000000002': 2,
      'provider/10000000-0000-4000-8000-000000000001': 3,
      'provider/10000000-0000-4000-8000-000000000005': 2
    },
    pending: {
      'provider/10000000-0000-4000-8000-000000000004': {
        baseRevision: 1,
        preference: { key: 'provider/10000000-0000-4000-8000-000000000004', value: null, action: 'delete' }
      }
    },
    frozen: null,
    conflicts: {},
    providers: {
      'provider/10000000-0000-4000-8000-000000000006': 'removed',
      'provider/10000000-0000-4000-8000-000000000007': 'removed'
    },
    models: {
      'model/10000000-0000-4000-8000-000000000006::removed-soft-model': 'removed',
      'model/10000000-0000-4000-8000-000000000007::removed-purged-model': 'removed'
    }
  }
  const liveLifecycle = {
    binding: 'current-profile',
    deletedProviders: { 'provider/10000000-0000-4000-8000-000000000002': 2 },
    purgedProviders: { 'provider/10000000-0000-4000-8000-000000000001': 3 },
    needsRebindProviders: { 'provider/10000000-0000-4000-8000-000000000003': true },
    deletedModels: { 'model/10000000-0000-4000-8000-000000000002::trashed-model': 2 },
    purgedModels: {},
    needsRebindModels: { 'model/10000000-0000-4000-8000-000000000003::rebound-model': true },
    restoreFollowUps: {},
    purgeFollowUps: { 'provider/10000000-0000-4000-8000-000000000005': true }
  }
  liveDb
    .insert(appStateTable)
    .values([
      { key: preferenceSyncStateKey, value: liveMain },
      { key: 'sync.provider-model-lifecycle.v1', value: liveLifecycle }
    ])
    .run()

  seeded.db
    .insert(appStateTable)
    .values({
      key: preferenceSyncStateKey,
      value: {
        binding: 'old-profile',
        cursor: 1,
        checkpoint: 'old',
        revisions: {},
        pending: {},
        frozen: null,
        conflicts: {}
      }
    })
    .run()
  seeded.db
    .insert(userProviderTable)
    .values(
      providerIds.map((providerId, index) => ({
        providerId,
        name: providerId,
        orderKey: `a${index}`,
        isEnabled: true,
        apiKeys: [{ id: `${providerId}-key`, key: 'synthetic-key', isEnabled: true }],
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://example.invalid' } }
      }))
    )
    .run()
  const modelRows = [
    ['10000000-0000-4000-8000-000000000001', 'purged-model'],
    ['10000000-0000-4000-8000-000000000002', 'trashed-model'],
    ['10000000-0000-4000-8000-000000000002', 'rebound-model'],
    ['10000000-0000-4000-8000-000000000003', 'rebound-model'],
    ['10000000-0000-4000-8000-000000000004', 'pending-model'],
    ['10000000-0000-4000-8000-000000000005', 'purge-model'],
    ['10000000-0000-4000-8000-000000000006', 'removed-soft-model'],
    ['10000000-0000-4000-8000-000000000007', 'removed-purged-model']
  ].map(([providerId, modelId], index) => ({
    id: `${providerId}::${modelId}`,
    providerId,
    modelId,
    name: modelId,
    capabilities: [],
    supportsStreaming: true,
    orderKey: `a${index}`,
    isEnabled: true
  }))
  seeded.db.insert(userModelTable).values(modelRows).run()
  seeded.db
    .insert(fileEntryTable)
    .values([
      { id: 'purged-logo-file', origin: 'internal', name: 'purged-logo', ext: 'png', size: 1, contentHash: 'hash-1' },
      { id: 'kept-logo-file', origin: 'internal', name: 'kept-logo', ext: 'png', size: 1, contentHash: 'hash-2' }
    ])
    .run()
  seeded.db
    .insert(providerLogoFileRefTable)
    .values([
      { id: 'purged-logo-ref', fileEntryId: 'purged-logo-file', sourceId: '10000000-0000-4000-8000-000000000001' },
      { id: 'kept-logo-ref', fileEntryId: 'kept-logo-file', sourceId: '10000000-0000-4000-8000-000000000002' }
    ])
    .run()
  seeded.db
    .insert(pinTable)
    .values([
      { entityType: 'model', entityId: '10000000-0000-4000-8000-000000000001::purged-model', orderKey: 'a0' },
      { entityType: 'model', entityId: '10000000-0000-4000-8000-000000000002::rebound-model', orderKey: 'a1' }
    ])
    .run()
  seeded.db.insert(pluginTable).values({ id: 'plugin-a', source: 'builtin' }).run()
  seeded.db
    .insert(pluginEntityStateTable)
    .values([
      {
        pluginId: 'plugin-a',
        entityType: 'model',
        entityId: '10000000-0000-4000-8000-000000000001::purged-model',
        namespace: 'state',
        key: 'lastUsed',
        valueJson: '1'
      },
      {
        pluginId: 'plugin-a',
        entityType: 'model',
        entityId: '10000000-0000-4000-8000-000000000002::rebound-model',
        namespace: 'state',
        key: 'lastUsed',
        valueJson: '2'
      }
    ])
    .run()
  seeded.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-restore', name: 'Workspace', path: '/tmp/ws-restore', orderKey: 'a0' })
    .run()
  seeded.db
    .insert(agentSessionTable)
    .values([
      {
        id: 'session-purged-model',
        name: 'Purged',
        workspaceId: 'ws-restore',
        model: '10000000-0000-4000-8000-000000000001::purged-model',
        localModel: { kind: 'cherry', modelId: '10000000-0000-4000-8000-000000000001::purged-model' },
        orderKey: 'a0'
      },
      {
        id: 'session-kept-model',
        name: 'Kept',
        workspaceId: 'ws-restore',
        model: '10000000-0000-4000-8000-000000000002::rebound-model',
        localModel: { kind: 'cherry', modelId: '10000000-0000-4000-8000-000000000002::rebound-model' },
        orderKey: 'a1'
      }
    ])
    .run()
  mkdirSync(dirname(workPath), { recursive: true })
  snapshotTo(seeded.sqlite, workPath)

  MockMainDbServiceUtils.setDb(liveDb)
  const getPath = vi.spyOn(application, 'getPath').mockImplementation((key) => {
    if (key === 'app.userdata') return root
    if (key === 'app.userdata.data') return data
    if (key === 'app.database.file') return livePath
    if (key === 'app.database.migrations') return resolveMigrationsPath()
    if (key === 'feature.backup.restore.staging') return staging
    if (key === 'feature.backup.restore.file') return journal
    if (key === 'feature.preference_sync.recovery') return recovery
    if (key === 'feature.preference_sync.credentials_file') return join(root, 'Credentials', 'sync.enc')
    throw new Error(`Unexpected path ${key}`)
  })
  const snapshot = vi
    .spyOn(application.get('DbService'), 'createSnapshot')
    .mockImplementation((path) => snapshotTo(live, path))
  try {
    await expect(preparePreferenceSyncDatabaseRestore(workPath, restoreId)).resolves.toBe(true)
    const retained = preRestoreSyncDatabasePath(restoreId)
    expect(existsSync(retained)).toBe(true)

    const work = new Database(workPath, { readonly: true, fileMustExist: true })
    try {
      const provider = (providerId: string) =>
        work
          .prepare(
            'SELECT deleted_at, deleted_revision, needs_rebind, is_enabled FROM user_provider WHERE provider_id = ?'
          )
          .get(providerId) as
          | { deleted_at: number | null; deleted_revision: number | null; needs_rebind: number; is_enabled: number }
          | undefined
      const model = (id: string) =>
        work
          .prepare('SELECT deleted_at, deleted_revision, needs_rebind, is_enabled FROM user_model WHERE id = ?')
          .get(id) as
          | { deleted_at: number | null; deleted_revision: number | null; needs_rebind: number; is_enabled: number }
          | undefined

      expect(provider('10000000-0000-4000-8000-000000000001')).toBeUndefined()
      expect(provider('10000000-0000-4000-8000-000000000005')).toBeUndefined()
      expect(provider('10000000-0000-4000-8000-000000000007')).toBeUndefined()
      expect(provider('10000000-0000-4000-8000-000000000002')).toMatchObject({
        deleted_revision: 2,
        needs_rebind: 0,
        is_enabled: 0
      })
      expect(provider('10000000-0000-4000-8000-000000000002')?.deleted_at).toEqual(expect.any(Number))
      expect(provider('10000000-0000-4000-8000-000000000003')).toMatchObject({
        deleted_at: null,
        needs_rebind: 1,
        is_enabled: 0
      })
      expect(provider('10000000-0000-4000-8000-000000000004')).toMatchObject({ deleted_revision: 1, is_enabled: 0 })
      expect(provider('10000000-0000-4000-8000-000000000004')?.deleted_at).toEqual(expect.any(Number))
      expect(provider('10000000-0000-4000-8000-000000000006')).toMatchObject({
        needs_rebind: 0,
        is_enabled: 0
      })
      expect(provider('10000000-0000-4000-8000-000000000006')?.deleted_at).toEqual(expect.any(Number))

      expect(model('10000000-0000-4000-8000-000000000001::purged-model')).toBeUndefined()
      expect(model('10000000-0000-4000-8000-000000000005::purge-model')).toBeUndefined()
      expect(model('10000000-0000-4000-8000-000000000007::removed-purged-model')).toBeUndefined()
      expect(model('10000000-0000-4000-8000-000000000002::trashed-model')).toMatchObject({
        deleted_revision: 2,
        needs_rebind: 0,
        is_enabled: 0
      })
      expect(model('10000000-0000-4000-8000-000000000002::rebound-model')).toMatchObject({
        deleted_at: null,
        needs_rebind: 0,
        is_enabled: 1
      })
      expect(model('10000000-0000-4000-8000-000000000003::rebound-model')).toMatchObject({
        deleted_at: null,
        needs_rebind: 1,
        is_enabled: 0
      })
      expect(model('10000000-0000-4000-8000-000000000004::pending-model')).toMatchObject({
        deleted_at: null,
        is_enabled: 1
      })
      expect(model('10000000-0000-4000-8000-000000000006::removed-soft-model')?.deleted_at).toEqual(expect.any(Number))

      expect(work.prepare('SELECT entity_id FROM pin').pluck().all()).toEqual([
        '10000000-0000-4000-8000-000000000002::rebound-model'
      ])
      expect(work.prepare('SELECT entity_id FROM plugin_entity_state').pluck().all()).toEqual([
        '10000000-0000-4000-8000-000000000002::rebound-model'
      ])
      expect(work.prepare('SELECT id FROM provider_logo_file_ref').pluck().all()).toEqual(['kept-logo-ref'])
      expect(
        work.prepare('SELECT model, local_model FROM agent_session WHERE id = ?').get('session-purged-model')
      ).toEqual({ model: null, local_model: null })
      expect(
        work.prepare('SELECT model, local_model FROM agent_session WHERE id = ?').get('session-kept-model')
      ).toEqual({
        model: '10000000-0000-4000-8000-000000000002::rebound-model',
        local_model: JSON.stringify({ kind: 'cherry', modelId: '10000000-0000-4000-8000-000000000002::rebound-model' })
      })
      const hold = work
        .prepare('SELECT value FROM app_state WHERE key = ?')
        .pluck()
        .get(preferenceSyncStateKey) as string
      expect(JSON.parse(hold)).toMatchObject({
        binding: 'backup-restore',
        deletedProviders: {
          'provider/10000000-0000-4000-8000-000000000004': 1,
          'provider/10000000-0000-4000-8000-000000000002': 2
        },
        purgedProviders: {
          'provider/10000000-0000-4000-8000-000000000005': 2,
          'provider/10000000-0000-4000-8000-000000000001': 3,
          'provider/10000000-0000-4000-8000-000000000007': 1
        },
        needsRebindProviders: { 'provider/10000000-0000-4000-8000-000000000003': true },
        deletedModels: { 'model/10000000-0000-4000-8000-000000000002::trashed-model': 2 },
        needsRebindModels: { 'model/10000000-0000-4000-8000-000000000003::rebound-model': true }
      })
    } finally {
      work.close()
    }
    const retainedDb = new Database(retained, { readonly: true, fileMustExist: true })
    try {
      const row = retainedDb.prepare('SELECT value FROM app_state WHERE key = ?').get(preferenceSyncStateKey) as
        | { value: string }
        | undefined
      expect(JSON.parse(row!.value)).toMatchObject({ cursor: 5, binding: 'current-profile' })
    } finally {
      retainedDb.close()
    }
  } finally {
    if (live.open) live.close()
    snapshot.mockRestore()
    getPath.mockRestore()
    MockMainDbServiceUtils.setDb(seeded.db)
    seeded.sqlite.exec(`
      DELETE FROM provider_logo_file_ref;
      DELETE FROM pin;
      DELETE FROM plugin_entity_state;
      DELETE FROM agent_session;
      DELETE FROM agent_workspace;
      DELETE FROM user_model;
      DELETE FROM user_provider;
      DELETE FROM file_entry;
      DELETE FROM app_state;
      DELETE FROM preference;
    `)
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps same-ID unbound local rows and their references when restoring a stale backup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cherry-restore-unbound-'))
  const restoreId = randomUUID()
  const data = join(root, 'Data')
  const livePath = join(data, 'cherrystudio.sqlite')
  const journal = join(data, 'restore-journal.json')
  const staging = join(root, 'restore-staging')
  const workPath = join(staging, restoreId, 'work.sqlite')
  const recovery = join(root, 'SyncRecovery')
  const heldProviderId = '10000000-0000-4000-8000-000000000051'
  const linkedProviderId = '10000000-0000-4000-8000-000000000052'
  const heldProviderKey = `provider/${heldProviderId}` as const
  const linkedProviderKey = `provider/${linkedProviderId}` as const
  const heldModelId = `${heldProviderId}::local-child`
  const sharedModelId = `${linkedProviderId}::shared-model`
  const heldModelKey = `model/${heldModelId}` as const
  const sharedModelKey = `model/${sharedModelId}` as const

  seeded.sqlite.exec(`
    DELETE FROM provider_logo_file_ref;
    DELETE FROM pin;
    DELETE FROM plugin_entity_state;
    DELETE FROM agent_session;
    DELETE FROM agent_workspace;
    DELETE FROM user_model;
    DELETE FROM user_provider;
    DELETE FROM file_entry;
    DELETE FROM app_state;
    DELETE FROM preference;
  `)
  const localProvider = (providerId: string, name: string, orderKey: string) => ({
    providerId,
    name,
    orderKey,
    isEnabled: true,
    apiKeys: [{ id: `${providerId}-key`, key: 'synthetic-local-key', isEnabled: true }],
    endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://local.example.invalid/v1' } }
  })
  const localModel = (providerId: string, modelId: string, name: string, orderKey: string) => ({
    id: `${providerId}::${modelId}`,
    providerId,
    modelId,
    name,
    capabilities: [],
    supportsStreaming: true,
    orderKey,
    isEnabled: true,
    group: 'Local group'
  })
  seeded.db
    .insert(userProviderTable)
    .values([
      localProvider(heldProviderId, 'Local collision', 'a0'),
      localProvider(linkedProviderId, 'Linked provider', 'a1')
    ])
    .run()
  seeded.db
    .insert(userModelTable)
    .values([
      localModel(heldProviderId, 'local-child', 'Local child', 'a0'),
      localModel(linkedProviderId, 'shared-model', 'Local shared model', 'a1')
    ])
    .run()
  seeded.db
    .insert(fileEntryTable)
    .values({ id: 'kept-unbound-logo', origin: 'internal', name: 'logo', ext: 'png', size: 1, contentHash: 'hash-u' })
    .run()
  seeded.db
    .insert(providerLogoFileRefTable)
    .values({ id: 'kept-unbound-logo-ref', fileEntryId: 'kept-unbound-logo', sourceId: heldProviderId })
    .run()
  seeded.db
    .insert(pinTable)
    .values([
      { entityType: 'model', entityId: heldModelId, orderKey: 'a0' },
      { entityType: 'model', entityId: sharedModelId, orderKey: 'a1' }
    ])
    .run()
  seeded.db.insert(pluginTable).values({ id: 'plugin-unbound', source: 'builtin' }).run()
  seeded.db
    .insert(pluginEntityStateTable)
    .values({
      pluginId: 'plugin-unbound',
      entityType: 'model',
      entityId: sharedModelId,
      namespace: 'state',
      key: 'lastUsed',
      valueJson: '1'
    })
    .run()
  seeded.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-unbound', name: 'Workspace', path: '/tmp/ws-unbound', orderKey: 'a0' })
    .run()
  seeded.db
    .insert(agentSessionTable)
    .values({
      id: 'session-unbound',
      name: 'Unbound',
      workspaceId: 'ws-unbound',
      model: sharedModelId,
      localModel: { kind: 'cherry', modelId: sharedModelId },
      orderKey: 'a0'
    })
    .run()
  seeded.db
    .insert(appStateTable)
    .values({
      key: preferenceSyncStateKey,
      value: {
        binding: 'old-profile',
        cursor: 1,
        checkpoint: 'old',
        revisions: {},
        pending: {},
        frozen: null,
        conflicts: {}
      }
    })
    .run()
  mkdirSync(data, { recursive: true })
  snapshotTo(seeded.sqlite, livePath)

  const live = new Database(livePath)
  const liveDb = drizzle({ client: live, casing: 'snake_case' })
  live.exec(`
    DELETE FROM provider_logo_file_ref;
    DELETE FROM pin;
    DELETE FROM plugin_entity_state;
    DELETE FROM agent_session;
    DELETE FROM agent_workspace;
    DELETE FROM user_model;
    DELETE FROM user_provider;
    DELETE FROM file_entry;
    DELETE FROM app_state;
    DELETE FROM preference;
  `)
  liveDb
    .insert(userProviderTable)
    .values([
      localProvider(heldProviderId, 'Local collision', 'a0'),
      localProvider(linkedProviderId, 'Linked provider', 'a1')
    ])
    .run()
  liveDb
    .insert(userModelTable)
    .values([
      localModel(heldProviderId, 'local-child', 'Local child', 'a0'),
      localModel(linkedProviderId, 'shared-model', 'Local shared model', 'a1')
    ])
    .run()
  liveDb
    .insert(appStateTable)
    .values([
      {
        key: preferenceSyncStateKey,
        value: {
          binding: 'current-profile',
          officialCaptureAccountId: owner,
          cursor: 7,
          checkpoint: 'checkpoint-7',
          revisions: {},
          pending: {},
          frozen: null,
          conflicts: {},
          providers: { [linkedProviderKey]: 'linked' }
        }
      },
      {
        key: 'sync.provider-model-lifecycle.v1',
        value: {
          binding: 'current-profile',
          deletedProviders: {},
          purgedProviders: { [heldProviderKey]: 3 },
          needsRebindProviders: {},
          deletedModels: {},
          purgedModels: { [heldModelKey]: 3, [sharedModelKey]: 3 },
          needsRebindModels: {},
          restoreFollowUps: {},
          purgeFollowUps: { [heldProviderKey]: true, [sharedModelKey]: true }
        }
      }
    ])
    .run()
  mkdirSync(dirname(workPath), { recursive: true })
  snapshotTo(seeded.sqlite, workPath)

  MockMainDbServiceUtils.setDb(liveDb)
  const getPath = vi.spyOn(application, 'getPath').mockImplementation((key) => {
    if (key === 'app.userdata') return root
    if (key === 'app.userdata.data') return data
    if (key === 'app.database.file') return livePath
    if (key === 'app.database.migrations') return resolveMigrationsPath()
    if (key === 'feature.backup.restore.staging') return staging
    if (key === 'feature.backup.restore.file') return journal
    if (key === 'feature.preference_sync.recovery') return recovery
    if (key === 'feature.preference_sync.credentials_file') return join(root, 'Credentials', 'sync.enc')
    throw new Error(`Unexpected path ${key}`)
  })
  const snapshot = vi
    .spyOn(application.get('DbService'), 'createSnapshot')
    .mockImplementation((path) => snapshotTo(live, path))
  try {
    await expect(preparePreferenceSyncDatabaseRestore(workPath, restoreId)).resolves.toBe(true)
    const work = new Database(workPath, { readonly: true, fileMustExist: true })
    try {
      const provider = (providerId: string) =>
        work
          .prepare(
            'SELECT name, api_keys, endpoint_configs, deleted_at, deleted_revision, needs_rebind, is_enabled FROM user_provider WHERE provider_id = ?'
          )
          .get(providerId) as
          | {
              name: string
              api_keys: string
              endpoint_configs: string
              deleted_at: number | null
              deleted_revision: number | null
              needs_rebind: number
              is_enabled: number
            }
          | undefined
      const model = (id: string) =>
        work
          .prepare(
            'SELECT name, "group" as model_group, deleted_at, deleted_revision, needs_rebind, is_enabled FROM user_model WHERE id = ?'
          )
          .get(id) as
          | {
              name: string
              model_group: string
              deleted_at: number | null
              deleted_revision: number | null
              needs_rebind: number
              is_enabled: number
            }
          | undefined

      expect(provider(heldProviderId)).toMatchObject({
        name: 'Local collision',
        deleted_at: null,
        deleted_revision: null,
        needs_rebind: 0,
        is_enabled: 1
      })
      expect(provider(heldProviderId)?.api_keys).toContain('synthetic-local-key')
      expect(provider(heldProviderId)?.endpoint_configs).toContain('https://local.example.invalid/v1')
      expect(provider(linkedProviderId)).toMatchObject({ name: 'Linked provider', is_enabled: 1 })
      expect(model(heldModelId)).toMatchObject({
        name: 'Local child',
        model_group: 'Local group',
        deleted_at: null,
        needs_rebind: 0,
        is_enabled: 1
      })
      expect(model(sharedModelId)).toMatchObject({
        name: 'Local shared model',
        model_group: 'Local group',
        deleted_at: null,
        needs_rebind: 0,
        is_enabled: 1
      })
      expect(work.prepare('SELECT entity_id FROM pin ORDER BY order_key').pluck().all()).toEqual([
        heldModelId,
        sharedModelId
      ])
      expect(work.prepare('SELECT entity_id FROM plugin_entity_state').pluck().all()).toEqual([sharedModelId])
      expect(work.prepare('SELECT id FROM provider_logo_file_ref').pluck().all()).toEqual(['kept-unbound-logo-ref'])
      expect(work.prepare('SELECT model, local_model FROM agent_session WHERE id = ?').get('session-unbound')).toEqual({
        model: sharedModelId,
        local_model: JSON.stringify({ kind: 'cherry', modelId: sharedModelId })
      })
      const hold = JSON.parse(
        work.prepare('SELECT value FROM app_state WHERE key = ?').pluck().get(preferenceSyncStateKey) as string
      )
      expect(hold.purgedProviders[heldProviderKey]).toBeUndefined()
      expect(hold.purgedModels[heldModelKey]).toBeUndefined()
      expect(hold.purgedModels[sharedModelKey]).toBeUndefined()
      expect(hold.purgeFollowUps).toEqual({})
    } finally {
      work.close()
    }
  } finally {
    if (live.open) live.close()
    snapshot.mockRestore()
    getPath.mockRestore()
    MockMainDbServiceUtils.setDb(seeded.db)
    seeded.sqlite.exec(`
      DELETE FROM provider_logo_file_ref;
      DELETE FROM pin;
      DELETE FROM plugin_entity_state;
      DELETE FROM agent_session;
      DELETE FROM agent_workspace;
      DELETE FROM user_model;
      DELETE FROM user_provider;
      DELETE FROM file_entry;
      DELETE FROM app_state;
      DELETE FROM preference;
    `)
    rmSync(root, { recursive: true, force: true })
  }
})
