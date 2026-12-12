import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import { assertValidPluginId, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { resolveContainedPath } from './pure/pathContainment'

export const MAX_STORAGE_VALUE_BYTES = 256 * 1024 // 256 KiB UTF-8 JSON limit
export const MAX_STORAGE_BATCH_OPS = 100
export const MAX_STORAGE_KEY_LENGTH = 128

export interface StoredRecord<T = unknown> {
  readonly value: T
  readonly revision: number
  readonly updatedAt: number
}

export type StorageBatchOp =
  | { readonly op: 'assertKvRevision'; readonly key: string; readonly expectedRevision: number | null }
  | { readonly op: 'setKv'; readonly key: string; readonly value: unknown }
  | { readonly op: 'deleteKv'; readonly key: string }
  | {
      readonly op: 'assertEntityRevision'
      readonly entityType: string
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly expectedRevision: number | null
    }
  | {
      readonly op: 'setEntity'
      readonly entityType: string
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly value: unknown
    }
  | {
      readonly op: 'deleteEntity'
      readonly entityType: string
      readonly entityId: string
      readonly namespace: string
      readonly key: string
    }

export interface PluginStorageStoreOptions {
  readonly storageDir?: string
}

interface PersistedEntityEntry {
  readonly entityType: string
  readonly entityId: string
  readonly namespace: string
  readonly key: string
  readonly record: StoredRecord
}

interface PersistedPluginStorageFile {
  readonly version: 1
  readonly kv: ReadonlyArray<{ readonly key: string; readonly record: StoredRecord }>
  readonly entities: readonly PersistedEntityEntry[]
}

interface PluginBucket {
  readonly kv: Map<string, StoredRecord>
  readonly entities: Map<string, PersistedEntityEntry>
}

function assertBoundedIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_STORAGE_KEY_LENGTH ||
    value.includes('\0')
  ) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Invalid ${label}: expected non-empty string <= ${MAX_STORAGE_KEY_LENGTH} characters`,
      { outcome: 'not-dispatched' }
    )
  }
  return value
}

function serializeJsonValue(value: unknown): unknown {
  if (value === undefined) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Storage value cannot be undefined', {
      outcome: 'not-dispatched'
    })
  }
  let json: string
  try {
    const encoded = JSON.stringify(value)
    if (typeof encoded !== 'string') {
      throw new Error('Value is not JSON serializable')
    }
    json = encoded
  } catch (err) {
    throw new PluginError(
      PluginErrorCode.INVALID_ARGUMENT,
      `Storage value is not JSON serializable: ${err instanceof Error ? err.message : String(err)}`,
      { outcome: 'not-dispatched' }
    )
  }

  const byteLength = Buffer.byteLength(json, 'utf8')
  if (byteLength > MAX_STORAGE_VALUE_BYTES) {
    throw new PluginError(
      PluginErrorCode.QUOTA_EXCEEDED,
      `Storage value (${byteLength} bytes) exceeds ${MAX_STORAGE_VALUE_BYTES} byte UTF-8 JSON limit`,
      { outcome: 'not-dispatched' }
    )
  }

  return JSON.parse(json) as unknown
}

function makeEntityCompositeKey(entityType: string, entityId: string, namespace: string, key: string): string {
  return JSON.stringify([entityType, entityId, namespace, key])
}

function cloneBucket(source: PluginBucket): PluginBucket {
  return {
    kv: new Map(source.kv),
    entities: new Map(source.entities)
  }
}

/**
 * Host-managed durable per-plugin key-value and entity-associated store.
 * Persists one JSON file per plugin via atomic write-temp-rename while enforcing
 * payload/key/batch quotas and optimistic `revision` CAS rollback.
 */
export class PluginStorageStore {
  private readonly explicitDir?: string
  private readonly cache = new Map<string, PluginBucket>()

  constructor(options: PluginStorageStoreOptions = {}) {
    this.explicitDir = options.storageDir
  }

  kvGet<T = unknown>(pluginId: string, key: string): StoredRecord<T> | undefined {
    assertValidPluginId(pluginId)
    const validKey = assertBoundedIdentifier(key, 'key')
    const bucket = this.loadBucket(pluginId)
    return bucket.kv.get(validKey) as StoredRecord<T> | undefined
  }

  kvSet<T>(pluginId: string, key: string, value: T): { readonly revision: number } {
    assertValidPluginId(pluginId)
    const validKey = assertBoundedIdentifier(key, 'key')
    const normalized = serializeJsonValue(value)
    const bucket = this.loadBucket(pluginId)
    const next = cloneBucket(bucket)
    const existing = next.kv.get(validKey)
    const revision = existing ? existing.revision + 1 : 1
    next.kv.set(validKey, { value: normalized, revision, updatedAt: Date.now() })
    this.persistBucket(pluginId, next)
    return { revision }
  }

  kvDelete(pluginId: string, key: string): void {
    assertValidPluginId(pluginId)
    const validKey = assertBoundedIdentifier(key, 'key')
    const bucket = this.loadBucket(pluginId)
    if (!bucket.kv.has(validKey)) return
    const next = cloneBucket(bucket)
    next.kv.delete(validKey)
    this.persistBucket(pluginId, next)
  }

  kvList(pluginId: string, prefix?: string): readonly { readonly key: string; readonly record: StoredRecord }[] {
    assertValidPluginId(pluginId)
    if (prefix !== undefined && (typeof prefix !== 'string' || prefix.length > MAX_STORAGE_KEY_LENGTH)) {
      throw new PluginError(
        PluginErrorCode.INVALID_ARGUMENT,
        `Invalid prefix: expected string <= ${MAX_STORAGE_KEY_LENGTH} characters`,
        { outcome: 'not-dispatched' }
      )
    }
    const bucket = this.loadBucket(pluginId)
    const entries: Array<{ readonly key: string; readonly record: StoredRecord }> = []
    for (const [k, record] of bucket.kv.entries()) {
      if (prefix === undefined || prefix === '' || k.startsWith(prefix)) {
        entries.push({ key: k, record })
      }
    }
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    return entries
  }

  entityGet<T = unknown>(
    pluginId: string,
    entityType: string,
    entityId: string,
    namespace: string,
    key: string
  ): StoredRecord<T> | undefined {
    assertValidPluginId(pluginId)
    const validType = assertBoundedIdentifier(entityType, 'entityType')
    const validId = assertBoundedIdentifier(entityId, 'entityId')
    const validNs = assertBoundedIdentifier(namespace, 'namespace')
    const validKey = assertBoundedIdentifier(key, 'key')
    const bucket = this.loadBucket(pluginId)
    return bucket.entities.get(makeEntityCompositeKey(validType, validId, validNs, validKey))?.record as
      | StoredRecord<T>
      | undefined
  }

  entitySet<T>(
    pluginId: string,
    entityType: string,
    entityId: string,
    namespace: string,
    key: string,
    value: T
  ): { readonly revision: number } {
    assertValidPluginId(pluginId)
    const validType = assertBoundedIdentifier(entityType, 'entityType')
    const validId = assertBoundedIdentifier(entityId, 'entityId')
    const validNs = assertBoundedIdentifier(namespace, 'namespace')
    const validKey = assertBoundedIdentifier(key, 'key')
    const normalized = serializeJsonValue(value)
    const compositeKey = makeEntityCompositeKey(validType, validId, validNs, validKey)

    const bucket = this.loadBucket(pluginId)
    const next = cloneBucket(bucket)
    const existing = next.entities.get(compositeKey)
    const revision = existing ? existing.record.revision + 1 : 1
    next.entities.set(compositeKey, {
      entityType: validType,
      entityId: validId,
      namespace: validNs,
      key: validKey,
      record: { value: normalized, revision, updatedAt: Date.now() }
    })
    this.persistBucket(pluginId, next)
    return { revision }
  }

  entityDelete(pluginId: string, entityType: string, entityId: string, namespace: string, key: string): void {
    assertValidPluginId(pluginId)
    const validType = assertBoundedIdentifier(entityType, 'entityType')
    const validId = assertBoundedIdentifier(entityId, 'entityId')
    const validNs = assertBoundedIdentifier(namespace, 'namespace')
    const validKey = assertBoundedIdentifier(key, 'key')
    const compositeKey = makeEntityCompositeKey(validType, validId, validNs, validKey)

    const bucket = this.loadBucket(pluginId)
    if (!bucket.entities.has(compositeKey)) return
    const next = cloneBucket(bucket)
    next.entities.delete(compositeKey)
    this.persistBucket(pluginId, next)
  }

  entityListByEntity(
    pluginId: string,
    entityType: string,
    entityId: string,
    namespace?: string
  ): readonly { readonly namespace: string; readonly key: string; readonly record: StoredRecord }[] {
    assertValidPluginId(pluginId)
    const validType = assertBoundedIdentifier(entityType, 'entityType')
    const validId = assertBoundedIdentifier(entityId, 'entityId')
    const validNs = namespace !== undefined ? assertBoundedIdentifier(namespace, 'namespace') : undefined

    const bucket = this.loadBucket(pluginId)
    const out: Array<{ readonly namespace: string; readonly key: string; readonly record: StoredRecord }> = []
    for (const entry of bucket.entities.values()) {
      if (entry.entityType !== validType || entry.entityId !== validId) continue
      if (validNs !== undefined && entry.namespace !== validNs) continue
      out.push({ namespace: entry.namespace, key: entry.key, record: entry.record })
    }
    out.sort((a, b) =>
      a.namespace !== b.namespace ? (a.namespace < b.namespace ? -1 : 1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    )
    return out
  }

  entityListByEntities(
    pluginId: string,
    entityType: string,
    entityIds: readonly string[],
    namespace: string,
    key?: string
  ): Readonly<Record<string, readonly { readonly key: string; readonly record: StoredRecord }[]>> {
    assertValidPluginId(pluginId)
    const validType = assertBoundedIdentifier(entityType, 'entityType')
    const validNs = assertBoundedIdentifier(namespace, 'namespace')
    const validKey = key !== undefined ? assertBoundedIdentifier(key, 'key') : undefined
    if (!Array.isArray(entityIds)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'entityIds must be an array', {
        outcome: 'not-dispatched'
      })
    }

    const idSet = new Set<string>()
    const grouped: Record<string, Array<{ readonly key: string; readonly record: StoredRecord }>> = Object.create(null)
    for (const rawId of entityIds) {
      const validId = assertBoundedIdentifier(rawId, 'entityId')
      idSet.add(validId)
      if (!Object.prototype.hasOwnProperty.call(grouped, validId)) {
        grouped[validId] = []
      }
    }

    const bucket = this.loadBucket(pluginId)
    for (const entry of bucket.entities.values()) {
      if (entry.entityType !== validType || entry.namespace !== validNs || !idSet.has(entry.entityId)) continue
      if (validKey !== undefined && entry.key !== validKey) continue
      grouped[entry.entityId].push({ key: entry.key, record: entry.record })
    }

    const result: Record<string, readonly { readonly key: string; readonly record: StoredRecord }[]> = {}
    for (const [id, items] of Object.entries(grouped)) {
      items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      if (id !== '__proto__' && id !== 'constructor' && id !== 'prototype') {
        result[id] = items
      }
    }
    return result
  }

  batch(pluginId: string, ops: readonly StorageBatchOp[]): void {
    assertValidPluginId(pluginId)
    if (!Array.isArray(ops)) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Batch ops must be an array', {
        outcome: 'not-dispatched'
      })
    }
    if (ops.length > MAX_STORAGE_BATCH_OPS) {
      throw new PluginError(
        PluginErrorCode.QUOTA_EXCEEDED,
        `Batch operation count (${ops.length}) exceeds max ${MAX_STORAGE_BATCH_OPS}`,
        { outcome: 'not-dispatched' }
      )
    }
    if (ops.length === 0) return

    const bucket = this.loadBucket(pluginId)
    const staged = cloneBucket(bucket)
    const now = Date.now()
    let mutated = false

    for (const item of ops) {
      if (!item || typeof item !== 'object') {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid storage batch operation')
      }
      switch (item.op) {
        case 'assertKvRevision': {
          const validKey = assertBoundedIdentifier(item.key, 'key')
          assertValidExpectedRevision(item.expectedRevision)
          const existing = staged.kv.get(validKey)
          if (item.expectedRevision === null) {
            if (existing !== undefined) {
              throw new PluginError(PluginErrorCode.CONFLICT, `KV key "${validKey}" already exists (expected absent)`)
            }
          } else if (!existing || existing.revision !== item.expectedRevision) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `KV key "${validKey}" revision mismatch (expected ${item.expectedRevision}, actual ${existing?.revision ?? 'none'})`
            )
          }
          break
        }
        case 'setKv': {
          const validKey = assertBoundedIdentifier(item.key, 'key')
          const normalized = serializeJsonValue(item.value)
          const existing = staged.kv.get(validKey)
          const revision = existing ? existing.revision + 1 : 1
          staged.kv.set(validKey, { value: normalized, revision, updatedAt: now })
          mutated = true
          break
        }
        case 'deleteKv': {
          const validKey = assertBoundedIdentifier(item.key, 'key')
          if (staged.kv.delete(validKey)) {
            mutated = true
          }
          break
        }
        case 'assertEntityRevision': {
          const validType = assertBoundedIdentifier(item.entityType, 'entityType')
          const validId = assertBoundedIdentifier(item.entityId, 'entityId')
          const validNs = assertBoundedIdentifier(item.namespace, 'namespace')
          const validKey = assertBoundedIdentifier(item.key, 'key')
          assertValidExpectedRevision(item.expectedRevision)
          const existing = staged.entities.get(makeEntityCompositeKey(validType, validId, validNs, validKey))
          if (item.expectedRevision === null) {
            if (existing !== undefined) {
              throw new PluginError(
                PluginErrorCode.CONFLICT,
                `Entity key "${validNs}:${validKey}" already exists (expected absent)`
              )
            }
          } else if (!existing || existing.record.revision !== item.expectedRevision) {
            throw new PluginError(
              PluginErrorCode.CONFLICT,
              `Entity key "${validNs}:${validKey}" revision mismatch (expected ${item.expectedRevision}, actual ${existing?.record.revision ?? 'none'})`
            )
          }
          break
        }
        case 'setEntity': {
          const validType = assertBoundedIdentifier(item.entityType, 'entityType')
          const validId = assertBoundedIdentifier(item.entityId, 'entityId')
          const validNs = assertBoundedIdentifier(item.namespace, 'namespace')
          const validKey = assertBoundedIdentifier(item.key, 'key')
          const normalized = serializeJsonValue(item.value)
          const compositeKey = makeEntityCompositeKey(validType, validId, validNs, validKey)
          const existing = staged.entities.get(compositeKey)
          const revision = existing ? existing.record.revision + 1 : 1
          staged.entities.set(compositeKey, {
            entityType: validType,
            entityId: validId,
            namespace: validNs,
            key: validKey,
            record: { value: normalized, revision, updatedAt: now }
          })
          mutated = true
          break
        }
        case 'deleteEntity': {
          const validType = assertBoundedIdentifier(item.entityType, 'entityType')
          const validId = assertBoundedIdentifier(item.entityId, 'entityId')
          const validNs = assertBoundedIdentifier(item.namespace, 'namespace')
          const validKey = assertBoundedIdentifier(item.key, 'key')
          if (staged.entities.delete(makeEntityCompositeKey(validType, validId, validNs, validKey))) {
            mutated = true
          }
          break
        }
        default:
          throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Unknown storage batch operation')
      }
    }

    if (mutated) {
      this.persistBucket(pluginId, staged)
    }
  }

  purgePlugin(pluginId: string): void {
    assertValidPluginId(pluginId)
    this.cache.delete(pluginId)
    const dir = this.resolveStorageDir()
    if (!existsSync(dir)) return
    const filePath = this.getPluginFilePath(dir, pluginId)
    rmSync(filePath, { force: true })
    const tempPrefix = `${pluginId}.`
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(tempPrefix) && entry.endsWith('.tmp')) {
        rmSync(path.join(dir, entry), { force: true })
      }
    }
  }

  private resolveStorageDir(): string {
    return this.explicitDir ?? application.getPath('feature.plugins.storage')
  }

  private getPluginFilePath(storageDir: string, pluginId: string): string {
    return resolveContainedPath(storageDir, `${pluginId}.json`)
  }

  private loadBucket(pluginId: string): PluginBucket {
    const cached = this.cache.get(pluginId)
    if (cached) return cached

    const dir = this.resolveStorageDir()
    mkdirSync(dir, { recursive: true })
    const filePath = this.getPluginFilePath(dir, pluginId)

    const bucket: PluginBucket = { kv: new Map(), entities: new Map() }
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedPluginStorageFile>
      if (Array.isArray(parsed.kv)) {
        for (const item of parsed.kv) {
          if (item && typeof item.key === 'string' && item.record) {
            bucket.kv.set(item.key, item.record)
          }
        }
      }
      if (Array.isArray(parsed.entities)) {
        for (const item of parsed.entities) {
          if (
            item &&
            typeof item.entityType === 'string' &&
            typeof item.entityId === 'string' &&
            typeof item.namespace === 'string' &&
            typeof item.key === 'string' &&
            item.record
          ) {
            bucket.entities.set(makeEntityCompositeKey(item.entityType, item.entityId, item.namespace, item.key), item)
          }
        }
      }
    }

    this.cache.set(pluginId, bucket)
    return bucket
  }

  private persistBucket(pluginId: string, bucket: PluginBucket): void {
    const dir = this.resolveStorageDir()
    mkdirSync(dir, { recursive: true })
    const filePath = this.getPluginFilePath(dir, pluginId)
    const tmpPath = resolveContainedPath(dir, `${pluginId}.${randomUUID()}.tmp`)

    const payload: PersistedPluginStorageFile = {
      version: 1,
      kv: [...bucket.kv.entries()].map(([key, record]) => ({ key, record })),
      entities: [...bucket.entities.values()]
    }

    try {
      writeFileSync(tmpPath, JSON.stringify(payload), 'utf8')
      renameSync(tmpPath, filePath)
      this.cache.set(pluginId, bucket)
    } catch (err) {
      rmSync(tmpPath, { force: true })
      throw err
    }
  }
}

function assertValidExpectedRevision(expectedRevision: unknown): asserts expectedRevision is number | null {
  if (expectedRevision === null) return
  if (typeof expectedRevision === 'number' && Number.isSafeInteger(expectedRevision) && expectedRevision >= 1) {
    return
  }
  throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'expectedRevision must be null or a positive safe integer', {
    outcome: 'not-dispatched'
  })
}
