import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, defineDoc } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { setupTestDatabase } from '@test-helpers/db'
import { mockMainLoggerService as logger } from '@test-mocks/MainLoggerService'
import { eq } from 'drizzle-orm'
import { v7 as uuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { serializeError } from '@main/ai/utils/serializeError'

import {
  createDurableBackend,
  openDurableStorage,
  prepareDurableRoot,
  probeDurableStoreFile,
  reconcileDurableBackend
} from '../durableNativeContext'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync)
  }
})

describe('durable publication and recovery filesystem handling', () => {
  const dbh = setupTestDatabase()
  let contextId: string
  let directory: string
  let backend: ReturnType<typeof contexts.durableStore>
  let target: string
  const real = () => vi.importActual<typeof fs>('node:fs')
  const tempFiles = () => fs.readdirSync(directory).filter((name) => name.includes('.tmp'))
  const sentinel = () => {
    fs.mkdirSync(target)
    fs.writeFileSync(join(target, 'sentinel'), 'keep me')
  }
  const failure = (code: string, syscall = 'rename') =>
    Object.assign(new Error(`${code}: injected ${syscall} '${target}'`), {
      code,
      errno: -13,
      syscall,
      path: target
    })

  beforeEach(async () => {
    directory = fs.mkdtempSync(join(tmpdir(), 'durable-failures-'))
    vi.mocked(application.getPath).mockImplementation((_key, file) => (file ? join(directory, file) : directory))
    const actual = await real()
    vi.mocked(fs.lstatSync).mockReset().mockImplementation(actual.lstatSync)
    vi.mocked(fs.renameSync).mockReset().mockImplementation(actual.renameSync)
    vi.mocked(fs.rmSync).mockReset().mockImplementation(actual.rmSync)
    logger.error.mockClear()
    logger.warn.mockClear()
    const workspaceId = uuid()
    const sessionId = uuid()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db.insert(agentSessionTable).values({ id: sessionId, workspaceId, name: 'Durable', orderKey: 'a0' }).run()
    const context = prepareDurableBranch(sessionId)
    contextId = context.id
    backend = contexts.durableStore(context.durableStoreId!)
    target = join(directory, backend.fileName)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it.each(['EACCES', 'ENOSPC'])(
    'annotates terminal rename %s with target path and cleans up temp files',
    async (code) => {
      const error = failure(code)
      vi.mocked(fs.renameSync).mockImplementationOnce(() => {
        throw error
      })

      const caught = await prepareDurableRoot(contextId).catch((err: unknown) => err)
      expect(serializeError(caught)).toMatchObject({
        message: `Could not initialize the work session database at "${target}"`,
        cause: expect.stringContaining(code),
        i18nKey: 'durable_storage_failed'
      })
      expect(fs.existsSync(target)).toBe(false)
      expect(tempFiles()).toEqual([])
      expect(contexts.durableStore(backend.id).state).toBe('creating')
      expect(logger.error.mock.calls).toContainEqual([
        'Failed to publish durable store',
        expect.objectContaining({
          backendId: backend.id,
          path: target,
          error
        })
      ])
    }
  )

  it('preserves the primary publish failure when temp-file cleanup fails', async () => {
    const actual = await real()
    const publishError = failure('ENOSPC')
    const cleanupError = failure('EBUSY', 'unlink')
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw publishError
    })
    vi.mocked(fs.rmSync).mockImplementation((path, options) => {
      if (String(path).includes('.tmp')) throw cleanupError
      return actual.rmSync(path, options)
    })

    const caught = await prepareDurableRoot(contextId).catch((err: unknown) => err)
    expect(serializeError(caught)).toMatchObject({
      message: `Could not initialize the work session database at "${target}"`,
      cause: expect.stringContaining('ENOSPC'),
      i18nKey: 'durable_storage_failed'
    })
    expect(logger.warn.mock.calls).toContainEqual([
      'Failed to clean up durable store temp file',
      expect.objectContaining({
        backendId: backend.id,
        error: cleanupError
      })
    ])
  })

  it('leaves a directory occupant untouched and marks creating or bound contexts unavailable for rebuild', async () => {
    sentinel()
    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store path is not a regular file'
    })
    expect(fs.readFileSync(join(target, 'sentinel'), 'utf8')).toBe('keep me')

    await expect(openDurableStorage(backend)).rejects.toMatchObject({
      message: `Could not open the work session database at "${target}"`,
      i18nKey: 'durable_storage_failed'
    })

    dbh.db.update(agentDurableStoreTable).set({ state: 'bound' }).where(eq(agentDurableStoreTable.id, backend.id)).run()
    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store path is not a regular file'
    })
    expect(fs.readFileSync(join(target, 'sentinel'), 'utf8')).toBe('keep me')
  })

  it('leaves a symlink occupant and its referent intact while marking context unavailable for rebuild', async () => {
    const referent = join(directory, 'referent')
    fs.mkdirSync(referent)
    fs.writeFileSync(join(referent, 'sentinel'), 'keep me')
    fs.symlinkSync(referent, target, 'dir')

    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store path is not a regular file'
    })
    await expect(openDurableStorage(backend)).rejects.toMatchObject({
      message: `Could not open the work session database at "${target}"`,
      i18nKey: 'durable_storage_failed'
    })
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(join(referent, 'sentinel'), 'utf8')).toBe('keep me')
  })

  it.each(['corrupt', 'empty', 'foreign'] as const)(
    'marks a %s bound store unavailable for rebuild without modifying the file',
    async (kind) => {
      await createDurableBackend(backend.id)
      if (kind === 'corrupt') {
        fs.writeFileSync(target, 'not-a-sqlite-database')
      } else if (kind === 'empty') {
        fs.writeFileSync(target, '')
      } else {
        const other = prepareDurableBranch(
          dbh.db
            .insert(agentSessionTable)
            .values({
              id: uuid(),
              workspaceId: dbh.db.select().from(agentWorkspaceTable).get()!.id,
              name: 'Other',
              orderKey: 'a1'
            })
            .returning()
            .get().id
        )
        const otherStore = contexts.durableStore(other.durableStoreId!)
        await createDurableBackend(otherStore.id)
        fs.copyFileSync(join(directory, otherStore.fileName), target)
      }
      const before = fs.readFileSync(target)

      await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
        status: 'native-context-unavailable',
        reason: 'Durable store is corrupted or invalid'
      })
      expect(fs.readFileSync(target)).toEqual(before)
    }
  )

  it('reuses a valid creating store and leaves unmarked creating residue untouched for rebuild', async () => {
    await createDurableBackend(backend.id)
    const winner = join(directory, 'winner.sqlite')
    fs.renameSync(target, winner)
    dbh.db
      .update(agentDurableStoreTable)
      .set({ state: 'creating' })
      .where(eq(agentDurableStoreTable.id, backend.id))
      .run()
    const bytes = fs.readFileSync(winner)
    fs.renameSync(winner, target)

    const reused = await prepareDurableRoot(contextId)
    if ('status' in reused) throw new Error(reused.reason)
    await reused.storage.close(BACKGROUND_CONTEXT)
    expect(contexts.durableStore(backend.id).state).toBe('bound')
    expect(fs.readFileSync(target)).toEqual(bytes)

    // Unmarked residue while still in `creating` is left untouched on disk and triggers rebuild with a new file.
    dbh.db
      .update(agentDurableStoreTable)
      .set({ state: 'creating' })
      .where(eq(agentDurableStoreTable.id, backend.id))
      .run()
    fs.rmSync(target)
    const unmarked = await openNodeSqliteStorage(target)
    await unmarked.close(BACKGROUND_CONTEXT)
    const residueBytes = fs.readFileSync(target)

    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store path has unusable residue'
    })
    expect(fs.readFileSync(target)).toEqual(residueBytes)

    const replacement = prepareDurableBranch(contexts.context(contextId).sessionId, undefined, contextId)
    const rebuilt = await prepareDurableRoot(replacement.id)
    if ('status' in rebuilt) throw new Error(rebuilt.reason)
    try {
      expect(contexts.durableStore(replacement.durableStoreId!).state).toBe('bound')
      const reopened = await reconcileDurableBackend(replacement.durableStoreId!)
      await reopened.close(BACKGROUND_CONTEXT)
    } finally {
      await rebuilt.storage.close(BACKGROUND_CONTEXT)
    }
  })

  it('keeps non-defect filesystem errors fatal with path diagnostics', async () => {
    const error = failure('EACCES', 'lstat')
    vi.mocked(fs.lstatSync).mockImplementationOnce(() => {
      throw error
    })

    const caught = await prepareDurableRoot(contextId).catch((err: unknown) => err)
    expect(serializeError(caught)).toMatchObject({
      message: `Could not access the work session database at "${target}"`,
      cause: expect.stringContaining('EACCES'),
      i18nKey: 'durable_storage_failed'
    })
  })

  it('preserves stale WAL sidecars at the target path and rebuilds onto a fresh store', async () => {
    const oldStorage = await openNodeSqliteStorage(target)
    const oldSession = createSession(oldStorage)
    const backendDocument = defineDoc({
      kind: 'cherry.runtime-backend',
      version: 1,
      scope: 'session',
      checkpointWhen: () => false,
      initial: () => ({ backendId: '' })
    })
    let walBytes: Buffer
    let shmBytes: Buffer | undefined
    try {
      await oldSession.commit(async (tx) => {
        ;(await tx.doc(backendDocument)).backendId = 'old-backend'
      }, BACKGROUND_CONTEXT)
      walBytes = fs.readFileSync(`${target}-wal`)
      if (fs.existsSync(`${target}-shm`)) shmBytes = fs.readFileSync(`${target}-shm`)
    } finally {
      await oldSession.close(BACKGROUND_CONTEXT)
    }

    fs.rmSync(target, { force: true })
    fs.writeFileSync(`${target}-wal`, walBytes)
    if (shmBytes) fs.writeFileSync(`${target}-shm`, shmBytes)

    const directFailure = await createDurableBackend(backend.id).catch((err: unknown) => err)
    expect(serializeError(directFailure)).toMatchObject({
      message: `Could not initialize the work session database at "${target}"`,
      cause: expect.stringContaining('EEXIST'),
      i18nKey: 'durable_storage_failed'
    })
    expect(fs.readFileSync(`${target}-wal`)).toEqual(walBytes)

    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store path has stale sidecars'
    })
    expect(fs.readFileSync(`${target}-wal`)).toEqual(walBytes)

    const replacement = prepareDurableBranch(contexts.context(contextId).sessionId, undefined, contextId)
    const rebuilt = await prepareDurableRoot(replacement.id)
    if ('status' in rebuilt) throw new Error(rebuilt.reason)
    try {
      const replacementStore = contexts.durableStore(replacement.durableStoreId!)
      expect(replacementStore.state).toBe('bound')
      expect(replacementStore.fileName).not.toBe(backend.fileName)
      const reopened = await openDurableStorage(replacementStore)
      await reopened.close(BACKGROUND_CONTEXT)
    } finally {
      await rebuilt.storage.close(BACKGROUND_CONTEXT)
    }
    expect(fs.readFileSync(`${target}-wal`)).toEqual(walBytes)
  })

  it('distinguishes missing, non-file, present, and inaccessible states in probeDurableStoreFile', () => {
    expect(probeDurableStoreFile(backend)).toBe('missing')

    fs.writeFileSync(target, '')
    expect(probeDurableStoreFile(backend)).toBe('present')

    fs.rmSync(target)
    fs.mkdirSync(target)
    expect(probeDurableStoreFile(backend)).toBe('non-file')

    vi.mocked(fs.lstatSync).mockImplementationOnce(() => {
      throw failure('EACCES', 'lstat')
    })
    expect(probeDurableStoreFile(backend)).toBe('inaccessible')
  })
})
