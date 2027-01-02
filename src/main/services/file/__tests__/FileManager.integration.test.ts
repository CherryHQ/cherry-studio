import '@data/services/TopicService'
import { mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase, rootRow } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { BaseService } from '@main/core/lifecycle'
import * as fileUtils from '@main/utils/file'
import { type FileEntryId } from '@shared/data/types/file'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const electronMocks = vi.hoisted(() => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn()
  },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn()
  }
}))

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))

vi.mock('electron', () => electronMocks)
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

// Both sweep branches consult hasPendingRestore before doing anything;
// default false so every pre-existing scenario runs unguarded.
const hasPendingRestoreMock = vi.fn((): boolean => false)
vi.mock('@data/db/restore/restoreJournal', () => ({
  hasPendingRestore: () => hasPendingRestoreMock()
}))

const { FileManager } = await import('../FileManager')
const { danglingCache } = await import('../danglingCache')
const { fileEntryService } = await import('@data/services/FileEntryService')
const { messageService } = await import('@data/services/MessageService')
const { agentSessionMessageService } = await import('@data/services/AgentSessionMessageService')

describe('FileManager (integration)', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let internalRoot: string
  let fm: InstanceType<typeof FileManager>

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    MockMainCacheServiceUtils.resetMocks()
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-fm-int-'))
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
    electronMocks.ipcMain.handle.mockReset()
    electronMocks.ipcMain.removeHandler.mockReset()
    electronMocks.shell.openPath.mockReset()
    electronMocks.shell.openPath.mockResolvedValue('')
    electronMocks.shell.showItemInFolder.mockReset()
    BaseService.resetInstances()
    danglingCache.clear()
    hasPendingRestoreMock.mockReturnValue(false)
    notifyDataApiDataChangeMock.mockClear()
    const jobManager = application.get('JobManager')
    vi.mocked(jobManager.registerHandler).mockReset()
    vi.mocked(jobManager.enqueue)
      .mockReset()
      .mockReturnValue({ id: 'mock-job-id', snapshot: {} as never, finished: Promise.resolve({} as never) })
    mockMainLoggerService.warn.mockClear()
    fm = new FileManager()
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('enqueues one startup backfill only when internal hashes are pending', async () => {
    const countSpy = vi.spyOn(fileEntryService, 'countInternalMissingContentHash')
    countSpy.mockReturnValueOnce(0)
    ;(fm as unknown as { onAllReady: () => void }).onAllReady()
    expect(application.get('JobManager').enqueue).not.toHaveBeenCalled()

    countSpy.mockReturnValueOnce(2)
    ;(fm as unknown as { onAllReady: () => void }).onAllReady()
    expect(application.get('JobManager').enqueue).toHaveBeenCalledOnce()
    expect(application.get('JobManager').enqueue).toHaveBeenCalledWith(
      'file.contenthash-backfill',
      {},
      {
        idempotencyKey: 'file.contenthash-backfill'
      }
    )
  })

  it('does not reject readiness when the startup backfill enqueue fails', async () => {
    vi.spyOn(fileEntryService, 'countInternalMissingContentHash').mockReturnValueOnce(1)
    vi.mocked(application.get('JobManager').enqueue).mockImplementationOnce(() => {
      throw new Error('enqueue failed')
    })

    expect(() => (fm as unknown as { onAllReady: () => void }).onAllReady()).not.toThrow()
  })

  it('INT-1: end-to-end internal entry read', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff01' as FileEntryId
    const physicalPath = path.join(internalRoot, `${id}.txt`)
    await writeFile(physicalPath, 'internal-payload', 'utf-8')

    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'internal',
      name: 'note',
      ext: 'txt',
      size: 'internal-payload'.length,
      externalPath: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    const entry = await fm.getById(id)
    expect(entry.id).toBe(id)
    expect(entry.origin).toBe('internal')

    const result = await fm.read(id)
    expect(result.content).toBe('internal-payload')
    expect(result.mime).toBe('text/plain')
    expect(result.version.size).toBe('internal-payload'.length)

    const meta = await fm.getMetadata(id)
    expect(meta.kind).toBe('file')
    expect(meta.size).toBe('internal-payload'.length)

    const url = fm.getUrl(id)
    expect(url).toMatch(/^file:\/\//)
    expect(url).toContain(encodeURIComponent(`${id}.txt`).replace(/%2F/g, '/'))
  })

  it('INT-2: external entry canonicalization end-to-end (case-sensitive byte match)', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff02' as FileEntryId
    const file = path.join(tmp, 'doc.pdf')
    await writeFile(file, '%PDF-1.4')

    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'external',
      name: 'doc',
      ext: 'pdf',
      size: null,
      externalPath: file,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    // Canonical lookup
    const found = await fm.findByExternalPath(AbsoluteFilePathSchema.parse(`${file}/`)) // trailing slash → canonicalize strips
    expect(found?.id).toBe(id)

    // Byte-faithful lookup: canonicalization does NOT Unicode-normalize, so an
    // NFD synthesis of this ASCII path is byte-identical and matches the stored
    // (byte-faithful) row exactly.
    const nfdFile = file.normalize('NFD')
    const foundNfc = await fm.findByExternalPath(AbsoluteFilePathSchema.parse(nfdFile))
    expect(foundNfc?.id).toBe(id)

    // Content hash works for external entries
    const hash = await fm.getContentHash(id)
    expect(hash).toMatch(/^xxh3-64:[0-9a-f]{16}$/)
  })

  it('INT-3: missing-file ENOENT propagates from read', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff03' as FileEntryId
    const file = path.join(tmp, 'gone.txt')

    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'external',
      name: 'gone',
      ext: 'txt',
      size: null,
      externalPath: file,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    await expect(fm.read(id)).rejects.toThrow(/ENOENT/)
  })

  // Every external-touching read path (read / hash / getMetadata / getVersion)
  // must report a missing physical file into DanglingCache so any subsequent
  // UI query sees the file as dangling without waiting for a fresh stat. The
  // four cases match the call sites wrapped by `observeExternalAccess`.
  //
  // Each case seeds an independent (id, externalPath) row to keep tests
  // hermetic — running them as it.each on a shared id with mid-loop deletes
  // makes failure attribution painful when the assertion regresses.
  async function seedMissingExternal(id: FileEntryId, basename: string): Promise<string> {
    const file = path.join(tmp, basename)
    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'external',
      name: basename.replace(/\.[^.]+$/, ''),
      ext: 'txt',
      size: null,
      externalPath: file,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })
    danglingCache.addEntry(id, file as never)
    return file
  }

  it('INT-3a: read on missing external file flips DanglingCache to "missing"', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff31' as FileEntryId
    await seedMissingExternal(id, 'flip-read.txt')
    await expect(fm.read(id)).rejects.toThrow(/ENOENT/)
    expect(await fm.getDanglingState({ id })).toBe('missing')
  })

  it('INT-3b: getContentHash on missing external file flips DanglingCache to "missing"', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff32' as FileEntryId
    await seedMissingExternal(id, 'flip-hash.txt')
    await expect(fm.getContentHash(id)).rejects.toThrow(/ENOENT/)
    expect(await fm.getDanglingState({ id })).toBe('missing')
  })

  it('INT-3c: getMetadata on missing external file flips DanglingCache to "missing"', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff33' as FileEntryId
    await seedMissingExternal(id, 'flip-meta.txt')
    await expect(fm.getMetadata(id)).rejects.toThrow(/ENOENT/)
    expect(await fm.getDanglingState({ id })).toBe('missing')
  })

  it('INT-3d: getVersion on missing external file flips DanglingCache to "missing"', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff34' as FileEntryId
    await seedMissingExternal(id, 'flip-version.txt')
    await expect(fm.getVersion(id)).rejects.toThrow(/ENOENT/)
    expect(await fm.getDanglingState({ id })).toBe('missing')
  })

  it('INT-3e: createReadStream on missing external file flips DanglingCache to "missing"', async () => {
    // createReadStream surfaces ENOENT asynchronously through the stream's
    // 'error' event rather than via the returned promise, so the
    // observeExternalAccess wrapper used by the other read paths doesn't
    // apply directly — the FileManager must attach a stream-level error
    // listener that mirrors the same "external + ENOENT → 'missing'"
    // semantics. Without that listener subsequent UI queries on the entry
    // stay at 'unknown' / 'present' until something else triggers a re-stat.
    //
    // Pre-commit 'present' to the cache so a missing stream-error listener
    // is observable: cache.check would otherwise fall back to a fresh stat
    // and return 'missing' on its own (masking the regression). With cache
    // pinned to 'present', only the listener path can flip it to 'missing'.
    const id = '019606a0-0000-7000-8000-00000000ff35' as FileEntryId
    const file = await seedMissingExternal(id, 'flip-stream.txt')
    danglingCache.onFsEvent(file as never, 'present', 'ops')
    expect(await fm.getDanglingState({ id })).toBe('present')

    const stream = await fm.createReadStream(id)
    await expect(
      new Promise((resolve, reject) => {
        stream.once('error', reject)
        stream.once('end', resolve)
        stream.resume()
      })
    ).rejects.toThrow(/ENOENT/)
    expect(await fm.getDanglingState({ id })).toBe('missing')
  })

  it('INT-3f: open blocks dangerous file types before invoking the OS default app', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff36' as FileEntryId
    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'internal',
      name: 'payload',
      ext: 'sh',
      size: 1,
      externalPath: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    await expect(fm.open(id)).rejects.toMatchObject({ code: fileErrorCodes.OPEN_BLOCKED_UNSAFE_TYPE })
    expect(electronMocks.shell.openPath).not.toHaveBeenCalled()
  })

  it.each([
    ['trailing space', 'report.exe ', 'report'],
    ['trailing dot', 'payload.exe.', 'payload']
  ])(
    'INT-3f.%s: external entry creation normalizes the effective dangerous extension before open',
    async (_label, fileName, expectedName) => {
      const file = path.join(tmp, fileName)
      await writeFile(file, 'payload')

      const entry = await fm.ensureExternalEntry({ externalPath: file as never, cleanupPolicy: 'manual' })
      expect(entry.name).toBe(expectedName)
      expect(entry.ext).toBe('exe')

      await expect(fm.open(entry.id)).rejects.toMatchObject({ code: fileErrorCodes.OPEN_BLOCKED_UNSAFE_TYPE })
      expect(electronMocks.shell.openPath).not.toHaveBeenCalled()
    }
  )

  it.each([{ channel: 'file.open' } as const, undefined])(
    'INT-3g: open preserves path and context %j',
    async (context) => {
      const id = '019606a0-0000-7000-8000-00000000ff37' as FileEntryId
      const now = Date.now()
      await dbh.db.insert(fileEntryTable).values({
        id,
        origin: 'internal',
        name: 'doc',
        ext: 'pdf',
        size: 1,
        externalPath: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      })

      await writeFile(path.join(internalRoot, `${id}.pdf`), 'doc')

      mockMainLoggerService.info.mockClear()
      await fm.open(id, context)
      expect(electronMocks.shell.openPath).toHaveBeenCalledExactlyOnceWith(path.join(internalRoot, `${id}.pdf`))
      expect(mockMainLoggerService.info).toHaveBeenCalledExactlyOnceWith('Default-app open handoff completed', {
        path: path.join(internalRoot, `${id}.pdf`),
        extension: 'pdf',
        platform: process.platform,
        channel: context?.channel ?? 'unknown',
        targetKind: 'system_default',
        targetApplication: 'unknown',
        outcome: 'accepted',
        durationMs: expect.any(Number)
      })
    }
  )

  it('INT-3h: open refuses an entry whose file is gone instead of handing it to the OS', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff38' as FileEntryId
    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'internal',
      name: 'ghost',
      ext: 'png',
      size: 1,
      externalPath: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    // On Linux an unresolvable path kills the child Electron forks inside `shell.openPath`.
    await expect(fm.open(id)).rejects.toMatchObject({ code: fileErrorCodes.OPEN_TARGET_UNAVAILABLE })
    expect(electronMocks.shell.openPath).not.toHaveBeenCalled()
  })

  it('INT-3i: showInFolder refuses an entry whose file is gone instead of calling shell.showItemInFolder', async () => {
    const id = '019606a0-0000-7000-8000-00000000ff39' as FileEntryId
    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'internal',
      name: 'ghost-reveal',
      ext: 'md',
      size: 1,
      externalPath: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    await expect(fm.showInFolder(id)).rejects.toMatchObject({
      code: fileErrorCodes.OPEN_TARGET_UNAVAILABLE,
      data: { reason: 'missing' }
    })
    expect(electronMocks.shell.showItemInFolder).not.toHaveBeenCalled()
  })

  it('INT-3j: showInFolder reveals an existing entry in the OS file manager', async () => {
    const created = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([0x61]),
      name: 'script',
      ext: 'cmd',
      cleanupPolicy: 'manual'
    })

    await fm.showInFolder(created.id)
    expect(electronMocks.shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(
      path.join(internalRoot, `${created.id}.cmd`)
    )
  })

  it('INT-4: write path round-trip — create internal, write, read, trash, restore, permanentDelete', async () => {
    const created = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([0x01, 0x02]),
      name: 'note',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    expect(created.origin).toBe('internal')
    if (created.origin !== 'internal') throw new Error('expected internal entry')
    expect(created.size).toBe(2)

    const v = await fm.write(created.id, new Uint8Array([0xaa, 0xbb, 0xcc]))
    expect(v.size).toBe(3)

    const read = await fm.read(created.id, { encoding: 'binary' })
    expect(Array.from(read.content)).toEqual([0xaa, 0xbb, 0xcc])

    notifyDataApiDataChangeMock.mockClear()
    await fm.trash(created.id)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/files/entries', kind: 'membership', entityIds: [created.id] },
      { endpoint: '/files/entries/:id', entityIds: [created.id] }
    ])
    const trashed = await fm.getById(created.id)
    if (trashed.origin === 'internal') {
      expect(typeof trashed.deletedAt).toBe('number')
    }

    notifyDataApiDataChangeMock.mockClear()
    const restored = await fm.restore(created.id)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/files/entries', kind: 'membership', entityIds: [created.id] },
      { endpoint: '/files/entries/:id', entityIds: [created.id] }
    ])
    if (restored.origin === 'internal') {
      expect(restored.deletedAt).toBeUndefined()
    }

    notifyDataApiDataChangeMock.mockClear()
    await fm.permanentDelete(created.id)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/files/entries', kind: 'membership', entityIds: [created.id] },
      { endpoint: '/files/entries/:id', entityIds: [created.id] }
    ])
    await expect(fm.getById(created.id)).rejects.toThrow(/not found/i)
  })

  it('publishes batch lifecycle changes only for successful entries', async () => {
    const first = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([0x01]),
      name: 'first',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    const second = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([0x02]),
      name: 'second',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    const missing = '019606a0-0000-7000-8000-00000000ffff' as FileEntryId
    const ids = [first.id, missing, second.id]

    notifyDataApiDataChangeMock.mockClear()
    expect(await fm.batchTrash(ids)).toMatchObject({ succeeded: [first.id, second.id] })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/files/entries', kind: 'membership', entityIds: [first.id, second.id] },
      { endpoint: '/files/entries/:id', entityIds: [first.id, second.id] }
    ])

    notifyDataApiDataChangeMock.mockClear()
    expect(await fm.batchRestore(ids)).toMatchObject({ succeeded: [first.id, second.id] })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/files/entries', kind: 'membership', entityIds: [first.id, second.id] },
      { endpoint: '/files/entries/:id', entityIds: [first.id, second.id] }
    ])

    notifyDataApiDataChangeMock.mockClear()
    await fm.batchTrash([first.id, second.id])
    notifyDataApiDataChangeMock.mockClear()
    expect(await fm.batchPermanentDeleteFromTrash(ids)).toMatchObject({ succeeded: [first.id, second.id] })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/files/entries', kind: 'membership', entityIds: [first.id, second.id] },
      { endpoint: '/files/entries/:id', entityIds: [first.id, second.id] }
    ])
  })

  it.each([false, true])(
    'reconciles agent-session display parts without mutating native input: %s',
    async (nativeBound) => {
      const entry = await fm.createInternalEntry({
        source: 'bytes',
        data: new Uint8Array([0x01]),
        name: 'note',
        ext: 'txt',
        cleanupPolicy: 'manual'
      })
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: 'workspace-detach', name: 'W', path: '/tmp/workspace-detach', type: 'user', orderKey: 'a0' })
        .run()
      dbh.db
        .insert(agentSessionTable)
        .values({
          id: 'session-detach',
          workspaceId: 'workspace-detach',
          name: 'S',
          orderKey: 'a0',
          createdAt: 0,
          lastActivityAt: 0,
          updatedAt: 0
        })
        .run()
      agentSessionMessageService.saveMessage({
        sessionId: 'session-detach',
        message: {
          id: '019606a0-0000-7000-8000-00000000dd01',
          role: 'user',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: 'see attachment' },
              {
                type: 'file',
                mediaType: 'text/plain',
                url: 'file:///files/note.txt',
                providerMetadata: { cherry: { fileEntryId: entry.id } }
              }
            ]
          }
        }
      })

      if (nativeBound) {
        dbh.db
          .insert(agentSessionContextTable)
          .values({
            id: 'ctx-1',
            sessionId: 'session-detach',
            runtimeKind: 'claude-code' as const,
            nativeThreadId: 'thread-1',
            status: 'active' as const
          })
          .run()
        dbh.db
          .update(agentSessionMessageTable)
          .set({ inputContextId: 'ctx-1' })
          .where(eq(agentSessionMessageTable.id, '019606a0-0000-7000-8000-00000000dd01'))
          .run()
      }
      await fm.batchTrash([entry.id])
      expect(await fm.batchPermanentDeleteFromTrash([entry.id], { detachReferences: true })).toMatchObject({
        succeeded: [entry.id]
      })

      const row = dbh.db
        .select({ data: agentSessionMessageTable.data, inputContextId: agentSessionMessageTable.inputContextId })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, '019606a0-0000-7000-8000-00000000dd01'))
        .get()
      expect(
        agentSessionMessageService.getSessionMessage('session-detach', '019606a0-0000-7000-8000-00000000dd01').data
          .parts
      ).toEqual([{ type: 'text', text: 'see attachment' }])
      if (nativeBound) {
        expect(row?.inputContextId).toBe('ctx-1')
      }
      expect(
        agentSessionMessageService
          .getStoredMessageParts('session-detach', '019606a0-0000-7000-8000-00000000dd01')
          .map(({ payload }) => payload)
      ).toHaveLength(nativeBound ? 2 : 1)
    }
  )

  it('reconciles ordinary chat attachments and leaves unrelated files intact', async () => {
    const removed = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([1]),
      name: 'removed',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    const retained = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([2]),
      name: 'retained',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    dbh.db.insert(topicTable).values({ id: 'chat-detach', name: 'Chat', orderKey: 'a0' }).run()
    dbh.db.insert(messageTable).values(rootRow('chat-detach')).run()
    const message = messageService.create('chat-detach', {
      role: 'user',
      status: 'success',
      data: {
        parts: [
          { type: 'text', text: 'keep text' },
          ...[removed, retained].map((entry) => ({
            type: 'file' as const,
            mediaType: 'text/plain',
            url: 'file:///files/' + entry.name,
            providerMetadata: { cherry: { fileEntryId: entry.id } }
          }))
        ]
      }
    })
    await fm.batchTrash([removed.id])
    expect(await fm.batchPermanentDeleteFromTrash([removed.id], { detachReferences: true })).toMatchObject({
      succeeded: [removed.id]
    })
    expect(messageService.getById(message.id).data.parts).toEqual([message.data.parts![0], message.data.parts![2]])
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'projection',
        routeParams: { topicId: 'chat-detach' },
        entityIds: [message.id]
      }
    ])
    expect(await fm.getById(retained.id)).toBeDefined()
  })

  it('does not fail a permanent delete when message reconciliation throws', async () => {
    const entry = await fm.createInternalEntry({
      source: 'bytes',
      data: new Uint8Array([0x02]),
      name: 'note',
      ext: 'txt',
      cleanupPolicy: 'manual'
    })
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace-detach', name: 'W', path: '/tmp/workspace-detach', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session-detach',
        workspaceId: 'workspace-detach',
        name: 'S',
        orderKey: 'a0',
        createdAt: 0,
        lastActivityAt: 0,
        updatedAt: 0
      })
      .run()
    agentSessionMessageService.saveMessage({
      sessionId: 'session-detach',
      message: {
        id: '019606a0-0000-7000-8000-00000000dd01',
        role: 'user',
        status: 'success',
        data: {
          parts: [
            {
              type: 'file',
              mediaType: 'text/plain',
              url: 'file:///files/note.txt',
              providerMetadata: { cherry: { fileEntryId: entry.id } }
            }
          ]
        }
      }
    })
    vi.spyOn(agentSessionMessageService, 'detachFileEntryParts').mockImplementationOnce(() => {
      throw new Error('reconcile failed')
    })

    await fm.batchTrash([entry.id])
    expect(await fm.batchPermanentDeleteFromTrash([entry.id], { detachReferences: true })).toMatchObject({
      succeeded: [entry.id]
    })
    await expect(fm.getById(entry.id)).rejects.toThrow(/not found/i)
  })

  it('INT-5: trash on external entry is rejected without mutating the row', async () => {
    const file = path.join(tmp, 'ext.txt')
    await writeFile(file, 'x')
    const e = await fm.ensureExternalEntry({ externalPath: file as never, cleanupPolicy: 'manual' })
    await expect(fm.trash(e.id)).rejects.toThrow()
    // External BOs have no `deletedAt` field, so the rejected trash attempt
    // must leave the origin and projection unchanged.
    const refreshed = await fm.getById(e.id)
    expect(refreshed.origin).toBe('external')
    expect(refreshed).not.toHaveProperty('deletedAt')
  })

  it('INT-6: permanentDelete on external leaves user file untouched', async () => {
    const file = path.join(tmp, 'ext-keep.txt')
    await writeFile(file, 'preserve me')
    const e = await fm.ensureExternalEntry({ externalPath: file as never, cleanupPolicy: 'manual' })
    await fm.permanentDelete(e.id)
    await expect(fm.getById(e.id)).rejects.toThrow(/not found/i)
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(file, 'utf-8')).toBe('preserve me')
  })

  it('INT-6a: batchRemoveFromLibrary removes the row and leaves the user file untouched', async () => {
    const file = path.join(tmp, 'library-remove-keep.txt')
    await writeFile(file, 'preserve me')
    const entry = await fm.ensureExternalEntry({ externalPath: file as never, cleanupPolicy: 'manual' })

    expect(await fm.batchRemoveFromLibrary([entry.id])).toEqual({ succeeded: [entry.id], failed: [] })
    await expect(fm.getById(entry.id)).rejects.toThrow(/not found/i)
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(file, 'utf-8')).toBe('preserve me')
  })

  it('INT-7: getDanglingState — internal "present", external "missing" after unlink', async () => {
    const internalId = '019606a0-0000-7000-8000-00000000ff10' as FileEntryId
    const internalPhysical = path.join(internalRoot, `${internalId}.txt`)
    await writeFile(internalPhysical, 'inner')
    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id: internalId,
      origin: 'internal',
      name: 'inner',
      ext: 'txt',
      size: 5,
      externalPath: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })
    expect(await fm.getDanglingState({ id: internalId })).toBe('present')

    const externalFile = path.join(tmp, 'will-go.txt')
    await writeFile(externalFile, 'will-go')
    const ext = await fm.ensureExternalEntry({ externalPath: externalFile as never, cleanupPolicy: 'manual' })
    expect(await fm.getDanglingState({ id: ext.id })).toBe('present')

    const { rm: rmFile } = await import('node:fs/promises')
    await rmFile(externalFile)
    danglingCache.onFsEvent(externalFile as never, 'missing', 'ops')
    expect(await fm.getDanglingState({ id: ext.id })).toBe('missing')
  })

  it('INT-10: onInit seeds DanglingCache from DB so subsequent unlink events reach external entries', async () => {
    const file = path.join(tmp, 'preexisting.txt')
    await writeFile(file, 'p')
    // Pre-insert the external entry directly via DB (simulates a prior session).
    const id = '019606a0-0000-7000-8000-00000000ff20' as FileEntryId
    await dbh.db.insert(fileEntryTable).values({
      id,
      origin: 'external',
      name: 'preexisting',
      ext: 'txt',
      size: null,
      externalPath: file,
      deletedAt: null,
      createdAt: 0,
      updatedAt: 0
    })
    // The cache is empty (cleared in beforeEach). Simulate boot by invoking
    // the lifecycle init path the container would normally drive.
    await fm._doInit()
    // After initFromDb, an onFsEvent for the indexed path must reach the entry
    // and flip cache → 'missing' (cache hit, no cold stat needed).
    danglingCache.onFsEvent(file as never, 'missing', 'watcher')
    expect(await fm.getDanglingState({ id })).toBe('missing')
  })

  it('INT-9: subscribeDangling delivers transitions for the subscribed external entry', async () => {
    const file = path.join(tmp, 'sub.txt')
    await writeFile(file, 'sub')
    const e = await fm.ensureExternalEntry({ externalPath: file as never, cleanupPolicy: 'manual' })
    // After ensureExternalEntry the cache holds 'present' (source='ops').
    // A 'missing' observation is a genuine transition → listener fires.
    const seen: string[] = []
    const dispose = fm.subscribeDangling({ id: e.id }, (state) => seen.push(state))
    danglingCache.onFsEvent(file as never, 'missing', 'ops')
    expect(seen).toEqual(['missing'])
    dispose()
    danglingCache.onFsEvent(file as never, 'present', 'ops')
    expect(seen).toEqual(['missing']) // unsubscribed
  })

  it('INT-11: runSweep removes orphan UUID files (FS sweep branch)', async () => {
    const orphanId = '019606a0-0000-7000-8000-00000000ff30'
    const orphanPath = path.join(internalRoot, `${orphanId}.txt`)
    await writeFile(orphanPath, 'o')
    const ancient = (Date.now() - 10 * 60 * 1000) / 1000
    const { utimes } = await import('node:fs/promises')
    await utimes(orphanPath, ancient, ancient)

    await fm._doInit()
    await fm.runSweep()

    const { stat } = await import('node:fs/promises')
    await expect(stat(orphanPath)).rejects.toThrow(/ENOENT/)
  })

  it('INT-12: runSweep reports orphan entries (DB sweep branch)', async () => {
    const orphanEntryId = '019606a0-0000-7000-8000-00000000ff32' as FileEntryId
    const now = Date.now()
    await dbh.db.insert(fileEntryTable).values({
      id: orphanEntryId,
      origin: 'internal',
      name: 'orphan-entry',
      ext: 'txt',
      size: 1,
      externalPath: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now
    })

    const report = await fm.runSweep()

    expect(report.outcome).toBe('completed')
    expect(report.orphanEntriesByOrigin.internal ?? 0).toBeGreaterThanOrEqual(1)
    // lastRunAt is the sweep start time captured server-side.
    expect(typeof report.lastRunAt).toBe('number')
  })

  it('retains volume limits for default sweeps while allowing cache cleanup to bypass them', async () => {
    const orphanPaths = Array.from({ length: 25 }, (_, i) =>
      path.join(internalRoot, `019606a0-0000-7000-8000-${String(i + 400).padStart(12, '0')}.txt`)
    )
    const ancient = (Date.now() - 10 * 60 * 1000) / 1000
    for (const orphanPath of orphanPaths) {
      await writeFile(orphanPath, 'orphan')
      await utimes(orphanPath, ancient, ancient)
    }

    expect(await fm.inspectOrphanFiles()).toMatchObject({ outcome: 'aborted', abortReason: 'count-fraction' })
    expect(await fm.cleanupOrphanFiles()).toMatchObject({ outcome: 'aborted', actualDeleteCount: 0 })
    expect(await fm.runSweep()).toMatchObject({
      outcome: 'partial',
      fsSweepIssue: expect.stringContaining('count-fraction')
    })

    const preview = await fm.inspectOrphanFiles({ bypassSafetyThreshold: true })
    expect(preview).toMatchObject({
      outcome: 'completed',
      plannedDeleteCount: 25,
      plannedDeleteBytes: 150,
      actualDeleteCount: 0
    })
    for (const orphanPath of orphanPaths) {
      expect(await readFile(orphanPath, 'utf8')).toBe('orphan')
    }

    const cleanup = await fm.cleanupOrphanFiles({ bypassSafetyThreshold: true })
    expect(cleanup).toMatchObject({ outcome: 'completed', actualDeleteCount: 25, actualDeleteBytes: 150 })
    for (const orphanPath of orphanPaths) {
      await expect(stat(orphanPath)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it.each(['active', 'trashed'] as const)(
    'keeps %s imported blobs whose extension looks like tmp residue',
    async (state) => {
      const ext = 'tmp-22222222-2222-4222-8222-aaaaaaaaaaaa'
      const sourcePath = path.join(tmp, `keep.${ext}`)
      await writeFile(sourcePath, 'retained payload')
      const entry = await fm.createInternalEntry({
        source: 'path',
        path: AbsoluteFilePathSchema.parse(sourcePath),
        cleanupPolicy: 'manual'
      })
      expect(entry.ext).toBe(ext)
      if (state === 'trashed') await fm.trash(entry.id)
      const retainedEntry = fileEntryService.getById(entry.id)
      const physicalPath = fm.getPhysicalPath(entry.id)
      const residuePath = `${physicalPath}.tmp-33333333-3333-4333-8333-bbbbbbbbbbbb`
      await writeFile(residuePath, 'abandoned write')
      const ancient = (Date.now() - 10 * 60 * 1000) / 1000
      await utimes(physicalPath, ancient, ancient)
      await utimes(residuePath, ancient, ancient)

      const preview = await fm.inspectOrphanFiles()
      expect(preview).toMatchObject({ outcome: 'completed', plannedDeleteCount: 1, actualDeleteCount: 0 })
      const report = await fm.runSweep()

      expect(report.outcome).toBe('completed')
      expect(await readFile(physicalPath, 'utf8')).toBe('retained payload')
      expect(fileEntryService.getById(entry.id)).toEqual(retainedEntry)
      await expect(stat(residuePath)).rejects.toThrow(/ENOENT/)
    }
  )

  it('INT-14a: a runDbSweep collapse propagates through to runSweep outcome="failed"', async () => {
    // Drive `runDbSweep` into its inner `'failed'` branch by spying on
    // `scanOrphanEntries`'s downstream `findManualUnreferenced` call to throw.
    // Verifies the end-to-end propagation: runDbSweep → `'failed'` report
    // → `runSweep` returns the `'failed'` variant.
    const spy = vi.spyOn(fm['deps'].fileEntryService, 'findManualUnreferenced').mockImplementationOnce(() => {
      throw new Error('db conn lost mid-sweep')
    })

    const report = await fm.runSweep()

    expect(report.outcome).toBe('failed')
    if (report.outcome === 'failed') {
      expect(report.errorMessage).toMatch(/db conn lost mid-sweep/)
    }
    expect(typeof report.lastRunAt).toBe('number')
    spy.mockRestore()
  })

  it('INT-14b: an FS sweep collapse degrades runSweep umbrella to "partial" (does not bleed into "failed")', async () => {
    // `listAllIds` is the FS sweep's first dependency call; `runDbSweep` uses
    // `findManualUnreferenced`, so spying on `listAllIds` isolates the failure to
    // the FS side and the DB sweep stays on its happy `'completed'` path.
    // Without the umbrella merge, the cleanup UI would see `outcome:
    // 'completed'` over an EACCES — the regression flagged in
    // PR #15067 thread PRRT_kwDOL_2xws6EeQI5.
    const spy = vi.spyOn(fm['deps'].fileEntryService, 'listAllIds').mockImplementationOnce(() => {
      throw new Error('EACCES on Files dir')
    })

    const report = await fm.runSweep()

    expect(report.outcome).toBe('partial')
    if (report.outcome === 'partial') {
      // DB sweep was clean; partial outcome is FS-driven.
      expect(report.errorsByType).toEqual({})
      // FS-driven degradation must surface via `fsSweepIssue`.
      expect(report.fsSweepIssue).toMatch(/FS sweep failed:.*EACCES/)
    }
    expect(typeof report.lastRunAt).toBe('number')
    spy.mockRestore()
  })

  it('INT-14c: a pending restore stands both sweeps aside — umbrella reports honest "aborted"', async () => {
    // The deliberate stand-aside must surface as `aborted`, never disguised
    // as `partial`/`completed` (a degraded-looking report over expected
    // behavior, or an "all clear" over skipped work).
    hasPendingRestoreMock.mockReturnValue(true)

    const report = await fm.runSweep()

    expect(report.outcome).toBe('aborted')
    if (report.outcome === 'aborted') {
      expect(report.abortReason).toBe('pending-restore')
    }
    expect(typeof report.lastRunAt).toBe('number')
  })

  it('INT-14d: runSweep reclaims a large auto candidate set and reports entryCleanup (no volume abort)', async () => {
    const HOUR = 60 * 60 * 1000
    const now = Date.now()
    const nthCleanupId = (i: number): FileEntryId => `019606a0-0000-7000-8000-${String(900 + i).padStart(12, '0')}`
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: nthCleanupId(i),
      origin: 'internal' as const,
      name: 'e',
      ext: 'txt',
      size: 1,
      externalPath: null,
      cleanupPolicy: 'delete_when_unreferenced' as const,
      deletedAt: null,
      createdAt: now - 2 * HOUR,
      updatedAt: now - 2 * HOUR
    }))
    await dbh.db.insert(fileEntryTable).values(rows)

    // 25 auto candidates = 100% of rows; the removed count-fraction abort (spec
    // §5.3) would have refused. Silent cleanup now reclaims them in one pass.
    const swept = await fm.runSweep()
    expect(swept.entryCleanup).toMatchObject({ outcome: 'completed', deleted: 25 })
  })

  it('INT-15a: batchCreateInternalEntries reports succeeded with sourceRef + per-item failed', async () => {
    // Two valid items + one that fails (invalid base64 data URI). Verify
    // succeeded carries `{ id, sourceRef }` correlation back to input indices
    // and failed carries the sourceRef (`#${index}`) for the bad item.
    const result = await fm.batchCreateInternalEntries([
      { source: 'bytes', data: new Uint8Array([1]), name: 'a', ext: 'bin', cleanupPolicy: 'manual' },
      { source: 'base64', data: 'not-a-data-uri' as never, cleanupPolicy: 'manual' },
      { source: 'bytes', data: new Uint8Array([2]), name: 'c', ext: 'bin', cleanupPolicy: 'manual' }
    ])
    expect(result.succeeded).toHaveLength(2)
    expect(result.failed).toHaveLength(1)
    expect(result.succeeded[0]).toMatchObject({ sourceRef: '#0' })
    expect(result.succeeded[1]).toMatchObject({ sourceRef: '#2' })
    expect(result.failed[0].sourceRef).toBe('#1')
    // The failed item must NOT leave an entry behind.
    const rows = await dbh.db.select().from(fileEntryTable)
    expect(rows).toHaveLength(2)
  })

  it('INT-15b: batchEnsureExternalEntries dedupes within-batch duplicate paths and aggregates per-item failures', async () => {
    const same = path.join(tmp, 'dedupe.txt')
    await writeFile(same, 'x')
    const missing = path.join(tmp, 'no-such-file.txt')

    const result = await fm.batchEnsureExternalEntries([
      { externalPath: same as never, cleanupPolicy: 'manual' },
      { externalPath: same as never, cleanupPolicy: 'manual' },
      { externalPath: missing as never, cleanupPolicy: 'manual' }
    ])
    // Two `same`-path inputs collapse to ONE DB row, but BOTH appear in
    // succeeded with the matching sourceRef so callers can still correlate
    // each input — that is the dedupe contract the BatchCreateResult split
    // (I3) was designed to express.
    expect(result.succeeded).toHaveLength(2)
    expect(result.succeeded[0].sourceRef).toBe(same)
    expect(result.succeeded[1].sourceRef).toBe(same)
    expect(result.succeeded[0].id).toBe(result.succeeded[1].id)
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0].sourceRef).toBe(missing)
    // The DB must contain exactly one external row for `same`.
    const rows = await dbh.db.select().from(fileEntryTable)
    expect(rows.filter((r) => r.externalPath === same)).toHaveLength(1)
  })

  it('INT-8: batchGetDanglingStates returns "unknown" for ids that have no entry', async () => {
    const known = '019606a0-0000-7000-8000-00000000ff11' as FileEntryId
    const ghost = '019606a0-0000-7000-8000-00000000ff99' as FileEntryId
    await writeFile(path.join(internalRoot, `${known}.txt`), 'k')
    await dbh.db.insert(fileEntryTable).values({
      id: known,
      origin: 'internal',
      name: 'k',
      ext: 'txt',
      size: 1,
      externalPath: null,
      deletedAt: null,
      createdAt: 0,
      updatedAt: 0
    })
    const out = await fm.batchGetDanglingStates({ ids: [known, ghost] })
    expect(out[known]).toBe('present')
    expect(out[ghost]).toBe('unknown')
  })

  it('detects an unlinked internal file and can trash its entry', async () => {
    const payload = {
      source: 'bytes',
      data: new Uint8Array([1]),
      ext: 'txt',
      cleanupPolicy: 'manual'
    } as const
    const intact = await fm.createInternalEntry({ ...payload, name: 'intact' })
    const unlinked = await fm.createInternalEntry({ ...payload, name: 'unlinked' })
    const absentId = '019606a0-0000-7000-8000-00000000ff99' as FileEntryId

    expect(await fm.getDanglingState({ id: unlinked.id })).toBe('present')
    await unlink(path.join(internalRoot, `${unlinked.id}.txt`))

    expect(await fm.getDanglingState({ id: intact.id })).toBe('present')
    expect(await fm.getDanglingState({ id: unlinked.id })).toBe('missing')
    expect(await fm.getDanglingState({ id: absentId })).toBe('unknown')
    expect(await fm.batchGetDanglingStates({ ids: [intact.id, unlinked.id, absentId] })).toEqual({
      [intact.id]: 'present',
      [unlinked.id]: 'missing',
      [absentId]: 'unknown'
    })

    const pathStatus = vi.spyOn(fileUtils, 'getPathStatus').mockResolvedValueOnce({
      ok: false,
      reason: 'inaccessible',
      code: 'EACCES'
    })
    try {
      expect(await fm.getDanglingState({ id: intact.id })).toBe('unknown')
    } finally {
      pathStatus.mockRestore()
    }

    expect(fileEntryService.listCursor().items.map(({ id }) => id)).toContain(unlinked.id)
    expect(await fm.batchTrash([unlinked.id])).toEqual({ succeeded: [unlinked.id], failed: [] })
    expect(fileEntryService.listCursor().items.map(({ id }) => id)).toEqual([intact.id])
  })
})
