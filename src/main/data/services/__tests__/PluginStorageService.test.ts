import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginEntityStateTable, pluginKvTable, pluginSecretTable } from '@data/db/schemas/pluginStorage'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { vaultSecretTable } from '@data/db/schemas/vault'
import {
  MAX_PLUGIN_STORAGE_BATCH_OPS,
  MAX_PLUGIN_STORAGE_KEY_LENGTH,
  MAX_PLUGIN_STORAGE_VALUE_BYTES,
  pluginStorageService
} from '@data/services/PluginStorageService'

const PLUGIN_A = 'plugin.alpha'
const PLUGIN_B = 'plugin.beta'

function seedWorkspace(id: string): void {
  const db = application.get('DbService').getDb()
  db.insert(agentWorkspaceTable)
    .values({ id, name: id, path: `/tmp/${id}`, type: 'user', orderKey: 'a0' })
    .onConflictDoNothing()
    .run()
}

function seedSession(id: string, opts?: { workspaceId?: string; deletedAt?: number | null }): void {
  const workspaceId = opts?.workspaceId ?? 'ws-default'
  seedWorkspace(workspaceId)
  application
    .get('DbService')
    .getDb()
    .insert(agentSessionTable)
    .values({
      id,
      workspaceId,
      name: id,
      orderKey: 'a0',
      ...(opts?.deletedAt !== undefined ? { deletedAt: opts.deletedAt } : {})
    })
    .onConflictDoNothing()
    .run()
}

function seedTopic(id: string): void {
  application
    .get('DbService')
    .getDb()
    .insert(topicTable)
    .values({ id, name: id, orderKey: 'a0' })
    .onConflictDoNothing()
    .run()
}

function seedModel(providerId: string, modelId: string): string {
  const db = application.get('DbService').getDb()
  const uniqueId = `${providerId}::${modelId}`
  db.insert(userProviderTable).values({ providerId, name: providerId, orderKey: 'a0' }).onConflictDoNothing().run()
  db.insert(userModelTable)
    .values({ id: uniqueId, providerId, modelId, presetModelId: modelId, orderKey: 'a0' })
    .onConflictDoNothing()
    .run()
  return uniqueId
}

describe('PluginStorageService', () => {
  const database = setupTestDatabase({ vault: true })

  beforeEach(() => {
    const db = application.get('DbService').getDb()
    for (const id of [PLUGIN_A, PLUGIN_B]) {
      db.insert(pluginTable).values({ id, source: 'local', enabled: true }).onConflictDoNothing().run()
    }
  })

  describe('KV storage', () => {
    it('supports get/set/list/delete with monotonic revision and per-plugin isolation', () => {
      expect(pluginStorageService.getKv(PLUGIN_A, 'config')).toBeUndefined()

      const first = pluginStorageService.setKv(PLUGIN_A, 'config', { theme: 'light' })
      expect(first.revision).toBe(1)

      const second = pluginStorageService.setKv(PLUGIN_A, 'config', { theme: 'dark' })
      expect(second.revision).toBe(2)

      // Plugin B cannot observe Plugin A's key
      expect(pluginStorageService.getKv(PLUGIN_B, 'config')).toBeUndefined()
      pluginStorageService.setKv(PLUGIN_B, 'config', { theme: 'other' })

      const loaded = pluginStorageService.getKv<{ theme: string }>(PLUGIN_A, 'config')
      expect(loaded?.value).toEqual({ theme: 'dark' })
      expect(loaded?.revision).toBe(2)
      expect(typeof loaded?.updatedAt).toBe('number')

      // Literal prefix filtering handles metacharacters (%, _) and enforces exact case sensitivity
      pluginStorageService.setKv(PLUGIN_A, 'acc_100%:host', { ok: true })
      pluginStorageService.setKv(PLUGIN_A, 'accX100ZZ:host', { ok: false })
      const prefixed = pluginStorageService.listKv(PLUGIN_A, 'acc_100%')
      expect(prefixed.map((entry) => entry.key)).toEqual(['acc_100%:host'])

      pluginStorageService.setKv(PLUGIN_A, 'config:theme', 'dark')
      pluginStorageService.setKv(PLUGIN_A, 'Config:theme', 'light')
      pluginStorageService.setKv(PLUGIN_A, '🔥:badge', 'hot')
      expect(pluginStorageService.listKv(PLUGIN_A, 'config:').map((entry) => entry.key)).toEqual(['config:theme'])
      expect(pluginStorageService.listKv(PLUGIN_A, '🔥:').map((entry) => entry.key)).toEqual(['🔥:badge'])

      pluginStorageService.deleteKv(PLUGIN_A, 'config')
      expect(pluginStorageService.getKv(PLUGIN_A, 'config')).toBeUndefined()
      expect(pluginStorageService.getKv(PLUGIN_B, 'config')?.value).toEqual({ theme: 'other' })
    })
  })

  describe('entity state and chunked batch hydration', () => {
    it('supports CRUD, namespace filtering, and chunked listByEntities across >500 IDs', () => {
      seedSession('sess-1')
      const r1 = pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-1', 'meta-ns', 'repo-a', {
        branch: 'feat/x'
      })
      expect(r1.revision).toBe(1)

      const r2 = pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-1', 'meta-ns', 'repo-a', {
        branch: 'feat/y'
      })
      expect(r2.revision).toBe(2)

      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-1', 'review', 'file-1', { reviewed: true })
      pluginStorageService.setEntity(PLUGIN_B, 'session', 'sess-1', 'meta-ns', 'repo-a', { branch: 'other' })

      expect(pluginStorageService.listByEntity(PLUGIN_A, 'session', 'sess-1')).toHaveLength(2)
      expect(pluginStorageService.listByEntity(PLUGIN_A, 'session', 'sess-1', 'meta-ns')).toHaveLength(1)

      // Seed > 500 entity IDs to exercise SQLite inArray chunking
      const ids: string[] = []
      seedWorkspace('ws-default')
      application.get('DbService').withWriteTx((tx) => {
        for (let i = 0; i < 550; i += 1) {
          const id = `sess-bulk-${i}`
          ids.push(id)
          tx.insert(agentSessionTable).values({ id, workspaceId: 'ws-default', name: id, orderKey: 'a0' }).run()
          pluginStorageService.setEntityTx(tx, PLUGIN_A, 'session', id, 'meta', 'tag', { index: i })
        }
      })

      const hydrated = pluginStorageService.listByEntities(PLUGIN_A, 'session', ids, 'meta', 'tag')
      expect(Object.keys(hydrated)).toHaveLength(550)
      expect(hydrated['sess-bulk-0']?.[0]?.record.value).toEqual({ index: 0 })
      expect(hydrated['sess-bulk-549']?.[0]?.record.value).toEqual({ index: 549 })

      pluginStorageService.deleteEntity(PLUGIN_A, 'session', 'sess-1', 'meta-ns', 'repo-a')
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-1', 'meta-ns', 'repo-a')).toBeUndefined()
      expect(pluginStorageService.getEntity(PLUGIN_B, 'session', 'sess-1', 'meta-ns', 'repo-a')?.value).toEqual({
        branch: 'other'
      })
    })
  })

  describe('atomic batch with optimistic revision CAS', () => {
    it('commits all ops when assertions match, rolls back every op on CONFLICT, and never reuses revisions after delete', () => {
      seedSession('s1')
      pluginStorageService.executeBatch(PLUGIN_A, [
        { op: 'assertKvRevision', key: 'schema', expectedRevision: null },
        { op: 'setKv', key: 'schema', value: { v: 1 } },
        {
          op: 'assertEntityRevision',
          entityType: 'session',
          entityId: 's1',
          namespace: 'ns',
          key: 'k',
          expectedRevision: null
        },
        { op: 'setEntity', entityType: 'session', entityId: 's1', namespace: 'ns', key: 'k', value: { step: 1 } }
      ])

      const initialKvRev = pluginStorageService.getKv(PLUGIN_A, 'schema')!.revision
      const initialEntityRev = pluginStorageService.getEntity(PLUGIN_A, 'session', 's1', 'ns', 'k')!.revision

      // Write then fail CAS on later op -> entire transaction and sequence allocation must roll back
      let caught: unknown
      try {
        pluginStorageService.executeBatch(PLUGIN_A, [
          { op: 'setKv', key: 'schema', value: { v: 2 } },
          { op: 'setKv', key: 'should-rollback', value: true },
          {
            op: 'assertEntityRevision',
            entityType: 'session',
            entityId: 's1',
            namespace: 'ns',
            key: 'k',
            expectedRevision: 99
          }
        ])
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(PluginError)
      expect((caught as PluginError).code).toBe(PluginErrorCode.CONFLICT)
      expect(pluginStorageService.getKv(PLUGIN_A, 'schema')?.value).toEqual({ v: 1 })
      expect(pluginStorageService.getKv(PLUGIN_A, 'schema')?.revision).toBe(initialKvRev)
      expect(pluginStorageService.getKv(PLUGIN_A, 'should-rollback')).toBeUndefined()

      // Delete + recreate produces strictly higher revisions so stale tokens cannot overwrite replacements
      pluginStorageService.deleteKv(PLUGIN_A, 'schema')
      const recreatedKv = pluginStorageService.setKv(PLUGIN_A, 'schema', { v: 'recreated' })
      expect(recreatedKv.revision).toBeGreaterThan(initialKvRev)

      pluginStorageService.deleteEntity(PLUGIN_A, 'session', 's1', 'ns', 'k')
      const recreatedEntity = pluginStorageService.setEntity(PLUGIN_A, 'session', 's1', 'ns', 'k', { step: 2 })
      expect(recreatedEntity.revision).toBeGreaterThan(initialEntityRev)

      expect(() =>
        pluginStorageService.executeBatch(PLUGIN_A, [
          { op: 'assertKvRevision', key: 'schema', expectedRevision: initialKvRev },
          { op: 'setKv', key: 'schema', value: { v: 'stale' } }
        ])
      ).toThrowError(PluginError)
      expect(() =>
        pluginStorageService.executeBatch(PLUGIN_A, [
          {
            op: 'assertEntityRevision',
            entityType: 'session',
            entityId: 's1',
            namespace: 'ns',
            key: 'k',
            expectedRevision: initialEntityRev
          },
          { op: 'setEntity', entityType: 'session', entityId: 's1', namespace: 'ns', key: 'k', value: { step: 99 } }
        ])
      ).toThrowError(PluginError)
    })
  })

  describe('write intents, remap, and purge helpers', () => {
    it('commits write intents inside caller transaction and remaps entity IDs without PK conflicts', () => {
      seedWorkspace('ws-new')
      seedSession('sess-new', { workspaceId: 'ws-new' })
      seedSession('sess-merged', { workspaceId: 'ws-new' })

      application.get('DbService').withWriteTx((tx) => {
        pluginStorageService.applyEntityWriteIntentsTx(
          tx,
          { 'created-session': 'sess-new', 'created-workspace': 'ws-new' },
          [
            {
              pluginId: PLUGIN_A,
              intent: { target: 'created-session', namespace: 'binding', key: 'repo-1', value: { branch: 'main' } }
            },
            {
              pluginId: PLUGIN_B,
              intent: { target: 'created-workspace', namespace: 'flags', key: 'init', value: true }
            }
          ]
        )
      })

      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-new', 'binding', 'repo-1')?.value).toEqual({
        branch: 'main'
      })
      expect(pluginStorageService.getEntity(PLUGIN_B, 'workspace', 'ws-new', 'flags', 'init')?.value).toBe(true)

      // Pre-seed a conflicting record on destination session to prove remap keeps destination without crashing
      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-merged', 'binding', 'repo-1', { branch: 'existing' })
      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-new', 'binding', 'repo-2', { branch: 'moved' })

      application.get('DbService').withWriteTx((tx) => {
        pluginStorageService.remapEntityTx(tx, 'session', 'sess-new', 'sess-merged')
      })

      expect(pluginStorageService.listByEntity(PLUGIN_A, 'session', 'sess-new')).toEqual([])
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-merged', 'binding', 'repo-1')?.value).toEqual({
        branch: 'existing'
      })
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-merged', 'binding', 'repo-2')?.value).toEqual({
        branch: 'moved'
      })
    })

    it('purges plugin data while preserving secrets unless includeSecrets is true', () => {
      seedTopic('t1')
      pluginStorageService.setKv(PLUGIN_A, 'k1', 1)
      pluginStorageService.setEntity(PLUGIN_A, 'topic', 't1', 'ns', 'k1', 1)
      pluginStorageService.setSecret(PLUGIN_A, 'token', 'secret-value')
      pluginStorageService.setKv(PLUGIN_B, 'k1', 2)

      const row = application.get('DbService').getDb().select().from(pluginSecretTable).get()
      expect(row?.secretValue).toMatch(/^__cherry_vault_v1__:/)

      // Default purgeForPlugin keeps secrets and does not touch other plugins
      pluginStorageService.purgeForPlugin(PLUGIN_A)
      expect(pluginStorageService.getKv(PLUGIN_A, 'k1')).toBeUndefined()
      expect(pluginStorageService.getEntity(PLUGIN_A, 'topic', 't1', 'ns', 'k1')).toBeUndefined()
      expect(pluginStorageService.getSecret(PLUGIN_A, 'token')).toBe('secret-value')
      expect(pluginStorageService.getKv(PLUGIN_B, 'k1')?.value).toBe(2)

      // Explicit includeSecrets: true purges secrets as well
      pluginStorageService.purgeForPlugin(PLUGIN_A, { includeSecrets: true })
      expect(pluginStorageService.getSecret(PLUGIN_A, 'token')).toBeUndefined()
      expect(pluginStorageService.hasSecret(PLUGIN_A, 'token')).toBe(false)
      expect(pluginStorageService.listSecretKeys(PLUGIN_A)).toEqual([])
      expect(
        database.db
          .select()
          .from(vaultSecretTable)
          .orderBy(vaultSecretTable.partition, vaultSecretTable.secretKey)
          .all()
      ).toEqual([])
    })

    it('cascades plugin deletion to kv, entity state, and secrets via foreign keys', () => {
      seedTopic('t-cascade')
      pluginStorageService.setKv(PLUGIN_A, 'k1', 1)
      pluginStorageService.setEntity(PLUGIN_A, 'topic', 't-cascade', 'ns', 'k1', 1)
      pluginStorageService.setSecret(PLUGIN_A, 'token', 'secret-value')
      pluginStorageService.setKv(PLUGIN_B, 'k1', 2)

      const db = application.get('DbService').getDb()
      db.delete(pluginTable).where(eq(pluginTable.id, PLUGIN_A)).run()

      expect(db.select().from(pluginKvTable).where(eq(pluginKvTable.pluginId, PLUGIN_A)).all()).toEqual([])
      expect(
        db.select().from(pluginEntityStateTable).where(eq(pluginEntityStateTable.pluginId, PLUGIN_A)).all()
      ).toEqual([])
      expect(db.select().from(pluginSecretTable).where(eq(pluginSecretTable.pluginId, PLUGIN_A)).all()).toEqual([])
      expect(pluginStorageService.getKv(PLUGIN_B, 'k1')?.value).toBe(2)
    })
  })

  describe('secrets and payload/batch guardrails', () => {
    it('supports secret CRUD isolated per plugin and lists keys without values', () => {
      pluginStorageService.setSecret(PLUGIN_A, 'b-key', 'val-b')
      pluginStorageService.setSecret(PLUGIN_A, 'a-key', 'val-a')
      pluginStorageService.setSecret(PLUGIN_B, 'a-key', 'other-val')

      expect(pluginStorageService.hasSecret(PLUGIN_A, 'a-key')).toBe(true)
      expect(pluginStorageService.getSecret(PLUGIN_A, 'a-key')).toBe('val-a')
      expect(pluginStorageService.listSecretKeys(PLUGIN_A)).toEqual(['a-key', 'b-key'])

      pluginStorageService.setSecret(PLUGIN_A, 'a-key', 'val-a-updated')
      expect(pluginStorageService.getSecret(PLUGIN_A, 'a-key')).toBe('val-a-updated')

      pluginStorageService.deleteSecret(PLUGIN_A, 'a-key')
      expect(pluginStorageService.hasSecret(PLUGIN_A, 'a-key')).toBe(false)
      expect(pluginStorageService.getSecret(PLUGIN_B, 'a-key')).toBe('other-val')
    })

    it('rejects oversized values, oversized secrets, oversized batches, invalid keys, and non-JSON values', () => {
      const oversized = 'x'.repeat(MAX_PLUGIN_STORAGE_VALUE_BYTES + 1)

      expect(() => pluginStorageService.setKv(PLUGIN_A, 'big', oversized)).toThrowError(PluginError)
      try {
        pluginStorageService.setKv(PLUGIN_A, 'big', oversized)
      } catch (err) {
        expect((err as PluginError).code).toBe(PluginErrorCode.QUOTA_EXCEEDED)
      }

      expect(() => pluginStorageService.setSecret(PLUGIN_A, 'big-secret', oversized)).toThrowError(PluginError)

      const tooManyOps = Array.from({ length: MAX_PLUGIN_STORAGE_BATCH_OPS + 1 }, (_, i) => ({
        op: 'setKv' as const,
        key: `k-${i}`,
        value: i
      }))
      try {
        pluginStorageService.executeBatch(PLUGIN_A, tooManyOps)
        expect.unreachable('should have thrown QUOTA_EXCEEDED')
      } catch (err) {
        expect((err as PluginError).code).toBe(PluginErrorCode.QUOTA_EXCEEDED)
      }

      expect(() => pluginStorageService.setKv(PLUGIN_A, '', 'v')).toThrowError(PluginError)
      expect(() =>
        pluginStorageService.setKv(PLUGIN_A, 'k'.repeat(MAX_PLUGIN_STORAGE_KEY_LENGTH + 1), 'v')
      ).toThrowError(PluginError)
      expect(() => pluginStorageService.setKv(PLUGIN_A, 'undef', undefined)).toThrowError(PluginError)
      expect(() => pluginStorageService.setKv(PLUGIN_A, 'bigint', 1n)).toThrowError(PluginError)
    })

    it('rejects non-strict nested JSON values without overwriting existing records', () => {
      seedSession('sess-json')
      pluginStorageService.setKv(PLUGIN_A, 'strict', { stable: true })
      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-json', 'ns', 'strict', { stable: 1 })

      const circular: Record<string, unknown> = {}
      circular.self = circular

      const nonEnumToJsonObj = { limit: 7 }
      Object.defineProperty(nonEnumToJsonObj, 'toJSON', {
        enumerable: false,
        value: () => ({ limit: Infinity })
      })

      const nonEnumToJsonArr = [1, 2]
      Object.defineProperty(nonEnumToJsonArr, 'toJSON', {
        enumerable: false,
        value: () => ({ limit: Infinity })
      })

      for (const bad of [
        { optional: undefined, limit: Infinity },
        [1, undefined],
        NaN,
        new Date(),
        { [Symbol('k')]: 1 },
        circular,
        nonEnumToJsonObj,
        nonEnumToJsonArr
      ]) {
        expect(() => pluginStorageService.setKv(PLUGIN_A, 'strict', bad)).toThrowError(PluginError)
        expect(() =>
          pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-json', 'ns', 'strict', bad)
        ).toThrowError(PluginError)
      }

      // Single-pass cloning evaluates a property getter once and stores that validated value.
      let getterReads = 0
      const racingGetterObj = {
        get limit() {
          getterReads += 1
          return getterReads === 1 ? 7 : Infinity
        }
      }
      pluginStorageService.setKv(PLUGIN_A, 'getter-once', racingGetterObj)
      expect(getterReads).toBe(1)
      expect(pluginStorageService.getKv(PLUGIN_A, 'getter-once')?.value).toEqual({ limit: 7 })

      expect(pluginStorageService.getKv(PLUGIN_A, 'strict')?.value).toEqual({ stable: true })
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-json', 'ns', 'strict')?.value).toEqual({
        stable: 1
      })
    })

    it('accepts long canonical model IDs over 1024 chars and rejects empty or permanently deleted entity targets while preserving Trash writes', () => {
      const longCanonicalId = seedModel('openrouter', `org/family/${'m'.repeat(1050)}`)
      expect(longCanonicalId.length).toBeGreaterThan(1024)
      pluginStorageService.setEntity(PLUGIN_A, 'model', longCanonicalId, 'caps', 'override', { enabled: true })
      expect(pluginStorageService.getEntity(PLUGIN_A, 'model', longCanonicalId, 'caps', 'override')?.value).toEqual({
        enabled: true
      })
      expect(
        pluginStorageService.listByEntities(PLUGIN_A, 'model', [longCanonicalId], 'caps', 'override')[longCanonicalId]
      ).toHaveLength(1)

      expect(() => pluginStorageService.getEntity(PLUGIN_A, 'topic', '', 'ns', 'k')).toThrowError(PluginError)

      seedSession('sess-trash', { deletedAt: Date.now() })
      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-trash', 'ns', 'k', { inTrash: true })
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-trash', 'ns', 'k')?.value).toEqual({
        inTrash: true
      })

      application.get('DbService').getDb().delete(agentSessionTable).where(eq(agentSessionTable.id, 'sess-trash')).run()
      try {
        pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-trash', 'ns', 'late', { orphan: true })
        expect.unreachable('should have thrown NOT_FOUND')
      } catch (err) {
        expect(err).toBeInstanceOf(PluginError)
        expect((err as PluginError).code).toBe(PluginErrorCode.NOT_FOUND)
      }
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-trash', 'ns', 'late')).toBeUndefined()
    })
  })

  describe('corrupted JSON resilience', () => {
    it('skips corrupted plugin_kv rows in getKv and listKv without failing healthy rows', () => {
      pluginStorageService.setKv(PLUGIN_A, 'good-1', { ok: 1 })
      pluginStorageService.setKv(PLUGIN_A, 'good-2', { ok: 2 })

      const db = application.get('DbService').getDb()
      const now = Date.now()
      db.insert(pluginKvTable)
        .values({
          pluginId: PLUGIN_A,
          key: 'corrupt',
          valueJson: '{not-valid-json',
          revision: 99,
          createdAt: now,
          updatedAt: now
        })
        .run()

      expect(pluginStorageService.getKv(PLUGIN_A, 'corrupt')).toBeUndefined()
      expect(pluginStorageService.getKv(PLUGIN_A, 'good-1')?.value).toEqual({ ok: 1 })

      const listed = pluginStorageService.listKv(PLUGIN_A)
      expect(listed.map((entry) => ({ key: entry.key, value: entry.record.value }))).toEqual([
        { key: 'good-1', value: { ok: 1 } },
        { key: 'good-2', value: { ok: 2 } }
      ])
    })

    it('skips corrupted plugin_entity_state rows in getEntity, listByEntity, and listByEntities', () => {
      seedSession('sess-good')
      seedSession('sess-only-corrupt')

      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-good', 'ns', 'ok', { healthy: true })

      const db = application.get('DbService').getDb()
      const now = Date.now()
      db.insert(pluginEntityStateTable)
        .values([
          {
            pluginId: PLUGIN_A,
            entityType: 'session',
            entityId: 'sess-good',
            namespace: 'ns',
            key: 'broken',
            valueJson: '{"unterminated":',
            revision: 10,
            createdAt: now,
            updatedAt: now
          },
          {
            pluginId: PLUGIN_A,
            entityType: 'session',
            entityId: 'sess-only-corrupt',
            namespace: 'ns',
            key: 'broken',
            valueJson: 'not-json',
            revision: 11,
            createdAt: now,
            updatedAt: now
          }
        ])
        .run()

      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-good', 'ns', 'broken')).toBeUndefined()
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-good', 'ns', 'ok')?.value).toEqual({
        healthy: true
      })

      const byEntity = pluginStorageService.listByEntity(PLUGIN_A, 'session', 'sess-good', 'ns')
      expect(byEntity.map((entry) => ({ key: entry.key, value: entry.record.value }))).toEqual([
        { key: 'ok', value: { healthy: true } }
      ])

      const byEntities = pluginStorageService.listByEntities(
        PLUGIN_A,
        'session',
        ['sess-good', 'sess-only-corrupt'],
        'ns'
      )
      expect(Object.keys(byEntities)).toEqual(['sess-good'])
      expect(byEntities['sess-good'].map((entry) => ({ key: entry.key, value: entry.record.value }))).toEqual([
        { key: 'ok', value: { healthy: true } }
      ])
    })
  })
})
