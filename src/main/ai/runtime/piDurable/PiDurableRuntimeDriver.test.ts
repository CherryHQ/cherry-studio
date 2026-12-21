import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { AgentSessionEntitySchema, type AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
const mocks = vi.hoisted(() => ({
  agent: vi.fn(),
  workspace: vi.fn(),
  openDurableStorage: vi.fn(),
  probeDurableStoreFile: vi.fn(() => 'present'),
  durableStore: vi.fn(),
  isDurableStoreClaimed: vi.fn(() => false),
  markDurableStoreRecoveryCheck: vi.fn(),
  hasPendingRestore: vi.fn(() => false),
  rootForThread: vi.fn(),
  readWork: vi.fn(async () => ({ roots: new Map(), needsInventory: false }))
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const mocked = { ...actual, lstat: vi.fn(actual.lstat), unlink: vi.fn(actual.unlink) }
  return { ...mocked, default: mocked }
})
vi.mock('@application', () => ({ application: { getPath: vi.fn() } }))
vi.mock('@data/db/restore/restoreJournal', () => ({ hasPendingRestore: mocks.hasPendingRestore }))
vi.mock('@data/services/AgentService', () => ({ agentService: { getAgent: mocks.agent } }))
vi.mock('@data/services/AgentSessionContextService', () => ({
  agentSessionContextService: {
    rootForThread: mocks.rootForThread,
    durableStore: mocks.durableStore,
    isDurableStoreClaimed: mocks.isDurableStoreClaimed,
    markDurableStoreRecoveryCheck: mocks.markDurableStoreRecoveryCheck
  }
}))
vi.mock('@main/ai/agentSession/durableNativeContext', () => ({
  openDurableStorage: mocks.openDurableStorage,
  probeDurableStoreFile: mocks.probeDurableStoreFile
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

  it('retires recovery checks when every unfinished root has lost its host', async () => {
    const driver = new PiDurableRuntimeDriver()
    mocks.readWork.mockResolvedValueOnce({
      roots: new Map([
        ['1', '1'],
        ['2', '1']
      ]),
      needsInventory: false
    })
    mocks.openDurableStorage.mockResolvedValueOnce({
      findDocument: async () => undefined,
      scanSubmissions: async () => ({ items: [] }),
      close: async () => {}
    })
    await driver.recoverBackend(store as never, new Set(), () => true)
    expect(mocks.markDurableStoreRecoveryCheck).toHaveBeenCalledWith(store.id, false)
    mocks.durableStore.mockReturnValueOnce({ ...store, needsRecoveryCheck: false })
    await driver.recoverBackend(store as never, new Set(), () => true)
    expect(mocks.openDurableStorage).toHaveBeenCalledTimes(1)
  })

  it('keeps recovery pending for blocked hosts even alongside missing roots', async () => {
    const driver = new PiDurableRuntimeDriver()
    mocks.rootForThread.mockReturnValueOnce(undefined).mockReturnValueOnce({ sessionId: 'blocked' })
    mocks.readWork.mockResolvedValueOnce({
      roots: new Map([
        ['1', '1'],
        ['2', '2']
      ]),
      needsInventory: false
    })
    mocks.openDurableStorage.mockResolvedValueOnce({
      findDocument: async () => undefined,
      scanSubmissions: async () => ({ items: [] }),
      close: async () => {}
    })
    await driver.recoverBackend(store as never, new Set(['blocked']), () => true)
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
