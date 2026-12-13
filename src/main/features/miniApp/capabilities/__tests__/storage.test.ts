import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { miniAppTable } from '@data/db/schemas/miniApp'

import { miniAppStorageFile } from '../../paths'
import type { MiniAppPreviewService } from '../../preview/MiniAppPreviewService'
import { clearPreviewStores, readPreviewStorage } from '../previewStores'
import { MINI_APP_QUOTAS, QuotaExceededError, RateLimitedError } from '../quota'
import { storageCapability } from '../storage'
import { writeStorage } from '../storageFile'

const A = 'com.example.a'
const B = 'com.example.b'

describe('cherry.storage', () => {
  const dbh = setupTestDatabase()
  let root = ''

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniapp-storage-cap-'))
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) =>
      filename ? path.join(root, key, filename) : path.join(root, key)
    )
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const insertApp = (appId: string) =>
    dbh.db
      .insert(miniAppTable)
      .values({
        appId,
        kind: 'app',
        presetMiniAppId: null,
        name: appId,
        url: `cherry-miniapp://${appId}/index.html`,
        status: 'enabled',
        orderKey: 'a0'
      })
      .run()

  it('round-trips a value', () => {
    insertApp(A)
    storageCapability.set(A, { key: 'save', value: 'lvl-3' })
    expect(storageCapability.get(A, { key: 'save' })).toEqual({ value: 'lvl-3' })
  })

  it('returns null for a missing key', () => {
    insertApp(A)
    expect(storageCapability.get(A, { key: 'nope' })).toEqual({ value: null })
  })

  it('isolates apps sharing a key name', () => {
    insertApp(A)
    insertApp(B)
    storageCapability.set(A, { key: 'save', value: 'mine' })
    expect(storageCapability.get(B, { key: 'save' })).toEqual({ value: null })
  })

  it('overwrites rather than duplicating', () => {
    insertApp(A)
    storageCapability.set(A, { key: 'save', value: 'one' })
    storageCapability.set(A, { key: 'save', value: 'two' })
    expect(storageCapability.get(A, { key: 'save' })).toEqual({ value: 'two' })
    expect(storageCapability.usage(A)).toMatchObject({ count: 1 })
  })

  it('deletes a key', () => {
    insertApp(A)
    storageCapability.set(A, { key: 'save', value: 'one' })
    storageCapability.delete(A, { key: 'save' })
    expect(storageCapability.get(A, { key: 'save' })).toEqual({ value: null })
  })

  it('lists its own keys only', () => {
    insertApp(A)
    insertApp(B)
    storageCapability.set(A, { key: 'k1', value: 'x' })
    storageCapability.set(A, { key: 'k2', value: 'x' })
    storageCapability.set(B, { key: 'other', value: 'x' })
    expect(storageCapability.keys(A)).toEqual({ keys: ['k1', 'k2'] })
  })

  it('reports usage against the quota', () => {
    insertApp(A)
    storageCapability.set(A, { key: 'k', value: 'abcde' })
    // Serialized bytes of `{"k":"abcde"}` — keys count too (design §6.2, Task 6 contract).
    expect(storageCapability.usage(A)).toEqual({
      bytes: 13,
      count: 1,
      bytesLimit: MINI_APP_QUOTAS.storage.bytes,
      countLimit: MINI_APP_QUOTAS.storage.count
    })
  })

  it('throws QuotaExceededError past the entry count', () => {
    insertApp(A)
    // Seed below the capability so the write-rate limiter (20/s) cannot mask the capacity check.
    writeStorage(A, Object.fromEntries(Array.from({ length: MINI_APP_QUOTAS.storage.count }, (_, i) => [`k${i}`, 'x'])))
    let err: unknown
    try {
      storageCapability.set(A, { key: 'one-too-many', value: 'x' })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(QuotaExceededError)
    expect(err).not.toBeInstanceOf(RateLimitedError)
  })

  it('rejects a non-string value', () => {
    insertApp(A)
    expect(() => storageCapability.set(A, { key: 'k', value: 42 })).toThrow()
  })

  it('returns cloneable null for unset Object.prototype keys', () => {
    insertApp(A)
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      const result = storageCapability.get(A, { key })
      expect(result).toEqual({ value: null })
      // oxlint-disable-next-line no-restricted-globals -- Verify Electron IPC structured cloning does not throw DataCloneError.
      expect(structuredClone(result)).toEqual({ value: null })
    }
  })

  it('round-trips and deletes Object.prototype keys including __proto__', () => {
    insertApp(A)
    storageCapability.set(A, { key: '__proto__', value: 'proto-val' })
    storageCapability.set(A, { key: 'constructor', value: 'ctor-val' })

    expect(storageCapability.get(A, { key: '__proto__' })).toEqual({ value: 'proto-val' })
    expect(storageCapability.get(A, { key: 'constructor' })).toEqual({ value: 'ctor-val' })
    expect(storageCapability.keys(A)).toEqual({ keys: ['__proto__', 'constructor'] })
    expect(storageCapability.usage(A)).toMatchObject({ count: 2 })

    storageCapability.delete(A, { key: '__proto__' })
    storageCapability.delete(A, { key: 'constructor' })

    expect(storageCapability.get(A, { key: '__proto__' })).toEqual({ value: null })
    expect(storageCapability.get(A, { key: 'constructor' })).toEqual({ value: null })
    expect(storageCapability.keys(A)).toEqual({ keys: [] })
    expect(storageCapability.usage(A)).toMatchObject({ count: 0 })
  })
})

describe('cherry.storage under a live preview', () => {
  const RUNTIME = 'preview-11111111-1111-1111-1111-111111111111'
  let root = ''

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'miniapp-storage-preview-'))
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) =>
      filename ? path.join(root, key, filename) : path.join(root, key)
    )
    vi.mocked(application.getExisting).mockImplementation((name: string) =>
      name === 'MiniAppPreviewService'
        ? ({
            getPreviewByRuntimeId: (id: string) => (id === RUNTIME ? { runtimeId: RUNTIME } : undefined)
          } as unknown as MiniAppPreviewService)
        : undefined
    )
  })

  afterEach(() => {
    clearPreviewStores(RUNTIME)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('round-trips without touching the persistent data directory', () => {
    storageCapability.set(RUNTIME, { key: 'save', value: 'lvl-3' })
    expect(storageCapability.get(RUNTIME, { key: 'save' })).toEqual({ value: 'lvl-3' })
    expect(storageCapability.keys(RUNTIME)).toEqual({ keys: ['save'] })
    // The whole point: nothing under MiniApps/data for a runtime with no installation.
    expect(fs.existsSync(miniAppStorageFile(RUNTIME))).toBe(false)
  })

  it('deletes and reports usage from the temporary backend', () => {
    storageCapability.set(RUNTIME, { key: 'a', value: '1' })
    storageCapability.delete(RUNTIME, { key: 'a' })
    expect(storageCapability.get(RUNTIME, { key: 'a' })).toEqual({ value: null })
    expect(storageCapability.usage(RUNTIME)).toMatchObject({ count: 0 })
  })

  it('is dropped when the preview closes', () => {
    storageCapability.set(RUNTIME, { key: 'save', value: 'lvl-3' })
    clearPreviewStores(RUNTIME)
    expect(readPreviewStorage(RUNTIME)).toEqual({})
    expect(storageCapability.get(RUNTIME, { key: 'save' })).toEqual({ value: null })
  })
})
