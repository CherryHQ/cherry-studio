import { readdirSync, readFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { v7 as uuid } from 'uuid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { AgentSessionEntitySchema, type AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  swap: vi.fn(),
  eligible: vi.fn(),
  checkpoint: vi.fn(),
  listStoreFiles: vi.fn(() => [] as string[]),
  compact: vi.fn(),
  roots: vi.fn(),
  agent: vi.fn(),
  workspace: vi.fn(),
  openDurableStorage: vi.fn(),
  probeDurableStoreFile: vi.fn(() => 'present'),
  isDurableStoreDefect: vi.fn(() => false),
  durableStore: vi.fn(),
  isDurableStoreClaimed: vi.fn(() => false),
  markDurableStoreRecoveryCheck: vi.fn(),
  hasPendingRestore: vi.fn(() => false),
  readWork: vi.fn(async () => ({ roots: new Map(), needsInventory: false, unhostedRoots: new Set<string>() }))
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const mocked = { ...actual, lstat: vi.fn(actual.lstat), unlink: vi.fn(actual.unlink) }
  return { ...mocked, default: mocked }
})
vi.mock('@application', () => ({
  application: {
    getPath: vi.fn(),
    get: () => ({
      canCompactDurableStore: mocks.eligible,
      checkpointTruncate: mocks.checkpoint,
      withWriteTx: (fn: () => unknown) => fn()
    })
  }
}))
vi.mock('./compactDurableStore', () => ({ compactDurableStoreFile: mocks.compact }))
vi.mock('@data/db/restore/restoreJournal', () => ({ hasPendingRestore: mocks.hasPendingRestore }))
vi.mock('@data/services/AgentService', () => ({ agentService: { getAgent: mocks.agent } }))
vi.mock('@data/services/AgentSessionContextService', () => ({
  agentSessionContextService: {
    roots: mocks.roots,
    durableStoreTx: mocks.durableStore,
    readDurableStoreRetentionTx: mocks.snapshot,
    swapDurableStoreFileNameTx: mocks.swap,
    listDurableStoreFileNames: mocks.listStoreFiles,
    durableStore: mocks.durableStore,
    isDurableStoreClaimed: mocks.isDurableStoreClaimed,
    markDurableStoreRecoveryCheck: mocks.markDurableStoreRecoveryCheck
  }
}))
vi.mock('@main/ai/agentSession/durableNativeContext', () => ({
  openDurableStorage: mocks.openDurableStorage,
  probeDurableStoreFile: mocks.probeDurableStoreFile,
  isDurableStoreDefect: mocks.isDurableStoreDefect
}))
vi.mock('../agentSessionWorkspace', () => ({ prepareAgentSessionWorkspaceDirectory: mocks.workspace }))
vi.mock('./DurableBackend', () => ({ DurableBackend: { readWork: mocks.readWork } }))
vi.mock('./durableContext', () => ({ prepareDurableBranch: vi.fn() }))
vi.mock('./durableFork', () => ({ forkDurable: vi.fn() }))
vi.mock('./PiDurableRuntimeConnection', () => ({ PiDurableRuntimeConnection: vi.fn() }))
import { PiDurableRuntimeDriver } from './PiDurableRuntimeDriver'
describe('Pi Durable effective model preflight', () => {
  const session: AgentSessionEntity = {
    id: 'session-1',
    agentId: 'agent-1',
    model: 'anthropic::override',
    name: 'Session',
    isNameManuallyEdited: false,
    workspaceId: 'workspace-1',
    workspace: {
      id: 'workspace-1',
      name: 'Workspace',
      path: '/tmp',
      type: 'user',
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    orderKey: 'a0',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
  it('uses a complete session entity fixture', () => {
    expect(AgentSessionEntitySchema.parse(session)).toEqual(session)
  })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.agent.mockReturnValue({ model: null })
    mocks.workspace.mockResolvedValue(undefined)
  })
  it('accepts an interactive override after the Agent default is deleted', async () => {
    await expect(new PiDurableRuntimeDriver().validateSession(session)).resolves.toBeUndefined()
    expect(mocks.workspace).toHaveBeenCalledWith(session)
  })
  it('rejects headless use of an override when the Agent default is deleted', async () => {
    await expect(new PiDurableRuntimeDriver().validateSession(session, { useAgentDefaultModel: true })).rejects.toThrow(
      'requires an agent, workspace and model'
    )
    expect(mocks.workspace).not.toHaveBeenCalled()
  })
  it('accepts a headless Agent default behind a session override', async () => {
    mocks.agent.mockReturnValue({ model: 'anthropic::default' })
    await expect(
      new PiDurableRuntimeDriver().validateSession(session, { useAgentDefaultModel: true })
    ).resolves.toBeUndefined()
  })
  it('still requires the owning Agent', async () => {
    mocks.agent.mockReturnValue(undefined)
    await expect(new PiDurableRuntimeDriver().validateSession(session)).rejects.toThrow(
      'requires an agent, workspace and model'
    )
  })
})

describe('Pi Durable missing-store bypass guards', () => {
  const store = { id: 'store-1', fileName: 'store-1.sqlite', state: 'bound' as const, needsRecoveryCheck: true }
  const context = { id: 'ctx-1', durableStoreId: 'store-1', nativeThreadId: '1' } as never

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.durableStore.mockReturnValue(store)
    mocks.probeDurableStoreFile.mockReturnValue('present')
    mocks.isDurableStoreClaimed.mockReturnValue(false)
    mocks.hasPendingRestore.mockReturnValue(false)
  })

  it('returns null from readGoalStatus when the store file is missing, inaccessible, or opening fails', async () => {
    const driver = new PiDurableRuntimeDriver()
    mocks.probeDurableStoreFile.mockReturnValueOnce('missing')
    await expect(driver.readGoalStatus(context)).resolves.toBeNull()
    expect(mocks.openDurableStorage).not.toHaveBeenCalled()

    mocks.probeDurableStoreFile.mockReturnValueOnce('inaccessible')
    await expect(driver.readGoalStatus(context)).resolves.toBeNull()
    expect(mocks.openDurableStorage).not.toHaveBeenCalled()

    mocks.probeDurableStoreFile.mockReturnValueOnce('present')
    mocks.openDurableStorage.mockRejectedValueOnce(new Error('unable to open database file'))
    await expect(driver.readGoalStatus(context)).resolves.toBeNull()
  })

  it('clears needsRecoveryCheck for missing files but retains it for inaccessible or non-file paths until restored', async () => {
    const driver = new PiDurableRuntimeDriver()

    mocks.probeDurableStoreFile.mockReturnValueOnce('missing')
    await expect(driver.recoverBackend(store as never, new Set(), () => true)).resolves.toBeUndefined()
    expect(mocks.openDurableStorage).not.toHaveBeenCalled()
    expect(mocks.markDurableStoreRecoveryCheck).toHaveBeenCalledWith('store-1', false)

    mocks.markDurableStoreRecoveryCheck.mockClear()
    mocks.probeDurableStoreFile.mockReturnValueOnce('inaccessible')
    await expect(driver.recoverBackend(store as never, new Set(), () => true)).resolves.toBeUndefined()
    expect(mocks.openDurableStorage).not.toHaveBeenCalled()
    expect(mocks.markDurableStoreRecoveryCheck).not.toHaveBeenCalled()

    mocks.probeDurableStoreFile.mockReturnValueOnce('non-file')
    await expect(driver.recoverBackend(store as never, new Set(), () => true)).resolves.toBeUndefined()
    expect(mocks.openDurableStorage).not.toHaveBeenCalled()
    expect(mocks.markDurableStoreRecoveryCheck).not.toHaveBeenCalled()

    const storage = {
      findDocument: vi.fn(async () => undefined),
      scanSubmissions: vi.fn(async () => ({ items: [] })),
      close: vi.fn(async () => undefined)
    }
    mocks.probeDurableStoreFile.mockReturnValueOnce('present')
    mocks.openDurableStorage.mockResolvedValueOnce(storage)
    await expect(driver.recoverBackend(store as never, new Set(), () => true)).resolves.toBeUndefined()
    expect(mocks.openDurableStorage).toHaveBeenCalledWith(store, 'ro')
    expect(mocks.markDurableStoreRecoveryCheck).toHaveBeenCalledWith('store-1', false)
  })

  it('keeps needsRecoveryCheck pending while the store still has unhosted unfinished work', async () => {
    const driver = new PiDurableRuntimeDriver()
    const storage = {
      findDocument: vi.fn(async () => undefined),
      scanSubmissions: vi.fn(async () => ({ items: [] })),
      close: vi.fn(async () => undefined)
    }
    mocks.probeDurableStoreFile.mockReturnValueOnce('present')
    mocks.openDurableStorage.mockResolvedValueOnce(storage)
    mocks.readWork.mockResolvedValueOnce({
      roots: new Map(),
      needsInventory: false,
      unhostedRoots: new Set(['63245'])
    })
    await expect(driver.recoverBackend(store as never, new Set(), () => true)).resolves.toBeUndefined()
    expect(mocks.markDurableStoreRecoveryCheck).not.toHaveBeenCalled()
  })

  it('aborts reclaimDurableBackend without unlinking if a backup restore starts while lstat is awaiting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reclaim-restore-race-'))
    const filePath = join(dir, 'store-1.sqlite')
    writeFileSync(filePath, 'sqlite-bytes')
    vi.mocked(application.getPath).mockReturnValue(filePath)
    mocks.durableStore.mockReturnValue({ ...store, needsRecoveryCheck: false })

    const actual = await vi.importActual<typeof fs>('node:fs/promises')
    let pendingRestore = false
    mocks.hasPendingRestore.mockImplementation(() => pendingRestore)
    vi.mocked(fs.lstat).mockImplementation(async (target) => {
      const stat = await actual.lstat(target)
      if (String(target) === filePath) pendingRestore = true
      return stat
    })

    try {
      const driver = new PiDurableRuntimeDriver()
      await expect(driver.reclaimDurableBackend('store-1')).resolves.toEqual([])
      expect(vi.mocked(fs.unlink)).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Pi Durable compaction publication', () => {
  const store = { id: uuid(), fileName: 'old.sqlite', state: 'bound', needsRecoveryCheck: false }
  let directory: string
  let driver: PiDurableRuntimeDriver
  const path = (name: string) => join(directory, name)
  beforeEach(() => {
    vi.clearAllMocks()
    directory = mkdtempSync(join(tmpdir(), 'pi-publish-'))
    writeFileSync(path(store.fileName), 'original')
    driver = new PiDurableRuntimeDriver()
    vi.mocked(application.getPath).mockImplementation((_key, name) => (name ? path(name) : directory))
    mocks.durableStore.mockReturnValue(store)
    mocks.isDurableStoreClaimed.mockReturnValue(true)
    mocks.hasPendingRestore.mockReturnValue(false)
    mocks.eligible.mockReturnValue(true)
    mocks.snapshot.mockReturnValue({ contexts: [{ id: 'first' }] })
    mocks.swap.mockReturnValue(true)
    mocks.compact.mockImplementation(async (_store, _snapshot, name: string) => {
      writeFileSync(path(name), 'verified')
      return 'compacted'
    })
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it.each(['restore', 'recovery', 'runtime', '-journal', '-wal'])('defers before copy for %s', async (reason) => {
    if (reason === 'restore') mocks.hasPendingRestore.mockReturnValue(true)
    if (reason === 'recovery') mocks.durableStore.mockReturnValue({ ...store, needsRecoveryCheck: true })
    if (reason === 'runtime') mocks.eligible.mockReturnValue(false)
    if (reason.startsWith('-')) writeFileSync(path(store.fileName + reason), reason === '-wal' ? 'frames' : '')
    await driver.compactDurableBackend(store.id)
    expect(mocks.compact).not.toHaveBeenCalled()
    expect(readFileSync(path(store.fileName), 'utf8')).toBe('original')
  })

  it.each(['no-op', 'throw', 'pre-existing', 'frames'])(
    'cleans only safe probe-created sidecars (%s)',
    async (reason) => {
      const wal = path(store.fileName + '-wal')
      const shm = path(store.fileName + '-shm')
      if (reason === 'pre-existing') {
        writeFileSync(wal, '')
        writeFileSync(shm, 'index')
      }
      mocks.compact.mockImplementationOnce(async () => {
        if (reason !== 'pre-existing') {
          writeFileSync(wal, reason === 'frames' ? 'frames' : '')
          writeFileSync(shm, '')
        }
        if (reason === 'throw') throw new Error('probe failed')
        return 'unchanged'
      })
      const attempt = driver.compactDurableBackend(store.id)
      if (reason === 'throw') await expect(attempt).rejects.toThrow('probe failed')
      else await attempt
      expect(mocks.compact).toHaveBeenCalledOnce()
      if (reason === 'pre-existing' || reason === 'frames') {
        expect(readFileSync(wal, 'utf8')).toBe(reason === 'frames' ? 'frames' : '')
        expect(readFileSync(shm, 'utf8')).toBe(reason === 'frames' ? '' : 'index')
      } else expect(readdirSync(directory)).toEqual([store.fileName])
    }
  )

  it.each(['copy', 'verification', 'snapshot', 'restore', 'swap'])(
    'removes unpublished files after a %s failure',
    async (reason) => {
      if (reason === 'copy' || reason === 'verification')
        mocks.compact.mockImplementationOnce(async (_store, _snapshot, name: string) => {
          writeFileSync(path(name), 'partial')
          writeFileSync(path(name + '-wal'), 'residue')
          if (reason === 'copy') throw new Error('copy failed')
          return 'deferred'
        })
      if (reason === 'snapshot') mocks.snapshot.mockReturnValueOnce({ contexts: [{ id: 'before' }] })
      if (reason === 'restore') mocks.hasPendingRestore.mockReturnValueOnce(false).mockReturnValue(true)
      if (reason === 'swap') mocks.swap.mockReturnValue(false)
      const attempt = driver.compactDurableBackend(store.id)
      if (reason === 'copy') await expect(attempt).rejects.toThrow('copy failed')
      else await attempt
      expect(mocks.compact).toHaveBeenCalledOnce()
      if (reason !== 'swap') expect(mocks.swap).not.toHaveBeenCalled()
      expect(readdirSync(directory)).toEqual([store.fileName])
      expect(readFileSync(path(store.fileName), 'utf8')).toBe('original')
    }
  )

  it.each(['EBUSY', 'EPERM', undefined])('keeps the verified binding after old file cleanup (%s)', async (code) => {
    writeFileSync(path(store.fileName + '-wal'), '')
    writeFileSync(path(store.fileName + '-shm'), 'index')
    if (code) vi.mocked(fs.unlink).mockRejectedValueOnce(Object.assign(new Error(code), { code }))
    await driver.compactDurableBackend(store.id, 'edit')
    expect(mocks.eligible).toHaveBeenCalledWith('edit')
    expect(mocks.checkpoint).toHaveBeenCalledOnce()
    expect(mocks.swap).toHaveBeenCalledOnce()
    const name = mocks.swap.mock.calls[0][3]
    expect(readFileSync(path(name), 'utf8')).toBe('verified')
    if (code) expect(readFileSync(path(store.fileName), 'utf8')).toBe('original')
    else expect(readdirSync(directory)).toEqual([name])
  })

  it('retains the old file when the filename checkpoint fails and lets the sweep reclaim it', async () => {
    mocks.checkpoint.mockImplementationOnce(() => {
      throw new Error('checkpoint busy')
    })
    await driver.compactDurableBackend(store.id, 'edit')
    expect(mocks.swap).toHaveBeenCalledOnce()
    const name = mocks.swap.mock.calls[0][3]
    expect(readFileSync(path(name), 'utf8')).toBe('verified')
    expect(readFileSync(path(store.fileName), 'utf8')).toBe('original')
    const old = new Date(Date.now() - 10_000)
    utimesSync(path(store.fileName), old, old)
    mocks.listStoreFiles.mockReturnValueOnce([name])
    expect(await driver.reclaimOrphanDurableFiles({ freshnessGateMs: 1000, now: Date.now() })).toEqual([])
    expect(readFileSync(path(store.fileName), 'utf8')).toBe('original')
  })

  it('skips unchanged stores on repeated sweeps until the file changes', async () => {
    mocks.compact.mockResolvedValue('unchanged')
    await driver.compactDurableBackend(store.id)
    await driver.compactDurableBackend(store.id)
    expect(mocks.compact).toHaveBeenCalledTimes(1)
    const future = new Date(Date.now() + 5000)
    utimesSync(path(store.fileName), future, future)
    await driver.compactDurableBackend(store.id)
    expect(mocks.compact).toHaveBeenCalledTimes(2)
  })

  it('reclaims only unreferenced stale durable files and sidecars', async () => {
    rmSync(path(store.fileName), { force: true })
    const old = new Date(Date.now() - 10_000)
    const now = Date.now()
    const write = (name: string, mtime: Date) => {
      writeFileSync(path(name), name)
      utimesSync(path(name), mtime, mtime)
    }
    write('referenced.sqlite', old)
    write('referenced.sqlite-wal', old)
    write('orphan.sqlite', old)
    write('orphan.sqlite-wal', old)
    write('orphan.sqlite-shm', old)
    write('recent.sqlite', new Date(now))
    writeFileSync(path('ignore.txt'), 'ignore')
    mocks.listStoreFiles.mockReturnValueOnce(['referenced.sqlite'])

    const removed = await driver.reclaimOrphanDurableFiles({ freshnessGateMs: 1000, now })

    expect(removed.map((file) => file.slice(directory.length + 1)).sort()).toEqual([
      'orphan.sqlite',
      'orphan.sqlite-shm',
      'orphan.sqlite-wal'
    ])
    expect(readdirSync(directory).sort()).toEqual([
      'ignore.txt',
      'recent.sqlite',
      'referenced.sqlite',
      'referenced.sqlite-wal'
    ])
  })

  it('retries an orphan file unlink on a later sweep after EBUSY', async () => {
    rmSync(path(store.fileName), { force: true })
    const old = new Date(Date.now() - 10_000)
    const now = Date.now()
    writeFileSync(path('orphan.sqlite'), 'orphan')
    utimesSync(path('orphan.sqlite'), old, old)
    mocks.listStoreFiles.mockReturnValue([])
    vi.mocked(fs.unlink).mockRejectedValueOnce(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }))

    expect(await driver.reclaimOrphanDurableFiles({ freshnessGateMs: 1000, now })).toEqual([])
    expect(readdirSync(directory)).toEqual(['orphan.sqlite'])
    expect(await driver.reclaimOrphanDurableFiles({ freshnessGateMs: 1000, now })).toEqual([path('orphan.sqlite')])
    expect(readdirSync(directory)).toEqual([])
  })

  it('normalizes missing or corrupt Pi Durable stores for rebuild fallback', async () => {
    mocks.roots.mockReturnValue([{ sessionId: 'source', nativeThreadId: '1' }])
    const input = {
      sourceBackendId: store.id,
      sourceSessionId: 'source',
      targetSessionId: uuid(),
      targetCwd: directory,
      artifactDirectory: directory,
      signal: new AbortController().signal,
      checkpoints: [],
      checkpoint: { runtime: 'pi-durable' as const, backendId: store.id, conversationId: '1', entryId: '2' }
    }
    mocks.probeDurableStoreFile.mockReturnValueOnce('missing')
    await expect(driver.fork(input)).rejects.toMatchObject({ name: 'AgentSessionForkError', reason: 'history_missing' })
    expect(mocks.openDurableStorage).not.toHaveBeenCalled()

    mocks.probeDurableStoreFile.mockReturnValueOnce('present')
    mocks.openDurableStorage.mockRejectedValueOnce(
      Object.assign(new Error('corrupt'), { i18nKey: 'durable_database_failed' })
    )
    mocks.isDurableStoreDefect.mockReturnValueOnce(true)
    await expect(driver.fork(input)).rejects.toMatchObject({ name: 'AgentSessionForkError', reason: 'history_corrupt' })

    mocks.probeDurableStoreFile.mockReturnValueOnce('present')
    const operational = Object.assign(new Error('disk busy'), { i18nKey: 'durable_storage_failed' })
    mocks.openDurableStorage.mockRejectedValueOnce(operational)
    await expect(driver.fork(input)).rejects.toBe(operational)
  })

  it.each([true, false])('preserves the preexisting cold fork recovery flag (%s)', async (needsRecoveryCheck) => {
    mocks.durableStore.mockReturnValue({ ...store, needsRecoveryCheck })
    mocks.roots.mockReturnValue([{ sessionId: 'source', nativeThreadId: '1' }])
    mocks.openDurableStorage.mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) })
    await driver.fork({
      sourceBackendId: store.id,
      sourceSessionId: 'source',
      targetSessionId: uuid(),
      targetCwd: directory,
      artifactDirectory: directory,
      signal: new AbortController().signal,
      checkpoints: [],
      checkpoint: { runtime: 'pi-durable', backendId: store.id, conversationId: '1', entryId: '2' }
    })
    expect(mocks.markDurableStoreRecoveryCheck.mock.calls).toEqual(
      needsRecoveryCheck
        ? [[store.id, true]]
        : [
            [store.id, true],
            [store.id, false]
          ]
    )
  })
})
