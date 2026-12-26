import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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
