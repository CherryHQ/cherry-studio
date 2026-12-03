import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  MAX_PLUGIN_STORAGE_BATCH_OPS,
  MAX_PLUGIN_STORAGE_KEY_LENGTH,
  MAX_PLUGIN_STORAGE_VALUE_BYTES,
  pluginStorageService
} from '@data/services/PluginStorageService'

const PLUGIN_A = 'plugin.alpha'
const PLUGIN_B = 'plugin.beta'

describe('PluginStorageService', () => {
  setupTestDatabase()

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

      // Prefix filtering escapes LIKE metacharacters (% and _)
      pluginStorageService.setKv(PLUGIN_A, 'acc_100%:host', { ok: true })
      pluginStorageService.setKv(PLUGIN_A, 'accX100ZZ:host', { ok: false })
      const prefixed = pluginStorageService.listKv(PLUGIN_A, 'acc_100%')
      expect(prefixed.map((entry) => entry.key)).toEqual(['acc_100%:host'])

      pluginStorageService.deleteKv(PLUGIN_A, 'config')
      expect(pluginStorageService.getKv(PLUGIN_A, 'config')).toBeUndefined()
      expect(pluginStorageService.getKv(PLUGIN_B, 'config')?.value).toEqual({ theme: 'other' })
    })
  })

  describe('entity state and chunked batch hydration', () => {
    it('supports CRUD, namespace filtering, and chunked listByEntities across >500 IDs', () => {
      const r1 = pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-1', 'worktree', 'repo-a', {
        branch: 'feat/x'
      })
      expect(r1.revision).toBe(1)

      const r2 = pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-1', 'worktree', 'repo-a', {
        branch: 'feat/y'
      })
      expect(r2.revision).toBe(2)

      pluginStorageService.setEntity(PLUGIN_A, 'session', 'sess-1', 'review', 'file-1', { reviewed: true })
      pluginStorageService.setEntity(PLUGIN_B, 'session', 'sess-1', 'worktree', 'repo-a', { branch: 'other' })

      expect(pluginStorageService.listByEntity(PLUGIN_A, 'session', 'sess-1')).toHaveLength(2)
      expect(pluginStorageService.listByEntity(PLUGIN_A, 'session', 'sess-1', 'worktree')).toHaveLength(1)

      // Seed > 500 entity IDs to exercise SQLite inArray chunking
      const ids: string[] = []
      application.get('DbService').withWriteTx((tx) => {
        for (let i = 0; i < 550; i += 1) {
          const id = `sess-bulk-${i}`
          ids.push(id)
          pluginStorageService.setEntityTx(tx, PLUGIN_A, 'session', id, 'meta', 'tag', { index: i })
        }
      })

      const hydrated = pluginStorageService.listByEntities(PLUGIN_A, 'session', ids, 'meta', 'tag')
      expect(Object.keys(hydrated)).toHaveLength(550)
      expect(hydrated['sess-bulk-0']?.[0]?.record.value).toEqual({ index: 0 })
      expect(hydrated['sess-bulk-549']?.[0]?.record.value).toEqual({ index: 549 })

      pluginStorageService.deleteEntity(PLUGIN_A, 'session', 'sess-1', 'worktree', 'repo-a')
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 'sess-1', 'worktree', 'repo-a')).toBeUndefined()
      expect(pluginStorageService.getEntity(PLUGIN_B, 'session', 'sess-1', 'worktree', 'repo-a')?.value).toEqual({
        branch: 'other'
      })
    })
  })

  describe('atomic batch with optimistic revision CAS', () => {
    it('commits all ops when assertions match and rolls back every op on CONFLICT', () => {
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

      expect(pluginStorageService.getKv(PLUGIN_A, 'schema')?.revision).toBe(1)
      expect(pluginStorageService.getEntity(PLUGIN_A, 'session', 's1', 'ns', 'k')?.revision).toBe(1)

      // Write then fail CAS on later op -> entire transaction must roll back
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
      expect(pluginStorageService.getKv(PLUGIN_A, 'schema')?.revision).toBe(1)
      expect(pluginStorageService.getKv(PLUGIN_A, 'should-rollback')).toBeUndefined()
    })
  })

  describe('write intents, remap, and purge helpers', () => {
    it('commits write intents inside caller transaction and remaps entity IDs without PK conflicts', () => {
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
      pluginStorageService.setKv(PLUGIN_A, 'k1', 1)
      pluginStorageService.setEntity(PLUGIN_A, 'topic', 't1', 'ns', 'k1', 1)
      pluginStorageService.setSecret(PLUGIN_A, 'token', 'secret-value')
      pluginStorageService.setKv(PLUGIN_B, 'k1', 2)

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
  })
})
