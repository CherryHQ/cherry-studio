import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { paintingFileRefTable } from '@data/db/schemas/fileRelations'
import { paintingTable } from '@data/db/schemas/painting'
import { translateHistoryService } from '@data/services/TranslateHistoryService'
import { ErrorCode } from '@shared/data/api/errors'
import { type FileEntryId, translateHistorySourceType } from '@shared/data/types/file'
import type { AbsoluteFilePath } from '@shared/types/file'
import { KeyedMutex } from '@shared/utils/async'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

// `@logger` is mocked globally in `tests/main.setup.ts` via the unified
// MockMainLoggerService singleton; warn-call assertions read through its spy.
const mockLoggerWarn = mockMainLoggerService.warn

const { application } = await import('@application')
const { fileEntryService } = await import('@data/services/FileEntryService')
const { fileRefService } = await import('@data/services/FileRefService')
const {
  batchPermanentDeleteFromTrash,
  batchRemoveFromLibrary,
  batchRestore,
  batchTrash,
  permanentDelete,
  permanentDeleteFromTrash,
  removeExternalFromLibrary,
  restore,
  trash
} = await import('../lifecycle')
const { exists } = await import('@main/utils/file')
const { createInternal, ensureExternal } = await import('../create')

import { runPathMutationExclusive } from '../../../pathMutationLock'
import type { FileManagerDeps } from '../../deps'

describe('internal/entry/lifecycle', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let filesDir: string
  let deps: FileManagerDeps

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-fm-lctest-'))
    filesDir = path.join(tmp, 'Files')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(filesDir, { recursive: true })
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.files.data') {
        return filename ? path.join(filesDir, filename) : filesDir
      }
      return filename ? `/mock/${key}/${filename}` : `/mock/${key}`
    })
    deps = {
      fileEntryService,
      fileRefService,
      danglingCache: {
        check: vi.fn(),
        onFsEvent: vi.fn(),
        addEntry: vi.fn(),
        removeEntry: vi.fn(),
        initFromDb: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        onDanglingStateChanged: vi.fn(() => ({ dispose: () => {} })),
        clear: vi.fn()
      },
      versionCache: { get: vi.fn(), set: vi.fn(), invalidate: vi.fn(), clear: vi.fn() },
      contentWriteLock: new KeyedMutex()
    }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tmp, { recursive: true, force: true })
  })

  async function makeInternal(): Promise<FileEntryId> {
    const e = await createInternal(deps, {
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'n',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    return e.id
  }

  async function makeExternal(): Promise<FileEntryId> {
    const file = path.join(tmp, 'ext.txt')
    await writeFile(file, 'x')
    const e = await ensureExternal(deps, { externalPath: file as AbsoluteFilePath, cleanupPolicy: 'manual' })
    return e.id
  }

  async function seedPersistentRef(fileEntryId: FileEntryId): Promise<void> {
    const suffix = fileEntryId.slice(-12)
    const paintingId = `11111111-1111-4111-8111-${suffix}`
    await dbh.db.insert(paintingTable).values({
      id: paintingId,
      providerId: 'provider',
      modelId: null,
      prompt: 'prompt',
      orderKey: paintingId
    })
    await dbh.db.insert(paintingFileRefTable).values({
      id: `22222222-2222-4222-8222-${suffix}`,
      fileEntryId,
      sourceId: paintingId,
      role: 'output'
    })
  }

  describe('trash', () => {
    it('marks an internal entry as trashed', async () => {
      const id = await makeInternal()
      trash(deps, id)
      const entry = fileEntryService.getById(id)
      // deletedAt is an `optional` ms-epoch number on internal entries —
      // present + non-zero when trashed, absent (undefined) when live.
      expect(entry.origin).toBe('internal')
      if (entry.origin === 'internal') {
        expect(typeof entry.deletedAt).toBe('number')
      }
    })

    it('throws when called on an external entry', async () => {
      const id = await makeExternal()
      expect(() => trash(deps, id)).toThrow()
    })

    it('reports an already-trashed internal entry as a batch failure without rewriting its timestamps', async () => {
      const id = await makeInternal()
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000)
      trash(deps, id)
      const firstTrash = fileEntryService.getById(id)

      now.mockReturnValue(1_900_000_001_000)
      const result = batchTrash(deps, [id])
      const afterRetry = fileEntryService.getById(id)

      expect(result).toEqual({ succeeded: [], failed: [{ id, error: expect.any(String) }] })
      expect(firstTrash.origin).toBe('internal')
      expect(afterRetry.origin).toBe('internal')
      expect(afterRetry.updatedAt).toBe(firstTrash.updatedAt)
      if (firstTrash.origin === 'internal' && afterRetry.origin === 'internal') {
        expect(afterRetry.deletedAt).toBe(firstTrash.deletedAt)
      }
    })
  })

  describe('restore', () => {
    it('clears deletedAt on a trashed internal entry', async () => {
      const id = await makeInternal()
      trash(deps, id)
      await restore(deps, id)
      const entry = fileEntryService.getById(id)
      // After restore, deletedAt is absent (undefined) on the BO.
      expect(entry.origin).toBe('internal')
      if (entry.origin === 'internal') {
        expect(entry.deletedAt).toBeUndefined()
      }
    })

    it('throws on an external entry', async () => {
      const id = await makeExternal()
      await expect(restore(deps, id)).rejects.toThrow()
    })

    it('reports an already-restored internal entry as a batch failure without rewriting updatedAt', async () => {
      const id = await makeInternal()
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000)
      trash(deps, id)
      now.mockReturnValue(1_900_000_001_000)
      await restore(deps, id)
      const firstRestore = fileEntryService.getById(id)

      now.mockReturnValue(1_900_000_002_000)
      const result = batchRestore(deps, [id])
      const afterRetry = fileEntryService.getById(id)

      expect(result).toEqual({ succeeded: [], failed: [{ id, error: expect.any(String) }] })
      expect(afterRetry.updatedAt).toBe(firstRestore.updatedAt)
      expect(afterRetry.origin).toBe('internal')
      if (afterRetry.origin === 'internal') expect(afterRetry.deletedAt).toBeUndefined()
    })
  })

  describe('permanentDelete', () => {
    it('removes DB row + unlinks physical for internal entries', async () => {
      const id = await makeInternal()
      const entry = fileEntryService.getById(id)
      const physical = path.join(filesDir, `${id}.${entry.ext}`)
      expect(await exists(physical as AbsoluteFilePath)).toBe(true)
      await permanentDelete(deps, id)
      expect(fileEntryService.findById(id)).toBeNull()
      expect(await exists(physical as AbsoluteFilePath)).toBe(false)
    })

    it('removes DB row but leaves user file untouched for external entries', async () => {
      const id = await makeExternal()
      const entry = fileEntryService.getById(id)
      if (entry.origin !== 'external') throw new Error('expected external entry')
      const userFile = entry.externalPath
      expect(await exists(userFile)).toBe(true)
      await permanentDelete(deps, id)
      expect(fileEntryService.findById(id)).toBeNull()
      expect(await exists(userFile)).toBe(true)
    })

    it('still deletes the row when the internal physical file is missing', async () => {
      const id = await makeInternal()
      const entry = fileEntryService.getById(id)
      const physical = path.join(filesDir, `${id}.${entry.ext}`)
      const { unlink } = await import('node:fs/promises')
      await unlink(physical)
      await permanentDelete(deps, id)
      expect(fileEntryService.findById(id)).toBeNull()
    })

    it('warn-logs a non-ENOENT unlink failure but still removes the DB row (DB-FS convergence)', async () => {
      // Regression guard: lifecycle.ts:48-57 best-effort unlinks the
      // internal physical file after the DB row is gone. ENOENT (file
      // already missing) is the silent-OK case covered by the prior test;
      // any other errno must `warn`-log so an operator sees the orphan
      // blob. To produce a non-ENOENT errno without mocking the fs
      // module (which would also break the makeInternal helper), swap the
      // physical file for a directory at the same path — `unlink` on a
      // directory throws EPERM/EISDIR depending on platform, both of
      // which the lifecycle catch handles identically.
      const id = await makeInternal()
      const entry = fileEntryService.getById(id)
      const physical = path.join(filesDir, `${id}.${entry.ext}`)
      const { unlink, mkdir } = await import('node:fs/promises')
      await unlink(physical)
      await mkdir(physical)
      mockLoggerWarn.mockClear()

      await permanentDelete(deps, id)

      // DB row is gone — DB delete is mandatory regardless of FS outcome.
      expect(fileEntryService.findById(id)).toBeNull()
      const warnCalls = mockLoggerWarn.mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.includes('failed to unlink internal physical file')
      )
      expect(warnCalls).toHaveLength(1)
      expect(warnCalls[0][1]).toEqual({ id, code: expect.stringMatching(/^(EPERM|EISDIR)$/) })
      expect(JSON.stringify(warnCalls)).not.toContain(physical)

      // Manual cleanup of the directory we swapped in.
      const { rmdir } = await import('node:fs/promises')
      await rmdir(physical)
    })
  })

  describe('protected user delete actions', () => {
    it('rejects permanent deletion of an active internal entry and preserves its row and blob', async () => {
      const id = await makeInternal()
      const entry = fileEntryService.getById(id)
      const physical = path.join(filesDir, `${id}.${entry.ext}`)

      await expect(permanentDeleteFromTrash(deps, id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_OPERATION
      })

      expect(fileEntryService.findById(id)).not.toBeNull()
      expect(await exists(physical as AbsoluteFilePath)).toBe(true)
    })

    it('rejects permanent deletion of a referenced trashed internal entry and preserves its row and blob', async () => {
      const id = await makeInternal()
      const entry = fileEntryService.getById(id)
      const physical = path.join(filesDir, `${id}.${entry.ext}`)
      trash(deps, id)
      await seedPersistentRef(id)

      await expect(permanentDeleteFromTrash(deps, id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_OPERATION,
        message: expect.stringMatching(/referenced/i)
      })

      expect(fileEntryService.findById(id)).not.toBeNull()
      expect(await exists(physical as AbsoluteFilePath)).toBe(true)
    })

    it('removes an unreferenced external entry from the library without deleting the user file', async () => {
      const id = await makeExternal()
      const entry = fileEntryService.getById(id)
      if (entry.origin !== 'external') throw new Error('expected external entry')

      vi.spyOn(await import('@main/utils/file'), 'getPathStatus').mockRejectedValue(
        new Error('external path unavailable')
      )
      await removeExternalFromLibrary(deps, id)

      expect(fileEntryService.findById(id)).toBeNull()
      expect(await exists(entry.externalPath)).toBe(true)
    })

    it('rejects removal of a referenced external entry and preserves its row and user file', async () => {
      const id = await makeExternal()
      const entry = fileEntryService.getById(id)
      if (entry.origin !== 'external') throw new Error('expected external entry')
      await seedPersistentRef(id)

      await expect(removeExternalFromLibrary(deps, id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_OPERATION,
        message: expect.stringMatching(/referenced/i)
      })

      expect(fileEntryService.findById(id)).not.toBeNull()
      expect(await exists(entry.externalPath)).toBe(true)
    })

    it.each([
      'missing',
      'present',
      'missing with another reference',
      'missing with a reference added during the probe'
    ] as const)(
      'preserves the translation history and its target when the external source is %s',
      async (sourceState) => {
        const sourceId = await makeExternal()
        const targetId = await makeInternal()
        const source = fileEntryService.getById(sourceId)
        if (source.origin !== 'external') throw new Error('expected external entry')

        const history = fileEntryService.withWriteTx((tx) =>
          translateHistoryService.createFileTx(tx, {
            sourceText: 'original.pdf',
            targetText: 'translated.pdf',
            sourceLanguage: null,
            targetLanguage: null,
            sourceFileEntryId: sourceId,
            targetFileEntryId: targetId
          })
        )
        if (sourceState !== 'present') await rm(source.externalPath)
        if (sourceState === 'missing with another reference') await seedPersistentRef(sourceId)

        const fileUtils = await import('@main/utils/file')
        const probe = vi.spyOn(fileUtils, 'getPathStatus')
        const probeStarted = Promise.withResolvers<void>()
        const probeFinished = Promise.withResolvers<Awaited<ReturnType<typeof fileUtils.getPathStatus>>>()
        if (sourceState === 'missing with a reference added during the probe') {
          probe.mockImplementationOnce(() => {
            probeStarted.resolve()
            return probeFinished.promise
          })
        }

        const removal = batchRemoveFromLibrary(deps, [sourceId])
        if (sourceState === 'missing with a reference added during the probe') {
          let competingWrite: Promise<void> | undefined
          try {
            await probeStarted.promise
            let committed = false
            competingWrite = runPathMutationExclusive(async () => {
              await seedPersistentRef(sourceId)
              committed = true
            })
            await vi.waitFor(() => expect(committed).toBe(true), { timeout: 500 })
          } finally {
            probeFinished.resolve({ ok: false, reason: 'missing' })
            await Promise.all([competingWrite, removal])
          }
        }
        const result = await removal
        const canRemove = sourceState === 'missing'
        if (canRemove) {
          expect(result).toEqual({ succeeded: [sourceId], failed: [] })
          expect(fileEntryService.findById(sourceId)).toBeNull()
        } else {
          expect(result.succeeded).toEqual([])
          expect(result.failed).toEqual([{ id: sourceId, error: expect.stringMatching(/referenced/i) }])
          expect(fileEntryService.getById(sourceId)).toEqual(source)
        }

        expect(await exists(source.externalPath)).toBe(sourceState === 'present')
        expect(translateHistoryService.getById(history.id)).toEqual(history)
        const refs = fileRefService.findBySource({ sourceType: translateHistorySourceType, sourceId: history.id })
        expect(
          refs
            .filter((ref) => ref.sourceType === translateHistorySourceType)
            .map(({ role, fileEntryId }) => [role, fileEntryId])
            .sort()
        ).toEqual(
          canRemove
            ? [['target', targetId]]
            : [
                ['source', sourceId],
                ['target', targetId]
              ]
        )
        expect(await exists(path.join(filesDir, `${targetId}.txt`) as AbsoluteFilePath)).toBe(true)
      }
    )
  })

  describe('batch ops', () => {
    const failures = [
      {
        label: 'unreadable message',
        create: () =>
          Object.defineProperty(new Error('DB failure'), 'message', {
            get() {
              throw new Error('Message unavailable')
            }
          }),
        message: 'Unknown error'
      },
      { label: 'string rejection', create: () => 'DB unavailable', message: 'DB unavailable' }
    ]

    it.each(failures)('commits successful trash updates around a $label', async ({ create, message }) => {
      const first = await makeInternal()
      const middle = await makeInternal()
      const last = await makeInternal()
      const failure = create()
      const getByIdTx = fileEntryService.getByIdTx.bind(fileEntryService)
      const lookup = vi.spyOn(fileEntryService, 'getByIdTx').mockImplementation((tx, id) => {
        if (id === middle) throw failure

        return getByIdTx(tx, id)
      })

      const result = batchTrash(deps, [first, middle, last])
      lookup.mockRestore()

      expect(result).toEqual({ succeeded: [first, last], failed: [{ id: middle, error: message }] })
      expect(fileEntryService.getById(first)).toMatchObject({ deletedAt: expect.any(Number) })
      expect(fileEntryService.getById(middle)).not.toHaveProperty('deletedAt')
      expect(fileEntryService.getById(last)).toMatchObject({ deletedAt: expect.any(Number) })
    })

    it.each(failures)('deletes later entries after reporting a $label', async ({ create, message }) => {
      const first = await makeInternal()
      const middle = await makeInternal()
      const last = await makeInternal()

      for (const id of [first, middle, last]) trash(deps, id)
      const failure = create()
      const getByIdTx = fileEntryService.getByIdTx.bind(fileEntryService)
      vi.spyOn(fileEntryService, 'getByIdTx').mockImplementation((tx, id) => {
        if (id === middle) throw failure

        return getByIdTx(tx, id)
      })

      const result = await batchPermanentDeleteFromTrash(deps, [first, middle, last])

      expect(result).toEqual({ succeeded: [first, last], failed: [{ id: middle, error: message }] })
      expect(fileEntryService.findById(first)).toBeNull()
      expect(fileEntryService.findById(middle)).not.toBeNull()
      expect(fileEntryService.findById(last)).toBeNull()
      expect(await exists(path.join(filesDir, `${first}.txt`) as AbsoluteFilePath)).toBe(false)
      expect(await exists(path.join(filesDir, `${middle}.txt`) as AbsoluteFilePath)).toBe(true)
      expect(await exists(path.join(filesDir, `${last}.txt`) as AbsoluteFilePath)).toBe(false)
    })

    it('batchTrash partitions internal-success / external-failure', async () => {
      const internal = await makeInternal()
      const external = await makeExternal()
      const result = batchTrash(deps, [internal, external])
      expect(result.succeeded).toEqual([internal])
      expect(result.failed).toHaveLength(1)
      expect(result.failed[0].id).toBe(external)
    })

    it('batchRestore restores trashed internals and fails on externals', async () => {
      const internal = await makeInternal()
      trash(deps, internal)
      const external = await makeExternal()
      const result = batchRestore(deps, [internal, external])
      expect(result.succeeded).toEqual([internal])
      expect(result.failed).toHaveLength(1)
    })

    it('protected delete batches partition successes and invalid-origin failures', async () => {
      const internal = await makeInternal()
      trash(deps, internal)
      const external = await makeExternal()

      const trashResult = await batchPermanentDeleteFromTrash(deps, [internal, external])
      expect(trashResult.succeeded).toEqual([internal])
      expect(trashResult.failed).toEqual([{ id: external, error: expect.stringMatching(/invalid operation/i) }])

      const activeInternal = await makeInternal()
      const libraryResult = await batchRemoveFromLibrary(deps, [external, activeInternal])
      expect(libraryResult.succeeded).toEqual([external])
      expect(libraryResult.failed).toEqual([{ id: activeInternal, error: expect.stringMatching(/invalid operation/i) }])
    })
  })
})
