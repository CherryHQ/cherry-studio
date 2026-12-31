import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, defineDoc } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage, NodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node'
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
  isDurableStoreDefect,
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
  const sentinel = () => {
    fs.mkdirSync(target)
    fs.writeFileSync(join(target, 'sentinel'), 'keep me')
  }
  const failure = (code: string, syscall = 'write') =>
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

  it.each(['EACCES', 'ENOSPC', 'EMFILE'])(
    'annotates terminal initialization %s with target path and cleans up partial files',
    async (code) => {
      const error = failure(code)
      vi.spyOn(NodeSqliteDatabase.prototype, 'exec').mockRejectedValueOnce(error)

      const caught = await prepareDurableRoot(contextId).catch((err: unknown) => err)
      expect(serializeError(caught)).toMatchObject({
        message: `Could not initialize the work session database at "${target}": ${error.message}`,
        cause: expect.stringContaining(code),
        i18nKey: 'durable_storage_failed'
      })
      expect(fs.existsSync(target)).toBe(false)
      expect(contexts.durableStore(backend.id).state).toBe('creating')
      expect(logger.error.mock.calls).toContainEqual([
        'Failed to initialize durable store',
        expect.objectContaining({
          backendId: backend.id,
          path: target,
          error
        })
      ])
    }
  )

  function dropMetadata() {
    const db = new DatabaseSync(target)
    try {
      expect(db.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get()).toMatchObject({ version: 3 })
      db.exec('DROP TABLE durable_metadata')
    } finally {
      db.close()
    }
    return fs.readFileSync(target)
  }

  it('records the migrated schema before cleaning up a missing metadata failure during initialization', async () => {
    const get = NodeSqliteDatabase.prototype.get
    vi.spyOn(NodeSqliteDatabase.prototype, 'get').mockImplementationOnce(function (
      this: NodeSqliteDatabase,
      sql,
      ...params
    ) {
      dropMetadata()
      return get.call(this, sql, ...params)
    })
    const caught = await prepareDurableRoot(contextId).catch((error: unknown) => error)
    expect(serializeError(caught)).toMatchObject({
      i18nKey: 'durable_database_failed',
      message: expect.stringContaining(target),
      cause: expect.stringContaining('no such table: durable_metadata')
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        backendId: backend.id,
        path: target,
        diagnostics: expect.objectContaining({
          journalMode: 'wal',
          schemaVersion: 3,
          tables: expect.arrayContaining(['durable_schema', 'tasks']),
          files: expect.objectContaining({ database: expect.any(Number) })
        })
      })
    )
    expect(fs.existsSync(target)).toBe(false)
    expect(contexts.durableStore(backend.id).state).toBe('creating')
  })

  it('classifies a missing durable_metadata singleton as a database failure before cleanup', async () => {
    const get = NodeSqliteDatabase.prototype.get
    vi.spyOn(NodeSqliteDatabase.prototype, 'get').mockImplementationOnce(function (
      this: NodeSqliteDatabase,
      sql,
      ...params
    ) {
      const db = new DatabaseSync(target)
      try {
        db.exec('DELETE FROM durable_metadata')
      } finally {
        db.close()
      }
      return get.call(this, sql, ...params)
    })
    const caught = await prepareDurableRoot(contextId).catch((error: unknown) => error)
    expect(serializeError(caught)).toMatchObject({
      i18nKey: 'durable_database_failed',
      message: expect.stringContaining(target),
      cause: expect.stringContaining('Durable SQLite metadata is missing')
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        diagnostics: expect.objectContaining({ tables: expect.arrayContaining(['durable_metadata']) })
      })
    )
    expect(fs.existsSync(target)).toBe(false)
    expect(contexts.durableStore(backend.id).state).toBe('creating')
  })

  it('retains the initialization failure when the diagnostic probe is denied', async () => {
    vi.spyOn(NodeSqliteDatabase.prototype, 'exec').mockImplementationOnce(async () => {
      vi.mocked(fs.lstatSync).mockImplementationOnce(() => {
        throw failure('EACCES', 'lstat')
      })
      throw new Error('no such table: durable_metadata')
    })
    const caught = await prepareDurableRoot(contextId).catch((error: unknown) => error)
    expect(serializeError(caught)).toMatchObject({
      i18nKey: 'durable_database_failed',
      message: expect.stringContaining(target),
      cause: expect.stringContaining('no such table: durable_metadata')
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        diagnostics: expect.objectContaining({ error: expect.stringContaining('EACCES') })
      })
    )
    expect(fs.existsSync(target)).toBe(false)
  })

  async function expectMissingMetadataDiagnostics() {
    const result = await prepareDurableRoot(contextId)
    expect.soft(result).toMatchObject({
      status: 'native-context-unavailable',
      cause: { i18nKey: 'durable_database_failed', message: expect.stringContaining(target) }
    })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        path: target,
        diagnostics: expect.objectContaining({
          journalMode: 'wal',
          schemaVersion: 3,
          tables: expect.arrayContaining(['durable_schema', 'tasks']),
          files: expect.objectContaining({ database: expect.any(Number) })
        })
      })
    )
  }

  it('allows rebuild when the diagnostic probe of a damaged bound store is denied', async () => {
    await createDurableBackend(backend.id)
    const bytes = dropMetadata()
    const actual = await real()
    let probed = false
    vi.mocked(fs.lstatSync).mockImplementation((path, options) => {
      if (path === target) {
        if (probed) throw failure('EACCES', 'lstat')
        probed = true
      }
      return actual.lstatSync(path, options)
    })
    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      cause: { message: expect.stringContaining('no such table: durable_metadata') }
    })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        diagnostics: expect.objectContaining({ error: expect.stringContaining('EACCES') })
      })
    )
    expect(fs.readFileSync(target)).toEqual(bytes)
  })

  it.each(['creating', 'bound'] as const)(
    'preserves a %s database missing durable_metadata for rebuild',
    async (state) => {
      await createDurableBackend(backend.id)
      if (state === 'creating') {
        dbh.db.update(agentDurableStoreTable).set({ state }).where(eq(agentDurableStoreTable.id, backend.id)).run()
      }
      const bytes = dropMetadata()
      await expect(openDurableStorage(contexts.durableStore(backend.id))).rejects.toMatchObject({
        i18nKey: 'durable_database_failed',
        message: expect.stringContaining('no such table: durable_metadata')
      })
      await expectMissingMetadataDiagnostics()
      expect(fs.readFileSync(target)).toEqual(bytes)
    }
  )

  it('preserves a competing file that appears after the initial path probe', async () => {
    const actual = await real()
    vi.mocked(fs.lstatSync).mockImplementationOnce((path, options) => {
      const stat = actual.lstatSync(path, options)
      fs.writeFileSync(target, 'other owner')
      return stat
    })
    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      cause: { i18nKey: 'durable_storage_failed', cause: { code: 'EEXIST', path: target } }
    })
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ diagnostics: expect.anything() })
    )
    expect(fs.readFileSync(target, 'utf8')).toBe('other owner')
  })

  it('rebuilds if metadata disappears between creation and reconciliation', async () => {
    const bind = contexts.bindDurableStore.bind(contexts)
    let bytes: Buffer | undefined
    vi.spyOn(contexts, 'bindDurableStore').mockImplementationOnce((id) => {
      bind(id)
      bytes = dropMetadata()
    })
    await expectMissingMetadataDiagnostics()
    expect(fs.readFileSync(target)).toEqual(bytes)
  })

  it('preserves the primary initialization failure when partial file cleanup fails', async () => {
    const actual = await real()
    const initError = failure('ENOSPC')
    const cleanupError = failure('EBUSY', 'unlink')
    vi.spyOn(NodeSqliteDatabase.prototype, 'exec').mockRejectedValueOnce(initError)
    vi.mocked(fs.rmSync).mockImplementation((path, options) => {
      if (String(path) === target) throw cleanupError
      return actual.rmSync(path, options)
    })

    const caught = await prepareDurableRoot(contextId).catch((err: unknown) => err)
    expect(serializeError(caught)).toMatchObject({
      message: `Could not initialize the work session database at "${target}": ${initError.message}`,
      cause: expect.stringContaining('ENOSPC'),
      i18nKey: 'durable_storage_failed'
    })
    expect(logger.warn.mock.calls).toContainEqual([
      'Failed to clean up durable store file',
      expect.objectContaining({
        backendId: backend.id,
        path: target,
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
      message: expect.stringContaining(`Could not open the work session database at "${target}": `),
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
      message: expect.stringContaining(`Could not open the work session database at "${target}": `),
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

  it('marks a bound store with a null backend identity value unavailable for rebuild', async () => {
    await createDurableBackend(backend.id)
    const raw = new DatabaseSync(target)
    try {
      const doc = raw
        .prepare("SELECT id FROM documents WHERE kind = ? AND scope_kind = 'session'")
        .get('cherry.runtime-backend') as { id: number } | undefined
      expect(doc?.id).toBeTruthy()
      const base = raw
        .prepare("SELECT seq FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1")
        .get(doc!.id) as { seq: number } | undefined
      expect(base?.seq).toBeTypeOf('number')
      raw
        .prepare("UPDATE document_revisions SET content = 'null' WHERE document_id = ? AND seq = ?")
        .run(doc!.id, base!.seq)
    } finally {
      raw.close()
    }

    await expect(openDurableStorage(contexts.durableStore(backend.id))).rejects.toThrow(
      'Native backend identity does not match'
    )
    await expect(prepareDurableRoot(contextId)).resolves.toMatchObject({
      status: 'native-context-unavailable',
      reason: 'Durable store is corrupted or invalid'
    })
  })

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
      message: `Could not access the work session database at "${target}": ${error.message}`,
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
      message: `Could not initialize the work session database at "${target}": EEXIST: durable store path or sidecar already exists at "${target}"`,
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

  it('classifies corrupted durable document revisions as store defects', () => {
    expect(isDurableStoreDefect(new Error('Document 42 is missing a required base'))).toBe(true)
    expect(isDurableStoreDefect(new Error('Document 42 crosses a stored version boundary without a base'))).toBe(true)
    expect(isDurableStoreDefect(new Error('unresolvable path: ["contextId"]'))).toBe(true)
    expect(isDurableStoreDefect(new Error('Fork source document 42 cannot be read'))).toBe(true)
    expect(isDurableStoreDefect(new Error('unrelated internal error'))).toBe(false)
  })

  it.each(['ro', 'rw'] as const)(
    'migrates a legacy schema v2 store with JSON-quoted indexed strings on %s open',
    async (mode) => {
      await createDurableBackend(backend.id)
      const raw = new DatabaseSync(target)
      try {
        raw.exec(`
          UPDATE tasks SET kind = json_quote(kind);
          UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL;
          UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value);
          UPDATE durable_schema SET version = 2 WHERE singleton = 1;
        `)
      } finally {
        raw.close()
      }

      const storage = await openDurableStorage(contexts.durableStore(backend.id), mode)
      try {
        const marker = await storage.findDocument(
          { kind: 'cherry.runtime-backend', scope: { kind: 'session' } },
          'current',
          BACKGROUND_CONTEXT
        )
        expect(marker?.id).toBeTruthy()
      } finally {
        await storage.close(BACKGROUND_CONTEXT)
      }

      const check = new DatabaseSync(target, { readOnly: true })
      try {
        expect(check.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get()).toMatchObject({
          version: 3
        })
        expect(
          check
            .prepare("SELECT kind FROM documents WHERE kind = 'cherry.runtime-backend' AND scope_kind = 'session'")
            .get()
        ).toMatchObject({ kind: 'cherry.runtime-backend' })
      } finally {
        check.close()
      }
    }
  )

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
