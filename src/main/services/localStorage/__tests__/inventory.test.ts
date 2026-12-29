import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as EnvironmentModule from '@data/services/AgentWorkspaceEnvironmentService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { BaseService } from '@main/core/lifecycle'
import { localStorageErrorCodes } from '@shared/ipc/errors/localStorage'

import { listRepos } from '../repositoryInventory'
import { removeClonedRepo, removeOrphanDirectory } from '../storageRemoval'
import { listEnvironments } from '../workspaceInventory'

const {
  appGetMock,
  getPathMock,
  listAllActiveWithDetailsMock,
  inspectReleaseMock,
  describeEnvironmentLabelMock,
  hasRemovalConflictMock,
  listStoragePaths,
  listStorageClaims
} = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  getPathMock: vi.fn(),
  listAllActiveWithDetailsMock: vi.fn(),
  inspectReleaseMock: vi.fn(),
  describeEnvironmentLabelMock: vi.fn(),
  hasRemovalConflictMock: vi.fn(),
  listStoragePaths: vi.fn(),
  listStorageClaims: vi.fn()
}))

vi.mock('@application', () => ({ application: { getPath: getPathMock, get: appGetMock } }))
vi.mock('@data/services/AgentWorkspaceEnvironmentService', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvironmentModule>()),
  agentWorkspaceEnvironmentService: {
    listAllActiveWithDetails: listAllActiveWithDetailsMock,
    listStoragePaths,
    isReleasing: () => false
  }
}))
vi.mock('@data/services/AgentWorkspaceService', () => ({ agentWorkspaceService: { listStorageClaims } }))
vi.mock('@main/ai/agents/WorkspaceEnvironmentService', () => ({
  workspaceEnvironmentService: {
    inspectRelease: inspectReleaseMock,
    describeEnvironmentLabel: describeEnvironmentLabelMock
  }
}))

describe('managed directory inventory', () => {
  let worktreesRoot: string
  let reposRoot: string
  let root: string
  const providerScanOrphansMock = vi.fn()
  const provider = { id: 'test-storage', getRoots: vi.fn(), scanOrphanDirectories: providerScanOrphansMock }
  const providers = [{ pluginId: 'test.storage', provider }]
  const repositories: { pluginId: string; provider: unknown }[] = []
  const registry = {
    getProviderEntries: ({ id }: { id: string }) =>
      id === 'agent.workspace.storage' ? [...providers] : [...repositories],
    runPluginOperation: async (_id: string, run: (ctx: unknown) => unknown) =>
      run({ signal: new AbortController().signal })
  }
  beforeEach(async () => {
    BaseService.resetInstances()
    vi.clearAllMocks()
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'storage-inventory-')))
    worktreesRoot = path.join(root, 'worktrees')
    reposRoot = path.join(root, 'repos')
    await fs.mkdir(worktreesRoot)
    await fs.mkdir(reposRoot)
    getPathMock.mockImplementation((key: string) => (key.endsWith('.repos') ? reposRoot : worktreesRoot))
    appGetMock.mockImplementation((name: string) => {
      if (name === 'PluginRegistryService') return registry
      if (name === 'AgentWorkspaceStorageService') return { hasRemovalConflict: hasRemovalConflictMock }
      throw new Error(name)
    })
    providers.splice(0, providers.length, { pluginId: 'test.storage', provider })
    repositories.length = 0
    provider.getRoots.mockResolvedValue({
      defaultEnvironmentsRoot: worktreesRoot,
      activeEnvironmentsRoot: worktreesRoot
    })
    providerScanOrphansMock.mockResolvedValue([])
    hasRemovalConflictMock.mockReturnValue(false)
    listStoragePaths.mockReturnValue([])
    listStorageClaims.mockReturnValue([])
    listAllActiveWithDetailsMock.mockReturnValue([])
    describeEnvironmentLabelMock.mockResolvedValue(null)
    inspectReleaseMock.mockResolvedValue({ available: true, inUse: false, risks: [] })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  it('omits reserved paths from orphan discovery and obtains environment labels via provisioner describeState', async () => {
    const envPath = path.join(worktreesRoot, 'env-wt')
    const orphanFree = path.join(worktreesRoot, 'orphan-free')
    const orphanReserved = path.join(worktreesRoot, 'orphan-reserved')
    await Promise.all([
      fs.mkdir(envPath, { recursive: true }),
      fs.mkdir(orphanFree, { recursive: true }),
      fs.mkdir(orphanReserved, { recursive: true })
    ])
    listAllActiveWithDetailsMock.mockReturnValue([
      {
        id: 'env-1',
        name: 'env',
        path: envPath,
        pluginId: 'test.storage',
        provisionerId: 'wt',
        workspaceId: 'ws-1',
        workspaceName: 'repo',
        workspacePath: reposRoot,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boundSessions: []
      }
    ])
    describeEnvironmentLabelMock.mockResolvedValue('feat/from-plugin')
    providerScanOrphansMock.mockResolvedValue([orphanFree, orphanReserved])
    hasRemovalConflictMock.mockImplementation((p: string) => p === orphanReserved)

    const snapshot = await listEnvironments()
    expect(snapshot.environments[0].label).toBe('feat/from-plugin')
    expect(snapshot.orphanDirectories.map((d) => d.path)).toEqual([orphanFree])
  })

  it('never labels a newly claimed environment as safe during a slow inspection', async () => {
    listAllActiveWithDetailsMock.mockReturnValue([{ id: 'one', path: worktreesRoot, boundSessions: [] }])
    inspectReleaseMock.mockResolvedValue({ available: true, inUse: true, risks: [] })
    expect((await listEnvironments()).environments[0].status).toBe('in_use')
  })

  it.each(['getRoots', 'scanOrphanDirectories'] as const)(
    'preserves readable orphans and marks a failed %s as partial',
    async (failed) => {
      const orphan = path.join(worktreesRoot, 'leftover')
      await fs.mkdir(orphan)
      providerScanOrphansMock.mockResolvedValue([orphan])
      const other = path.join(root, 'other')
      const second = {
        id: 'other',
        getRoots: vi.fn().mockResolvedValue({ defaultEnvironmentsRoot: other, activeEnvironmentsRoot: other }),
        scanOrphanDirectories: vi.fn().mockResolvedValue([])
      }
      second[failed].mockRejectedValueOnce(new Error('offline'))
      providers.push({ pluginId: 'second', provider: second })
      const snapshot = await listEnvironments()
      expect(snapshot.orphanDirectories.map((d) => d.path)).toEqual([orphan])
      expect(snapshot.completeness).toBe('partial')
      expect((await listEnvironments()).completeness).toBe('complete')
    }
  )

  function registerRepo(rootPath: string, pluginId = 'repo.plugin') {
    const repo = {
      path: path.join(rootPath, 'project'),
      name: 'project',
      displayPath: 'org/project',
      inUse: false,
      hasLocalWork: true,
      hasActiveCloneLock: false
    }
    const provider = {
      id: 'repo',
      getRoot: vi.fn().mockResolvedValue(rootPath),
      listRepos: vi.fn().mockResolvedValue([repo])
    }
    repositories.push({ pluginId, provider })
    return { repo, provider }
  }

  it('reports the owner, local changes and live claims without losing the remaining readable repositories', async () => {
    const { repo } = registerRepo(reposRoot)
    const { repo: other } = registerRepo(path.join(root, 'another'), 'other.plugin')
    await fs.mkdir(repo.path)
    await fs.writeFile(path.join(repo.path, 'data'), 'hello')
    listStoragePaths.mockReturnValue([{ id: 'one', path: path.join(repo.path, 'tree'), releasedAt: null }])
    expect(await listRepos()).toEqual({
      completeness: 'complete',
      repos: expect.arrayContaining([
        expect.objectContaining({
          providerId: 'repo',
          pluginId: 'repo.plugin',
          path: repo.path,
          sizeBytes: 5,
          hasLocalWork: true,
          inUse: true
        }),
        expect.objectContaining({ pluginId: 'other.plugin', path: other.path, inUse: false })
      ])
    })
    listStoragePaths.mockReturnValue([])
    listStorageClaims.mockReturnValue([{ path: repo.path }])
    expect((await listRepos()).repos.find((item) => item.path === repo.path)?.inUse).toBe(true)
    listStorageClaims.mockReturnValue([])
    expect((await listRepos()).repos.find((item) => item.path === repo.path)?.inUse).toBe(false)
  })

  it.each(['getRoot', 'listRepos'] as const)(
    'shows the healthy provider with an incomplete flag if another fails in %s',
    async (failed) => {
      const { repo } = registerRepo(reposRoot)
      const other = registerRepo(path.join(root, 'another'), 'other.plugin')
      other.provider[failed].mockRejectedValueOnce(new Error('offline'))
      const result = await listRepos()
      expect(result.repos.map((item) => item.path)).toEqual([repo.path])
      expect(result.completeness).toBe('partial')
      expect((await listRepos()).completeness).toBe('complete')
    }
  )

  it('does not silently pick one owner for a multiply registered repository', async () => {
    registerRepo(reposRoot)
    registerRepo(reposRoot, 'other.plugin')
    expect(await listRepos()).toEqual({ repos: [], completeness: 'partial' })
  })

  function removalFixture(storage: AgentWorkspaceStorageService) {
    const broadcast = vi.fn()
    appGetMock.mockImplementation((name: string) => {
      if (name === 'AgentWorkspaceStorageService') return storage
      if (name === 'PluginRegistryService') return registry
      if (name === 'IpcApiService') return { broadcast }
      throw new Error(name)
    })
    return broadcast
  }

  const terminal = (storage: AgentWorkspaceStorageService, cwd: string) =>
    storage.acquireUsage({
      sessionId: 'other',
      cwd,
      owner: { kind: 'terminal', resourceId: crypto.randomUUID(), generation: crypto.randomUUID() }
    })

  it('checks path ownership, reservations and workspace claims before dispatching orphan removal', async () => {
    const storage = new AgentWorkspaceStorageService()
    const broadcast = removalFixture(storage)
    const target = path.join(worktreesRoot, 'empty')
    const input = { path: target, pluginId: 'test.storage', providerId: provider.id }
    const remove = vi.fn(async () => fs.rmdir(target))
    Object.assign(provider, { removeOrphanDirectory: remove })
    const run = () => removeOrphanDirectory(input)
    await expect(run()).rejects.toMatchObject({ code: localStorageErrorCodes.TARGET_NOT_FOUND })
    await fs.mkdir(target)
    for (const request of [
      { ...input, path: root },
      { ...input, providerId: 'different' },
      { ...input, path: worktreesRoot },
      { ...input, path: reposRoot }
    ]) {
      await expect(removeOrphanDirectory(request)).rejects.toMatchObject({ code: localStorageErrorCodes.UNSAFE_TARGET })
    }
    const finish = storage.reserveEnvironmentPath(target)
    await expect(run()).rejects.toMatchObject({ code: localStorageErrorCodes.TARGET_IN_USE })
    finish()
    listStorageClaims.mockReturnValue([{ path: path.join(target, 'nested') }])
    await expect(run()).rejects.toMatchObject({ code: localStorageErrorCodes.TARGET_IN_USE })
    listStorageClaims.mockReturnValue([])
    listStoragePaths.mockReturnValue([{ id: 'kept', path: target, releasedAt: 1 }])
    await expect(run()).rejects.toMatchObject({ code: localStorageErrorCodes.TARGET_IN_USE })
    listStoragePaths.mockReturnValue([])
    const id = await terminal(storage, target)
    await expect(run()).rejects.toMatchObject({ code: localStorageErrorCodes.TARGET_IN_USE })
    storage.releaseUsage(id)
    expect(remove).not.toHaveBeenCalled()
    await run()
    expect(await fs.readdir(worktreesRoot)).toEqual([])
    expect(broadcast).toHaveBeenCalledWith('app.local_storage.changed', { reason: 'orphan_removed' })
    expect(storage.hasRemovalConflict(target)).toBe(false)
  })

  it.each(['failed root', 'overlap', 'replacement', 'terminal'])(
    'revokes orphan deletion while work is pending (%s)',
    async (mode) => {
      const storage = new AgentWorkspaceStorageService()
      const broadcast = removalFixture(storage)
      const target = path.join(worktreesRoot, 'dir')
      await fs.mkdir(target)
      const id = await terminal(storage, root)
      const remove = vi.fn(async ({ assertCurrent }: { assertCurrent: () => void }) => {
        if (mode === 'terminal') storage.observeUsageCwd(id, target)
        assertCurrent()
        await fs.rmdir(target)
      })
      Object.assign(provider, { removeOrphanDirectory: remove })
      if (mode === 'replacement') {
        const original = fs.lstat
        const stat = vi.spyOn(fs, 'lstat').mockImplementationOnce(async (path) => {
          const result = await original(path)
          providers[0] = { pluginId: 'test.storage', provider: { ...provider } }
          stat.mockRestore()
          return result
        })
      } else if (mode !== 'terminal') {
        const getRoots = vi
          .fn()
          .mockResolvedValue({ defaultEnvironmentsRoot: reposRoot, activeEnvironmentsRoot: target })
        if (mode === 'failed root') getRoots.mockRejectedValueOnce(new Error('offline'))
        providers.push({ pluginId: 'other', provider: { ...provider, getRoots } })
      }
      await expect(
        removeOrphanDirectory({ path: target, pluginId: 'test.storage', providerId: provider.id })
      ).rejects.toMatchObject({
        code: mode === 'terminal' ? localStorageErrorCodes.TARGET_IN_USE : localStorageErrorCodes.UNSAFE_TARGET
      })
      if (mode !== 'terminal') expect(remove).not.toHaveBeenCalled()
      expect(await fs.readdir(worktreesRoot)).toEqual(['dir'])
      expect(broadcast).not.toHaveBeenCalled()
      storage.releaseUsage(id)
      expect(storage.hasRemovalConflict(target)).toBe(false)
    }
  )

  it('limits removal to the selected repository, checks late terminal use and forwards explicit consent', async () => {
    const storage = new AgentWorkspaceStorageService()
    const broadcast = removalFixture(storage)
    const target = path.join(reposRoot, 'clone')
    await fs.mkdir(target)
    let active = true
    const id = await terminal(storage, root)
    const removeRepo = vi.fn(async ({ assertCurrent }: { assertCurrent: () => void }) => {
      if (active) storage.observeUsageCwd(id, path.join(target, 'subdir'))
      assertCurrent()
      await fs.rmdir(target)
    })
    const repo = { id: 'repo', getRoot: async () => reposRoot, removeRepo }
    repositories.push({ pluginId: 'test.storage', provider: repo })
    const input = { path: target, pluginId: 'test.storage', providerId: repo.id }
    await expect(removeOrphanDirectory(input)).rejects.toMatchObject({ code: localStorageErrorCodes.UNSAFE_TARGET })
    await expect(removeClonedRepo({ ...input, providerId: provider.id })).rejects.toMatchObject({
      code: localStorageErrorCodes.UNSAFE_TARGET
    })
    expect(removeRepo).not.toHaveBeenCalled()
    await expect(removeClonedRepo(input)).rejects.toMatchObject({ code: localStorageErrorCodes.TARGET_IN_USE })
    expect(removeRepo).toHaveBeenCalledWith(expect.objectContaining({ confirmLocalWork: false }), expect.anything())
    expect(await fs.readdir(reposRoot)).toEqual(['clone'])
    expect(broadcast).not.toHaveBeenCalled()
    storage.releaseUsage(id)
    active = false
    await removeClonedRepo({ ...input, confirmLocalWork: true })
    expect(removeRepo).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLocalWork: true }), expect.anything())
    expect(await fs.readdir(reposRoot)).toEqual([])
    expect(broadcast).toHaveBeenCalledWith('app.local_storage.changed', { reason: 'repo_removed' })
    expect(storage.hasRemovalConflict(target)).toBe(false)
  })
})
