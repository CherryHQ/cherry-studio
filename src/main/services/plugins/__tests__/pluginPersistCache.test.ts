import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MemoryCache } from '@main/data/MemoryCache'

import { createServerCache } from '../pluginCache'
import {
  computeSerializedObjectBytes,
  getSerializedMemberByteLength,
  PluginPersistCacheStore
} from '../pluginPersistCache'

describe('PluginPersistCacheStore', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-plugin-persist-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('retains only unexpired persistent entries on a cold restart and never exposes a rejected replacement', () => {
    const fileOf = (id: string) => path.join(tmpDir, id, 'persist-cache.json')
    const restart = () =>
      createServerCache(
        'a',
        new MemoryCache(),
        new PluginPersistCacheStore(fileOf, 256),
        () => 0,
        () => false
      )
    using clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    const cache = restart()
    cache.namespace('demo').set('volatile', 'only here')
    const saved = cache.namespace<string>('demo', { persist: true, ttlMs: 100, maxEntries: 2 })
    expect(saved.set('old', 'evict')).toBe(true)
    expect(saved.set('a', 'expire')).toBe(true)
    clock.mockReturnValue(150)
    expect(saved.set('b', 'replace')).toBe(true)
    const cold = restart().namespace<string>('demo', { persist: true })
    expect(cold.get('volatile')).toBeUndefined()
    expect(cold.get('old')).toBeUndefined()
    expect(cold.get('a')).toBe('expire')
    clock.mockReturnValue(200)
    expect(cold.get('a')).toBeUndefined()
    expect(cold.get('b')).toBe('replace')
    expect(cold.set('b', 'x'.repeat(300))).toBe(false)
    expect(cold.get('b')).toBeUndefined()
    expect(restart().namespace('demo', { persist: true }).get('b')).toBeUndefined()
    const unserializable = cache.namespace('invalid', { persist: true })
    expect(unserializable.set('entry', 'previous')).toBe(true)
    expect(unserializable.set('entry', () => 42)).toBe(false)
    expect(restart().namespace('invalid', { persist: true }).get('entry')).toBeUndefined()
  })

  it('scopes deletes and clears across restarts and reports disk errors to the producer', () => {
    const store = new PluginPersistCacheStore((id) => path.join(tmpDir, id, 'cache.json'))
    const cache = createServerCache(
      'a',
      new MemoryCache(),
      store,
      () => 0,
      () => false
    )
    const rows = cache.namespace('one', { persist: true })
    const other = cache.namespace('one:two', { persist: true })
    rows.set('two:k', 1)
    other.set('k', 2)
    rows.delete('two:k')
    store.dropMemoryMirror('a')
    expect(rows.get('two:k')).toBeUndefined()
    rows.set('two:k', 3)
    rows.clear()
    store.dropMemoryMirror('a')
    expect(rows.get('two:k')).toBeUndefined()
    expect(other.get('k')).toBe(2)
    rows.set('another', 4)
    fs.mkdirSync(path.join(tmpDir, 'a', 'cache.json.tmp'))
    expect(other.set('k', 3)).toBe(false)
    store.dropMemoryMirror('a')
    expect(other.get('k')).toBeUndefined()
  })

  it('ignores expired entries before applying capacity and preserves dotted keys across restart', () => {
    const store = new PluginPersistCacheStore((id) => path.join(tmpDir, id, 'cache.json'))
    const cache = createServerCache(
      'a',
      new MemoryCache(),
      store,
      () => 0,
      () => false
    )
    const rows = cache.namespace('view', { persist: true, maxEntries: 2 })
    using clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    store.set('a', 'view.inbox.alice', 1)
    cache.namespace('view.inbox', { persist: true }).clear()
    expect(rows.get('inbox.alice')).toBe(1)
    cache.namespace('view', { persist: true, ttlMs: 1 }).set('expired', 2)
    clock.mockReturnValue(101)
    rows.set('new', 3)
    cache.namespace('view', { persist: true, ttlMs: 0, maxEntries: 2 }).set('instant', 4)
    store.dropMemoryMirror('a')
    expect(rows.get('inbox.alice')).toBe(1)
    expect(rows.get('new')).toBe(3)
    expect(rows.get('expired')).toBeUndefined()
    expect(rows.get('instant')).toBeUndefined()
  })

  it('enforces exact serialized UTF-8 byte ceiling including keys, syntax, and multibyte characters', () => {
    const fileOf = (id: string) => path.join(tmpDir, id, 'persist-cache.json')
    const key1 = 'k:0001'
    const key2 = 'k:0002'
    const val1 = '中'.repeat(100)
    const m1 = getSerializedMemberByteLength(key1, { value: val1 })!
    const m2 = getSerializedMemberByteLength(key2, { value: 'x' })!
    // Ceiling allows entry 1 exactly, and rejects entry 2 by 1 byte.
    const exactCeiling = computeSerializedObjectBytes(1, m1) + m2 // 1 byte short of comma + m2
    const store = new PluginPersistCacheStore(fileOf, exactCeiling)

    expect(store.set('fixture.quota', key1, val1)).toBe(true)
    const onDiskSize = fs.statSync(fileOf('fixture.quota')).size
    expect(onDiskSize).toBe(computeSerializedObjectBytes(1, m1))
    expect(onDiskSize).toBeLessThanOrEqual(exactCeiling)

    // Entry 2 would exceed exact serialized file bytes by 1 byte and must be rejected.
    expect(store.set('fixture.quota', key2, 'x')).toBe(false)
    expect(store.get('fixture.quota', key2)).toBeUndefined()

    // Cold reload from disk must succeed and keep entry 1 intact.
    store.dropMemoryMirror('fixture.quota')
    expect(store.get('fixture.quota', key1)).toBe(val1)
  })

  it('isolates plugins, handles __proto__ keys, and supports deletePrefix', () => {
    const fileOf = (id: string) => path.join(tmpDir, id, 'persist-cache.json')
    const store = new PluginPersistCacheStore(fileOf)

    expect(store.set('fixture.a', '__proto__', { safe: true })).toBe(true)
    expect(store.set('fixture.a', 'repo:1', 'one')).toBe(true)
    expect(store.set('fixture.a', 'repo:2', 'two')).toBe(true)
    expect(store.set('fixture.a', 'other:1', 'keep')).toBe(true)
    expect(store.set('fixture.b', 'repo:1', 'b-one')).toBe(true)

    store.dropMemoryMirror('fixture.a')
    expect(store.get('fixture.a', '__proto__')).toEqual({ safe: true })
    expect(store.get('fixture.b', 'repo:1')).toBe('b-one')

    store.deletePrefix('fixture.a', 'repo:')
    expect(store.get('fixture.a', 'repo:1')).toBeUndefined()
    expect(store.get('fixture.a', 'repo:2')).toBeUndefined()
    expect(store.get('fixture.a', 'other:1')).toBe('keep')
    expect(store.get('fixture.b', 'repo:1')).toBe('b-one')
  })

  it('recovers cleanly from corrupt or oversized files on disk', () => {
    const fileOf = (id: string) => path.join(tmpDir, id, 'persist-cache.json')
    const store = new PluginPersistCacheStore(fileOf, 64)
    const file = fileOf('fixture.corrupt')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{not-valid-json', 'utf8')

    expect(store.get('fixture.corrupt', 'any')).toBeUndefined()
    expect(store.set('fixture.corrupt', 'ok', 1)).toBe(true)
    expect(store.get('fixture.corrupt', 'ok')).toBe(1)
  })

  it('retains detached snapshots so post-set caller mutation cannot violate the byte ceiling on reload', () => {
    const fileOf = (id: string) => path.join(tmpDir, id, 'persist-cache.json')
    const store = new PluginPersistCacheStore(fileOf, 128)

    const payload: { text: string } = { text: 'short' }
    expect(store.set('fixture.detached', 'k1', payload)).toBe(true)

    // Caller mutates the previously passed object to exceed maxBytes before another write.
    payload.text = 'x'.repeat(1024)
    expect(store.set('fixture.detached', 'k2', 'tiny')).toBe(true)

    const fileBytes = fs.statSync(fileOf('fixture.detached')).size
    expect(fileBytes).toBeLessThanOrEqual(128)

    // Cold reload succeeds and still reads the original detached snapshot.
    store.dropMemoryMirror('fixture.detached')
    expect(store.get<{ text: string }>('fixture.detached', 'k1')).toEqual({ text: 'short' })
    expect(store.get<string>('fixture.detached', 'k2')).toBe('tiny')
  })
})
