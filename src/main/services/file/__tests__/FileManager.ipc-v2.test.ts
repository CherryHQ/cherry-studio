/**
 * File entry IpcApi routes exercised against a real FileManager.
 *
 * Verifies the route schemas reject unsafe renderer input before FileManager
 * writes anything, and that FileManager registers no IPC channel of its own —
 * its renderer surface is exclusively the sender-gated IpcApi routes.
 */

import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { ipcMain } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { fileEntryTable } from '@data/db/schemas/file'
import { BaseService } from '@main/core/lifecycle'
import { fileHandlers } from '@main/ipc/handlers/file'
import { IpcRouter } from '@main/ipc/IpcRouter'
import type { FileEntry } from '@shared/data/types/file'
import { IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { fileRequestSchemas } from '@shared/ipc/schemas/file'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { FileManager } = await import('../FileManager')
const { danglingCache } = await import('../danglingCache')

const getMockService = vi.mocked(application.get).getMockImplementation()!
const router = new IpcRouter(fileRequestSchemas, fileHandlers)
const request = <T>(route: keyof typeof fileRequestSchemas, input: unknown) =>
  router.dispatch(route, input, { senderId: 'w1' }) as Promise<T>

describe('file entry IpcApi routes', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let internalRoot: string
  let fm: InstanceType<typeof FileManager>

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-fm-ipc-v2-'))
    internalRoot = path.join(tmp, 'files-internal')
    await mkdir(internalRoot, { recursive: true })
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.files.data') {
        return filename ? path.join(internalRoot, filename) : internalRoot
      }
      if (key === 'feature.files.intakes') {
        return path.join(tmp, 'intakes', filename ?? '')
      }
      return path.join(tmp, key, filename ?? '')
    })
    BaseService.resetInstances()
    danglingCache.clear()
    vi.mocked(ipcMain.handle).mockClear()
    vi.mocked(ipcMain.on).mockClear()
    fm = new FileManager()
    // `onInit` is `protected` (lifecycle contract); bracket access is the
    // canonical test-only escape hatch to drive the init sequence without
    // requiring a public wrapper just for tests.
    await (fm as unknown as { onInit(): Promise<void> }).onInit()
    vi.mocked(application.get).mockImplementation((name: string) =>
      name === 'FileManager' ? fm : getMockService(name as never)
    )
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('create_internal_entry creates a file from bytes and returns a FileEntry', async () => {
    const result = await request<FileEntry>('file.create_internal_entry', {
      source: 'bytes',
      data: new Uint8Array([104, 101, 108, 108, 111]),
      name: 'hello',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })

    expect(result).toMatchObject({ origin: 'internal', name: 'hello', ext: 'txt', size: 5 })
  })

  it('ensure_external_entry upserts an external entry', async () => {
    const extFile = path.join(tmp, 'external.pdf')
    await writeFile(extFile, '%PDF-1.4')

    const result = await request<FileEntry>('file.ensure_external_entry', {
      externalPath: extFile,
      cleanupPolicy: 'manual'
    })
    expect(result).toMatchObject({ origin: 'external', externalPath: extFile, name: 'external', ext: 'pdf' })

    // Idempotent — second call returns the same entry
    const result2 = await request<FileEntry>('file.ensure_external_entry', {
      externalPath: extFile,
      cleanupPolicy: 'manual'
    })
    expect(result2.id).toBe(result.id)
  })

  it.each([
    ['a path separator', '../etc/passwd'],
    ['a null byte', 'a\0b'],
    ['a whitespace-only name', '   ']
  ])('create_internal_entry rejects bytes.name with %s at the schema boundary', async (_label, name) => {
    await expect(
      request('file.create_internal_entry', {
        source: 'bytes',
        data: new Uint8Array([1]),
        name,
        ext: 'txt',
        cleanupPolicy: 'manual'
      })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })
  })

  it('create_internal_entry rejects malformed url at the schema boundary', async () => {
    await expect(
      request('file.create_internal_entry', { source: 'url', url: 'not-a-url', cleanupPolicy: 'manual' })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })
  })

  it('create_internal_entry rejects renderer-supplied contentHash at the schema boundary', async () => {
    // Every other field is valid, so only the renderer-supplied contentHash can trip the rejection.
    await expect(
      request('file.create_internal_entry', {
        source: 'bytes',
        data: new Uint8Array([1]),
        name: 'payload',
        ext: 'bin',
        cleanupPolicy: 'manual',
        contentHash: 'xxh3-64:deadbeefdeadbeef'
      })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })
    // The rejection must happen at the schema boundary, before any DB row or file is written.
    expect(await dbh.db.select().from(fileEntryTable)).toHaveLength(0)
    expect(await readdir(internalRoot)).toHaveLength(0)
  })

  it('create_internal_entry rejects relative path source at the schema boundary', async () => {
    await expect(
      request('file.create_internal_entry', { source: 'path', path: 'relative/file.txt', cleanupPolicy: 'manual' })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })
  })

  it('ensure_external_entry rejects relative externalPath at the schema boundary', async () => {
    await expect(
      request('file.ensure_external_entry', { externalPath: 'relative.pdf', cleanupPolicy: 'manual' })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })
  })

  it('get_physical_path returns the filesystem path for an internal entry', async () => {
    const entry = await request<FileEntry>('file.create_internal_entry', {
      source: 'bytes',
      data: new Uint8Array([1, 2, 3]),
      name: 'data',
      ext: 'bin',
      cleanupPolicy: 'manual'
    })

    const physicalPath = await request<string>('file.get_physical_path', { id: entry.id })
    expect(physicalPath).toContain(entry.id)
    expect(physicalPath).toContain('bin')
  })

  it('registers no IPC channel of its own, so every renderer call passes the IpcApi sender gate', () => {
    expect(ipcMain.handle).not.toHaveBeenCalled()
    expect(ipcMain.on).not.toHaveBeenCalled()
  })
})
